//! One encoder worker and its ordered access units, independent of other outputs.
use super::{
    cadence::Cadence, frames::RawFrame, mf, software, ActualEncoderExecution, CaptureClock,
    EncoderImplementation, EncodingExecution, FrameTiming, Settings, VideoCodec,
};
use crate::{media::clock::VIDEO_RTP_TICK_NS, EncodedFrame};
use anyhow::{anyhow, Result};
use std::{
    collections::VecDeque,
    sync::{Arc, Condvar, Mutex, MutexGuard},
    time::Instant,
    thread,
};
use tokio::sync::{oneshot, Notify};
use windows::Win32::Graphics::Direct3D11::{ID3D11Device, D3D11_TEXTURE2D_DESC};

#[derive(Debug)]
pub(super) struct EncodingStopped;
impl std::fmt::Display for EncodingStopped {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("encoding stopped")
    }
}
impl std::error::Error for EncodingStopped {}

#[derive(Default)]
pub(super) struct State {
    pub stop: bool,
    done: bool,
    pub latest: Option<RawFrame>,
    pub event: Option<Result<u32>>,
    pub force_keyframe: bool,
    /// The encoder loop's record, as of its last turn.
    pub limitation: super::adaptation::LimitationObservation,
    pub bitrate: Option<u32>,
    raw_requested: bool,
    deferred_until: Option<Instant>,
    implementation: Option<EncoderImplementation>,
    output: VecDeque<(EncodedFrame, Option<EncoderImplementation>)>,
}
impl State {
    pub fn admit_frame(
        &mut self,
        timing: FrameTiming,
        last_capture: Option<i64>,
        presentation: &Presentation,
        frame_limit: Option<u32>,
        cadence: &mut Cadence,
    ) -> Option<(RawFrame, bool)> {
        let raw = self.latest.as_ref()?;
        let fresh = last_capture != Some(raw.qpc);
        let accepted = match timing {
            FrameTiming::Capture => self.force_keyframe || (fresh
                && cadence.admit_latest(raw.qpc, Instant::now(), &mut self.deferred_until)),
            FrameTiming::Source => {
                fresh
                    && presentation.last_qpc().is_none_or(|last| raw.qpc > last)
                    && (self.force_keyframe || frame_limit.is_none_or(|_| cadence.accept(raw.qpc)))
            }
        };
        accepted.then(|| (raw.clone(), std::mem::take(&mut self.force_keyframe)))
    }
}
pub(super) struct Shared {
    pub state: Mutex<State>,
    pub changed: Condvar,
    available: Notify,
    requests: tokio::sync::mpsc::Sender<Option<i64>>,
}
pub(super) enum OutputStatus {
    Queued,
    Waited,
    Stopped,
}

pub(super) fn fitted(settings: Settings, frame: &RawFrame) -> Settings {
    let mut desc = D3D11_TEXTURE2D_DESC::default();
    unsafe { frame.texture.GetDesc(&mut desc) };
    settings.fitted(desc.Width as f64, desc.Height as f64)
}

impl Shared {
    pub fn first_frame(&self, settings: Settings) -> Result<Option<(ID3D11Device, Settings)>> {
        let mut state = self.state.lock().unwrap();
        loop {
            if state.stop {
                return Ok(None);
            }
            if let Some(frame) = &state.latest {
                let device = unsafe { frame.texture.GetDevice()? };
                return Ok(Some((device, fitted(settings, frame))));
            }
            self.request_frame(&mut state);
            state = self.changed.wait(state).unwrap();
        }
    }
    pub fn wake(&self) {
        self.changed.notify_all();
    }
    pub fn input(&self, frame: Option<RawFrame>, keyframe: bool) -> Result<()> {
        let mut state = self.state.lock().map_err(|_| EncodingStopped)?;
        if state.stop {
            return Err(EncodingStopped.into());
        }
        if let Some(frame) = frame {
            state.latest = Some(frame);
        }
        state.deferred_until = None;
        state.force_keyframe |= keyframe;
        state.raw_requested = false;
        drop(state);
        self.wake();
        Ok(())
    }
    pub fn wait_for_frame<'a>(&self, state: MutexGuard<'a, State>) -> MutexGuard<'a, State> {
        if let Some(due) = state.deferred_until {
            self.changed.wait_timeout(state, due.saturating_duration_since(Instant::now())).unwrap().0
        } else {
            self.changed.wait(state).unwrap()
        }
    }
    pub fn request_frame(&self, state: &mut State) {
        if !state.raw_requested {
            let after = state.latest.as_ref().map(|raw| raw.qpc);
            if self.requests.try_send(after).is_ok() {
                state.raw_requested = true;
            }
        }
    }
    pub fn stop(&self) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        state.stop = true;
        state.output.clear();
        state.latest = None;
        drop(state);
        self.wake();
        self.available.notify_one();
    }
    pub fn output(
        &self,
        frame: EncodedFrame,
        implementation: &EncoderImplementation,
    ) -> OutputStatus {
        let mut state = self.state.lock().unwrap();
        let mut outcome = OutputStatus::Queued;
        // Only the raw slot is replaceable. Preserve the encoded dependency chain.
        while state.output.len() == 2 && !state.stop {
            outcome = OutputStatus::Waited;
            state = self.changed.wait(state).unwrap();
        }
        if state.stop {
            return OutputStatus::Stopped;
        }
        // Only a changed provider accompanies its first independent output.
        let changed = (frame.keyframe && state.implementation.as_ref() != Some(implementation))
            .then(|| implementation.clone());
        if let Some(implementation) = &changed {
            state.implementation = Some(implementation.clone());
        }
        state.output.push_back((frame, changed));
        drop(state);
        self.available.notify_one();
        outcome
    }
}

/// Tracks submitted pixels and their presentation time independently of raw admission.
#[derive(Default)]
pub(super) struct Presentation {
    last: Option<(i64, i64)>,
}
impl Presentation {
    fn last_qpc(&self) -> Option<i64> {
        self.last.map(|(_, qpc)| qpc)
    }

    pub fn next_qpc(&self, clock: CaptureClock, timing: FrameTiming, capture: i64) -> Result<i64> {
        if timing == FrameTiming::Source {
            return Ok(capture);
        }
        let Some((last_capture, last_qpc)) = self.last else {
            return Ok(capture);
        };
        // A static refresh advances to the current clock. WGC may publish a real
        // update captured before that refresh. Keep its pixels and advance the
        // presentation clock by at least one 90 kHz RTP tick (in 100 ns units).
        let qpc = if capture == last_capture {
            clock.now()?
        } else {
            capture
        };
        const RTP_TICK_100NS: i64 = VIDEO_RTP_TICK_NS.div_ceil(100) as i64;
        Ok(qpc.max(last_qpc + RTP_TICK_100NS))
    }

    pub fn submitted(&mut self, capture: i64, qpc: i64) {
        self.last = Some((capture, qpc));
    }
}

#[derive(Clone)]
pub struct EncodingControl(Arc<Shared>);
impl EncodingControl {
    /// Request cancellation; the Encoding owner joins the worker with stop().
    pub fn stop(&self) {
        self.0.stop();
    }
    pub fn set_bitrate(&self, bitrate: u32) -> Result<()> {
        let mut state = self.0.state.lock().map_err(|_| EncodingStopped)?;
        if state.stop {
            return Err(EncodingStopped.into());
        }
        state.bitrate = Some(bitrate);
        drop(state);
        self.0.wake();
        Ok(())
    }
}

// Check in the parent before spawning and at the worker's dispatch boundary.
pub(super) fn windows_encoder(
    codec: VideoCodec,
    execution: EncodingExecution,
) -> Result<ActualEncoderExecution> {
    match (codec, execution) {
        (VideoCodec::Vp8, EncodingExecution::HardwareOnly) => {
            anyhow::bail!("unsupported_encoding_execution")
        }
        (VideoCodec::Vp8, _) | (_, EncodingExecution::Software) => {
            Ok(ActualEncoderExecution::Software)
        }
        (VideoCodec::H264 | VideoCodec::Av1 | VideoCodec::Hevc { .. }, _) => {
            Ok(ActualEncoderExecution::Hardware)
        }
    }
}

pub struct Encoding {
    pub(super) shared: Arc<Shared>,
    thread: Option<thread::JoinHandle<Result<()>>>,
}
impl Encoding {
    pub(super) fn start(
        settings: Settings,
        codec: VideoCodec,
        execution: EncodingExecution,
        clock: CaptureClock,
        timing: FrameTiming,
        requests: tokio::sync::mpsc::Sender<Option<i64>>,
    ) -> Result<(Self, oneshot::Receiver<()>)> {
        let encoder = windows_encoder(codec, execution)?;
        Self::spawn(requests, move |worker| match encoder {
            ActualEncoderExecution::Hardware => mf::Encoder::run(worker, settings, codec, clock, timing),
            ActualEncoderExecution::Software => software::run(worker, settings, codec, clock, timing),
        })
    }
    pub(super) fn spawn(
        requests: tokio::sync::mpsc::Sender<Option<i64>>,
        run: impl FnOnce(&Arc<Shared>) -> Result<()> + Send + 'static,
    ) -> Result<(Self, oneshot::Receiver<()>)> {
        let shared = Arc::new(Shared {
            requests,
            state: Mutex::new(State::default()),
            changed: Condvar::new(),
            available: Notify::new(),
        });
        let worker = shared.clone();
        let (lifetime, ended) = oneshot::channel();
        let thread = thread::Builder::new()
            .name("piik-encoder".into())
            .spawn(move || {
                // Wakes the IPC owner on return and unwind, even without an AU read.
                let _lifetime = lifetime;
                let result = run(&worker);
                let mut state = worker.state.lock().unwrap();
                state.stop = true;
                state.done = true;
                state.latest = None;
                state.event = None;
                drop(state);
                worker.wake();
                worker.available.notify_one();
                result
            })?;
        Ok((
            Self {
                shared,
                thread: Some(thread),
            },
            ended,
        ))
    }
    pub fn control(&self) -> EncodingControl {
        EncodingControl(self.shared.clone())
    }
    pub async fn recv(&mut self) -> Option<Result<(EncodedFrame, Option<EncoderImplementation>)>> {
        loop {
            let notified = self.shared.available.notified();
            {
                let Ok(mut state) = self.shared.state.lock() else {
                    return Some(Err(EncodingStopped.into()));
                };
                if let Some(frame) = state.output.pop_front() {
                    self.shared.wake();
                    return Some(Ok(frame));
                }
                if state.done {
                    return None;
                }
            }
            notified.await;
        }
    }
    /// Call from a blocking owner. Drop requests stop; this also joins the MFT worker.
    pub fn stop(mut self) -> Result<()> {
        self.shared.stop();
        self.thread
            .take()
            .unwrap()
            .join()
            .map_err(|_| anyhow!("encoder worker panicked"))?
    }
}
impl Drop for Encoding {
    fn drop(&mut self) {
        self.shared.stop();
    }
}
