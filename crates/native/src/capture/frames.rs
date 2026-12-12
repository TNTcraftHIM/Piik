//! One source clock and latest GPU frame shared by WGC or a decoder.
use super::{
    process::{self, Encoding},
    CaptureClock, EncodingExecution, FrameTiming, Settings, VideoCodec,
};
use anyhow::{anyhow, ensure, Result};
use std::{
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    sync::{Arc, Mutex, Weak},
    time::Instant,
};
use tokio::sync::Notify;
use windows::Win32::{
    Foundation::{HANDLE, WAIT_FAILED},
    Graphics::{Direct3D11::ID3D11Texture2D, Dxgi::Common::DXGI_COLOR_SPACE_TYPE},
    System::Threading::{CreateEventW, SetEvent, WaitForMultipleObjects, INFINITE},
};

#[derive(Clone)]
pub(super) struct RawFrame {
    pub texture: Arc<ID3D11Texture2D>,
    pub color_space: DXGI_COLOR_SPACE_TYPE,
    pub qpc: i64,
}
#[derive(Default)]
pub(super) struct State {
    pub stop: bool,
    pub failure: Option<String>,
    latest: Option<RawFrame>,
    encodings: Vec<Weak<process::Shared>>,
}
pub(super) struct Shared {
    pub state: Mutex<State>,
    stop_event: OwnedHandle,
    stopped: Notify,
    pub(super) capture_metrics: Option<Arc<crate::diagnostics::CaptureFrames>>,
}
impl Shared {
    fn new(capture_metrics: Option<Arc<crate::diagnostics::CaptureFrames>>) -> Result<Self> {
        let event = unsafe { CreateEventW(None, true, false, None)? };
        Ok(Self {
            state: Mutex::new(State::default()),
            stop_event: unsafe { OwnedHandle::from_raw_handle(event.0) },
            stopped: Notify::new(),
            capture_metrics,
        })
    }
    pub fn wait_for_stop_or(&self, completion: &[HANDLE]) -> Result<()> {
        let mut handles = Vec::with_capacity(completion.len() + 1);
        handles.push(HANDLE(self.stop_event.as_raw_handle()));
        handles.extend_from_slice(completion);
        if unsafe { WaitForMultipleObjects(&handles, false, INFINITE) } == WAIT_FAILED {
            return Err(windows::core::Error::from_thread().into());
        }
        Ok(())
    }
    pub fn device_lost(&self, reason: windows::core::HRESULT) {
        let mut state = self.state.lock().unwrap();
        state.latest = None;
        state.encodings.retain(|weak| {
            weak.upgrade().is_some_and(|encoding| {
                encoding.device_lost(reason);
                !encoding.stopped()
            })
        });
    }
    pub fn stop(&self, failure: Option<String>) {
        let mut state = self.state.lock().unwrap();
        if failure.is_some() {
            state.failure = failure;
        }
        state.stop = true;
        state.latest = None;
        let failure = state.failure.clone();
        for encoding in state.encodings.drain(..).filter_map(|weak| weak.upgrade()) {
            encoding.stop(failure.as_deref());
        }
        drop(state);
        let _ = unsafe { SetEvent(HANDLE(self.stop_event.as_raw_handle())) };
        self.stopped.notify_waiters();
    }
    pub fn publish(&self, frame: RawFrame) {
        let mut state = self.state.lock().unwrap();
        if state.stop {
            return;
        }
        state.latest = Some(frame.clone());
        if let Some(metrics) = &self.capture_metrics {
            metrics.published();
        }
        state.encodings.retain(|weak| {
            weak.upgrade()
                .is_some_and(|encoding| encoding.input(frame.clone()))
        });
    }
}
#[derive(Clone)]
pub struct Control(pub(super) Arc<Shared>);
impl Control {
    pub fn is_stopped(&self) -> bool {
        self.0.state.lock().unwrap().stop
    }
    /// Stop WGC and wake every encoding, including workers blocked on AU output.
    /// Their respective Capture/Encoding owners still join the workers.
    pub fn stop(&self) {
        self.0.stop(None);
    }
    pub async fn stopped(&self) -> Result<()> {
        loop {
            let stopped = self.0.stopped.notified();
            tokio::pin!(stopped);
            stopped.as_mut().enable();
            {
                let state = self.0.state.lock().unwrap();
                if state.stop {
                    return state
                        .failure
                        .as_ref()
                        .map_or(Ok(()), |error| Err(anyhow!(error.clone())));
                }
            }
            stopped.await;
        }
    }
}

#[derive(Clone)]
pub(crate) struct Frames {
    pub(super) shared: Arc<Shared>,
    clock: CaptureClock,
    timing: FrameTiming,
}
impl Frames {
    pub fn new(timing: FrameTiming) -> Result<Self> {
        Ok(Self {
            shared: Arc::new(Shared::new(match timing {
                FrameTiming::Capture => Some(crate::diagnostics::CaptureFrames::start()),
                FrameTiming::Source => None,
            })?),
            clock: CaptureClock::new()?,
            timing,
        })
    }
    pub(super) fn has_encoder(&self, codec: VideoCodec) -> Result<bool> {
        let texture = self.shared.state.lock().unwrap().latest.as_ref().map(|f| f.texture.clone());
        let Some(texture) = texture else {return Ok(false)};
        super::mf::has_encoder(Some(&unsafe { texture.GetDevice()? }), codec)
    }

    pub fn control(&self) -> Control {
        Control(self.shared.clone())
    }
    pub fn publish(
        &self,
        (texture, color_space): (ID3D11Texture2D, DXGI_COLOR_SPACE_TYPE),
        time: Instant,
    ) {
        self.shared.publish(RawFrame {
            texture: Arc::new(texture),
            color_space,
            qpc: self.clock.presentation_qpc(time),
        });
    }
    pub fn finish(&self, error: Option<String>) {
        self.shared.stop(error);
    }
    /// Allocate one independent encoder. Initialization failures arrive through recv().
    pub fn encode(&self, settings: Settings, codec: VideoCodec) -> Result<Encoding> {
        self.encode_with_execution(settings, codec, EncodingExecution::Auto)
    }
    pub(crate) fn encode_with_execution(
        &self,
        settings: Settings,
        codec: VideoCodec,
        execution: EncodingExecution,
    ) -> Result<Encoding> {
        settings.validate()?;
        let mut state = self.shared.state.lock().unwrap();
        ensure!(!state.stop, "capture stopped");
        state
            .encodings
            .retain(|weak| weak.upgrade().is_some_and(|encoding| !encoding.stopped()));
        let encoding = Encoding::start(
            settings,
            codec,
            execution,
            self.clock,
            self.timing,
            state.latest.clone(),
            self.shared.capture_metrics.clone(),
        )?;
        state.encodings.push(Arc::downgrade(&encoding.shared));
        Ok(encoding)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::FutureExt;
    use std::{sync::mpsc, thread};
    use windows_capture::capture::GraphicsCaptureApiError;

    #[test]
    fn capture_completion_and_stop_both_wake_the_owner() {
        let shared = Arc::new(Shared::new(None).unwrap());
        let thread = thread::spawn(|| {
            Err::<(), _>(GraphicsCaptureApiError::FrameHandlerError(
                "timestamp failed",
            ))
        });
        shared
            .wait_for_stop_or(&[HANDLE(thread.as_raw_handle())])
            .unwrap();
        assert!(!shared.state.lock().unwrap().stop);
        assert!(matches!(
            thread.join().unwrap(),
            Err(GraphicsCaptureApiError::FrameHandlerError(
                "timestamp failed"
            ))
        ));

        let (release, receiver) = mpsc::channel();
        let thread = thread::spawn(move || receiver.recv().unwrap());
        let control = Control(shared.clone());
        let stopped = control.stopped();
        tokio::pin!(stopped);
        assert!(stopped.as_mut().now_or_never().is_none());
        shared.stop(None);
        shared
            .wait_for_stop_or(&[HANDLE(thread.as_raw_handle())])
            .unwrap();
        assert!(!thread.is_finished());
        release.send(()).unwrap();
        thread.join().unwrap();
        assert!(stopped.as_mut().now_or_never().unwrap().is_ok());

        let frames = Frames::new(FrameTiming::Capture).unwrap();
        let control = frames.control();
        let stopped = control.stopped();
        tokio::pin!(stopped);
        assert!(stopped.as_mut().now_or_never().is_none());
        frames.finish(Some("source failed before its first frame".into()));
        control.stop(); // Later cleanup cannot replace the accepted source failure.
        assert_eq!(
            stopped
                .as_mut()
                .now_or_never()
                .unwrap()
                .unwrap_err()
                .to_string(),
            "source failed before its first frame"
        );
    }
}
