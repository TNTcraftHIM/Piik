//! One encoder worker and its ordered access units, independent of other outputs.
use super::{
    cadence::Cadence, frames::RawFrame, mf, software, CaptureClock, EncodingExecution, FrameTiming,
    Settings, VideoCodec,
};
use crate::{media::clock::VIDEO_RTP_TICK_NS, EncodedFrame};
use anyhow::{anyhow, Result};
use std::{
    collections::VecDeque,
    sync::{Arc, Condvar, Mutex},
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

#[derive(Clone, Copy, Debug, Default, serde::Serialize, serde::Deserialize)]
pub(super) struct RateWindow {
    pub target_bps: u32,
    pub fresh: u64,
    pub dropped: u64,
    pub first_observed_qpc: Option<i64>,
    pub last_observed_qpc: Option<i64>,
}

impl RateWindow {
    pub fn observe(&mut self, target_bps: u32, dropped: bool, observed_qpc: i64) {
        if self.target_bps != target_bps {
            *self = Self { target_bps, ..Self::default() };
        }
        self.fresh += 1;
        self.dropped += u64::from(dropped);
        self.first_observed_qpc.get_or_insert(observed_qpc);
        self.last_observed_qpc = Some(observed_qpc);
    }

}

#[derive(Default)]
pub(super) struct State {
    pub stop: bool,
    done: bool,
    failure: Option<String>,
    encoder_failed: bool,
    pub latest: Option<RawFrame>,
    pub event: Option<windows::core::Result<u32>>,
    pub force_keyframe: bool,
    pub rate_window: RateWindow,
    pub bitrate: Option<u32>,
    raw_requested: bool,
    output: VecDeque<EncodedFrame>,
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
            FrameTiming::Capture => self.force_keyframe || (fresh && cadence.accept(raw.qpc)),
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
        state.force_keyframe |= keyframe;
        state.raw_requested = false;
        drop(state);
        self.wake();
        Ok(())
    }
    pub fn request_frame(&self, state: &mut State) {
        if !state.raw_requested {
            let after = state.latest.as_ref().map(|raw| raw.qpc);
            if self.requests.try_send(after).is_ok() {
                state.raw_requested = true;
            }
        }
    }
    pub fn stop(&self, failure: Option<&str>) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        if let Some(failure) = failure {
            state.failure = Some(failure.to_owned());
        }
        state.stop = true;
        state.output.clear();
        state.latest = None;
        drop(state);
        self.wake();
        self.available.notify_one();
    }
    pub fn output(&self, frame: EncodedFrame) -> bool {
        let mut state = self.state.lock().unwrap();
        // Only the raw slot is replaceable. Preserve the encoded dependency chain.
        while state.output.len() == 2 && !state.stop {
            state = self.changed.wait(state).unwrap();
        }
        if state.stop {
            return false;
        }
        state.output.push_back(frame);
        drop(state);
        self.available.notify_one();
        true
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
        self.0.stop(None);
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
        Self::spawn(requests, move |worker| match (codec, execution) {
            (VideoCodec::H264 | VideoCodec::Av1 | VideoCodec::Hevc { .. }, EncodingExecution::Auto) => {
                mf::Encoder::run(worker, settings, codec, clock, timing)
            }
            _ => software::run(worker, settings, codec, clock, timing),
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
                if let Err(error) = &result {
                    state.failure = Some(format!("{error:#}"));
                    state.encoder_failed = error.is::<super::mf_common::HardwareEncoderFailed>();
                }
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
    pub async fn recv(&mut self) -> Option<Result<EncodedFrame>> {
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
                    return state.failure.take().map(|error| {
                        Err(if state.encoder_failed {
                            anyhow!(error).context(super::mf_common::HardwareEncoderFailed)
                        } else {
                            anyhow!(error)
                        })
                    });
                }
            }
            notified.await;
        }
    }
    /// Call from a blocking owner. Drop requests stop; this also joins the MFT worker.
    pub fn stop(mut self) -> Result<()> {
        self.shared.stop(None);
        self.thread
            .take()
            .unwrap()
            .join()
            .map_err(|_| anyhow!("encoder worker panicked"))?
    }
}
impl Drop for Encoding {
    fn drop(&mut self) {
        self.shared.stop(None);
    }
}
