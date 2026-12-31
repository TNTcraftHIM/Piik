use super::{frames::Clock, platform::Platform};
use crate::capture::AudioFrame;
use anyhow::{anyhow, ensure, Context as _, Result};
use jni::{jni_sig, jni_str};
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    thread,
};
use tokio::sync::{mpsc, oneshot};

#[derive(Clone)]
pub struct AudioControl {
    stopped: Arc<AtomicBool>,
    platform: Platform,
}
impl AudioControl {
    pub fn stop(&self) {
        self.stopped.store(true, Ordering::Release);
        if let Err(error) = self.platform.with(|env, object| {
            env.call_method(object, jni_str!("stopAudio"), jni_sig!(() -> void), &[])?;
            Ok(())
        }) {
            log::warn!("Android audio stop: {error:#}");
        }
    }
    pub fn is_stopped(&self) -> bool {
        self.stopped.load(Ordering::Acquire)
    }
}
pub struct AudioCapture {
    pub(crate) picker_id: Option<uuid::Uuid>,
    control: AudioControl,
    ready: Option<oneshot::Receiver<Result<()>>>,
    frames: mpsc::Receiver<AudioFrame>,
    completion: Option<oneshot::Receiver<Result<()>>>,
    thread: Option<thread::JoinHandle<()>>,
}
impl AudioCapture {
    pub(super) fn start(platform: Platform, clock: Clock) -> Result<Self> {
        let control = AudioControl {
            stopped: Arc::new(AtomicBool::new(false)),
            platform,
        };
        let worker = control.clone();
        let (frames, receiver) = mpsc::channel(2);
        let (ready, started) = oneshot::channel();
        let (complete, completion) = oneshot::channel();
        let thread = thread::Builder::new()
            .name("piik-android-audio".into())
            .spawn(move || {
                let mut ready = Some(ready);
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    run(&worker, clock, frames, &mut ready)
                }))
                .unwrap_or_else(|_| Err(anyhow!("Android audio worker panicked")));
                if let Some(ready) = ready {
                    let error = match result.as_ref().err() {
                        Some(error) => match error.downcast_ref::<jni::errors::Error>() {
                            Some(jni::errors::Error::CaughtJavaException { name, msg, .. })
                                if name == "java.lang.IllegalStateException"
                                    && msg == "java.lang.IllegalStateException: microphone_authorization_cancelled" =>
                            {
                                anyhow!("microphone_authorization_cancelled")
                            }
                            _ => anyhow!(format!("{error:#}")),
                        },
                        None => anyhow!("audio stopped before startup"),
                    };
                    let _ = ready.send(Err(error));
                }
                worker.stopped.store(true, Ordering::Release);
                let released = worker.platform.with(|env, object| {
                    env.call_method(object, jni_str!("releaseAudio"), jni_sig!(() -> void), &[])?;
                    Ok(())
                });
                let _ = complete.send(result.and(released));
            })?;
        Ok(Self {
            picker_id: None,
            control,
            ready: Some(started),
            frames: receiver,
            completion: Some(completion),
            thread: Some(thread),
        })
    }
    pub fn microphone(device_id: String) -> Result<Self> {
        let platform = Platform::microphone(device_id)?;
        let mut capture = Self::start(platform.clone(), Clock::new())?;
        let id = uuid::Uuid::new_v4();
        platform.with(|env, object| {
            let key = jni::objects::JString::from_str(env, id.to_string())?;
            env.call_method(object, jni_str!("queue"), jni_sig!((java.lang.String) -> void), &[(&key).into()])?;
            Ok(())
        })?;
        capture.picker_id = Some(id);
        Ok(capture)
    }
    pub fn control(&self) -> AudioControl {
        self.control.clone()
    }
    pub async fn ready(&mut self) -> Result<()> {
        self.ready
            .take()
            .context("audio startup already observed")?
            .await
            .context("audio stopped during startup")?
    }
    pub async fn recv(&mut self) -> Option<Result<AudioFrame>> {
        match self.frames.recv().await {
            Some(frame) => Some(Ok(frame)),
            None => {
                let result = self.completion.as_mut()?.await;
                self.completion = None;
                result.context("Android audio worker ended without completion")
                    .and_then(|result| result).err().map(Err)
            }
        }
    }
    pub fn stop(mut self) -> Result<()> {
        self.stop_and_join()
    }
    fn stop_and_join(&mut self) -> Result<()> {
        let Some(thread) = self.thread.take() else { return Ok(()); };
        self.control.stop();
        thread.join().map_err(|_| anyhow!("Android audio worker panicked"))?;
        if let Some(mut completion) = self.completion.take() {
            completion.try_recv().context("Android audio worker ended without completion")??;
        }
        Ok(())
    }
}
impl Drop for AudioCapture {
    fn drop(&mut self) {
        if let Err(error) = self.stop_and_join() {
            log::warn!("Android audio cleanup: {error:#}");
        }
    }
}

fn run(
    control: &AudioControl,
    clock: Clock,
    frames: mpsc::Sender<AudioFrame>,
    ready: &mut Option<oneshot::Sender<Result<()>>>,
) -> Result<()> {
    control.platform.with(|env, object| {
        let record = env
            .call_method(
                object,
                jni_str!("audio"),
                jni_sig!(() -> android.media.AudioRecord),
                &[],
            )?
            .l()?;
        let channels = env
            .call_method(
                &record,
                jni_str!("getChannelCount"),
                jni_sig!(() -> int),
                &[],
            )?
            .i()? as usize;
        ensure!(matches!(channels, 1 | 2), "expected mono or stereo PCM");
        let timestamp = env.new_object(
            jni_str!("android/media/AudioTimestamp"),
            jni_sig!(() -> void),
            &[],
        )?;
        if let Some(ready) = ready.take() {
            let _ = ready.send(Ok(()));
        }
        let mut samples = vec![0.0f32; 960 * channels];
        let mut filled = 0usize;
        let mut position = 0i64;
        let mut blocks = crate::capture::audio_clock::BlockClock::default();
        while !control.is_stopped() {
            // Java uses this direct view only during the synchronous read call.
            let count = env.with_local_frame(8, |env| -> Result<i32> {
                let bytes = unsafe {
                    env.new_direct_byte_buffer(
                        samples.as_mut_ptr().add(filled).cast(),
                        (samples.len() - filled) * 4,
                    )
                }?;
                Ok(env
                    .call_method(
                        &record,
                        jni_str!("read"),
                        jni_sig!((java.nio.ByteBuffer,int,int) -> int),
                        &[
                            (&bytes).into(),
                            (((samples.len() - filled) * 4) as i32).into(),
                            0.into(),
                        ],
                    )?
                    .i()?)
            })?;
            if control.is_stopped() {
                break;
            }
            ensure!(
                count > 0 && count as usize % (channels * 4) == 0,
                "AudioRecord read failed: {count}"
            );
            filled += count as usize / 4;
            position += i64::from(count) / (channels * 4) as i64;
            if filled < samples.len() {
                continue;
            }
            let status = env
                .call_method(
                    &record,
                    jni_str!("getTimestamp"),
                    jni_sig!((android.media.AudioTimestamp,int) -> int),
                    &[(&timestamp).into(), 0.into()],
                )?
                .i()?;
            let stamp = if status == 0 {
                let capture_position = env
                    .get_field(&timestamp, jni_str!("framePosition"), jni_sig!(long))?
                    .j()?;
                let nanos = env
                    .get_field(&timestamp, jni_str!("nanoTime"), jni_sig!(long))?
                    .j()?;
                Some((capture_position, nanos))
            } else {
                None
            };
            let first = blocks.first(Clock::now(), position, stamp);
            // Source timestamps advance even when the existing bounded PCM queue is full.
            let frame = AudioFrame {
                segment: 0,
                sample_position: (position - 960) as u64,
                samples: if channels == 1 {
                    samples
                        .iter()
                        .flat_map(|sample| [*sample, *sample])
                        .collect()
                } else {
                    samples.clone()
                },
                presentation_time: clock.project(first),
            };
            let _ = frames.try_send(frame);
            filled = 0;
        }
        Ok(())
    })
}
