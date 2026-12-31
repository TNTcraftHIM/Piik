//! One encoding: its worker thread, its control and its two complete access units.
//! A platform gives the thread its name and the loop that encodes.
#[cfg(any(target_os = "android", target_os = "macos"))]
use super::EncoderImplementation;
use crate::EncodedFrame;
use anyhow::{anyhow, ensure, Result};
use std::{
    collections::VecDeque,
    future::Future,
    panic::{catch_unwind, AssertUnwindSafe},
    sync::{Arc, Mutex},
    thread,
};
use tokio::sync::Notify;

/// Complete access units an encoding holds for its reader. A full output takes no frame.
const OUTPUT_FRAMES: usize = 2;

#[derive(Default)]
struct State {
    stop: bool,
    done: bool,
    limitation: Option<crate::capture::adaptation::LimitationObservation>,
    #[cfg(any(target_os = "android", target_os = "macos"))]
    implementation: Option<EncoderImplementation>,
    error: Option<anyhow::Error>,
    force: bool,
    bitrate: Option<u32>,
    output: VecDeque<EncodedFrame>,
}
pub(super) struct Shared {
    encoder: u64,
    name: &'static str,
    state: Mutex<State>,
    changed: Notify,
    available: Notify,
}
/// What an encoding's worker does next.
pub(super) enum Work<Frame> {
    Bitrate(u32),
    /// A source frame, and whether it is encoded as a keyframe.
    Frame(Frame, bool),
}
impl Shared {
    pub(super) fn publish_limitation(&self, policy: &crate::capture::adaptation::QualityPolicy) {
        self.state.lock().unwrap().limitation = Some(policy.limitation());
    }
    #[cfg(any(target_os = "android", target_os = "macos"))]
    pub(super) fn publish_implementation(&self, implementation: EncoderImplementation) {
        self.state.lock().unwrap().implementation = Some(implementation);
    }
    #[cfg(any(target_os = "android", target_os = "macos"))]
    pub(super) fn retire_implementation(&self) {
        self.state.lock().unwrap().implementation = None;
    }
    fn new(name: &'static str) -> Self {
        Self {
            encoder: super::adaptation::next_encoder_id(),
            name,
            // An encoding begins with a keyframe.
            state: Mutex::new(State {
                force: true,
                ..State::default()
            }),
            changed: Notify::new(),
            available: Notify::new(),
        }
    }
    fn stop(&self) {
        let mut state = self.state.lock().unwrap();
        state.stop = true;
        state.output.clear();
        drop(state);
        self.changed.notify_waiters();
        self.available.notify_waiters();
    }
    fn finish(&self, result: Result<()>) -> Result<()> {
        // The reader handles the typed cause. Joining the worker still reports
        // its failure even if the reader has already taken it.
        let joined = result.as_ref().map(|_| ()).map_err(|error| {
            log::warn!(target: "piik.encoder", "{} ended: {error:#}", self.name);
            anyhow!("{error:#}")
        });
        let mut state = self.state.lock().unwrap();
        state.stop = true;
        state.done = true;
        state.error = result.err();
        state.output.clear();
        drop(state);
        self.changed.notify_waiters();
        self.available.notify_waiters();
        joined
    }
    pub(super) fn is_stopped(&self) -> bool {
        self.state.lock().unwrap().stop
    }
    /// Gives the reader one complete access unit. False once the encoding is stopped.
    pub(super) fn push(&self, frame: EncodedFrame) -> bool {
        let mut state = self.state.lock().unwrap();
        if state.stop {
            return false;
        }
        state.output.push_back(frame);
        drop(state);
        self.available.notify_waiters();
        true
    }
    /// The worker's next work, or `None` once the encoding is stopped or its source has ended.
    /// `frame(keyframe)` waits for the source's next frame, and `ended` for the source's end,
    /// each giving the source's own error.
    pub(super) async fn next<Frame, Next, Ended>(
        &self,
        frame: impl Fn(bool) -> Next,
        ended: impl Fn() -> Ended,
    ) -> Result<Option<Work<Frame>>>
    where
        Next: Future<Output = Result<Option<Frame>>>,
        Ended: Future<Output = Result<()>>,
    {
        loop {
            let changed = self.changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            let (force, has_room) = {
                let mut state = self.state.lock().unwrap();
                if state.stop {
                    return Ok(None);
                }
                if let Some(bitrate) = state.bitrate.take() {
                    return Ok(Some(Work::Bitrate(bitrate)));
                }
                (state.force, state.output.len() < OUTPUT_FRAMES)
            };
            if has_room {
                tokio::select! {
                    raw = frame(force) => {
                        let Some(raw) = raw? else { return Ok(None); };
                        let mut state = self.state.lock().unwrap();
                        if state.stop { return Ok(None); }
                        return Ok(Some(Work::Frame(raw, std::mem::take(&mut state.force))));
                    },
                    _ = &mut changed => {},
                }
            } else {
                tokio::select! {
                    result = ended() => {
                        result?;
                        return Ok(None);
                    },
                    _ = &mut changed => {},
                }
            }
        }
    }
}
#[derive(Clone)]
pub struct EncodingControl(Arc<Shared>);
impl EncodingControl {
    pub(crate) fn limitation_reader(&self) -> impl Fn() -> Option<crate::capture::adaptation::LimitationReading> + Send + Sync {
        let worker = Arc::downgrade(&self.0);
        move || {
            let worker = worker.upgrade()?;
            let state = worker.state.lock().ok()?;
            if state.stop { return None; }
            Some(crate::capture::adaptation::LimitationReading { encoder: worker.encoder, observation: state.limitation? })
        }
    }
    #[cfg(any(target_os = "android", target_os = "macos"))]
    pub(crate) fn implementation_reader(
        &self,
    ) -> impl Fn() -> Option<EncoderImplementation> + Send + Sync {
        let worker = Arc::downgrade(&self.0);
        move || {
            let worker = worker.upgrade()?;
            let state = worker.state.lock().ok()?;
            if state.stop {
                return None;
            }
            state.implementation.clone()
        }
    }
    pub fn stop(&self) {
        self.0.stop();
    }
    pub fn is_stopped(&self) -> bool {
        self.0.is_stopped()
    }
    pub async fn stopped(&self) {
        loop {
            let changed = self.0.changed.notified();
            if self.is_stopped() {
                return;
            }
            changed.await;
        }
    }
    pub fn force_keyframe(&self) -> Result<()> {
        let mut state = self.0.state.lock().unwrap();
        ensure!(!state.stop, "encoding stopped");
        state.force = true;
        drop(state);
        self.0.changed.notify_waiters();
        Ok(())
    }
    pub fn set_bitrate(&self, bitrate: u32) -> Result<()> {
        ensure!(bitrate > 0, "invalid bitrate");
        let mut state = self.0.state.lock().unwrap();
        ensure!(!state.stop, "encoding stopped");
        state.bitrate = Some(bitrate);
        drop(state);
        self.0.changed.notify_waiters();
        Ok(())
    }
}
pub struct Encoding {
    shared: Arc<Shared>,
    thread: Option<thread::JoinHandle<Result<()>>>,
}
impl Encoding {
    /// Starts the worker thread `name`. `run` encodes until [`Shared::next`] gives no work,
    /// and what it returns is the encoding's end.
    pub(super) fn spawn(
        name: &'static str,
        run: impl FnOnce(&Shared) -> Result<()> + Send + 'static,
    ) -> Result<Self> {
        let shared = Arc::new(Shared::new(name));
        let worker = shared.clone();
        let thread = thread::Builder::new().name(name.into()).spawn(move || {
            // A worker that unwinds ends its encoding as one that fails does.
            let result = catch_unwind(AssertUnwindSafe(|| run(&worker)))
                .unwrap_or_else(|_| Err(anyhow!("encoding worker panicked")));
            worker.finish(result)
        })?;
        Ok(Self {
            shared,
            thread: Some(thread),
        })
    }
    pub fn control(&self) -> EncodingControl {
        EncodingControl(self.shared.clone())
    }
    pub async fn recv(&mut self) -> Option<Result<EncodedFrame>> {
        loop {
            let ready = self.shared.available.notified();
            tokio::pin!(ready);
            ready.as_mut().enable();
            {
                let mut state = self.shared.state.lock().unwrap();
                if let Some(frame) = state.output.pop_front() {
                    self.shared.changed.notify_waiters();
                    return Some(Ok(frame));
                }
                if state.done {
                    return state.error.take().map(Err);
                }
            }
            ready.await;
        }
    }
    /// Call from a blocking owner, outside media/input locks.
    pub fn stop(mut self) -> Result<()> {
        self.shared.stop();
        self.thread
            .take()
            .unwrap()
            .join()
            .map_err(|_| anyhow!("encoding worker panicked"))?
    }
}
impl Drop for Encoding {
    fn drop(&mut self) {
        self.shared.stop();
        if let Some(thread) = self.thread.take() {
            if let Err(error) = thread
                .join()
                .map_err(|_| anyhow!("encoding worker panicked"))
                .and_then(|result| result)
            {
                log::warn!("{} cleanup: {error:#}", self.shared.name);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::poll;
    use std::{pin::pin, time::Instant};
    use tokio::sync::watch;

    /// A source that keeps its latest frame and its end, as each platform's does.
    enum Latest {
        Nothing,
        Frame(u8),
        Ended(Option<&'static str>),
    }
    struct Source(watch::Sender<Latest>);
    impl Source {
        fn new() -> Self {
            Self(watch::Sender::new(Latest::Nothing))
        }
        fn publish(&self, frame: u8) {
            self.0.send_replace(Latest::Frame(frame));
        }
        fn end(&self, error: Option<&'static str>) {
            self.0.send_replace(Latest::Ended(error));
        }
        async fn recv_after(&self, previous: Option<u8>) -> Result<Option<u8>> {
            let mut latest = self.0.subscribe();
            let latest = latest
                .wait_for(|latest| match latest {
                    Latest::Nothing => false,
                    Latest::Frame(frame) => Some(*frame) != previous,
                    Latest::Ended(_) => true,
                })
                .await?;
            match &*latest {
                Latest::Frame(frame) => Ok(Some(*frame)),
                Latest::Ended(Some(error)) => Err(anyhow!(*error)),
                Latest::Ended(None) | Latest::Nothing => Ok(None),
            }
        }
        async fn stopped(&self) -> Result<()> {
            let mut latest = self.0.subscribe();
            let latest = latest
                .wait_for(|latest| matches!(latest, Latest::Ended(_)))
                .await?;
            match &*latest {
                Latest::Ended(Some(error)) => Err(anyhow!(*error)),
                _ => Ok(()),
            }
        }
    }
    /// A platform's adapter: a keyframe takes the latest frame again, and an end behind a
    /// full output gives the source's own error.
    async fn next(
        shared: &Shared,
        source: &Source,
        previous: Option<u8>,
    ) -> Result<Option<Work<u8>>> {
        shared
            .next(
                |keyframe| source.recv_after(if keyframe { None } else { previous }),
                || source.stopped(),
            )
            .await
    }
    fn encoded(frame: u8, keyframe: bool) -> EncodedFrame {
        EncodedFrame {
            bytes: vec![frame],
            presentation_time: Instant::now(),
            keyframe,
            vp8: None,
        }
    }
    /// A platform's loop: one access unit for each frame.
    fn run(shared: &Shared, source: &Source, runtime: &tokio::runtime::Handle) -> Result<()> {
        let mut previous = None;
        while let Some(work) = runtime.block_on(next(shared, source, previous))? {
            if let Work::Frame(frame, keyframe) = work {
                previous = Some(frame);
                if !shared.push(encoded(frame, keyframe)) {
                    break;
                }
            }
        }
        Ok(())
    }
    fn reader(shared: &Arc<Shared>) -> Encoding {
        Encoding {
            shared: shared.clone(),
            thread: None,
        }
    }

    #[tokio::test]
    async fn an_encoding_begins_with_a_keyframe_and_takes_each_frame_once() {
        let (shared, source) = (Shared::new("test"), Source::new());
        source.publish(1);
        assert!(matches!(
            next(&shared, &source, None).await.unwrap(),
            Some(Work::Frame(1, true))
        ));
        assert!(poll!(pin!(next(&shared, &source, Some(1)))).is_pending());
        source.publish(2);
        assert!(matches!(
            next(&shared, &source, Some(1)).await.unwrap(),
            Some(Work::Frame(2, false))
        ));
    }

    #[tokio::test]
    async fn a_keyframe_request_and_a_bitrate_are_work_without_a_new_frame() {
        let (shared, source) = (Arc::new(Shared::new("test")), Source::new());
        let control = EncodingControl(shared.clone());
        source.publish(1);
        assert!(matches!(
            next(&shared, &source, None).await.unwrap(),
            Some(Work::Frame(1, true))
        ));
        let mut waiting = pin!(next(&shared, &source, Some(1)));
        assert!(poll!(&mut waiting).is_pending());
        control.set_bitrate(500_000).unwrap();
        assert!(matches!(
            waiting.await.unwrap(),
            Some(Work::Bitrate(500_000))
        ));
        assert!(control.set_bitrate(0).is_err());
        let mut waiting = pin!(next(&shared, &source, Some(1)));
        assert!(poll!(&mut waiting).is_pending());
        control.force_keyframe().unwrap();
        assert!(matches!(waiting.await.unwrap(), Some(Work::Frame(1, true))));
    }

    #[tokio::test]
    async fn a_full_output_takes_no_frame_until_its_reader_reads() {
        let (shared, source) = (Arc::new(Shared::new("test")), Source::new());
        let mut reader = reader(&shared);
        source.publish(1);
        for frame in 0..OUTPUT_FRAMES {
            assert!(shared.push(encoded(frame as u8, false)));
        }
        let mut waiting = pin!(next(&shared, &source, None));
        assert!(poll!(&mut waiting).is_pending());
        assert_eq!(reader.recv().await.unwrap().unwrap().bytes, [0]);
        assert!(matches!(waiting.await.unwrap(), Some(Work::Frame(1, true))));
    }

    #[tokio::test]
    async fn a_source_that_ends_gives_no_work_and_its_error_even_behind_a_full_output() {
        let (shared, source) = (Shared::new("test"), Source::new());
        let mut waiting = pin!(next(&shared, &source, None));
        assert!(poll!(&mut waiting).is_pending());
        source.end(None);
        assert!(waiting.await.unwrap().is_none());

        let source = Source::new();
        for frame in 0..OUTPUT_FRAMES {
            assert!(shared.push(encoded(frame as u8, false)));
        }
        let mut waiting = pin!(next(&shared, &source, None));
        assert!(poll!(&mut waiting).is_pending());
        source.end(Some("source lost"));
        assert_eq!(waiting.await.err().unwrap().to_string(), "source lost");
    }

    #[tokio::test]
    async fn a_stop_ends_the_work_drops_the_unread_and_refuses_the_control() {
        let (shared, source) = (Arc::new(Shared::new("test")), Source::new());
        let control = EncodingControl(shared.clone());
        assert!(shared.push(encoded(1, true)));
        let mut waiting = pin!(next(&shared, &source, None));
        let mut stopped = pin!(control.stopped());
        assert!(poll!(&mut waiting).is_pending());
        assert!(poll!(&mut stopped).is_pending());
        control.stop();
        stopped.await;
        assert!(waiting.await.unwrap().is_none());
        assert!(control.is_stopped() && shared.is_stopped());
        assert!(!shared.push(encoded(2, false)));
        assert!(control.force_keyframe().is_err() && control.set_bitrate(500_000).is_err());
        // The reader's end is the worker's: a stopped encoding is silent until its worker returns.
        let mut reader = reader(&shared);
        assert!(poll!(pin!(reader.recv())).is_pending());
        shared.finish(Ok(())).unwrap();
        assert!(reader.recv().await.is_none());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_worker_gives_its_reader_each_access_unit_and_then_its_end() {
        let source = Arc::new(Source::new());
        let (frames, runtime) = (source.clone(), tokio::runtime::Handle::current());
        let mut encoding = Encoding::spawn("test-encoding", move |shared| {
            run(shared, &frames, &runtime)
        })
        .unwrap();
        for frame in 1..=3 {
            source.publish(frame);
            let unit = encoding.recv().await.unwrap().unwrap();
            assert_eq!((unit.bytes, unit.keyframe), (vec![frame], frame == 1));
        }
        source.end(None);
        assert!(encoding.recv().await.is_none());
        assert!(encoding.control().is_stopped());
        tokio::task::spawn_blocking(move || encoding.stop())
            .await
            .unwrap()
            .unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_worker_that_fails_gives_its_reader_the_error_once() {
        let mut encoding =
            Encoding::spawn("test-encoding", |_| Err(anyhow!("no encoder"))).unwrap();
        assert_eq!(
            encoding.recv().await.unwrap().err().unwrap().to_string(),
            "no encoder"
        );
        assert!(encoding.recv().await.is_none());
        let end = tokio::task::spawn_blocking(move || encoding.stop())
            .await
            .unwrap();
        assert_eq!(end.err().unwrap().to_string(), "no encoder");
    }

    #[tokio::test]
    async fn a_worker_preserves_the_configuration_failure_for_the_capture_owner() {
        use crate::capture::EncoderConfigurationFailed;
        let mut encoding = Encoding::spawn("test-encoding", |_| {
            Err(anyhow!("configure test provider").context(EncoderConfigurationFailed))
        }).unwrap();
        let failure = encoding.recv().await.unwrap().err().unwrap();
        assert!(failure.is::<EncoderConfigurationFailed>());
        assert_eq!(failure.to_string(), "capture_encoder_configuration_failed");
        assert_eq!(failure.root_cause().to_string(), "configure test provider");
        assert!(encoding.recv().await.is_none());
        assert_eq!(encoding.stop().unwrap_err().to_string(), format!("{failure:#}"));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_worker_that_panics_ends_its_encoding() {
        let mut encoding = Encoding::spawn("test-encoding", |_| panic!("codec")).unwrap();
        let end = tokio::time::timeout(std::time::Duration::from_secs(5), encoding.recv())
            .await
            .expect("the reader is told");
        assert_eq!(
            end.unwrap().err().unwrap().to_string(),
            "encoding worker panicked"
        );
    }
}
