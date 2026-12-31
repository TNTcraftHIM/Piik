use super::{
    audio::AudioCapture,
    encoding::Encoding,
    frames::{Frames, RawFrame},
    graphics::Graphics,
    platform::Platform,
};
use crate::capture::{cadence::Cadence, EncodingExecution, Settings, Target, TargetKind, VideoCodec};
use anyhow::{anyhow, ensure, Context as _, Result};
use jni::{jni_sig, jni_str};
use ndk::surface_texture::SurfaceTexture;
use std::{
    sync::{
        atomic::{AtomicU32, Ordering},
        Arc,
    },
    thread,
    time::Instant,
};

#[derive(Clone)]
pub struct Control {
    frames: Frames,
    platform: Platform,
}
impl Control {
    pub fn stop(&self) {
        self.frames.stop(None);
        self.platform.stop();
    }
    pub fn is_stopped(&self) -> bool {
        self.frames.is_stopped()
    }
    pub async fn stopped(&self) -> Result<()> {
        self.frames.stopped().await
    }
}
pub struct Capture {
    frames: Frames,
    platform: Platform,
    fps: Arc<AtomicU32>,
    capture_id: uuid::Uuid,
    thread: Option<thread::JoinHandle<Result<()>>>,
}
impl Capture {
    pub fn start(target: Target, fps: u32, audio: bool, capture_id: uuid::Uuid) -> Result<Self> {
        ensure!(fps > 0, "invalid capture FPS");
        ensure!(
            matches!(target.kind, TargetKind::Picker),
            "Android capture uses the system picker"
        );
        log::info!(target: "piik.capture", "Android screen capture requested capture={capture_id} fps={fps} playback_audio={audio}");
        let frames = Frames::new().context("initialize Android capture frames")?;
        let platform = Platform::new(audio, capture_id)?;
        let worker = frames.clone();
        let projection = platform.clone();
        let fps = Arc::new(AtomicU32::new(fps));
        let rate = fps.clone();
        let thread = thread::Builder::new()
            .name("piik-android-source".into())
            .spawn(move || {
                crate::capture::source_thread::run(
                    || run(&projection, &worker, &rate, capture_id),
                    |error| {
                        match error.as_deref() {
                            Some(error) => log::warn!(target: "piik.capture", "Android capture failed capture={capture_id}: {error}"),
                            None => log::info!(target: "piik.capture", "Android capture finished capture={capture_id}"),
                        }
                        worker.stop(error);
                        dispose(&projection)
                    },
                )
            })
            .inspect_err(|_| {
                if let Err(error) = dispose(&platform) {
                    log::warn!("Android capture startup cleanup: {error:#}");
                }
            })?;
        Ok(Self {
            frames,
            platform,
            fps,
            capture_id,
            thread: Some(thread),
        })
    }
    pub fn audio(&self, _target: Target) -> Result<AudioCapture> {
        AudioCapture::start(self.platform.clone(), self.frames.clock)
    }
    pub fn encode(&self, settings: Settings, codec: VideoCodec) -> Result<Encoding> {
        self.encode_with_execution(settings, codec, EncodingExecution::Auto)
    }
    pub(crate) fn has_encoder(&self, codec: VideoCodec) -> bool {
        super::platform::has_encoder(super::encoding::mime(codec), EncodingExecution::Auto).unwrap_or(false)
    }
    pub(crate) fn encode_with_execution(
        &self, settings: Settings, codec: VideoCodec, execution: EncodingExecution,
    ) -> Result<Encoding> {
        // The source owns projection permission; Frames retains the encoder's immutable images and EGL display.
        Encoding::start(self.frames.clone(), settings, codec, execution, self.capture_id)
    }
    pub(crate) async fn wait_for_input(&self) -> Result<()> {
        self.frames
            .recv_after(None)
            .await?
            .map(|_| ())
            .ok_or_else(|| anyhow!("capture_unavailable"))
    }
    pub async fn set_fps(&self, fps: u32) -> Result<()> {
        ensure!(!self.control().is_stopped(), "capture unavailable");
        ensure!(fps > 0, "invalid capture FPS");
        let old = self.fps.swap(fps, Ordering::Relaxed);
        if old != fps {
            if let Err(error) = self.platform.with(|env, object| {
                env.call_method(object, jni_str!("rateChanged"), jni_sig!(() -> void), &[])?;
                Ok(())
            }) {
                let _ = self.fps.compare_exchange(fps, old, Ordering::Relaxed, Ordering::Relaxed);
                return Err(error);
            }
        }
        Ok(())
    }
    pub fn control(&self) -> Control {
        Control {
            frames: self.frames.clone(),
            platform: self.platform.clone(),
        }
    }
    pub fn stop(mut self) -> Result<()> {
        self.stop_and_join()
    }
    fn stop_and_join(&mut self) -> Result<()> {
        let Some(thread) = self.thread.take() else { return Ok(()); };
        self.control().stop();
        thread.join().map_err(|_| anyhow!("Android capture worker panicked"))?
    }
}
impl Drop for Capture {
    fn drop(&mut self) {
        if let Err(e) = self.stop_and_join() {
            log::warn!("Android capture cleanup: {e:#}");
        }
    }
}

fn dispose(platform: &Platform) -> Result<()> {
    platform.with(|env, object| {
        env.call_method(object, jni_str!("dispose"), jni_sig!(() -> void), &[])?;
        Ok(())
    })
}

fn run(platform: &Platform, frames: &Frames, fps: &AtomicU32, capture_id: uuid::Uuid) -> Result<()> {
    let mut stats = frames.source.capture();
    let mut cadence = Cadence::new(fps.load(Ordering::Relaxed));
    let mut wake: Option<Instant> = None;
    let mut pending = None;
    let mut last = None;
    let graphics = Graphics::new(frames.display.clone(), None, true)?;
    let (texture, java_texture) = platform.with(|env, object| {
        let texture = env
            .call_method(
                object,
                jni_str!("texture"),
                jni_sig!(() -> android.graphics.SurfaceTexture),
                &[],
            )?
            .l()?;
        let native = unsafe {
            SurfaceTexture::from_surface_texture(env.get_raw().cast(), texture.as_raw().cast())
        }
        .context("missing SurfaceTexture")?;
        Ok((native, env.new_global_ref(texture)?))
    })?;
    let external = graphics.external_texture()?;
    texture.attach_to_gl_context(external.0.get())?;
    let result = (|| {
        platform.with(|env, object| {
            env.call_method(object, jni_str!("start"), jni_sig!(() -> void), &[])?;
            Ok(())
        })?;
        loop {
            let event = platform.with(|env, object| {
                let wait = wake.map_or(-1, |due| {
                    due.saturating_duration_since(Instant::now()).as_nanos() as i64
                });
                Ok(env
                    .call_method(object, jni_str!("nextFrame"), jni_sig!((long) -> long), &[wait.into()])?
                    .j()?)
            })?;
            if event == 0 || frames.is_stopped() {
                break;
            }
            let rate = fps.load(Ordering::Relaxed);
            // A resize invalidates the latched dimensions, even on a round trip.
            if event == -2 {
                pending = None;
                wake = None;
                cadence = Cadence::new(rate);
                continue;
            }
            let image = if event > 0 {
                // Only this worker latches the texture. It remains current until the next
                // update; do not snapshot a rejected frame or latch again on timeout.
                texture.update_tex_image()?;
                let nanos: i64 = texture.timestamp().as_nanos().try_into()?;
                let size = ((event >> 32) as u32, event as u32);
                Some((nanos, size))
            } else {
                pending
            };
            let Some((nanos, size)) = image else { continue };
            let counts = stats.frame(size, rate);
            let distinct = pending != image;
            if event > 0 {
                counts.latched += 1;
                if last == image {
                    pending = None;
                    wake = None;
                    continue;
                }
                counts.distinct += u64::from(distinct);
            }
            cadence.set_fps(rate);
            if !cadence.admit_latest(nanos / 100, Instant::now(), &mut wake) {
                pending = image;
                counts.cadence_deferred += u64::from(distinct);
                continue;
            }
            pending = None;
            let image = graphics.snapshot(external, size, &texture.transform_matrix())?;
            if last.replace((nanos, size)).is_none() {
                log::info!(target: "piik.capture", "Android capture first image capture={capture_id} width={} height={}", size.0, size.1);
            }
            if !frames.publish(RawFrame { image, nanos }) {
                break;
            }
            counts.published += 1;
        }
        Ok(())
    })();
    let detached = texture.detach_from_gl_context();
    drop(texture);
    drop(java_texture);
    result.and(detached.map_err(Into::into))
}
