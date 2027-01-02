//! One Encoding owns one child and its AU slot. WGC remains in the parent.
use super::{
    frames::{RawFrame, SourceFailure},
    gpu,
    worker::{self, Command, Reply},
    CaptureClock, EncoderImplementation, EncodingExecution, FrameTiming, Settings, VideoCodec,
};
use crate::EncodedFrame;
use anyhow::{anyhow, ensure, Context, Result};
use std::{
    panic::{catch_unwind, AssertUnwindSafe},
    sync::{Arc, Mutex},
    thread,
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    sync::{watch, Notify},
};
use windows::core::HRESULT;
#[derive(Default)]
struct State {
    done: bool,
    latest: Option<RawFrame>,
    credit: Option<Option<i64>>,
    read: bool,
    read_sent: bool,
    frame: Option<EncodedFrame>,
    bitrate: Option<u32>,
    keyframe: bool,
    restart: Option<HRESULT>,
    independent: bool,
    last_qpc: Option<i64>,
    /// The current child's identity and record as of its last reply.
    child: u64,
    limitation: Option<super::adaptation::LimitationObservation>,
    implementation: Option<EncoderImplementation>,
}
impl State {
    fn terminal_work(&self, stopped: bool) -> Option<Work> {
        if stopped {
            Some(Work::Stop)
        } else {
            // The reader drains the old pipe until join. Only begin_child clears this marker.
            self.restart.map(Work::Restart)
        }
    }
    fn begin_child(&mut self) {
        self.credit = None;
        self.read_sent = false;
        self.frame = None;
        self.independent = false;
        self.child = super::adaptation::next_encoder_id();
        self.limitation = None;
        self.implementation = None;
        self.keyframe = true;
        self.restart = None;
    }
}
#[derive(Debug, PartialEq)]
enum Failure {
    Source(String),
    MissingExecutable,
    Other(String),
}

impl Failure {
    fn error(&self) -> anyhow::Error {
        match self {
            Self::MissingExecutable => super::WorkerExecutableMissing.into(),
            Self::Source(message) => anyhow::Error::msg(SourceFailure(message.clone())),
            Self::Other(message) => anyhow!(message.clone()),
        }
    }
}

type Terminal = Option<Result<(), Failure>>;

pub(super) struct Shared {
    state: Mutex<State>,
    changed: Notify,
    available: Notify,
    stop: watch::Sender<Terminal>,
    capture_metrics: Option<Arc<crate::diagnostics::CaptureFrames>>,
}
impl Shared {
    pub fn device_lost(&self, reason: HRESULT) {
        let mut s = self.state.lock().unwrap();
        s.restart = Some(reason);
        s.latest = None;
        s.frame = None;
        drop(s);
        self.changed.notify_one();
    }
    pub fn input(&self, frame: RawFrame) -> bool {
        let mut s = self.state.lock().unwrap();
        if self.stopped() {
            return false;
        }
        s.latest = Some(frame);
        drop(s);
        self.changed.notify_one();
        true
    }
    pub fn stop(&self, error: Option<&str>) {
        self.terminate(error.map(|message| Failure::Source(message.to_owned())));
    }
    fn terminate(&self, error: Option<Failure>) {
        let mut s = self.state.lock().unwrap();
        self.stop.send_if_modified(|terminal| {
            if terminal.is_none() || (matches!(terminal, Some(Ok(()))) && error.is_some()) {
                *terminal = Some(error.map_or(Ok(()), Err));
                true
            } else {
                false
            }
        });
        s.latest = None;
        s.frame = None;
        drop(s);
        self.changed.notify_one();
        self.available.notify_waiters();
    }
    fn finish(&self, result: &Result<()>) {
        if let Some(error) = result.as_ref().err().filter(|error| !error.is::<SourceFailure>()) {
            log::warn!(target: "piik.encoder", "Encoding process ended: {error:#}");
        }
        self.terminate(result.as_ref().err().map(|error| {
            if error.is::<super::WorkerExecutableMissing>() {
                Failure::MissingExecutable
            } else {
                Failure::Other(format!("{error:#}"))
            }
        }));
        self.state.lock().unwrap().done = true;
        self.available.notify_waiters();
    }
    pub(super) fn stopped(&self) -> bool {
        self.stop.borrow().is_some()
    }
    // The old pipe can still deliver observations while the child is retiring.
    fn current_child(&self) -> Option<std::sync::MutexGuard<'_, State>> {
        let state = self.state.lock().ok()?;
        state.terminal_work(self.stopped()).is_none().then_some(state)
    }
    fn output(
        &self,
        qpc: i64,
        frame: EncodedFrame,
        implementation: &mut Option<EncoderImplementation>,
    ) {
        let mut s = self.state.lock().unwrap();
        if s.terminal_work(self.stopped()).is_some() {
            return;
        }
        // A new child shares the logical feed's clock and consumers, so its
        // first AU must be independently decodable and newer than the old child.
        if !s.independent && (!frame.keyframe || s.last_qpc.is_some_and(|last| qpc <= last)) {
            s.read_sent = false;
            s.keyframe = true;
            drop(s);
            self.changed.notify_one();
            return;
        }
        s.independent = true;
        s.last_qpc = Some(qpc);
        if let Some(implementation) = implementation.take() {
            s.implementation = Some(implementation);
        }
        s.frame = Some(frame);
        drop(s);
        self.available.notify_one();
    }
}
#[derive(Clone)]
pub struct EncodingControl(Arc<Shared>);
impl EncodingControl {
    pub(crate) fn implementation_reader(
        &self,
    ) -> impl Fn() -> Option<EncoderImplementation> + Send + Sync {
        let worker = Arc::downgrade(&self.0);
        move || worker.upgrade()?.current_child()?.implementation.clone()
    }

    /// Reads what has held this encoding's picture down and which child counted it, while the
    /// encoding lives.
    pub(crate) fn limitation_reader(&self) -> impl Fn() -> Option<super::adaptation::LimitationReading> + Send + Sync {
        let worker = Arc::downgrade(&self.0);
        move || {
            let worker = worker.upgrade()?;
            let state = worker.current_child()?;
            Some(super::adaptation::LimitationReading { encoder: state.child, observation: state.limitation? })
        }
    }
    pub fn is_stopped(&self) -> bool {
        self.0.stopped()
    }
    pub async fn stopped(&self) {
        let mut terminal = self.0.stop.subscribe();
        let _ = terminal.wait_for(|value| value.is_some()).await;
    }
    pub fn stop(&self) {
        self.0.stop(None)
    }
    pub fn force_keyframe(&self) -> Result<()> {
        let mut s = self.0.state.lock().unwrap();
        ensure!(!self.0.stopped(), "encoding stopped");
        s.keyframe = true;
        drop(s);
        self.0.changed.notify_one();
        Ok(())
    }
    pub fn set_bitrate(&self, bitrate: u32) -> Result<()> {
        ensure!(bitrate > 0, "bitrate must be positive");
        let mut s = self.0.state.lock().unwrap();
        ensure!(!self.0.stopped(), "encoding stopped");
        s.bitrate = Some(bitrate);
        drop(s);
        self.0.changed.notify_one();
        Ok(())
    }
}
pub struct Encoding {
    pub(super) shared: Arc<Shared>,
    thread: Option<thread::JoinHandle<Result<()>>>,
    error_reported: bool,
}
impl Encoding {
    pub(super) fn start(
        settings: Settings,
        codec: VideoCodec,
        execution: EncodingExecution,
        clock: CaptureClock,
        timing: FrameTiming,
        latest: Option<RawFrame>,
        capture_metrics: Option<Arc<crate::diagnostics::CaptureFrames>>,
    ) -> Result<Self> {
        super::output::windows_encoder(codec, execution)?;
        let (stop, stopped) = watch::channel(None);
        let shared = Arc::new(Shared {
            state: Mutex::new(State {
                latest,
                ..State::default()
            }),
            changed: Notify::new(),
            available: Notify::new(),
            stop,
            capture_metrics,
        });
        let worker = shared.clone();
        let thread = thread::Builder::new()
            .name("piik-encoding-process".into())
            .spawn(move || {
                let result = catch_unwind(AssertUnwindSafe(|| {
                    let rt = tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()?;
                    rt.block_on(supervise(
                        worker.clone(),
                        stopped,
                        clock,
                        timing,
                        settings,
                        codec,
                        execution,
                    ))
                }))
                .unwrap_or_else(|_| Err(anyhow!("encoding supervisor panicked")));
                worker.finish(&result);
                result
            })?;
        Ok(Self {
            shared,
            thread: Some(thread),
            error_reported: false,
        })
    }
    pub fn control(&self) -> EncodingControl {
        EncodingControl(self.shared.clone())
    }
    pub async fn recv(&mut self) -> Option<Result<EncodedFrame>> {
        loop {
            let notify = self.shared.available.notified();
            tokio::pin!(notify);
            notify.as_mut().enable();
            {
                let mut s = self.shared.state.lock().unwrap();
                if let Some(frame) = s.frame.take() {
                    s.read = false;
                    s.read_sent = false;
                    return Some(Ok(frame));
                }
                if s.done {
                    if self.error_reported {
                        return None;
                    }
                    self.error_reported = true;
                    return match &*self.shared.stop.borrow() {
                        Some(Err(e)) => Some(Err(e.error())),
                        _ => None,
                    };
                }
                if !self.shared.stopped() && !s.read {
                    s.read = true;
                    self.shared.changed.notify_one();
                }
            }
            notify.await;
        }
    }
    pub fn stop(mut self) -> Result<()> {
        self.shared.stop(None);
        self.thread
            .take()
            .unwrap()
            .join()
            .map_err(|_| anyhow!("encoding supervisor panicked"))?
    }
}
impl Drop for Encoding {
    fn drop(&mut self) {
        self.shared.stop(None);
        if let Some(thread) = self.thread.take() {
            match thread.join() {
                Ok(Ok(())) => {}
                Ok(Err(e)) if e.is::<SourceFailure>() => {}
                Ok(Err(e)) => log::warn!("Native encoding cleanup failed: {e:#}"),
                Err(_) => log::warn!("Native encoding supervisor panicked"),
            }
        }
    }
}
enum Work {
    Stop,
    Restart(HRESULT),
    Command(Command),
    Frame(RawFrame, bool),
    Wait,
}
fn can_retry_in_software(
    codec: VideoCodec,
    execution: EncodingExecution,
    error: &anyhow::Error,
) -> bool {
    matches!(
        execution,
        EncodingExecution::Auto | EncodingExecution::Hardware
    ) && matches!(codec, VideoCodec::H264 | VideoCodec::Av1)
        && error.is::<super::mf_common::HardwareEncoderFailed>()
        && gpu::device_lost(error).is_none()
}

async fn supervise(
    shared: Arc<Shared>,
    stopped: watch::Receiver<Terminal>,
    clock: CaptureClock,
    timing: FrameTiming,
    settings: Settings,
    codec: VideoCodec,
    execution: EncodingExecution,
) -> Result<()> {
    let mut recovering = None;
    let mut resolved_execution = execution;
    loop {
        if shared.stopped() {
            return Ok(());
        }
        shared.state.lock().unwrap().begin_child();
        let result = child(
            shared.clone(),
            stopped.clone(),
            clock,
            timing,
            settings,
            codec,
            resolved_execution,
        )
        .await;
        if shared.stopped() {
            return result;
        }
        if shared.state.lock().unwrap().independent {
            recovering = None;
        }
        match result {
            Err(error) if recovering.is_none() && gpu::device_lost(&error).is_some() => {
                recovering = Some(error);
                // A removed source device cannot provide another valid texture.
                // A child-only loss can reuse the healthy source's latest frame.
                let mut s = shared.state.lock().unwrap();
                if s.latest.as_ref().is_some_and(|raw| unsafe {
                    raw.texture
                        .GetDevice()
                        .and_then(|device| device.GetDeviceRemovedReason())
                        .is_err()
                }) {
                    s.latest = None;
                }
            }
            Err(error) if can_retry_in_software(codec, resolved_execution, &error) => {
                // child() has joined the failed implementation. Keep this one
                // encoder's clock/settings and require its next independent AU.
                resolved_execution = EncodingExecution::Software;
                recovering = Some(error);
            }
            Err(error) => {
                return Err(match recovering {
                    Some(previous) => {
                        error.context(format!("encoding replacement after {previous:#}"))
                    }
                    None => error,
                })
            }
            Ok(()) => return Ok(()),
        }
        loop {
            let changed = shared.changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            if shared.stopped() {
                return Ok(());
            }
            if shared.state.lock().unwrap().latest.is_some() {
                break;
            }
            changed.await;
        }
    }
}

async fn child(
    shared: Arc<Shared>,
    mut stopped: watch::Receiver<Terminal>,
    clock: CaptureClock,
    timing: FrameTiming,
    mut settings: Settings,
    codec: VideoCodec,
    execution: EncodingExecution,
) -> Result<()> {
    let (_job, mut child, mut output) = worker::spawn(worker::ARG).await?;
    let process = child.raw_handle().context("missing encoding process handle")? as usize;
    let mut input = child.stdin.take().unwrap();
    let writer_shared = shared.clone();
    let mut writer = tokio::spawn(async move {
        let mut gpu_sender = gpu::Sender::new(process);
        let result = async {
            settings.bitrate = writer_shared
                .state
                .lock()
                .unwrap()
                .bitrate
                .unwrap_or(settings.bitrate);
            worker::write_json(
                &mut input,
                &Command::Start {
                    settings,
                    timing,
                    codec,
                    execution,
                },
            )
            .await?;
            loop {
                let changed = writer_shared.changed.notified();
                tokio::pin!(changed);
                changed.as_mut().enable();
                let work = {
                    let mut s = writer_shared.state.lock().unwrap();
                    if let Some(terminal) = s.terminal_work(writer_shared.stopped()) {
                        terminal
                    } else if let Some(bitrate) = s.bitrate.filter(|b| *b != settings.bitrate) {
                        settings.bitrate = bitrate;
                        Work::Command(Command::Bitrate { bitrate })
                    } else if s.read && !s.read_sent {
                        s.read_sent = true;
                        Work::Command(Command::Read)
                    } else if let Some(after) = s.credit {
                        if let Some(raw) = s
                            .latest
                            .as_ref()
                            .filter(|raw| after.is_none_or(|after| raw.qpc > after))
                            .cloned()
                        {
                            s.credit = None;
                            Work::Frame(raw, std::mem::take(&mut s.keyframe))
                        } else if s.keyframe && after.is_some() {
                            // The child asks after the frame it has. Only the parent
                            // can tell whether capture has a newer frame to refresh.
                            s.keyframe = false;
                            s.credit = None;
                            Work::Command(Command::RefreshLatest)
                        } else {
                            Work::Wait
                        }
                    } else {
                        Work::Wait
                    }
                };
                match work {
                    Work::Stop => {
                        worker::write_json(&mut input, &Command::Stop).await?;
                        input.shutdown().await?;
                        break;
                    }
                    Work::Restart(reason) => {
                        return Err(windows::core::Error::from_hresult(reason).into())
                    }
                    Work::Command(command) => worker::write_json(&mut input, &command).await?,
                    Work::Frame(raw, keyframe) => {
                        let device = unsafe { raw.texture.GetDevice()? };
                        let (registration, frame) = gpu_sender
                            .send(raw)
                            .map_err(|error| gpu::failure(error, &device))?;
                        if let Some(surface) = registration {
                            worker::write_json(&mut input, &Command::RegisterSurface { surface })
                                .await?;
                        }
                        worker::write_json(&mut input, &Command::Frame { frame, keyframe }).await?;
                    }
                    Work::Wait => {
                        changed.await;
                        continue;
                    }
                }
                input.flush().await?;
            }
            Ok::<_, anyhow::Error>(())
        }
        .await;
        result.context("encoding write")
    });
    let reader_shared = shared.clone();
    let mut reader = tokio::spawn(async move {
        let result = async {
            let mut pending_implementation = None;
            loop {
                match worker::read_json(&mut output).await? {
                    Reply::NeedFrame { after, limitation } => {
                        let mut s = reader_shared.state.lock().unwrap();
                        s.credit = Some(after);
                        s.limitation = Some(limitation);
                        drop(s);
                        reader_shared.changed.notify_one();
                    }
                    Reply::Au {
                        qpc,
                        keyframe,
                        non_reference,
                        length,
                        implementation,
                    } => {
                        ensure!(length <= crate::media::MAX_AU, "encoding IPC AU too large");
                        let mut bytes = vec![0; length];
                        output.read_exact(&mut bytes).await?;
                        if let Some(metrics) = &reader_shared.capture_metrics {
                            metrics.received();
                        }
                        if codec == VideoCodec::H264
                            && keyframe
                            && !reader_shared.state.lock().unwrap().independent
                        {
                            crate::media::H264Sps::initial_codec(&bytes)?;
                        }
                        if implementation.is_some() {
                            pending_implementation = implementation;
                        }
                        reader_shared.output(
                            qpc,
                            EncodedFrame {
                                vp8: (codec == VideoCodec::Vp8).then_some(
                                    crate::media::vp8::Vp8FrameMetadata {
                                        non_reference,
                                        ..Default::default()
                                    },
                                ),
                                bytes,
                                presentation_time: clock.instant(qpc),
                                keyframe,
                            },
                            &mut pending_implementation,
                        );
                    }
                    Reply::EncodingEnded {
                        error,
                        device_removed,
                        encoder_failed,
                    } => {
                        return error.map_or(Ok(()), |error| {
                            Err(match device_removed {
                                Some(code) => anyhow::Error::from(
                                    windows::core::Error::from_hresult(HRESULT(code)),
                                )
                                .context(error),
                                None if encoder_failed => {
                                    anyhow!(error).context(super::mf_common::HardwareEncoderFailed)
                                }
                                None => anyhow!(error),
                            })
                        });
                    }
                }
            }
        }
        .await;
        result.context("encoding read")
    });
    let (mut write, read, status) = tokio::select! {
        write = &mut writer => (Some(write), None, None),
        read = &mut reader => (None, Some(read), None),
        status = child.wait() => (None, None, Some(status)),
        _ = stopped.changed() => (None, None, None),
    };
    // Dropping the only stdin writer asks the child to stop. Keep draining its
    // terminal reply while the existing bounded process shutdown joins it.
    if write.is_none() {
        writer.abort();
        write = match writer.await {
            Err(error) if error.is_cancelled() => None,
            completed => Some(completed),
        };
    }
    let status = match status {
        Some(status) => status,
        None => match tokio::time::timeout(Duration::from_secs(1), child.wait()).await {
            Ok(status) => status,
            Err(_) => {
                child.start_kill()?;
                child.wait().await
            }
        },
    }?;
    crate::diagnostics::encoder_exit(status);
    let read = match read {
        Some(read) => read,
        None => reader.await,
    }
    .context("encoding reader panicked")?;
    let write = write.map_or(Ok(()), |write| write.context("encoding writer panicked")?);
    let result = child_result(write, read);
    result.with_context(|| format!("encoding process exited {status}"))?;
    ensure!(status.success(), "encoding process exited {status}");
    if let Some(Err(error)) = &*shared.stop.borrow() {
        return Err(error.error());
    }
    Ok(())
}

fn child_result(write: Result<()>, read: Result<()>) -> Result<()> {
    match (write, read) {
        (Err(write), _) if gpu::device_lost(&write).is_some() => Err(write),
        (Err(write), Err(read))
            if gpu::device_lost(&read).is_none()
                && !read.is::<super::mf_common::HardwareEncoderFailed>() =>
        {
            Err(write)
        }
        (write, read) => read.and(write),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::task::Poll;
    fn proxy() -> Encoding {
        let (stop, _) = watch::channel(None);
        Encoding {
            shared: Arc::new(Shared {
                state: Mutex::new(State::default()),
                changed: Notify::new(),
                available: Notify::new(),
                stop,
                capture_metrics: None,
            }),
            thread: None,
            error_reported: false,
        }
    }
    impl EncodingControl {
        pub(crate) fn fail_test_worker(&self) {
            self.0.finish(&Err(anyhow!("test worker ended after startup")));
        }

        pub(crate) fn take_test_keyframe_request(&self) -> bool {
            std::mem::take(&mut self.0.state.lock().unwrap().keyframe)
        }
        pub(crate) fn test_output(&self, qpc: i64, frame: EncodedFrame) {
            self.0.output(qpc, frame, &mut None);
        }
    }
    impl Encoding {
        pub(crate) fn with_test_exit_gate(release: std::sync::mpsc::Receiver<()>) -> Self {
            let mut encoding = proxy();
            encoding.thread = Some(thread::spawn(move || {
                release.recv_timeout(Duration::from_secs(5))?;
                Ok(())
            }));
            encoding
        }

        pub(crate) fn with_test_frame(frame: EncodedFrame) -> Self {
            let mut encoding = proxy();
            encoding.shared.state.lock().unwrap().frame = Some(frame);
            encoding.thread = Some(thread::spawn(|| Ok(())));
            encoding
        }

        pub(crate) fn with_test_startup_failure() -> Self {
            let mut encoding = proxy();
            let shared = encoding.shared.clone();
            encoding.thread = Some(thread::spawn(move || {
                let result = Err(anyhow!("test encoder initialization failed"));
                shared.finish(&result);
                result
            }));
            encoding
        }
    }
    #[test]
    fn windows_worker_preserves_execution_and_limits_software_retry() -> Result<()> {
        use super::super::{
            mf_common::HardwareEncoderFailed, output::windows_encoder, ActualEncoderExecution,
        };
        use EncodingExecution::{Auto, Hardware, HardwareOnly, Software};

        let failure = super::super::mf_common::encode_failure(windows::Win32::Foundation::E_FAIL.into());
        let lost = anyhow::Error::from(windows::core::Error::from_hresult(
            windows::Win32::Graphics::Dxgi::DXGI_ERROR_DEVICE_REMOVED,
        ))
        .context(HardwareEncoderFailed);
        assert!(!can_retry_in_software(VideoCodec::H264, Auto, &lost));
        for execution in [Auto, Hardware, HardwareOnly, Software] {
            let start = Command::Start {
                settings: Settings {
                    width: 640,
                    height: 360,
                    fps: 30,
                    bitrate: 500_000,
                    degradation_preference: crate::capture::DegradationPreference::Balanced,
                },
                timing: FrameTiming::Capture,
                codec: VideoCodec::H264,
                execution,
            };
            let wire = serde_json::to_value(&start)?;
            if execution == HardwareOnly {
                assert_eq!(wire["execution"], "hardwareOnly");
            }
            let Command::Start {
                execution: received,
                ..
            } = serde_json::from_value(wire)?
            else {
                panic!("expected worker start")
            };
            assert_eq!(received, execution);
            let expected = if execution == Software {
                ActualEncoderExecution::Software
            } else {
                ActualEncoderExecution::Hardware
            };
            for codec in [VideoCodec::H264, VideoCodec::Av1] {
                assert_eq!(windows_encoder(codec, received)?, expected);
                assert_eq!(
                    can_retry_in_software(codec, received, &failure),
                    matches!(execution, Auto | Hardware)
                );
            }
            let hevc = VideoCodec::Hevc {
                main_tier_ceiling: 30,
            };
            assert!(!can_retry_in_software(hevc, received, &failure));
            if execution == HardwareOnly {
                assert_eq!(
                    windows_encoder(hevc, received)?,
                    ActualEncoderExecution::Hardware
                );
                assert_eq!(
                    windows_encoder(VideoCodec::Vp8, received)
                        .unwrap_err()
                        .to_string(),
                    "unsupported_encoding_execution"
                );
            } else {
                assert_eq!(
                    windows_encoder(VideoCodec::Vp8, received)?,
                    ActualEncoderExecution::Software
                );
            }
        }
        Ok(())
    }

    #[test]
    fn child_completion_keeps_device_loss_before_codec_failure_before_broken_pipe() {
        use super::super::mf_common::HardwareEncoderFailed;
        use windows::Win32::Graphics::Dxgi::DXGI_ERROR_DEVICE_REMOVED;
        let device = || {
            anyhow::Error::from(windows::core::Error::from_hresult(
                DXGI_ERROR_DEVICE_REMOVED,
            ))
        };
        let encode = || anyhow::Error::from(HardwareEncoderFailed);
        let pipe = || anyhow::Error::from(std::io::Error::from(std::io::ErrorKind::BrokenPipe));
        for (write, read) in [(device(), encode()), (pipe(), device())] {
            assert_eq!(
                gpu::device_lost(&child_result(Err(write), Err(read)).unwrap_err()),
                Some(DXGI_ERROR_DEVICE_REMOVED)
            );
        }
        assert!(child_result(Err(pipe()), Err(encode()))
            .unwrap_err()
            .is::<HardwareEncoderFailed>());
        assert!(child_result(Err(pipe()), Err(anyhow!("reader ended")))
            .unwrap_err()
            .is::<std::io::Error>());
    }

    #[tokio::test]
    async fn cancelled_recv_retains_the_same_reply_and_one_read() {
        let mut encoding = proxy();
        let shared = encoding.shared.clone();
        let mut pending = Box::pin(encoding.recv());
        assert!(matches!(futures_util::poll!(&mut pending), Poll::Pending));
        drop(pending);
        {
            let mut state = shared.state.lock().unwrap();
            assert!(state.read);
            assert!(!state.read_sent);
            state.read_sent = true;
        }
        let mut pending = Box::pin(encoding.recv());
        assert!(matches!(futures_util::poll!(&mut pending), Poll::Pending));
        assert!(shared.state.lock().unwrap().read_sent);
        let pts = std::time::Instant::now();
        shared.state.lock().unwrap().frame = Some(EncodedFrame {
            vp8: None,
            bytes: vec![1, 2, 3],
            presentation_time: pts,
            keyframe: true,
        });
        shared.available.notify_one();
        let frame = pending.await.unwrap().unwrap();
        assert_eq!(frame.bytes, [1, 2, 3]);
        assert_eq!(frame.presentation_time, pts);
        assert!(!shared.state.lock().unwrap().read);
    }
    #[test]
    fn clock_roundtrip_retains_raw_qpc_to_100ns() {
        let clock = CaptureClock::new().unwrap();
        for delta in [-10_000_001, -1, 0, 1, 10_000_001] {
            let qpc = clock.qpc + delta;
            assert_eq!(clock.presentation_qpc(clock.instant(qpc)), qpc);
        }
    }
    #[test]
    fn a_child_that_replaces_another_is_read_as_another_encoder() {
        let encoding = proxy();
        let read = encoding.control().limitation_reader();
        use super::super::adaptation::{LimitationDurations, LimitationObservation};
        let record = LimitationObservation {
            durations: LimitationDurations { none: 0, bandwidth: 900, cpu: 0 },
            processing_since: Some(100),
        };
        let state = || encoding.shared.state.lock().unwrap();
        state().begin_child();
        state().limitation = Some(record);
        let first = read().unwrap();
        encoding.shared.device_lost(windows::Win32::Graphics::Dxgi::DXGI_ERROR_DEVICE_REMOVED);
        assert_eq!(read(), None);
        // A final NeedFrame can still be drained from the retiring child.
        state().limitation = Some(record);
        assert_eq!(read(), None);
        // The next child has no record until its first reply. One that has caught up is still its own.
        state().begin_child();
        assert_eq!(read(), None);
        state().limitation = Some(record);
        let next = read().unwrap();
        assert_eq!((first.observation, next.observation), (record, record));
        assert_ne!(first.encoder, next.encoder);
    }
    #[test]
    fn first_children_of_replacement_encodings_have_distinct_record_identities() {
        let first = proxy();
        let replacement = proxy();
        let begin = |encoding: &Encoding| {
            let mut state = encoding.shared.state.lock().unwrap();
            state.begin_child();
            state.child
        };
        assert_ne!(begin(&first), begin(&replacement));
    }
    #[tokio::test]
    async fn child_replacement_retains_demand_clock_and_requires_a_fresh_independent_au() {
        use super::super::ActualEncoderExecution;
        let mut encoding = proxy();
        let clock = CaptureClock::new().unwrap();
        encoding.control().set_bitrate(600_000).unwrap();
        let read = encoding.control().implementation_reader();
        let hardware = EncoderImplementation {
            provider: Some("Test hardware MFT".into()),
            execution: ActualEncoderExecution::Hardware,
        };
        let software = EncoderImplementation {
            provider: Some("Test software MFT".into()),
            execution: ActualEncoderExecution::Software,
        };
        let deliver = |qpc, keyframe, implementation: &mut Option<EncoderImplementation>| {
            encoding.shared.state.lock().unwrap().read_sent = true;
            encoding.shared.output(
                qpc,
                EncodedFrame {
                    vp8: None,
                    bytes: vec![u8::from(keyframe)],
                    presentation_time: clock.instant(qpc),
                    keyframe,
                },
                implementation,
            );
        };
        encoding.shared.state.lock().unwrap().read = true;
        assert_eq!(read(), None);
        deliver(clock.qpc, true, &mut Some(hardware.clone()));
        assert_eq!(read(), Some(hardware));
        let first = encoding.shared.state.lock().unwrap().frame.take().unwrap();
        assert_eq!(first.presentation_time, clock.instant(clock.qpc));

        let removed = windows::Win32::Graphics::Dxgi::DXGI_ERROR_DEVICE_REMOVED;
        encoding.shared.device_lost(removed);
        assert!(matches!(
            encoding.shared.state.lock().unwrap().terminal_work(false),
            Some(Work::Restart(reason)) if reason == removed
        ));
        // A final AU may already be buffered when the writer exits.
        deliver(clock.qpc + 2, false, &mut None);
        {
            let state = encoding.shared.state.lock().unwrap();
            assert!(state.frame.is_none());
            assert_eq!(state.last_qpc, Some(clock.qpc));
        }
        encoding.shared.state.lock().unwrap().begin_child();
        let mut implementation = Some(software.clone());
        for (qpc, keyframe) in [(clock.qpc, true), (clock.qpc + 1, false)] {
            deliver(qpc, keyframe, &mut implementation);
            assert_eq!(read(), None);
            let state = encoding.shared.state.lock().unwrap();
            assert!(state.frame.is_none());
            assert!(state.read && !state.read_sent && state.keyframe);
        }
        deliver(clock.qpc + 2, true, &mut implementation);
        assert_eq!(read(), Some(software));
        let frame = encoding.recv().await.unwrap().unwrap();
        assert!(frame.keyframe);
        assert_eq!(frame.presentation_time, clock.instant(clock.qpc + 2));
        let state = encoding.shared.state.lock().unwrap();
        assert_eq!(state.bitrate, Some(600_000));
        assert_eq!(state.last_qpc, Some(clock.qpc + 2));
        assert!(!state.read);
    }
    #[test]
    fn source_error_refines_requested_stop() {
        let encoding = proxy();
        encoding.shared.stop(None);
        encoding.shared.stop(Some("source failed"));
        encoding.shared.stop(Some("generic later failure"));
        encoding.shared.stop(None);
        assert_eq!(
            *encoding.shared.stop.borrow(),
            Some(Err(Failure::Source("source failed".into())))
        );
    }
    #[tokio::test]
    async fn source_and_worker_failures_with_the_same_message_stay_distinct() {
        let mut source = proxy();
        source.shared.stop(Some("same detail"));
        let forwarded = source.shared.stop.borrow().as_ref().unwrap().as_ref().unwrap_err().error();
        assert!(forwarded.is::<SourceFailure>());
        source.shared.finish(&Err(forwarded));
        let reported = source.recv().await.unwrap().unwrap_err();
        assert!(reported.is::<SourceFailure>());
        assert_eq!(reported.to_string(), "same detail");

        let mut worker = proxy();
        worker.shared.finish(&Err(anyhow!("same detail")));
        worker.shared.stop(Some("same detail"));
        let error = worker.recv().await.unwrap().unwrap_err();
        assert!(!error.is::<SourceFailure>());
        assert_eq!(error.to_string(), "same detail");
    }
    #[tokio::test]
    async fn missing_executable_survives_recv_without_classifying_error_text() {
        use super::super::WorkerExecutableMissing;
        let mut encoding = proxy();
        encoding.control().stop();
        let failure = anyhow::Error::new(WorkerExecutableMissing).context("attempted worker replacement");
        encoding.shared.finish(&Err(failure));
        assert!(encoding.recv().await.unwrap().unwrap_err().is::<WorkerExecutableMissing>());
        assert!(encoding.recv().await.is_none());

        let mut encoding = proxy();
        encoding.shared.finish(&Err(anyhow!("capture_worker_executable_missing")));
        assert!(!encoding.recv().await.unwrap().unwrap_err().is::<WorkerExecutableMissing>());
    }
    #[tokio::test]
    async fn terminal_wait_preserves_unread_failure_without_frame_credit() {
        let mut encoding = proxy();
        let control = encoding.control();
        let mut stopped = Box::pin(control.stopped());
        assert!(matches!(futures_util::poll!(&mut stopped), Poll::Pending));
        encoding.shared.finish(&Err(anyhow!("worker failed")));
        stopped.await;
        assert!(!encoding.shared.state.lock().unwrap().read);
        assert_eq!(
            encoding.recv().await.unwrap().unwrap_err().to_string(),
            "worker failed"
        );
    }
    #[tokio::test]
    async fn active_encoding_terminal_cause_survives_supply_retirement() {
        use crate::media::{clock::SourceTime, encodings::Encodings, video::Video};
        use rtc_shared::time::SystemInstant;
        use std::sync::atomic::{AtomicBool, Ordering};

        #[derive(Debug)]
        struct Failure(Arc<AtomicBool>);
        impl std::fmt::Display for Failure {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("active codec failure")
            }
        }
        impl std::error::Error for Failure {}
        impl Drop for Failure {
            fn drop(&mut self) {
                self.0.store(true, Ordering::SeqCst);
            }
        }

        let now = std::time::Instant::now();
        let time = SourceTime::local(now, SystemInstant::now(now));
        let changed = Arc::new(Notify::new());
        let high = Video::new(time.clone(), changed.clone());
        let low = Video::new(time.clone(), changed.clone());
        let mut encodings = Encodings::new(time.clone(), changed.clone());
        let mut high_encoder = proxy();
        high_encoder.thread = Some(thread::spawn(|| Ok(())));
        let high_control = high_encoder.control();
        let mut low_encoder = proxy();
        low_encoder.thread = Some(thread::spawn(|| Ok(())));
        let low_control = low_encoder.control();
        encodings.baseline(VideoCodec::Vp8, high_encoder, high.clone(), high.requests());
        encodings.supplied(VideoCodec::Vp8, low_encoder, low.clone());

        let retired = Video::new(time, changed);
        let dropped = Arc::new(AtomicBool::new(false));
        drop(encodings.retired_or_failed(&retired, Err(Failure(dropped.clone()).into())));
        assert!(dropped.load(Ordering::SeqCst));

        let dropped = Arc::new(AtomicBool::new(false));
        let completion = encodings.retired_or_failed(&low, Err(Failure(dropped.clone()).into()));
        assert!(
            !dropped.load(Ordering::SeqCst),
            "the current encoder's cause must remain owned by its completion"
        );
        assert!(
            !high_control.is_stopped(),
            "a failed layer cannot stop its sibling"
        );
        drop(completion);
        assert!(dropped.load(Ordering::SeqCst));
        high_control.stop();
        low_control.stop();
        encodings.stop().await;
    }

    #[tokio::test]
    async fn encoding_stop_retains_failure_after_one_recv_error() {
        let mut encoding = proxy();
        encoding.control().stop();
        encoding.shared.finish(&Err(anyhow!("worker failed")));
        assert_eq!(
            encoding.recv().await.unwrap().unwrap_err().to_string(),
            "worker failed"
        );
        assert!(encoding.recv().await.is_none());
        encoding.thread = Some(thread::spawn(|| Err(anyhow!("worker failed"))));
        assert_eq!(encoding.stop().unwrap_err().to_string(), "worker failed");
    }
}
