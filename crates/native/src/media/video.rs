//! Complete video access units. Each output encoding selects a feed and recovers
//! independently when its finite queue cannot keep up.
use super::{clock::SourceTime, Rate, RtpCodec};
use crate::EncodedFrame;
use anyhow::{ensure, Result};
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex, OnceLock, Weak},
    time::{Duration, Instant},
};
use tokio::sync::{watch, Notify};

mod temporal;
use temporal::{Decision, Rates, Selection, Temporal};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum EncodingDemand {
    Original,
    Limited(u32),
    Paused,
}

/// Feed reuse and encoder capacity are separate facts. A receiver may need a
/// compatible encoding even when the original feed fits its transport grant.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct VideoAllocation {
    pub forwarding: EncodingDemand,
    pub encoder_bps: u32,
}

/// Received representations of one source. The reader owns their SSRCs and
/// assembly; outputs select these complete-frame feeds without decoding them.
#[derive(Clone)]
pub(crate) struct Layers(Arc<Mutex<Vec<(String, Option<Video>)>>>);
impl Layers {
    /// Piik producers declare encodings from low to high; the SDK preserves
    /// their SDP order. RID spelling and observed bitrate do not rank quality.
    pub fn new(rids: Vec<String>) -> Self {
        Self(Arc::new(Mutex::new(
            rids.into_iter().map(|rid| (rid, None)).collect(),
        )))
    }
    pub fn insert(&self, rid: String, video: Video) {
        if let Some((_, current)) = self.0.lock().unwrap().iter_mut().find(|(id, _)| *id == rid) {
            *current = Some(video);
        }
    }
    pub fn remove(&self, rid: &str) {
        if let Some((_, current)) = self.0.lock().unwrap().iter_mut().find(|(id, _)| id == rid) {
            *current = None;
        }
    }
    #[cfg(feature = "capture")]
    pub fn retire(&self, video: &Video) -> bool {
        let mut layers = self.0.lock().unwrap();
        let Some((_, current)) = layers
            .iter_mut()
            .find(|(_, current)| current.as_ref().is_some_and(|current| current.same(video)))
        else {
            return false;
        };
        *current = None;
        true
    }
    pub fn snapshot(&self) -> Vec<(String, Option<Video>)> {
        self.0.lock().unwrap().clone()
    }
    /// Apply a failure before a quality change can reinstall the same feed.
    #[cfg(feature = "capture")]
    pub fn with_retired(&self, video: &Video, apply: impl FnOnce(bool) -> bool) -> bool {
        let layers = self.0.lock().unwrap();
        if layers
            .iter()
            .any(|(_, current)| current.as_ref().is_some_and(|current| current.same(video)))
        {
            return false;
        }
        apply(layers.iter().all(|(_, current)| current.is_none()))
    }
    #[cfg(any(feature = "capture", test))]
    pub fn has_feed(&self) -> bool {
        self.0
            .lock()
            .unwrap()
            .iter()
            .any(|(_, video)| video.is_some())
    }
}

/// The declared RIDs and the feeds this output can currently use.
pub(crate) struct Supply(pub Vec<(String, Option<Video>)>);
impl Supply {
    pub fn new(mut layers: Vec<(String, Option<Video>)>, accepts: impl Fn(&Video) -> bool) -> Self {
        for (_, video) in &mut layers {
            if video.as_ref().is_some_and(|feed| !accepts(feed)) {
                *video = None;
            }
        }
        Self(layers)
    }
    pub fn rates(&self, now: Instant) -> (Option<u64>, Option<u64>) {
        let layers = &self.0;
        let mut highest = None;
        let mut aggregate = Some(0);
        let mut present = false;
        for video in layers.iter().filter_map(|(_, video)| video.as_ref()) {
            present = true;
            let rate = video.bitrate(now);
            aggregate = aggregate.zip(rate).map(|(sum, bps)| sum + bps);
            if let Some(bps) = rate {
                if bps > 0 || highest.is_none() {
                    highest = Some(bps);
                }
            }
        }
        (highest, present.then_some(aggregate).flatten())
    }
    pub fn payload_bitrate(&self, now: Instant) -> Option<u64> {
        let mut videos = self.0.iter().filter_map(|(_, video)| video.as_ref());
        let first = videos.next()?.payload_bitrate(now)?;
        videos.try_fold(first, |sum, video| Some(sum.saturating_add(video.payload_bitrate(now)?)))
    }

    /// Cost of the cheapest representation any measured feed can deliver.
    /// Idle feeds cost nothing only while no measured feed is flowing.
    pub fn floor(&self, now: Instant) -> Option<u64> {
        let layers = &self.0;
        layers
            .iter()
            .filter_map(|(_, video)| video.as_ref()?.floor(now))
            .reduce(|a, b| match (a, b) {
                (0, bps) | (bps, 0) => bps,
                (a, b) => a.min(b),
            })
    }
    pub fn supply(
        &self,
        inputs: &[(String, Arc<Input>)],
        demand: EncodingDemand,
        now: Instant,
    ) -> Result<()> {
        let layers = &self.0;
        let rates: Vec<_> = layers
            .iter()
            .map(|(_, video)| {
                video
                    .as_ref()
                    .map(|video| video.rates(now))
                    .unwrap_or_default()
            })
            .collect();
        let active = rates
            .iter()
            .any(|rate| rate.full.is_some_and(|bps| bps > 0));
        let budget = match demand {
            EncodingDemand::Original => u64::MAX,
            EncodingDemand::Limited(bps) => u64::from(bps),
            EncodingDemand::Paused => 0,
        };
        let measured_floor = rates
            .iter()
            .filter_map(Rates::floor)
            .filter(|bps| *bps > 0)
            .min();
        let mut remaining = if budget > 0 {
            budget.max(measured_floor.unwrap_or(0))
        } else {
            0
        };
        for ((rid, video), rate) in layers.iter().zip(rates) {
            let Some((_, input)) = inputs.iter().find(|(id, _)| id == rid) else {
                continue;
            };
            let Some(video) = video else {
                input.set_active(false);
                continue;
            };
            let selection = rate.fit(remaining);
            let temporal = if demand == EncodingDemand::Original {
                None
            } else if let Some(selection) = selection {
                selection.temporal
            } else {
                input.temporal_target(video)
            };
            // Bind late/replaced feeds even while their rate is unknown or idle.
            input.select_temporal(video, true, temporal)?;
            let idle_recovery = rate.full == Some(0) && {
                let state = input.state.lock().unwrap();
                !state.active || state.waiting_keyframe
            };
            if demand == EncodingDemand::Original {
                input.set_active(true);
            } else if matches!(demand, EncodingDemand::Paused | EncodingDemand::Limited(0)) {
                input.set_active(false);
            } else if rate.full.is_none() || idle_recovery {
                // A confirmed grant must let the reader-driven producer expose
                // a fresh picture/cost. Retain that grant while awaiting its IDR,
                // rather than starting another unknown RID on the next reconcile.
                input.set_active(remaining > 0);
                remaining = 0;
            } else if active {
                // A static representation consumes no new budget. Keep its
                // current selection without blocking a flowing sibling.
                if rate.full == Some(0) {
                    if remaining == 0 {
                        input.set_active(false);
                    }
                    continue;
                }
                if let Some(selection) = selection {
                    input.set_active(true);
                    remaining = remaining.saturating_sub(selection.bps);
                } else {
                    input.set_active(false);
                }
            }
        }
        Ok(())
    }
    pub fn select(&self, input: &Arc<Input>, demand: EncodingDemand, now: Instant) -> Result<()> {
        let layers = &self.0;
        input.select_available(
            layers.iter().rev().filter_map(|(_, video)| video.as_ref()),
            demand,
            now,
        )
    }
}

#[derive(Clone)]
pub(crate) struct Video(Arc<Encoding>);

pub(crate) struct WeakVideo(Weak<Encoding>);
impl WeakVideo {
    pub fn upgrade(&self) -> Option<Video> {
        self.0.upgrade().map(Video)
    }

    pub fn points_to(&self, video: &Video) -> bool {
        self.0.as_ptr() == Arc::as_ptr(&video.0)
    }
}

struct Encoding {
    time: SourceTime,
    codec: OnceLock<RtpCodec>,
    large_h264: std::sync::atomic::AtomicBool,
    requests: watch::Sender<u64>,
    outputs: Mutex<Vec<Weak<Input>>>,
    changed: Arc<Notify>,
    rate: Mutex<Rate<5>>,
    #[cfg(feature = "capture")]
    limitation: Mutex<Option<Box<dyn Fn() -> Option<crate::capture::LimitationReading> + Send + Sync>>>,
    #[cfg(feature = "capture")]
    implementation: Mutex<Option<Box<dyn Fn() -> Option<crate::capture::EncoderImplementation> + Send + Sync>>>,
}

impl Video {
    pub fn new(time: SourceTime, changed: Arc<Notify>) -> Self {
        Self(Arc::new(Encoding {
            time,
            codec: OnceLock::new(),
            large_h264: Default::default(),
            requests: watch::channel(0).0,
            outputs: Mutex::new(Vec::new()),
            changed,
            rate: Mutex::new(Rate::default()),
            #[cfg(feature = "capture")]
            limitation: Mutex::new(None),
            #[cfg(feature = "capture")]
            implementation: Mutex::new(None),
        }))
    }
    #[cfg(feature = "capture")]
    pub fn attach_limitation_reader(&self, reader: impl Fn() -> Option<crate::capture::LimitationReading> + Send + Sync + 'static) {
        *self.0.limitation.lock().unwrap() = Some(Box::new(reader));
    }

    #[cfg(feature = "capture")]
    fn limitation(&self) -> Option<crate::capture::LimitationReading> {
        self.0.limitation.lock().ok()?.as_ref()?()
    }

    #[cfg(feature = "capture")]
    fn software_limitation(&self) -> Option<crate::capture::LimitationReading> {
        let reading = self.limitation()?;
        (self.implementation()?.execution == crate::capture::ActualEncoderExecution::Software)
            .then_some(reading)
    }

    #[cfg(feature = "capture")]
    pub fn attach_implementation_reader(
        &self,
        reader: impl Fn() -> Option<crate::capture::EncoderImplementation> + Send + Sync + 'static,
    ) {
        *self.0.implementation.lock().unwrap() = Some(Box::new(reader));
    }

    pub fn implementation(&self) -> Option<crate::capture::EncoderImplementation> {
        #[cfg(feature = "capture")]
        {
            self.0.implementation.lock().ok()?.as_ref()?()
        }
        #[cfg(not(feature = "capture"))]
        {
            None
        }
    }

    pub fn downgrade(&self) -> WeakVideo {
        WeakVideo(Arc::downgrade(&self.0))
    }

    pub fn codec(&self) -> Option<&RtpCodec> {
        self.0.codec.get()
    }
    /// The producer admits the actual encoded format before publishing an AU.
    /// A different profile needs a new feed, so queued frames retain their format.
    pub fn set_codec(&self, codec: RtpCodec) -> Result<()> {
        if let Some(current) = self.codec() {
            ensure!(
                super::compatible(&codec, current),
                "encoded video format changed without replacing its feed (expected within {}, actual {})",
                super::diagnostic_format(current),
                super::diagnostic_format(&codec)
            );
        } else {
            let _ = self.0.codec.set(codec);
        }
        Ok(())
    }
    pub(crate) fn observe_initial_h264(&self, frame: &EncodedFrame) {
        if self.codec().is_some_and(|codec| codec.mime_type.eq_ignore_ascii_case("video/H264"))
            && super::packetizer::large_initial_h264(&frame.bytes)
        {
            self.observe_large_h264();
        }
    }

    pub(super) fn observe_large_h264(&self) {
        if !self.0.large_h264.swap(true, std::sync::atomic::Ordering::Relaxed) {
            self.0.changed.notify_one();
        }
    }

    pub(crate) fn fits_receiver(&self, can_receive_large_h264: bool) -> bool {
        can_receive_large_h264 || !self.0.large_h264.load(std::sync::atomic::Ordering::Relaxed)
    }

    pub fn bitrate(&self, now: Instant) -> Option<u64> {
        self.rates(now).full
    }
    /// Cost of the cheapest full or temporal representation of this feed.
    pub fn floor(&self, now: Instant) -> Option<u64> {
        self.rates(now).floor()
    }
    pub(super) fn observe_rate(&self, active: bool, now: Instant) {
        self.0.rate.lock().unwrap().observing(active, now);
    }
    fn rates(&self, now: Instant) -> Rates {
        let sample = self.0.rate.lock().unwrap().sample_bins(now);
        Rates::new(sample.map(|bins| bins.map(|bin| bin.map(|rate| rate.with_headers))))
    }
    fn payload_bitrate(&self, now: Instant) -> Option<u64> {
        let sample = self.0.rate.lock().unwrap().sample_bins(now);
        Rates::new(sample.map(|bins| bins.map(|bin| bin.map(|rate| rate.payload)))).full
    }

    pub fn changed(&self) -> Arc<Notify> {
        self.0.changed.clone()
    }
    pub fn time(&self) -> SourceTime {
        self.0.time.clone()
    }
    pub fn requests(&self) -> watch::Receiver<u64> {
        self.0.requests.subscribe()
    }
    pub fn request_keyframe(&self) {
        self.0.requests.send_modify(|n| *n = n.wrapping_add(1));
        self.0.changed.notify_one();
    }
    pub fn request_pending_keyframe(&self) {
        if self.inputs().iter().any(|input| {
            let state = input.state.lock().unwrap();
            state.active
                && !state.is_closed()
                && (state.pending.is_some() || state.waiting_keyframe)
                && state.selected().is_some_and(|video| video.same(self))
        }) {
            self.request_keyframe();
        }
    }
    fn attach(&self, input: &Arc<Input>) {
        let mut outputs = self.0.outputs.lock().unwrap();
        outputs.retain(|reader| reader.strong_count() > 0);
        if !outputs.iter().any(|reader| reader.ptr_eq(&Arc::downgrade(input))) {
            outputs.push(Arc::downgrade(input));
        }
    }
    fn inputs(&self) -> Vec<Arc<Input>> {
        // Never hold a feed lock while entering an Output's selection/queue lock.
        let mut outputs = self.0.outputs.lock().unwrap();
        outputs.retain(|output| output.strong_count() > 0);
        outputs.iter().filter_map(Weak::upgrade).collect()
    }
    pub fn needed(&self) -> bool {
        self.inputs().iter().any(|input| input.needs(self))
    }
    pub fn write(&self, frame: EncodedFrame) {
        self.0.rate.lock().unwrap().observe_bin(
            Instant::now(),
            frame
                .vp8
                .and_then(|metadata| metadata.temporal_id)
                .map_or(4, usize::from),
            frame.bytes.len(),
            frame.bytes.len().div_ceil(1200) * 12,
        );
        let frame = Arc::new(frame);
        for output in self.inputs() {
            output.write(self, frame.clone());
        }
    }
    pub fn subscribe(&self) -> Arc<Input> {
        self.subscribe_with_supply(false)
    }

    pub(super) fn subscribe_with_supply(&self, carrier_supply: bool) -> Arc<Input> {
        let input = Input::with_supply(self.time(), self.0.changed.clone(), carrier_supply);
        input.state.lock().unwrap().pending = Some(Pending {
            ordinary_return: false,
            video: self.clone(),
            required: true,
            formats: None,
            temporal: None,
        });
        self.0.outputs.lock().unwrap().push(Arc::downgrade(&input));
        input
    }
    pub fn same(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
}

impl Input {
    pub(super) fn note_ready(&self, clock_due: Instant, rtp_timestamp: u32, keyframe: bool) {
        self.state.lock().unwrap().last_ready =
            Some((Instant::now(), clock_due, rtp_timestamp, keyframe));
    }

    pub(crate) fn admission_snapshot(&self, since: Instant) -> crate::diagnostics::VideoReaderSample {
        let state = self.state.lock().unwrap();
        crate::diagnostics::VideoReaderSample {
            active: state.active,
            closed: state.is_closed(),
            waiting_keyframe: state.waiting_keyframe,
            changing_feed: state.pending.is_some(),
            queued_aus: state.queue.len(),
            last_ready: state.last_ready.map(|(at, clock_due, rtp_timestamp, keyframe)| {
                crate::diagnostics::VideoReadySample {
                    elapsed_ms: crate::diagnostics::output_elapsed_ms(since, at),
                    clock_due_elapsed_ms: crate::diagnostics::output_elapsed_ms(since, clock_due),
                    rtp_timestamp,
                    keyframe,
                }
            }),
        }
    }

    /// An already-declared RID can await its first feed without borrowing another RID.
    pub fn new(time: SourceTime, changed: Arc<Notify>) -> Arc<Self> {
        Self::with_supply(time, changed, false)
    }

    fn with_supply(time: SourceTime, changed: Arc<Notify>, carrier_supply: bool) -> Arc<Self> {
        #[cfg(not(feature = "capture"))]
        let _ = carrier_supply;
        Arc::new(Self {
            #[cfg(feature = "capture")]
            carrier_supply,
            state: Mutex::new(State {
                trial: None,
                #[cfg(feature = "capture")]
                cpu_return: None,
                rejected_format: None,
                current: None,
                temporal: Temporal::default(),
                pending: None,
                queue: VecDeque::new(),
                queued_bytes: 0,
                waiting_keyframe: true,
                last_ready: None,
                active: true,
                last: None,
                status: InputStatus::Open,
            }),
            available: Notify::new(),
            time,
            changed,
        })
    }
}

fn accepts_presented_format(actual: &RtpCodec, receiver: &RtpCodec, remote: &RtpCodec) -> bool {
    super::compatible(actual, remote)
        || super::picture_compatible(actual, remote) && super::compatible(receiver, remote)
}

fn accepts_picture_handoff(
    actual: &RtpCodec,
    proved: &Video,
    receiver: &RtpCodec,
    formats: &[super::RtpCodecParameters],
) -> bool {
    Some(actual) == proved.codec()
        && formats.iter().any(|p| accepts_presented_format(actual, receiver, &p.rtp_codec))
}

// The receiver proved this actual representation on this output. The feed identifies its current worker.
enum PictureTrial {
    Pending(Option<(Video, RtpCodec)>),
    Presented(Video, RtpCodec),
}

enum InputStatus {
    Open,
    Closed,
    PictureHandoffRejected,
}

#[cfg(feature = "capture")]
struct CpuReturn {
    output: uuid::Uuid,
    floor: Video,
    av1: Video,
    last: crate::capture::LimitationReading,
    at_ceiling: bool,
    bandwidth_at_start: u64,
    cpu_ms: u64,
    settings_current: Box<dyn Fn() -> bool + Send + Sync>,
}

#[cfg(feature = "capture")]
impl CpuReturn {
    fn continues(&self, reading: crate::capture::LimitationReading, at_ceiling: bool) -> bool {
        let before = self.last.observation;
        let now = reading.observation;
        let bandwidth = now.durations.bandwidth;
        (self.settings_current)()
            && self.last.encoder == reading.encoder
            && now.processing_since.is_some()
            && before.processing_since == now.processing_since
            && before.durations.none == now.durations.none
            && before.durations.cpu <= now.durations.cpu
            && before.durations.bandwidth <= bandwidth
            && (bandwidth == self.bandwidth_at_start || self.at_ceiling && at_ceiling)
    }
}

struct State {
    #[cfg(feature = "capture")]
    cpu_return: Option<CpuReturn>,
    trial: Option<PictureTrial>,
    rejected_format: Option<((crate::capture::VideoCodec, std::num::NonZeroU32), RtpCodec)>,
    current: Option<Video>,
    temporal: Temporal,
    pending: Option<Pending>,
    queue: VecDeque<Arc<EncodedFrame>>,
    queued_bytes: usize,
    waiting_keyframe: bool,
    last_ready: Option<(Instant, Instant, u32, bool)>,
    active: bool,
    last: Option<(Video, Instant)>,
    status: InputStatus,
}
impl State {
    fn frame_charge(frame: &EncodedFrame) -> usize {
        frame.bytes.capacity() + std::mem::size_of::<EncodedFrame>() + std::mem::size_of::<Arc<EncodedFrame>>()
    }

    fn clear_queue(&mut self) {
        self.queue.clear();
        self.queued_bytes = 0;
    }

    fn recover_queue(&mut self) {
        self.clear_queue();
        self.waiting_keyframe = true;
    }

    fn pop_queued(&mut self) -> Option<Arc<EncodedFrame>> {
        let frame = self.queue.pop_front()?;
        self.queued_bytes -= Self::frame_charge(&frame);
        Some(frame)
    }

    #[cfg(feature = "capture")]
    fn returning(&self) -> bool {
        self.cpu_return.as_ref().zip(self.pending.as_ref())
            .is_some_and(|(run, pending)| pending.video.same(&run.floor))
    }
    #[cfg(feature = "capture")]
    fn cancel_cpu_return(&mut self) {
        if self.returning() { self.pending = None; }
        self.cpu_return = None;
    }
    fn clear_presentation(&mut self) {
        #[cfg(feature = "capture")]
        self.cancel_cpu_return();
        self.trial = None;
        self.pending = None;
        self.clear_current();
    }

    fn reject_picture_handoff(&mut self) {
        if matches!(self.trial, Some(PictureTrial::Pending(_))) {
            self.close_with(InputStatus::PictureHandoffRejected);
        } else {
            self.clear_presentation();
        }
    }

    fn clear_current(&mut self) {
        self.current = None;
        self.clear_queue();
        self.waiting_keyframe = true;
    }
    fn selected(&self) -> Option<&Video> {
        self.pending
            .as_ref()
            .map(|pending| &pending.video)
            .or(self.current.as_ref())
    }
    fn is_closed(&self) -> bool {
        !matches!(self.status, InputStatus::Open)
    }
    fn close(&mut self) {
        self.close_with(InputStatus::Closed);
    }
    fn close_with(&mut self, status: InputStatus) {
        if self.is_closed() {
            return;
        }
        #[cfg(feature = "capture")]
        self.cancel_cpu_return();
        self.status = status;
        self.clear_queue();
        self.pending = None;
        self.current = None;
    }
}
struct Pending {
    video: Video,
    ordinary_return: bool,
    /// This allocation cannot be served by the incumbent encoding.
    required: bool,
    temporal: Option<u8>,
    formats: Option<(
        Arc<[super::RtpCodecParameters]>,
        (crate::capture::VideoCodec, std::num::NonZeroU32),
    )>,
}
pub(crate) struct Input {
    #[cfg(feature = "capture")]
    carrier_supply: bool,
    state: Mutex<State>,
    available: Notify,
    time: SourceTime,
    changed: Arc<Notify>,
}
impl Input {
    #[cfg(feature = "capture")]
    pub fn is_closed(&self) -> bool {
        self.state.lock().unwrap().is_closed()
    }
    #[cfg(feature = "capture")]
    pub(super) fn reset_format_rejection(&self) {
        self.state.lock().unwrap().rejected_format = None;
    }
    pub(crate) fn promote_trial(&self) -> bool {
        let mut state = self.state.lock().unwrap();
        let Some(PictureTrial::Pending(Some((feed, receiver)))) = &state.trial else {
            return false;
        };
        if !state.active
            || state.is_closed()
            || state.current.as_ref().is_some_and(|v| !v.same(feed))
        {
            return false;
        }
        // A receipt acknowledges the feed already sent. A pool replacement
        // still has to pass its format and keyframe checks before it can write.
        let authorized = match &state.pending {
            None => state.current.is_some(),
            Some(pending) => !pending.ordinary_return
                && pending.formats.as_ref().is_some_and(|(formats, _)| {
                    pending.video.codec().is_none_or(|actual| {
                        accepts_picture_handoff(actual, feed, receiver, formats)
                    })
                }),
        };
        if !authorized {
            return false;
        }
        state.trial = Some(PictureTrial::Presented(feed.clone(), receiver.clone()));
        true
    }
    pub(crate) fn mark_trial(&self) {
        self.state.lock().unwrap().trial = Some(PictureTrial::Pending(None));
    }
    pub(crate) fn presented_feed(&self) -> Option<Video> {
        match &self.state.lock().unwrap().trial {
            Some(PictureTrial::Presented(feed, _)) => Some(feed.clone()),
            _ => None,
        }
    }
    #[cfg(feature = "capture")]
    pub(crate) fn cancel_cpu_return(&self) {
        self.state.lock().unwrap().cancel_cpu_return();
    }

    #[cfg(feature = "capture")]
    pub(crate) fn observe_cpu_return(
        self: &Arc<Self>,
        floor: &Video,
        output: uuid::Uuid,
        at_ceiling: bool,
        allocation_bps: Option<u32>,
        settings_current: impl Fn() -> bool + Send + Sync + 'static,
    ) {
        // Same interval as Browser watchLoad. Only the selected encoder's recorded CPU reduction counts.
        const CPU_RETURN_MS: u64 = 40_000;
        let mut state = self.state.lock().unwrap();
        let reading = match (&state.trial, &state.current) {
            (Some(PictureTrial::Presented(proved, _)), Some(current))
                if state.active && !state.is_closed() && proved.same(current)
                    && (state.pending.is_none() || state.returning()) =>
                current.software_limitation().map(|reading| (current.clone(), reading)),
            _ => None,
        };
        let Some((av1, reading)) = reading else { state.cancel_cpu_return(); return };
        if reading.observation.processing_since.is_none() || !settings_current() {
            state.cancel_cpu_return();
            return;
        }
        let same = state.cpu_return.as_ref().is_some_and(|run|
            run.av1.same(&av1) && run.floor.same(floor) && run.continues(reading, at_ceiling));
        if !same {
            state.cancel_cpu_return();
            state.cpu_return = Some(CpuReturn {
                output,
                floor: floor.clone(),
                av1,
                last: reading,
                at_ceiling,
                bandwidth_at_start: reading.observation.durations.bandwidth,
                cpu_ms: 0,
                settings_current: Box::new(settings_current),
            });
            return;
        }
        let run = state.cpu_return.as_mut().unwrap();
        let elapsed = reading.observation.durations.counted() - run.last.observation.durations.counted();
        run.cpu_ms += elapsed;
        run.last = reading;
        // A repeated encoder tick cannot close the interval around a grant change.
        run.at_ceiling = at_ceiling && (elapsed > 0 || run.at_ceiling);
        let processing_ms = run.cpu_ms;
        let bandwidth_at_start = run.bandwidth_at_start;
        if processing_ms < CPU_RETURN_MS || state.pending.is_some() { return; }
        let bandwidth_overlap_ms = reading.observation.durations.bandwidth - bandwidth_at_start;
        state.pending = Some(Pending { ordinary_return: false, video: floor.clone(), required: false, temporal: None, formats: None });
        crate::diagnostics::video_cpu_return_requested(
            output, reading, processing_ms, bandwidth_overlap_ms, allocation_bps, at_ceiling,
        );
        drop(state);
        floor.attach(self);
        floor.request_keyframe();
    }

    pub(crate) fn wants_picture(&self) -> bool {
        self.state.lock().unwrap().trial.is_some()
    }
    pub(super) fn accepts_picture_family(&self, codec: &RtpCodec) -> bool {
        match &self.state.lock().unwrap().trial {
            Some(PictureTrial::Pending(None)) => codec.is_picture_family(),
            Some(PictureTrial::Pending(Some((feed, _))) | PictureTrial::Presented(feed, _)) =>
                feed.codec().is_some_and(|actual| actual.mime_type.eq_ignore_ascii_case(&codec.mime_type)),
            None => false,
        }
    }

    #[cfg(feature = "capture")]
    pub(super) fn is_carrier_supply(&self) -> bool {
        self.carrier_supply
    }

    pub(super) fn is_optional_trial(&self) -> bool {
        matches!(self.state.lock().unwrap().trial, Some(PictureTrial::Pending(_)))
    }
    pub(crate) fn permits_write(&self, feed: &Video) -> Option<bool> {
        let state = self.state.lock().unwrap();
        if !state.active || state.is_closed() || !state.current.as_ref().is_some_and(|v| v.same(feed)) {
            return None;
        }
        Some(match &state.trial {
            Some(PictureTrial::Pending(None)) => true,
            Some(PictureTrial::Pending(Some((v, _))) | PictureTrial::Presented(v, _)) => v.same(feed),
            _ => false,
        })
    }
    pub(crate) fn accepts_trial_packet(
        &self,
        feed: &Video,
        actual: &RtpCodec,
        remote: &RtpCodec,
    ) -> bool {
        let state = self.state.lock().unwrap();
        if !state.active || state.is_closed() || !state.current.as_ref().is_some_and(|v| v.same(feed)) {
            return false;
        }
        match &state.trial {
            Some(PictureTrial::Pending(first)) => {
                first.as_ref().is_none_or(|(old, _)| old.same(feed))
                    && super::picture_compatible(actual, remote)
            }
            Some(PictureTrial::Presented(proved, receiver)) => {
                proved.same(feed) && accepts_presented_format(actual, receiver, remote)
            }
            None => false,
        }
    }

    pub(crate) fn sent_trial_packet(&self, feed: &Video, receiver: RtpCodec) {
        let mut state = self.state.lock().unwrap();
        if !state.current.as_ref().is_some_and(|v| v.same(feed)) {
            return;
        }
        if let Some(PictureTrial::Pending(first)) = &mut state.trial {
            first.get_or_insert_with(|| (feed.clone(), receiver));
        }
    }
    pub(crate) fn returning_ordinary(&self) -> bool {
        self.state.lock().unwrap().pending.as_ref().is_some_and(|pending| pending.ordinary_return)
    }

    pub(crate) fn select_ordinary_return(self: &Arc<Self>, picture: &Video, floor: &Video, live: bool) -> Result<()> {
        ensure!(self.time.epoch == floor.time().epoch, "encoding belongs to another capture");
        let mut state = self.state.lock().unwrap();
        ensure!(!state.is_closed(), "video input closed");
        if !matches!(&state.trial, Some(PictureTrial::Presented(proved, _)) if proved.same(picture)) {
            return Ok(());
        }
        if !live {
            state.current = None;
            state.clear_queue();
            state.waiting_keyframe = true;
        }
        if state.pending.as_ref().is_some_and(|pending| pending.ordinary_return) {
            return Ok(());
        }
        state.pending = Some(Pending {
            video: floor.clone(),
            ordinary_return: true,
            required: false,
            temporal: None,
            formats: None,
        });
        drop(state);
        floor.attach(self);
        floor.request_keyframe();
        Ok(())
    }

    /// Return a promoted consumer to ordinary negotiation before the old encoder is retired.
    pub(crate) fn resume_ordinary(&self, replaced: Option<&Video>) -> bool {
        let mut state = self.state.lock().unwrap();
        if !matches!(&state.trial,Some(PictureTrial::Presented(feed,_)) if replaced.is_none_or(|v|v.same(feed)))
        {
            return false;
        }
        state.clear_presentation();
        drop(state);
        self.changed.notify_one();
        self.available.notify_waiters();
        true
    }

    #[cfg(feature = "capture")]
    pub fn needs_picture(&self) -> bool {
        let state = self.state.lock().unwrap();
        !state.active || state.waiting_keyframe
    }
    pub fn select(self: &Arc<Self>, video: &Video, required: bool) -> Result<()> {
        self.select_temporal(video, required, None)
    }
    pub fn select_available<'a>(
        self: &Arc<Self>,
        mut videos: impl Iterator<Item = &'a Video>,
        demand: EncodingDemand,
        now: Instant,
    ) -> Result<()> {
        if matches!(demand, EncodingDemand::Paused | EncodingDemand::Limited(0)) {
            self.set_active(false);
            return Ok(());
        }
        let budget = match demand {
            EncodingDemand::Limited(budget) => u64::from(budget),
            _ => u64::MAX,
        };
        let (current, pending) = {
            let state = self.state.lock().unwrap();
            (
                state.current.clone(),
                state
                    .pending
                    .as_ref()
                    .map(|p| (p.video.clone(), p.required)),
            )
        };
        let mut first = None;
        let mut incumbent = None;
        let mut pending_feed = None;
        let mut active = false;
        let mut cheapest: Option<(&Video, Selection)> = None;
        let selected = videos.find_map(|video| {
            first.get_or_insert(video);
            if current.as_ref().is_some_and(|current| current.same(video)) {
                incumbent = Some((video, false));
            }
            if let Some((_, required)) = pending.as_ref().filter(|(p, _)| p.same(video)) {
                pending_feed = Some((video, *required));
            }
            let rates = video.rates(now);
            active |= rates.full.is_some_and(|bps| bps > 0);
            if let Some(floor) = rates.floor().and_then(|bps| rates.fit(bps)) {
                if cheapest.is_none_or(|(_, cheapest)| floor.bps < cheapest.bps) {
                    cheapest = Some((video, floor));
                }
            }
            rates.fit(budget).map(|selection| (video, selection))
        });
        if !active {
            // Keep an available selection while its cost is unknown or idle.
            // A positive grant must wake its reader to request a fresh IDR.
            let Some((video, required)) = pending_feed
                .or(incumbent)
                .or_else(|| first.map(|video| (video, true)))
            else {
                if !self.returning_ordinary() {
                    self.set_active(false);
                }
                return Ok(());
            };
            let temporal = if demand == EncodingDemand::Original {
                None
            } else {
                self.temporal_target(video)
            };
            self.select_temporal(video, required, temporal)?;
            self.set_active(true);
            return Ok(());
        }
        // The allocator owns admission. A grant it no longer fits after
        // planning keeps the cheapest flowing representation until the next plan.
        let (video, selection) = selected.or(cheapest).unwrap();
        let required = if matches!(demand, EncodingDemand::Limited(_)) {
            let mut state = self.state.lock().unwrap();
            let incumbent = state
                .current
                .as_ref()
                .and_then(|current| current.rates(now).fit(budget));
            if let Some(incumbent) = incumbent {
                // An optional spatial upgrade must not leave the incumbent
                // consuming its former, larger temporal allocation while waiting.
                state.temporal.target = incumbent.temporal;
                false
            } else {
                true
            }
        } else {
            false
        };
        self.select_temporal(video, required, selection.temporal)?;
        self.set_active(true);
        Ok(())
    }
    fn temporal_target(&self, video: &Video) -> Option<u8> {
        let state = self.state.lock().unwrap();
        if let Some(pending) = state.pending.as_ref().filter(|p| p.video.same(video)) {
            pending.temporal
        } else if state
            .current
            .as_ref()
            .is_some_and(|current| current.same(video))
        {
            state.temporal.target
        } else {
            None
        }
    }
    fn select_temporal(
        self: &Arc<Self>,
        video: &Video,
        required: bool,
        temporal: Option<u8>,
    ) -> Result<()> {
        self.select_format(video, required, temporal, None)
    }

    #[cfg(feature = "capture")]
    pub(super) fn select_encoded(
        self: &Arc<Self>,
        video: &Video,
        demand: &super::encodings::VideoDemand,
    ) -> Result<()> {
        let super::encodings::EncodingRequest::Encode(codec, rate) = demand.encoding else {
            return self.select(video, true);
        };
        self.select_format(video, true, None, Some((&demand.codecs, (codec, rate), demand.can_receive_large_h264)))
    }

    fn select_format(
        self: &Arc<Self>,
        video: &Video,
        required: bool,
        temporal: Option<u8>,
        constraints: Option<(
            &Arc<[super::RtpCodecParameters]>,
            (crate::capture::VideoCodec, std::num::NonZeroU32),
            bool,
        )>,
    ) -> Result<()> {
        let mut state = self.state.lock().unwrap();
        ensure!(!state.is_closed(), "video input closed");
        ensure!(
            self.time.epoch == video.time().epoch,
            "encoding belongs to another capture"
        );
        if let Some(pending) = state.pending.as_mut().filter(|pending| pending.ordinary_return) {
            pending.temporal = temporal;
            if pending.video.same(video) {
                return Ok(());
            }
            pending.video = video.clone();
            drop(state);
            video.attach(self);
            video.request_keyframe();
            return Ok(());
        }
        // Only the encoder pool can replace a proved worker within this capture configuration.
        // A fresh worker publishes its actual format before delivering its first independent AU.
        if matches!(
            &state.trial,
            Some(PictureTrial::Pending(Some((prior, _))) | PictureTrial::Presented(prior, _))
                if !prior.same(video) && (constraints.is_none() || video.codec().is_some_and(|codec| Some(codec) != prior.codec()))
        ) {
            state.reject_picture_handoff();
            drop(state);
            self.changed.notify_one(); self.available.notify_waiters();
            anyhow::bail!("the selected encoding was replaced");
        }
        let required = if let Some((formats, request, can_receive_large_h264)) = constraints {
            let trial = state.trial.is_some();
            let accepts = |actual: &RtpCodec| {
                formats
                    .iter()
                    .any(|p| if trial { super::picture_compatible(actual,&p.rtp_codec) } else { super::compatible(actual,&p.rtp_codec) })
            };
            // Encode already carries this RID's positive share of the Output grant.
            let retained = state.current.as_ref().and_then(|old| {
                if !old.fits_receiver(can_receive_large_h264) || !old.codec().is_some_and(accepts) {
                    return None;
                }
                old.rates(Instant::now())
                    .fit(u64::from(request.1.get()))
                    .map(|fit| fit.temporal)
            });
            if state
                .rejected_format
                .as_ref()
                .is_some_and(|(key, _)| *key != request)
            {
                state.rejected_format = None;
            }
            if let Some(temporal) = retained {
                state.temporal.target = temporal;
            }
            if video
                .codec()
                .or_else(|| {
                    state
                        .rejected_format
                        .as_ref()
                        .filter(|(old, _)| *old == request)
                        .map(|(_, actual)| actual)
                })
                .is_some_and(|actual| !accepts(actual))
            {
                if let Some(actual) = video.codec() {
                    state.rejected_format = Some((request, actual.clone()));
                }
                state.pending = None;
                if retained.is_none() {
                    state.close();
                }
                drop(state);
                self.changed.notify_one();
                self.available.notify_waiters();
                anyhow::bail!("encoder format outside receiver envelope");
            }
            retained.is_none()
        } else {
            required
        };
        if video.codec().is_some() && constraints.is_some() {
            state.rejected_format = None;
        }
        let formats = constraints.map(|(formats, request, _)| (formats.clone(), request));
        if state
            .current
            .as_ref()
            .is_some_and(|current| current.same(video))
        {
            state.temporal.target = temporal;
            #[cfg(feature = "capture")]
            if state.returning() { return Ok(()); }
            let cancelled = state.pending.take().is_some();
            let request = state.active && state.waiting_keyframe;
            drop(state);
            if cancelled {
                self.changed.notify_one();
                self.available.notify_waiters();
                if request {
                    video.request_keyframe();
                }
            }
            return Ok(());
        }
        if let Some(pending) = state
            .pending
            .as_mut()
            .filter(|pending| pending.video.same(video) && pending.required == required)
        {
            pending.temporal = temporal;
            pending.formats = formats;
            return Ok(());
        }
        if required {
            // The incumbent cannot serve this allocation. Keep the last sent
            // PTS fixed so a delayed derived IDR can catch up without retiming.
            state.current = None;
            state.clear_queue();
            state.waiting_keyframe = true;
        }
        state.pending = Some(Pending {
            ordinary_return: false,
            video: video.clone(),
            required,
            formats,
            temporal,
        });
        let active = state.active;
        drop(state);
        video.attach(self);
        self.changed.notify_one();
        if active {
            video.request_keyframe();
        }
        Ok(())
    }
    pub fn is_active(&self) -> bool { self.state.lock().unwrap().active }
    pub fn set_active(&self, active: bool) {
        let mut state = self.state.lock().unwrap();
        if state.is_closed() || state.active == active {
            return;
        }
        #[cfg(feature = "capture")]
        if !active { state.cancel_cpu_return(); }
        state.active = active;
        state.clear_queue();
        state.waiting_keyframe = true;
        if !active {
            // Unused encoders may retire while paused. Keep only the selection
            // for fresh-IDR resumption, not an incumbent to fall back to.
            if let Some(video) = state.current.take() {
                let temporal = state.temporal.target;
                state.pending.get_or_insert(Pending {
                    ordinary_return: false,
                    video,
                    required: true,
                    formats: None,
                    temporal,
                });
            }
        }
        let selected = state.selected().cloned();
        drop(state);
        self.changed.notify_one();
        if active {
            if let Some(selected) = selected {
                selected.request_keyframe();
            }
            self.available.notify_waiters();
        }
    }
    pub(super) fn discarded_picture(&self, video: &Video) {
        let mut state = self.state.lock().unwrap();
        if state.current.as_ref().is_some_and(|current| current.same(video))
            && !state.queue.front().is_some_and(|frame| frame.keyframe)
        {
            state.recover_queue();
        }
    }

    fn write(&self, video: &Video, frame: Arc<EncodedFrame>) {
        let mut state = self.state.lock().unwrap();
        if state.is_closed() || !state.active {
            return;
        }
        let pending = state
            .pending
            .as_ref()
            .is_some_and(|pending| pending.video.same(video));
        if pending {
            #[cfg(feature = "capture")]
            if state.returning() {
                let run = state.cpu_return.as_ref().unwrap();
                if !matches!(&state.trial, Some(PictureTrial::Presented(feed, _)) if feed.same(&run.av1))
                    || !state.current.as_ref().is_some_and(|current| current.same(&run.av1))
                    || !run.av1.software_limitation().is_some_and(|now| run.continues(now, run.at_ceiling)) {
                    state.cancel_cpu_return();
                    return;
                }
            }
            let candidate = state.pending.as_ref().unwrap();
            if let Some((formats, request)) = &candidate.formats {
                if let Some(
                    PictureTrial::Pending(Some((proved, receiver)))
                    | PictureTrial::Presented(proved, receiver),
                ) = &state.trial
                {
                    if !proved.same(video) && !video.codec().is_some_and(|actual| {
                        accepts_picture_handoff(actual, proved, receiver, formats)
                    }) {
                        state.reject_picture_handoff();
                        drop(state);
                        self.changed.notify_one();
                        self.available.notify_waiters();
                        return;
                    }
                }
                if !video.codec().is_some_and(|actual| {
                    formats
                        .iter()
                        .any(|p| if state.trial.is_some() { super::picture_compatible(actual,&p.rtp_codec) } else { super::compatible(actual,&p.rtp_codec) })
                }) {
                    let required = candidate.required;
                    state.rejected_format = video.codec().map(|actual| (*request, actual.clone()));
                    if required {
                        state.close();
                    } else {
                        state.pending = None;
                    }
                    drop(state);
                    self.changed.notify_one();
                    self.available.notify_waiters();
                    return;
                }
            }
            if !frame.keyframe {
                return;
            }
            state.rejected_format = None;
            // Same-source encodings can finish slightly out of order. Like
            // LiveKit's source switch, accept an IDR at most 50ms behind a live
            // incumbent; the output packetizer owns RTP timestamp continuity.
            // Paused/required handoffs still need a fresh source frame.
            if state.last.as_ref().is_some_and(|(previous, last)| {
                frame.presentation_time <= *last
                    && (previous.same(video)
                        || state.current.is_none()
                        || last.duration_since(frame.presentation_time) > Duration::from_millis(50))
            }) {
                drop(state);
                video.request_keyframe();
                return;
            }
        } else if !state
            .current
            .as_ref()
            .is_some_and(|current| current.same(video))
        {
            return;
        }
        if state.last.as_ref().is_some_and(|(previous, last)| {
            previous.same(video) && frame.presentation_time <= *last
        }) {
            return;
        }
        if !pending && state.waiting_keyframe && !frame.keyframe {
            return;
        }
        let mut temporal = if pending {
            Temporal {
                current: None,
                target: state.pending.as_ref().unwrap().temporal,
            }
        } else {
            state.temporal
        };
        match temporal.select(&frame) {
            Decision::Forward => {}
            Decision::Drop => {
                // A down-switch has discarded dependencies even when this AU
                // is filtered. A pending source still owns no incumbent state.
                if !pending {
                    state.temporal = temporal;
                }
                return;
            }
            Decision::Recover => {
                if !pending {
                    state.recover_queue();
                    drop(state);
                    self.available.notify_waiters();
                }
                return;
            }
        }
        state.temporal = temporal;
        #[cfg(feature = "capture")]
        let mut committed_cpu_return = None;
        if pending {
            if state.pending.as_ref().unwrap().ordinary_return {
                state.trial = None;
            }
            #[cfg(feature = "capture")]
            if state.returning() {
                committed_cpu_return = state.cpu_return.take();
                state.trial = None;
            }
            if let Some(PictureTrial::Pending(Some((proved, _))) | PictureTrial::Presented(proved, _)) =
                &mut state.trial
            {
                *proved = video.clone();
            }
            state.current = Some(video.clone());
            state.pending = None;
            state.clear_queue();
            state.waiting_keyframe = false;
        }
        let charge = State::frame_charge(&frame);
        if frame.keyframe {
            // This picture starts an independent chain. A slow reader can
            // resume here without retaining the previous chain's backlog.
            state.clear_queue();
        } else if state.queue.len() >= 2 && state.queued_bytes.saturating_add(charge) > super::MAX_AU {
            // Preserve room for any two legal AUs, including a maximum-size IDR
            // and its first delta. Beyond that, share one AU budget across the burst.
            // Once a delta is lost, discard the unread chain so recovery can start.
            state.recover_queue();
            drop(state);
            self.available.notify_waiters();
            return;
        }
        state.waiting_keyframe = false;
        state.queued_bytes += charge;
        state.queue.push_back(frame);
        #[cfg(feature = "capture")]
        if let Some(run) = committed_cpu_return {
            crate::diagnostics::video_cpu_return_committed(run.output, run.last.encoder);
        }
        drop(state);
        if pending {
            self.changed.notify_one();
        }
        self.available.notify_waiters();
    }
    #[cfg(feature = "capture")]
    pub(crate) fn current_unblocked_feed(&self) -> Option<Video> {
        let state = self.state.lock().ok()?;
        if !state.active || state.is_closed() || state.waiting_keyframe || state.pending.is_some() {
            return None;
        }
        state.current.clone()
    }

    #[cfg(feature = "capture")]
    /// What has held down the picture of the encoding this output sends now, where its encoder says.
    pub fn current_limitation(&self) -> Option<(Video, crate::capture::LimitationReading)> {
        let video = { let state = self.state.lock().ok()?; if !state.active || state.is_closed() { return None; } state.current.clone()? };
        let reading = video.limitation()?;
        Some((video, reading))
    }

    pub fn request_keyframe(&self) {
        let state = self.state.lock().unwrap();
        if state.active && !state.is_closed() {
            if let Some(selected) = state.selected() {
                selected.request_keyframe();
            }
        }
    }
    #[cfg(any(feature = "capture", test))]
    pub async fn recv(&self) -> Option<Arc<EncodedFrame>> {
        self.recv_with_source().await.map(|(_, frame)| frame)
    }
    /// Return the selected feed with its original source timestamp. A queued
    /// handoff must remain identifiable even if consumer backpressure drops IDRs.
    pub async fn recv_with_source(&self) -> Option<(Video, Arc<EncodedFrame>)> {
        loop {
            let notified = self.available.notified();
            let request = {
                let mut state = self.state.lock().unwrap();
                if let Some(frame) = state.pop_queued() {
                    let video = state.current.as_ref().unwrap().clone();
                    state.last = Some((video.clone(), frame.presentation_time));
                    return Some((video, frame));
                }
                if state.is_closed() {
                    return None;
                }
                if state.active && state.waiting_keyframe {
                    state.selected().cloned()
                } else {
                    None
                }
            };
            // Recovery belongs to an active consumer. A not-yet-negotiated
            // sender cannot make a shared encoder repeatedly emit idle IDRs.
            if let Some(video) = request {
                video.request_keyframe();
            }
            notified.await;
        }
    }
    pub(super) fn needs(&self, video: &Video) -> bool {
        let state = self.state.lock().unwrap();
        state.active
            && !state.is_closed()
            && (state.current.as_ref().is_some_and(|v| v.same(video))
                || state.pending.as_ref().is_some_and(|v| v.video.same(video)))
    }
    /// Apply a failed encoding at the same lock that commits an IDR handoff.
    /// Optional upgrades keep their incumbent; required allocations cannot.
    pub fn failed(&self, video: &Video) -> bool {
        let mut state = self.state.lock().unwrap();
        if state.is_closed() {
            return false;
        }
        let pending = state.pending.as_ref().is_some_and(|v| v.video.same(video));
        let required = pending && state.pending.as_ref().unwrap().required;
        // A promoted reader may be waiting for a replacement worker to deliver
        // its first usable IDR. Its ordinary negotiated formats still belong to this output.
        if matches!(&state.trial, Some(PictureTrial::Presented(proved, _))
            if proved.same(video) || pending && (required || state.current.is_none()))
        {
            state.clear_presentation();
            drop(state);
            self.changed.notify_one();
            self.available.notify_waiters();
            return false;
        }
        if pending {
            #[cfg(feature = "capture")]
            if state.returning() { state.cancel_cpu_return(); }
            state.pending = None;
        }
        let current = state.current.as_ref().is_some_and(|v| v.same(video));
        if current {
            state.clear_current();
        }
        let close = state.active
            && ((current && state.pending.is_none())
                || (pending && (required || state.current.is_none())));
        if close {
            state.close();
        }
        let selected = if (pending || current) && state.active && !close {
            state.selected().cloned()
        } else {
            None
        };
        drop(state);
        if pending || current {
            self.changed.notify_one();
            self.available.notify_waiters();
        }
        if let Some(selected) = selected {
            selected.request_keyframe();
        }
        close
    }
    pub(super) fn closed_error(&self) -> Option<anyhow::Error> {
        let state = self.state.lock().unwrap();
        match state.status {
            InputStatus::PictureHandoffRejected => Some(anyhow::anyhow!("the selected picture encoding was replaced")),
            InputStatus::Closed if state.rejected_format.is_some() =>
                Some(anyhow::anyhow!("encoder format outside receiver envelope")),
            _ => None,
        }
    }
    pub fn close(&self) {
        let mut state = self.state.lock().unwrap();
        state.close();
        drop(state);
        self.changed.notify_one();
        self.available.notify_waiters();
    }
    /// Withdraw the failed supply while retaining its negotiated RID reader.
    #[cfg(feature = "capture")]
    pub fn retire(&self, video: &Video) {
        let mut state = self.state.lock().unwrap();
        let current = state.current.as_ref().is_some_and(|v| v.same(video));
        let pending = state.pending.as_ref().is_some_and(|v| v.video.same(video));
        if !current && !pending {
            return;
        }
        if pending {
            state.pending = None;
        }
        if current {
            state.clear_current();
        }
        let selected = state.active.then(|| state.selected().cloned()).flatten();
        drop(state);
        self.changed.notify_one();
        self.available.notify_waiters();
        if let Some(selected) = selected {
            selected.request_keyframe();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media::vp8::Vp8FrameMetadata;
    use rtc_shared::time::SystemInstant;
    use std::time::Duration;

    fn temporal_frame(
        epoch: Instant,
        n: u64,
        tid: Option<u8>,
        sync: bool,
        keyframe: bool,
        bytes: usize,
    ) -> EncodedFrame {
        EncodedFrame {
            bytes: vec![n as u8; bytes],
            presentation_time: epoch + Duration::from_millis(n),
            keyframe,
            vp8: Some(Vp8FrameMetadata {
                temporal_id: tid,
                layer_sync: sync,
                ..Default::default()
            }),
        }
    }

    #[tokio::test]
    async fn reader_absorbs_a_burst_and_requests_recovery_after_overflow() {
        let epoch = Instant::now();
        let video = Video::new(SourceTime::local(epoch, SystemInstant::now(epoch)), Arc::new(Notify::new()));
        let reader = video.subscribe();
        let healthy = video.subscribe();
        for n in 1..=12 {
            let size = if n == 1 { 380_000 } else { 14_000 };
            video.write(temporal_frame(epoch, n, None, false, n == 1, size));
            assert_eq!(healthy.recv().await.unwrap().bytes[0], n as u8);
        }
        for n in 1..=12 {
            assert_eq!(reader.recv().await.unwrap().bytes[0], n);
        }

        let requests = video.requests();
        let before_overflow = *requests.borrow();
        for n in 13..=17 {
            video.write(temporal_frame(epoch, n, None, false, n == 13, super::super::MAX_AU / 3));
            assert_eq!(healthy.recv().await.unwrap().bytes[0], n as u8);
        }
        assert_eq!(
            *requests.borrow(),
            before_overflow,
            "the producer does not request an IDR"
        );
        let mut recovery = std::pin::pin!(reader.recv_with_source());
        assert!(futures_util::poll!(recovery.as_mut()).is_pending());
        assert_eq!(
            *requests.borrow(),
            before_overflow + 1,
            "the consumer requests recovery immediately"
        );

        video.write(temporal_frame(epoch, 18, None, false, true, 128));
        let (source, frame) = recovery.await.unwrap();
        assert!(source.same(&video));
        assert!(frame.keyframe);
        assert_eq!(frame.presentation_time, epoch + Duration::from_millis(18));
        assert_eq!(frame.bytes[0], 18);

        video.write(temporal_frame(epoch, 19, None, false, true, super::super::MAX_AU));
        video.write(temporal_frame(epoch, 20, None, false, false, 128));
        assert_eq!(reader.recv().await.unwrap().bytes[0], 19);
        assert_eq!(reader.recv().await.unwrap().bytes[0], 20);
        video.write(temporal_frame(epoch, 21, None, false, false, 128));
        assert_eq!(reader.recv().await.unwrap().bytes[0], 21);
    }

    #[cfg(feature = "capture")]
    #[tokio::test]
    async fn sustained_cpu_returns_only_the_presented_reader_at_a_current_h264_keyframe() -> Result<()> {
        use crate::capture::{ActualEncoderExecution, EncoderImplementation, LimitationObservation, LimitationReading, VideoCodec};
        crate::diagnostics::install()?;
        let epoch = Instant::now();
        let time = SourceTime::local(epoch, SystemInstant::now(epoch));
        let floor = Video::new(time.clone(), Arc::new(Notify::new()));
        floor.set_codec(RtpCodec::h264([0x42, 0xe0, 0x1f]))?;
        let av1 = Video::new(time, floor.changed());
        let format = VideoCodec::Av1.matching_format();
        av1.set_codec(format.clone())?;
        let record = Arc::new(Mutex::new(LimitationReading {
            encoder: 1,
            observation: LimitationObservation { processing_since: Some(0), ..Default::default() },
        }));
        let observed = record.clone();
        av1.attach_limitation_reader(move || Some(*observed.lock().unwrap()));
        let execution = Arc::new(Mutex::new(None));
        let observed = execution.clone();
        av1.attach_implementation_reader(move || {
            observed.lock().unwrap().map(|execution| EncoderImplementation { provider: None, execution })
        });
        let input = av1.subscribe();
        let sibling = av1.subscribe();
        input.mark_trial();
        av1.write(temporal_frame(epoch, 3, None, true, true, 8));
        input.recv().await.unwrap();
        input.sent_trial_packet(&av1, format);
        assert!(input.promote_trial());
        let output = uuid::Uuid::new_v4();
        let observe = |at_ceiling: bool| {
            input.observe_cpu_return(&floor, output, at_ceiling, at_ceiling.then_some(4_000_000), || true);
        };
        observe(false);
        record.lock().unwrap().observation.durations.cpu = 40_000;
        observe(false);
        assert!(!floor.needed());
        *execution.lock().unwrap() = Some(ActualEncoderExecution::Hardware);
        observe(false);
        record.lock().unwrap().observation.durations.cpu += 40_000;
        observe(false);
        assert!(!floor.needed());
        *execution.lock().unwrap() = Some(ActualEncoderExecution::Software);
        observe(false);
        // A below-ceiling bandwidth interval breaks the run even when processing held.
        record.lock().unwrap().observation.durations.bandwidth += 40_000;
        observe(false);
        assert!(!floor.needed());
        // The restored grant cannot reattribute time before the previous reading.
        record.lock().unwrap().observation.durations.bandwidth += 40_000;
        observe(true);
        assert!(!floor.needed());
        // At the ceiling, FrameDropper's displayed reason can overlap an unbroken CPU run.
        record.lock().unwrap().observation.durations.cpu += 19_999;
        record.lock().unwrap().observation.durations.bandwidth += 20_000;
        observe(true);
        observe(true);
        assert!(!floor.needed());
        record.lock().unwrap().observation.durations.bandwidth += 1;
        observe(true);
        assert!(floor.needed());
        // A return that relied on full grant is withdrawn before the next encoder tick.
        observe(false);
        floor.write(temporal_frame(epoch, 2, None, true, true, 8));
        assert!(!floor.needed());
        assert!(input.wants_picture());
        // Pure CPU limitation can still return without evidence of full grant.
        record.lock().unwrap().observation.durations.cpu += 40_000;
        observe(false);
        assert!(floor.needed());
        // A child restart after the request invalidates the pending return before its IDR.
        record.lock().unwrap().encoder = 2;
        floor.write(temporal_frame(epoch, 2, None, true, true, 8));
        assert!(!floor.needed());
        assert!(input.wants_picture());
        observe(false);
        record.lock().unwrap().observation.durations.cpu += 40_000;
        observe(false);
        assert!(floor.needed());
        *execution.lock().unwrap() = Some(ActualEncoderExecution::Hardware);
        floor.write(temporal_frame(epoch, 2, None, true, true, 8));
        assert!(!floor.needed());
        assert!(input.wants_picture());
        *execution.lock().unwrap() = Some(ActualEncoderExecution::Software);
        observe(false);
        record.lock().unwrap().observation.durations.cpu += 40_000;
        observe(false);
        assert!(floor.needed());
        // Processing recovered after the request without advancing the diagnostic durations.
        record.lock().unwrap().observation.processing_since = None;
        floor.write(temporal_frame(epoch, 2, None, true, true, 8));
        assert!(!floor.needed());
        assert!(input.wants_picture());
        {
            let mut record = record.lock().unwrap();
            record.observation.processing_since = Some(record.observation.durations.counted());
        }
        observe(true);
        record.lock().unwrap().observation.durations.bandwidth += 40_000;
        observe(true);
        assert!(floor.needed());
        floor.write(temporal_frame(epoch, 2, None, false, false, 8));
        assert!(input.wants_picture());
        // The live encodings can produce independent frames at the same source time.
        floor.write(temporal_frame(epoch, 3, None, true, true, 8));
        assert!(!input.wants_picture());
        assert!(input.recv_with_source().await.unwrap().0.same(&floor));
        assert!(sibling.recv_with_source().await.unwrap().0.same(&av1));

        let mut bytes = Vec::new();
        crate::diagnostics::snapshot().write_archive(
            &mut bytes, "test", "test", "fixture", crate::diagnostics::ExportOptions::default(),
        )?;
        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes))?;
        let events = serde_json::Deserializer::from_reader(archive.by_name("events.ndjson")?)
            .into_iter::<serde_json::Value>();
        let output = output.to_string();
        let mut facts = Vec::new();
        for event in events {
            let event = event?;
            let Some(message) = event["message"].as_str() else { continue; };
            let Ok(fact) = serde_json::from_str::<serde_json::Value>(message) else { continue; };
            if fact["output"] == output {
                facts.push(fact);
            }
        }

        let stages: Vec<_> = facts.iter().map(|fact| fact["event"].as_str().unwrap()).collect();
        assert_eq!(stages, [
            "video_cpu_return_requested", // Grant withdrawn.
            "video_cpu_return_requested", // Encoder replaced.
            "video_cpu_return_requested", // Execution changed.
            "video_cpu_return_requested", // Processing recovered.
            "video_cpu_return_requested",
            "video_cpu_return_committed",
        ]);
        let decision = &facts[4];
        assert_eq!(decision["processingWindowMs"], 40_000);
        assert_eq!(decision["bandwidthOverlapMs"], 40_000);
        assert_eq!(decision["allocationEncoderBps"], 4_000_000);
        assert_eq!(facts[5]["encoderId"], decision["encoderId"]);
        Ok(())
    }

    #[test]
    fn hevc_feed_retains_announced_level() -> Result<()> {
        let epoch = Instant::now();
        let video = Video::new(
            SourceTime::local(epoch, SystemInstant::now(epoch)),
            Arc::new(Notify::new()),
        );
        let format = |level| super::super::hevc::format(0, 1, 0, level);
        let announced = format(120);
        video.set_codec(announced.clone())?;
        video.set_codec(format(93))?;
        let error = video.set_codec(format(123)).unwrap_err().to_string();
        assert!(error.contains(r#""level-id":120"#));
        assert!(error.contains(r#""level-id":123"#));
        assert_eq!(video.codec(), Some(&announced));
        Ok(())
    }

    #[cfg(feature = "capture")]
    #[tokio::test]
    async fn presented_frames_follow_the_live_receiver_envelope() -> Result<()> {
        let epoch = Instant::now();
        let video = Video::new(
            SourceTime::local(epoch, SystemInstant::now(epoch)),
            Arc::new(Notify::new()),
        );
        let input = video.subscribe();
        let av1 = |level: u8, tier: u8| RtpCodec {
            mime_type: "video/AV1".into(),
            clock_rate: 90000,
            sdp_fmtp_line: format!("profile=0;level-idx={level};tier={tier}"),
            ..Default::default()
        };
        let actual = av1(8, 1);
        let accepted = av1(5, 0);
        video.set_codec(actual.clone())?;
        input.mark_trial();
        video.write(temporal_frame(epoch, 1, None, true, true, 8));
        input.recv_with_source().await.unwrap();
        assert!(!input.promote_trial()); // The keyframe has not been sent yet.
        assert!(input.accepts_trial_packet(&video, &actual, &accepted));
        input.sent_trial_packet(&video, accepted.clone());
        assert!(input.promote_trial());
        assert!(input.accepts_trial_packet(&video, &actual, &accepted));
        assert!(input.accepts_trial_packet(&video, &actual, &av1(6, 0)));
        assert!(!input.accepts_trial_packet(&video, &actual, &av1(4, 0)));
        assert!(!input.accepts_trial_packet(&video, &actual, &RtpCodec::h264([0x42, 0xe0, 0x1f])));
        Ok(())
    }
    #[cfg(feature = "capture")]
    #[tokio::test]
    async fn proved_av1_output_adopts_same_format_pool_worker_at_its_keyframe() -> Result<()> {
        enum Receipt {
            BeforeHandoff,
            DuringUnstartedHandoff,
            AfterHandoff,
            Unacknowledged,
        }
        for receipt in [
            Receipt::BeforeHandoff,
            Receipt::DuringUnstartedHandoff,
            Receipt::AfterHandoff,
            Receipt::Unacknowledged,
        ] {
            let epoch = Instant::now();
            let time = SourceTime::local(epoch, SystemInstant::now(epoch));
            let changed = Arc::new(Notify::new());
            let first = Video::new(time.clone(), changed.clone());
            let shared = Video::new(time.clone(), changed.clone());
            let fresh = Video::new(time, changed);
            let format = |level| super::super::av1::OperatingPoint { profile: 0, level, tier: 0 }.rtp();
            let actual = format(8);
            let remote = format(5);
            let formats: Arc<[super::super::RtpCodecParameters]> = vec![super::super::RtpCodecParameters {
                rtp_codec: remote.clone(), payload_type: 45,
            }].into();
            let request = (crate::capture::VideoCodec::Av1, std::num::NonZeroU32::new(5_000_000).unwrap());
            let input = first.subscribe();
            first.set_codec(actual.clone())?;
            input.mark_trial();
            first.write(temporal_frame(epoch, 1, None, true, true, 10));
            input.recv_with_source().await.unwrap();
            input.sent_trial_packet(&first, remote.clone());
            if matches!(receipt, Receipt::BeforeHandoff) {
                assert!(input.promote_trial());
            }

            if !matches!(receipt, Receipt::DuringUnstartedHandoff) {
                shared.set_codec(actual.clone())?;
            }
            input.select_format(&shared, true, None, Some((&formats, request, false)))?;
            if matches!(receipt, Receipt::DuringUnstartedHandoff) {
                assert!(input.promote_trial());
                assert!(input.presented_feed().is_some_and(|feed| feed.same(&first)));
                shared.set_codec(actual.clone())?;
            }
            shared.write(temporal_frame(epoch, 2, None, true, false, 10));
            assert_ne!(input.permits_write(&shared), Some(true));
            shared.write(temporal_frame(epoch, 3, None, true, true, 10));
            assert_eq!(input.permits_write(&shared), Some(true));
            assert!(input.recv_with_source().await.unwrap().0.same(&shared));
            assert!(input.accepts_trial_packet(&shared, &actual, &remote));
            if matches!(receipt, Receipt::AfterHandoff) {
                assert!(input.promote_trial());
            }
            if matches!(receipt, Receipt::Unacknowledged) {
                assert!(input.is_optional_trial());
            } else {
                assert!(input.presented_feed().is_some_and(|feed| feed.same(&shared)));
            }
            assert_eq!(input.permits_write(&first), None);

            // An unstarted worker's actual sequence header becomes known only at its first AU.
            input.select_format(&fresh, true, None, Some((&formats, request, false)))?;
            fresh.set_codec(format(9))?;
            assert!(!input.promote_trial());
            fresh.write(temporal_frame(epoch, 4, None, true, true, 10));
            if matches!(receipt, Receipt::Unacknowledged) {
                assert!(input.is_closed());
                assert!(input.recv_with_source().await.is_none());
                assert!(input.closed_error().is_some());
            } else {
                assert!(!input.wants_picture());
                assert!(!input.is_closed());
            }
            assert_eq!(input.permits_write(&fresh), None);
        }
        Ok(())
    }
    #[tokio::test]
    async fn a_carrier_return_commits_only_a_new_independent_floor_frame() -> Result<()> {
        for live in [true, false] {
            let epoch = Instant::now();
            let time = SourceTime::local(epoch, SystemInstant::now(epoch));
            let notify = Arc::new(Notify::new());
            let picture = Video::new(time.clone(), notify.clone());
            let floor = Video::new(time.clone(), notify.clone());
            let replacement = Video::new(time, notify);
            let input = picture.subscribe();
            input.mark_trial();
            picture.write(temporal_frame(epoch, 100, None, true, true, 10));
            input.recv_with_source().await.unwrap();
            input.sent_trial_packet(&picture, RtpCodec::default());
            assert!(input.promote_trial());

            input.select_ordinary_return(&picture, &floor, live)?;
            assert!(input.returning_ordinary());
            assert_eq!(input.permits_write(&picture), live.then_some(true));
            floor.write(temporal_frame(epoch, 49, None, true, true, 10));
            floor.write(temporal_frame(epoch, 101, None, true, false, 10));
            assert!(input.returning_ordinary());
            assert_eq!(input.permits_write(&floor), None);

            let layers = Layers::new(vec!["q".into(), "h".into()]);
            layers.insert("h".into(), replacement.clone());
            Supply::new(layers.snapshot(), |_| true).select(&input, EncodingDemand::Original, Instant::now())?;
            floor.write(temporal_frame(epoch, 102, None, true, true, 10));
            assert!(input.returning_ordinary());
            replacement.write(temporal_frame(epoch, 99, None, true, true, 10));
            if !live {
                assert!(input.returning_ordinary());
                assert_eq!(input.permits_write(&replacement), None);
                replacement.write(temporal_frame(epoch, 103, None, true, true, 10));
            }
            assert!(!input.returning_ordinary());
            assert!(input.recv_with_source().await.unwrap().0.same(&replacement));
            assert!(input.presented_feed().is_none());
            assert_eq!(input.permits_write(&replacement), Some(false));
            assert_eq!(input.permits_write(&picture), None);
        }
        Ok(())
    }

    #[tokio::test]
    async fn picture_proof_cannot_authorize_a_non_pool_replacement() -> Result<()> {
        let epoch = Instant::now();
        let time = SourceTime::local(epoch, SystemInstant::now(epoch));
        let notify = Arc::new(Notify::new());
        let first = Video::new(time.clone(), notify.clone());
        let next = Video::new(time.clone(), notify.clone());
        let floor = Video::new(time, notify);
        let input = first.subscribe();
        let pending = first.subscribe();
        input.mark_trial();
        pending.mark_trial();
        first.write(temporal_frame(epoch, 1, None, true, true, 10));
        for reader in [&input, &pending] {
            reader.recv_with_source().await.unwrap();
            reader.sent_trial_packet(&first, RtpCodec::default());
        }
        assert!(pending.select(&next, true).is_err());
        assert!(pending.recv_with_source().await.is_none());
        assert!(pending.closed_error().is_some());
        pending.close();
        assert!(pending.closed_error().is_some());
        assert!(input.promote_trial());
        assert_eq!(input.permits_write(&first), Some(true));
        assert!(input.select(&next, true).is_err());
        assert_eq!(input.permits_write(&first), None);
        assert_eq!(input.permits_write(&next), None);
        assert!(!input.wants_picture());
        input.select(&floor, true)?;
        floor.write(temporal_frame(epoch, 2, None, true, true, 10));
        assert!(input.recv_with_source().await.unwrap().0.same(&floor));
        assert_eq!(input.permits_write(&floor), Some(false));
        Ok(())
    }

    #[tokio::test]
    async fn temporal_handoff_uses_sync_frames_and_keeps_siblings_independent() -> Result<()> {
        let epoch = Instant::now();
        let time = SourceTime::local(epoch, SystemInstant::now(epoch));
        let video = Video::new(time.clone(), Arc::new(Notify::new()));
        let selected = video.subscribe();
        let healthy = video.subscribe();
        let slow = video.subscribe();
        selected.select_temporal(&video, true, Some(0))?;
        video.write(temporal_frame(epoch, 1, Some(0), false, true, 20));
        for input in [&selected, &healthy, &slow] {
            assert_eq!(input.recv().await.unwrap().bytes[0], 1);
        }
        selected.select_temporal(&video, false, Some(3))?;
        // A non-adjacent Y cannot restore the missing intermediate dependency.
        for (n, tid, sync, delivered) in [
            (2, 2, true, false),
            (3, 1, false, false),
            (4, 1, true, true),
            (5, 2, false, false),
            (6, 2, true, true),
            (7, 3, true, true),
        ] {
            video.write(temporal_frame(epoch, n, Some(tid), sync, false, 20));
            assert_eq!(healthy.recv().await.unwrap().bytes[0], n as u8);
            if delivered {
                assert_eq!(selected.recv().await.unwrap().bytes[0], n as u8);
            } else {
                assert!(selected.state.lock().unwrap().queue.is_empty());
            }
        }
        assert!(slow.state.lock().unwrap().queue.len() > 1);
        let mut unclassified = temporal_frame(epoch, 7, None, false, false, 20);
        unclassified.presentation_time += Duration::from_micros(500);
        video.write(unclassified);
        assert_eq!(
            selected.recv().await.unwrap().bytes[0],
            7,
            "T3 is the full RFC temporal range, even after adjacent Y upgrades"
        );
        healthy.recv().await.unwrap();
        selected.select_temporal(&video, false, Some(0))?;
        video.write(temporal_frame(epoch, 8, Some(2), false, false, 20));
        assert!(selected.state.lock().unwrap().queue.is_empty());
        healthy.recv().await.unwrap();
        video.write(temporal_frame(epoch, 9, Some(0), false, false, 20));
        assert_eq!(selected.recv().await.unwrap().bytes[0], 9);
        healthy.recv().await.unwrap();
        selected.select_temporal(&video, false, Some(2))?;
        video.write(temporal_frame(epoch, 10, Some(0), false, true, 20));
        for input in [&selected, &healthy, &slow] {
            assert_eq!(input.recv().await.unwrap().bytes[0], 10);
        }
        assert_eq!(selected.state.lock().unwrap().temporal.current, Some(2));

        let replacement = Video::new(time, Arc::new(Notify::new()));
        selected.select_temporal(&replacement, false, Some(0))?;
        let requests = replacement.requests();
        let before = *requests.borrow();
        selected.select_temporal(&replacement, false, Some(1))?;
        selected.select_temporal(&replacement, false, Some(0))?;
        assert_eq!(
            *requests.borrow(),
            before,
            "a changed temporal budget does not re-request the same pending IDR"
        );
        video.write(temporal_frame(epoch, 11, Some(2), false, false, 20));
        assert_eq!(
            selected.recv().await.unwrap().bytes[0],
            11,
            "pending feed target does not filter the incumbent"
        );
        replacement.write(temporal_frame(epoch, 12, Some(0), false, false, 20));
        assert!(selected.state.lock().unwrap().queue.is_empty());
        replacement.write(temporal_frame(epoch, 13, Some(0), false, true, 20));
        assert_eq!(selected.recv().await.unwrap().bytes[0], 13);
        replacement.write(temporal_frame(epoch, 14, Some(1), true, false, 20));
        assert!(selected.state.lock().unwrap().queue.is_empty());
        selected.close();
        healthy.close();
        slow.close();
        assert!(!video.needed() && !replacement.needed());
        Ok(())
    }

    #[tokio::test]
    async fn temporal_dropped_downswitch_survives_a_target_increase() -> Result<()> {
        let epoch = Instant::now();
        let video = Video::new(
            SourceTime::local(epoch, SystemInstant::now(epoch)),
            Arc::new(Notify::new()),
        );
        let input = video.subscribe();
        video.write(temporal_frame(epoch, 1, Some(0), false, true, 20));
        input.recv().await.unwrap();
        input.select_temporal(&video, false, Some(0))?;
        video.write(temporal_frame(epoch, 2, Some(2), false, false, 20));
        video.write(temporal_frame(epoch, 3, Some(1), false, false, 20));
        assert!(input.state.lock().unwrap().queue.is_empty());
        // The budget rises before the next T0. Already discarded dependencies
        // cannot be restored by raising the target; T1 still needs a sync AU.
        input.select_temporal(&video, false, Some(1))?;
        video.write(temporal_frame(epoch, 4, Some(1), false, false, 20));
        assert!(input.state.lock().unwrap().queue.is_empty());
        video.write(temporal_frame(epoch, 5, Some(1), true, false, 20));
        assert_eq!(input.recv().await.unwrap().bytes[0], 5);
        input.close();
        Ok(())
    }

    #[tokio::test]
    async fn inactive_idle_selection_resumes_on_a_positive_grant() -> Result<()> {
        let epoch = Instant::now();
        let time = SourceTime::local(epoch, SystemInstant::now(epoch));
        let selected = Video::new(time.clone(), Arc::new(Notify::new()));
        let other = Video::new(time, Arc::new(Notify::new()));
        let input = selected.subscribe();
        selected.write(temporal_frame(epoch, 1, Some(0), false, true, 20));
        input.recv().await.unwrap();
        let start = selected.0.rate.lock().unwrap().start.unwrap();
        selected.rates(start + Duration::from_secs(1));
        let idle = start + Duration::from_secs(2);
        assert_eq!(selected.rates(idle).full, Some(0));
        let inventory = [&other, &selected];
        input.select_available(inventory.into_iter(), EncodingDemand::Paused, idle)?;
        let requests = selected.requests();
        let before = *requests.borrow();
        input.select_available(inventory.into_iter(), EncodingDemand::Limited(0), idle)?;
        assert!(!input.state.lock().unwrap().active);
        input.select_available(inventory.into_iter(), EncodingDemand::Limited(1000), idle)?;
        assert!(input.state.lock().unwrap().active);
        assert!(input
            .state
            .lock()
            .unwrap()
            .selected()
            .unwrap()
            .same(&selected));
        assert!(*requests.borrow() > before);
        let resumed = *requests.borrow();
        input.select_available(inventory.into_iter(), EncodingDemand::Original, idle)?;
        assert_eq!(
            *requests.borrow(),
            resumed,
            "an active static feed needs no repeated PLI"
        );
        selected.write(temporal_frame(epoch, 2, Some(0), false, true, 20));
        assert_eq!(input.recv().await.unwrap().bytes[0], 2);
        let unknown = selected.0.rate.lock().unwrap().start.unwrap();
        assert_eq!(selected.rates(unknown).full, None);
        input.select_available(inventory.into_iter(), EncodingDemand::Paused, unknown)?;
        input.select_available(inventory.into_iter(), EncodingDemand::Original, unknown)?;
        assert!(input.state.lock().unwrap().active);
        input.select_available(std::iter::empty(), EncodingDemand::Original, unknown)?;
        assert!(
            !input.state.lock().unwrap().active,
            "no inventory means no available feed"
        );
        input.close();
        Ok(())
    }

    #[tokio::test]
    async fn temporal_unknown_metadata_keeps_full_cost_and_requires_independent_recovery(
    ) -> Result<()> {
        let epoch = Instant::now();
        let video = Video::new(
            SourceTime::local(epoch, SystemInstant::now(epoch)),
            Arc::new(Notify::new()),
        );
        let input = video.subscribe();
        input.select_temporal(&video, true, Some(0))?;
        video.write(temporal_frame(epoch, 1, Some(0), false, true, 1000));
        input.recv().await.unwrap();
        video.write(temporal_frame(epoch, 2, None, false, false, 1000));
        video.write(temporal_frame(epoch, 3, Some(0), false, false, 1000));
        assert!(input.state.lock().unwrap().queue.is_empty());
        assert!(input.state.lock().unwrap().waiting_keyframe);
        let start = video.0.rate.lock().unwrap().start.unwrap();
        let rates = video.rates(start + Duration::from_secs(1));
        assert_eq!(rates.full, Some(3 * 1012 * 8));
        assert!(rates.temporal.iter().all(Option::is_none));
        assert!(rates.fit(2 * 1012 * 8).is_none());
        input.select(&video, false)?;
        video.write(temporal_frame(epoch, 4, None, false, true, 1000));
        assert_eq!(input.recv().await.unwrap().bytes[0], 4);
        let mut plain = temporal_frame(epoch, 5, None, false, false, 1000);
        plain.vp8 = None;
        video.write(plain);
        assert_eq!(input.recv().await.unwrap().bytes[0], 5);
        input.close();
        Ok(())
    }

    #[tokio::test]
    async fn temporal_costs_use_one_window_and_bound_terminal_and_transit_grants() -> Result<()> {
        let epoch = Instant::now();
        let time = SourceTime::local(epoch, SystemInstant::now(epoch));
        let q = Video::new(time.clone(), Arc::new(Notify::new()));
        let h = Video::new(time, Arc::new(Notify::new()));
        // Exact bins use the same packet-overhead accounting as full feed cost.
        for (tid, bytes) in [(0, 1000), (1, 2000), (2, 3000), (3, 4000)] {
            q.write(temporal_frame(
                epoch,
                u64::from(tid),
                Some(tid),
                false,
                tid == 0,
                bytes,
            ));
            h.write(temporal_frame(
                epoch,
                u64::from(tid),
                Some(tid),
                false,
                tid == 0,
                bytes * 10,
            ));
        }
        // Align only the controlled observation boundary, not frame timestamps.
        q.0.rate.lock().unwrap().start = Some(epoch);
        h.0.rate.lock().unwrap().start = Some(epoch);
        let now = epoch + Duration::from_secs(1);
        let qr = q.rates(now);
        assert_eq!(
            qr.temporal,
            [Some(8096), Some(24288), Some(48576), Some(80960)]
        );
        assert_eq!(qr.full, Some(80960));
        assert_eq!(qr.fit(25_000).unwrap().temporal, Some(1));
        let layers = Layers::new(vec!["q".into(), "h".into()]);
        layers.insert("q".into(), q.clone());
        layers.insert("h".into(), h.clone());
        let terminal = h.subscribe();
        Supply(layers.snapshot()).select(&terminal, EncodingDemand::Limited(25_000), now)?;
        q.write(temporal_frame(epoch, 10, Some(0), false, true, 10));
        assert_eq!(terminal.recv().await.unwrap().bytes[0], 10);
        assert_eq!(terminal.state.lock().unwrap().temporal.target, Some(1));
        q.write(temporal_frame(epoch, 11, Some(2), false, false, 10));
        assert!(terminal.state.lock().unwrap().queue.is_empty());
        let qi = q.subscribe();
        let hi = h.subscribe();
        let inputs = vec![("q".into(), qi.clone()), ("h".into(), hi.clone())];
        Supply(layers.snapshot()).supply(&inputs, EncodingDemand::Limited(25_000), now)?;
        assert_eq!(
            qi.state.lock().unwrap().pending.as_ref().unwrap().temporal,
            Some(1)
        );
        assert!(!hi.state.lock().unwrap().active);
        Supply(layers.snapshot()).supply(&inputs, EncodingDemand::Limited(170_000), now)?;
        // Full q leaves 89,040; only h T0 (80,864) fits that remainder.
        assert_eq!(
            qi.state.lock().unwrap().pending.as_ref().unwrap().temporal,
            None
        );
        assert_eq!(
            hi.state.lock().unwrap().pending.as_ref().unwrap().temporal,
            Some(0)
        );
        assert!(qi.state.lock().unwrap().active && hi.state.lock().unwrap().active);
        // The allocator owns admission: a positive grant that fits nothing
        // still carries the cheapest representation instead of no video.
        Supply(layers.snapshot()).supply(&inputs, EncodingDemand::Limited(1), now)?;
        assert_eq!(
            qi.state.lock().unwrap().pending.as_ref().unwrap().temporal,
            Some(0)
        );
        assert!(qi.state.lock().unwrap().active && !hi.state.lock().unwrap().active);
        // Quality order does not constrain the observed bitrate of each RID.
        let inverted = Layers::new(vec!["q".into(), "h".into()]);
        inverted.insert("q".into(), h.clone());
        inverted.insert("h".into(), q.clone());
        let expensive = h.subscribe();
        let cheap = q.subscribe();
        let inverted_inputs = vec![("q".into(), expensive.clone()), ("h".into(), cheap.clone())];
        let inverted = Supply(inverted.snapshot());
        let floor = inverted.floor(now).unwrap() as u32;
        assert_eq!(floor, 8096);
        for budget in [floor, 1] {
            inverted.supply(&inverted_inputs, EncodingDemand::Limited(budget), now)?;
            assert!(!expensive.state.lock().unwrap().active);
            let state = cheap.state.lock().unwrap();
            assert!(state.active);
            assert_eq!(state.pending.as_ref().unwrap().temporal, Some(0));
        }
        Supply(layers.snapshot()).select(&terminal, EncodingDemand::Limited(1), now)?;
        {
            let state = terminal.state.lock().unwrap();
            assert!(state.active && state.current.as_ref().unwrap().same(&q));
            assert_eq!(state.temporal.target, Some(0));
        }
        // Idle samples preserve selection; resumption reopens the shared window.
        let idle = now + Duration::from_secs(2);
        q.rates(idle);
        h.rates(idle);
        let idle = idle + Duration::from_secs(2);
        assert_eq!(q.rates(idle).full, Some(0));
        assert_eq!(h.rates(idle).full, Some(0));
        Supply(layers.snapshot()).supply(&inputs, EncodingDemand::Limited(25_000), idle)?;
        assert!(
            qi.state.lock().unwrap().active && !hi.state.lock().unwrap().active,
            "an unread static feed gets one bootstrap grant, not every RID at once"
        );
        let late = Video::new(h.time(), Arc::new(Notify::new()));
        layers.insert("h".into(), late.clone());
        Supply(layers.snapshot()).supply(&inputs, EncodingDemand::Limited(25_000), idle)?;
        assert!(hi
            .state
            .lock()
            .unwrap()
            .pending
            .as_ref()
            .unwrap()
            .video
            .same(&late));
        qi.close();
        hi.close();
        terminal.close();
        Ok(())
    }

    #[test]
    fn original_video_rate_uses_arrival_and_preserves_unknown_idle_resume() {
        let epoch = Instant::now();
        let video = Video::new(
            SourceTime::local(epoch, SystemInstant::now(epoch)),
            Arc::new(Notify::new()),
        );
        assert_eq!(video.bitrate(epoch), None);
        video.write(EncodedFrame {
            vp8: None,
            bytes: vec![1],
            presentation_time: epoch + Duration::from_secs(9377),
            keyframe: true,
        });
        let arrived = video.0.rate.lock().unwrap().start.unwrap();
        assert_eq!(video.bitrate(arrived), None);
        assert_eq!(video.bitrate(arrived + Duration::from_secs(1)), Some(104));
        assert_eq!(video.payload_bitrate(arrived + Duration::from_secs(1)), Some(8));
        assert_eq!(video.bitrate(arrived + Duration::from_secs(2)), Some(0));
        video.write(EncodedFrame {
            vp8: None,
            bytes: vec![1],
            presentation_time: epoch + Duration::from_secs(9378),
            keyframe: true,
        });
        let resumed = video.0.rate.lock().unwrap().start.unwrap();
        assert_eq!(video.bitrate(resumed), None);
        assert_eq!(video.bitrate(resumed + Duration::from_secs(1)), Some(104));
    }

    #[tokio::test]
    async fn paused_input_preserves_selection_and_adopts_only_a_fresh_idr() -> Result<()> {
        let epoch = Instant::now();
        let time = SourceTime::local(epoch, SystemInstant::now(epoch));
        let changed = Arc::new(Notify::new());
        let high = Video::new(time.clone(), changed.clone());
        let low = Video::new(time.clone(), changed);
        let input = high.subscribe();
        let frame = |n, keyframe| EncodedFrame {
            vp8: None,
            bytes: vec![n as u8],
            presentation_time: epoch + Duration::from_millis(n),
            keyframe,
        };
        high.write(frame(1, true));
        assert_eq!(input.recv().await.unwrap().bytes, vec![1]);
        high.write(frame(2, false));
        input.set_active(false);
        assert!(!high.needed());
        let requests = high.requests();
        let before = *requests.borrow();
        input.request_keyframe();
        high.write(frame(3, true));
        {
            let recv = input.recv();
            tokio::pin!(recv);
            assert!(futures_util::poll!(recv).is_pending());
        }
        assert_eq!(*requests.borrow(), before, "paused input emits no PLI");
        input.set_active(true);
        assert!(*requests.borrow() > before);
        high.write(frame(4, false));
        {
            let recv = input.recv();
            tokio::pin!(recv);
            assert!(futures_util::poll!(recv).is_pending());
        }
        high.write(frame(5, true));
        assert_eq!(input.recv().await.unwrap().bytes, vec![5]);

        input.set_active(false);
        let low_requests = low.requests();
        let before = *low_requests.borrow();
        input.select(&low, true)?;
        input.select(&low, true)?;
        assert_eq!(*low_requests.borrow(), before);
        input.set_active(true);
        assert!(
            *low_requests.borrow() > before,
            "resume requests the pending encoding"
        );
        low.write(frame(4, true)); // A static image older than the sender clock.
        low.write(frame(6, false));
        high.write(frame(7, true));
        {
            let recv = input.recv();
            tokio::pin!(recv);
            assert!(futures_util::poll!(recv).is_pending());
        }
        low.write(frame(8, true));
        assert_eq!(input.recv().await.unwrap().bytes, vec![8]);
        assert!(!high.needed());
        input.select(&low, true)?;

        input.select(&high, false)?;
        input.select(&low, true)?;
        assert!(input.state.lock().unwrap().pending.is_none());
        input.select(&high, false)?;
        input.close();
        assert!(!high.needed() && !low.needed());
        assert!(input.recv().await.is_none());
        Ok(())
    }

    #[tokio::test]
    async fn required_handoff_keeps_its_last_output_boundary_and_optional_upgrade_keeps_playing(
    ) -> Result<()> {
        let epoch = Instant::now();
        let time = SourceTime::local(epoch, SystemInstant::now(epoch));
        let changed = Arc::new(Notify::new());
        let original = Video::new(time.clone(), changed.clone());
        let limited = Video::new(time, changed);
        let input = original.subscribe();
        let healthy = original.subscribe();
        let frame = |n, keyframe| EncodedFrame {
            vp8: None,
            bytes: vec![n],
            presentation_time: epoch + Duration::from_millis(u64::from(n)),
            keyframe,
        };
        original.write(frame(10, true));
        input.recv().await.unwrap();
        healthy.recv().await.unwrap();
        original.write(frame(20, false));
        input.select(&limited, true)?;
        assert!(!input.needs(&original));
        assert!(
            original.needed(),
            "the healthy consumer still owns its original feed"
        );
        original.write(frame(50, false));
        limited.write(frame(30, true));
        let adopted = input.recv().await.unwrap();
        assert_eq!(adopted.bytes, [30]);
        assert_eq!(adopted.presentation_time, epoch + Duration::from_millis(30));
        assert_eq!(healthy.recv().await.unwrap().bytes, [20]);
        assert_eq!(healthy.recv().await.unwrap().bytes, [50]);

        input.select(&original, false)?;
        let mut stale = frame(20, true);
        stale.presentation_time = epoch - Duration::from_millis(30); // 60ms behind.
        original.write(stale);
        limited.write(frame(40, false));
        assert_eq!(input.recv().await.unwrap().bytes, [40]);
        original.write(frame(60, true));
        assert_eq!(input.recv().await.unwrap().bytes, [60]);
        assert!(!limited.needed());

        input.select(&limited, true)?;
        input.select(&original, false)?;
        original.write(frame(70, false));
        {
            let recv = input.recv();
            tokio::pin!(recv);
            assert!(
                futures_util::poll!(recv).is_pending(),
                "cancelled handoff needs a new IDR"
            );
        }
        original.write(frame(80, true));
        assert_eq!(input.recv().await.unwrap().bytes, [80]);
        input.close();
        healthy.close();
        Ok(())
    }

    #[tokio::test]
    async fn encoding_failure_follows_actual_adoption_and_required_pending() -> Result<()> {
        let epoch = Instant::now();
        let time = SourceTime::local(epoch, SystemInstant::now(epoch));
        let changed = Arc::new(Notify::new());
        let low = Video::new(time.clone(), changed.clone());
        let high = Video::new(time.clone(), changed.clone());
        let input = low.subscribe();
        let frame = |n| EncodedFrame {
            vp8: None,
            bytes: vec![n],
            presentation_time: epoch + Duration::from_millis(u64::from(n)),
            keyframe: true,
        };
        low.write(frame(1));
        input.recv().await.unwrap();
        input.select(&high, false)?;
        let mut low_requests = low.requests();
        assert!(
            !input.failed(&high),
            "a failed upgrade preserves the live limited encoder"
        );
        assert!(input.state.lock().unwrap().pending.is_none());
        assert!(low_requests.has_changed()?, "PLI returns to the incumbent");
        low_requests.borrow_and_update();
        low.write(frame(2));
        assert_eq!(input.recv().await.unwrap().bytes, [2]);

        // The replacement MFT owns a different Video, even for the same settings.
        let replacement = Video::new(time.clone(), changed.clone());
        input.select(&replacement, false)?;
        replacement.write(frame(3));
        assert!(
            !input.failed(&low),
            "an old failure queued before adoption cannot close the replacement"
        );
        assert!(!input.failed(&high));
        assert_eq!(input.recv().await.unwrap().bytes, [3]);

        let switching = low.subscribe();
        let sibling = high.subscribe();
        low.write(frame(4));
        switching.recv().await.unwrap();
        low.write(frame(5));
        switching.select(&high, false)?;
        let high_requests = high.requests();
        assert!(!switching.failed(&low), "pending high feed remains usable");
        assert!(high_requests.has_changed()?);
        assert!(switching.state.lock().unwrap().queue.is_empty());
        assert!(!sibling.failed(&low));
        high.write(frame(6));
        assert_eq!(switching.recv().await.unwrap().bytes, [6]);
        assert_eq!(sibling.recv().await.unwrap().bytes, [6]);
        assert!(!switching.failed(&low));
        assert!(switching.failed(&high));
        assert!(switching.state.lock().unwrap().is_closed());
        sibling.close();

        let required = Video::new(time.clone(), changed);
        input.select(&required, true)?;
        assert!(
            input.failed(&required),
            "a failed required lower-rate encoding retires only its Output"
        );
        assert!(input.recv().await.is_none());
        assert!(!replacement.needed());

        let paused = low.subscribe();
        low.write(frame(4));
        paused.recv().await.unwrap();
        paused.set_active(false);
        assert!(!low.needed()); // The producer retires this unused limited encoder.
        paused.select(&high, false)?;
        paused.set_active(true);
        assert!(
            paused.failed(&high),
            "resumption has no live incumbent to preserve after its encoder was retired"
        );
        assert!(paused.recv().await.is_none());

        #[cfg(feature = "capture")]
        {
            let supplied = low.subscribe();
            low.write(frame(5));
            supplied.recv().await.unwrap();
            supplied.select(&high, false)?;
            supplied.retire(&high);
            assert!(
                !supplied.is_closed(),
                "loss of an optional supplied upgrade must keep its RID reader"
            );
            low.write(frame(6));
            assert_eq!(supplied.recv().await.unwrap().bytes, [6]);

            supplied.select(&high, true)?;
            supplied.retire(&high);
            assert!(!supplied.is_closed());
            assert!(futures_util::poll!(Box::pin(supplied.recv())).is_pending());
            supplied.select(&high, true)?;
            high.write(frame(6));
            let mut dependent = frame(7);
            dependent.keyframe = false;
            high.write(dependent);
            assert!(
                futures_util::poll!(Box::pin(supplied.recv())).is_pending(),
                "recovery needs an independent frame after the last source PTS"
            );
            high.write(frame(8));
            assert_eq!(supplied.recv().await.unwrap().bytes, [8]);

            high.write(frame(9));
            supplied.retire(&high);
            assert!(!supplied.is_closed());
            assert!(
                futures_util::poll!(Box::pin(supplied.recv())).is_pending(),
                "retirement discards queued frames without ending the RID"
            );
            supplied.select(&high, true)?;
            high.write(frame(8));
            assert!(futures_util::poll!(Box::pin(supplied.recv())).is_pending());
            high.write(frame(10));
            assert_eq!(supplied.recv().await.unwrap().bytes, [10]);
            supplied.close();
        }
        Ok(())
    }
}
