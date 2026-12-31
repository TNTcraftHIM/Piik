//! The actual encoder instances and Input selections for one video source.
use super::{
    clock::SourceTime,
    video::{EncodingDemand, EncodingOrigin, Input, Video, VideoAllocation},
    H264Sps, RtpCodec, RtpCodecParameters, Source,
};
use crate::capture::{Encoding, EncodingControl, EncodingExecution, VideoCodec};
use anyhow::Result;
use futures_util::{stream::FuturesUnordered, StreamExt};
use std::{
    collections::HashMap,
    future::Future,
    pin::Pin,
    sync::{Arc, Weak},
    time::Instant,
};
use tokio::sync::{watch, Notify};
use uuid::Uuid;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum EncodingRequest {
    Forward,
    Encode(VideoCodec, std::num::NonZeroU32),
    Paused,
}

#[derive(Clone)]
pub(crate) struct VideoDemand {
    pub codecs: Arc<[RtpCodecParameters]>,
    pub can_receive_large_h264: bool,
    pub allocation: VideoAllocation,
    pub output: Uuid,
    pub rid: String,
    pub input: Weak<Input>,
    pub encoding: EncodingRequest,
    pub source: Option<Video>,
}
impl VideoDemand {
    pub fn accepts(&self, codec: &super::RtpCodec) -> bool {
        self.codecs
            .iter()
            .any(|format| super::compatible(codec, &format.rtp_codec))
    }
    fn key(&self) -> (Uuid, String) {
        (self.output, self.rid.clone())
    }
}
impl PartialEq for VideoDemand {
    fn eq(&self, other: &Self) -> bool {
        self.output == other.output
            && self.allocation == other.allocation
            && self.codecs == other.codecs
            && self.can_receive_large_h264 == other.can_receive_large_h264
            && self.rid == other.rid
            && self.input.ptr_eq(&other.input)
            && self.encoding == other.encoding
            && match (&self.source, &other.source) {
                (Some(a), Some(b)) => a.same(b),
                (None, None) => true,
                _ => false,
            }
    }
}
/// Resolve a single output grant without changing its readers. This producer's
/// Encodings remains the sole writer for both direct and derived selections.
pub(crate) fn demands(
    source: &Source,
    output: Uuid,
    inputs: Vec<(String, Weak<Input>)>,
    allocation: VideoAllocation,
    codecs: &[RtpCodecParameters],
    can_receive_large_h264: bool,
    now: Instant,
) -> Vec<VideoDemand> {
    let negotiated: Arc<[RtpCodecParameters]> = codecs.into();
    let picture = inputs.iter().filter_map(|(_, input)| input.upgrade()).find(|input| input.wants_picture());
    let grant = allocation.forwarding;
    let accepts = |codec: &super::RtpCodec| {
        // A picture trial narrows the negotiated set. Ordinary RID allocation can
        // forward a floor and still need a different encoder for its remaining grant.
        picture.as_ref().is_none_or(|input| input.accepts_picture_family(codec))
            && codecs.iter().any(|negotiated| super::compatible(codec, &negotiated.rtp_codec))
    };
    let target = source.encoder_target(accepts);
    #[cfg(feature = "capture")]
    let target = target.and_then(|codec| match codec {
        VideoCodec::Hevc { .. } => codecs.iter()
            .filter_map(|p| super::hevc::main_tier_level(&p.rtp_codec))
            .max().map(|main_tier_ceiling| VideoCodec::Hevc { main_tier_ceiling }),
        other => Some(other),
    });
    let can_encode = target.is_some();
    let single = matches!(inputs.as_slice(), [(rid, _)] if rid.is_empty());
    let (supply, _) = source.encoding_supply(accepts, can_encode, can_receive_large_h264, single.then_some(now));
    let feeds: Vec<_> = supply
        .0
        .iter()
        .filter_map(|(rid, video)| video.as_ref().map(|video| (rid, video, video.bitrate(now))))
        .collect();
    let flowing = feeds
        .iter()
        .rev()
        .find(|(_, _, rate)| rate.is_some_and(|bps| bps > 0));
    let highest = flowing.or_else(|| feeds.last());
    let highest_idle = highest.is_some_and(|(_, _, rate)| *rate == Some(0));
    let highest = highest.map(|(_, video, _)| *video);
    let mut remaining = match grant {
        EncodingDemand::Original => u64::MAX,
        EncodingDemand::Limited(bps) if bps > 0 && !can_encode => {
            let floor = feeds
                .iter()
                .filter_map(|(_, _, rate)| *rate)
                .filter(|bps| *bps > 0)
                .min();
            u64::from(bps).max(floor.unwrap_or(0))
        }
        EncodingDemand::Limited(bps) => u64::from(bps),
        EncodingDemand::Paused => 0,
    };
    let mut encoder_remaining = allocation.encoder_bps;
    inputs
        .into_iter()
        .filter(|(_, input)| input.upgrade().is_some_and(|input| !input.is_closed()))
        .map(|(rid, input)| {
            let terminal = rid.is_empty();
            let feed = if terminal {
                let fitting = feeds.iter().rev()
                    .find(|(_, _, rate)| rate.is_some_and(|bps| bps > 0 && bps <= remaining))
                    .map(|(_, video, _)| *video);
                // If every measured layer exceeds this grant, use the encoder
                // below. An unmeasured layer cannot turn that grant into a pass-through.
                let playing = if matches!(source.origin, super::SourceOrigin::Incoming { .. })
                    && (fitting.is_some() || flowing.is_none())
                {
                    input.upgrade().and_then(|reader| supply.playing_upper(&reader, grant, now))
                } else {
                    None
                };
                playing.or(fitting)
                    .or_else(|| {
                        // Keep the selected feed while it warms up against an idle fallback.
                        // An unmeasured upper layer still needs its first request.
                        if !highest_idle || !matches!(source.origin, super::SourceOrigin::Incoming { .. }) {
                            return None;
                        }
                        let selected = input.upgrade()?.selected_feed()?;
                        feeds.iter().find(|(_, video, _)| video.same(&selected)).map(|(_, video, _)| *video)
                    })
                    .or(highest)
            } else {
                feeds
                    .iter()
                    .find(|(id, _, _)| **id == rid)
                    .map(|(_, video, _)| *video)
            };
            let mut selected = feed.cloned();
            let encoding = match feed {
                None => EncodingDemand::Paused,
                Some(_) if remaining == 0 => EncodingDemand::Paused,
                Some(_) if grant == EncodingDemand::Original => EncodingDemand::Original,
                Some(video) => {
                    let cost = feeds
                        .iter()
                        .find(|(_, candidate, _)| candidate.same(video))
                        .unwrap()
                        .2;
                    match cost {
                        Some(cost) if cost > 0 && cost <= remaining => {
                            remaining -= cost;
                            EncodingDemand::Original
                        }
                        Some(cost) if cost > 0 && !can_encode => EncodingDemand::Paused,
                        Some(cost) if cost > 0 => {
                            selected = highest.cloned();
                            let budget = remaining as u32;
                            remaining = 0;
                            EncodingDemand::Limited(budget)
                        }
                        _ => {
                            // Unknown/idle first delivery uses the existing positive
                            // grant bootstrap, once for this cumulative RID supply.
                            if cost.is_none()
                                || input.upgrade().is_some_and(|input| input.needs_picture())
                            {
                                remaining = 0;
                            }
                            EncodingDemand::Original
                        }
                    }
                }
            };
            let forward = selected
                .as_ref()
                .is_some_and(|video| {
                    video.fits_receiver(can_receive_large_h264)
                        && accepts(video.codec().unwrap_or(source.codec()))
                });
            let encoding = match (encoding, target) {
                (EncodingDemand::Paused, _) => EncodingRequest::Paused,
                (EncodingDemand::Original, _) if forward => {
                    let cost = selected.as_ref().and_then(|video| video.bitrate(now));
                    encoder_remaining = cost.map_or(0, |cost| {
                        u64::from(encoder_remaining).saturating_sub(cost) as u32
                    });
                    EncodingRequest::Forward
                }
                (EncodingDemand::Original, Some(codec)) if encoder_remaining > 0 => {
                    selected = highest.cloned();
                    remaining = 0;
                    EncodingRequest::Encode(codec, std::num::NonZeroU32::new(std::mem::take(&mut encoder_remaining)).unwrap())
                }
                (EncodingDemand::Limited(bitrate), Some(codec)) if bitrate>0 && encoder_remaining>0 => {
                    let bitrate=bitrate.min(encoder_remaining);
                    encoder_remaining -= bitrate;
                    EncodingRequest::Encode(codec, std::num::NonZeroU32::new(bitrate).unwrap())
                }
                _ => EncodingRequest::Paused,
            };
            VideoDemand {
                codecs: negotiated.clone(),
                can_receive_large_h264,
                allocation,
                output,
                rid,
                input,
                encoding,
                source: selected,
            }
        })
        .collect()
}

type Pump = Pin<Box<dyn Future<Output = (Video, Result<()>)> + Send>>;

#[derive(Debug)]
struct EncoderStartup(VideoCodec);

impl std::fmt::Display for EncoderStartup {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{:?} encoder startup failed", self.0)
    }
}

pub(crate) fn startup_codec(result: &Result<()>) -> Option<VideoCodec> {
    result.as_ref().err()?.downcast_ref::<EncoderStartup>().map(|error| error.0)
}

/// The decoded source dimensions and adaptation intent used to start a worker.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct DecodedFormat {
    pub width: u32,
    pub height: u32,
    pub preference: crate::capture::DegradationPreference,
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct WorkerKey {
    codec: VideoCodec,
    rate: std::num::NonZeroU32,
    software: bool,
}

impl VideoDemand {
    fn worker(&self, automatic_capture: bool) -> Option<WorkerKey> {
        let EncodingRequest::Encode(codec, rate) = self.encoding else { return None };
        // A Windows AV1 encoder can exceed this receiver's level or tier even at a
        // lower bitrate. Use the observed source format before opening another worker.
        let software = automatic_capture && codec == VideoCodec::Av1
            && self.source.as_ref().and_then(Video::codec).is_some_and(|actual|
                actual.mime_type.eq_ignore_ascii_case("video/AV1") && !self.accepts(actual))
            && self.input.upgrade().is_some_and(|input| !input.wants_picture() && !input.is_carrier_supply());
        Some(WorkerKey { codec, rate, software })
    }
}

struct Entry {
    video: Video,
    control: EncodingControl,
    format: Option<DecodedFormat>,
    worker: Option<WorkerKey>,
}
impl Entry {
    fn retire(self) {
        self.control.stop();
        self.video.request_keyframe();
    }
}
pub(crate) struct Encodings {
    baseline: Option<Entry>,
    supplied: Option<Entry>,
    derived: Vec<Entry>,
    // A changed grant cannot restore the executable. A proved replacement starts a new pool.
    worker_missing: bool,
    inputs: HashMap<(Uuid, String), Weak<Input>>,
    pub pumps: FuturesUnordered<Pump>,
    // A replaced capture can reuse the same Video. Its completed pumps
    // must never retire the replacement by that identity.
    pub(super) previous: FuturesUnordered<Pump>,
    time: SourceTime,
    pub changed: Arc<Notify>,
}
impl Encodings {
    pub fn new(time: SourceTime, changed: Arc<Notify>) -> Self {
        Self {
            baseline: None,
            supplied: None,
            derived: Vec::new(),
            worker_missing: false,
            inputs: HashMap::new(),
            pumps: FuturesUnordered::new(),
            previous: FuturesUnordered::new(),
            time,
            changed,
        }
    }
    pub(super) fn allocation_error(&mut self, error: &anyhow::Error) {
        if self.worker_missing || !error.is::<crate::capture::WorkerExecutableMissing>() {
            return;
        }
        self.worker_missing = true;
        let live = self.baseline.iter().chain(&self.supplied).chain(&self.derived)
            .filter(|entry| !entry.control.is_stopped() && entry.video.codec().is_some())
            .count();
        log::warn!(target: "piik.encoder", "New capture workers unavailable: executable missing, live encodings={live}");
    }

    fn entry(
        &mut self,
        encoding: Encoding,
        video: Video,
        worker: Option<WorkerKey>,
        codec: VideoCodec,
        requests: watch::Receiver<u64>,
        external: Option<(&Arc<Input>, DecodedFormat)>,
    ) -> Entry {
        let control = encoding.control();
        video.attach_limitation_reader(control.limitation_reader());
        #[cfg(any(windows, target_os = "android", target_os = "macos", target_os = "linux"))]
        video.attach_implementation_reader(control.implementation_reader());
        self.pumps.push(pump(
            encoding,
            video.clone(),
            requests,
            external.map(|(input, _)| input.clone()),
            codec,
        ));
        Entry {
            video,
            control,
            format: external.map(|(_, format)| format),
            worker,
        }
    }
    pub fn baseline(&mut self, codec: VideoCodec, encoding: Encoding, video: Video, requests: watch::Receiver<u64>) {
        self.baseline = Some(self.entry(encoding, video, None, codec, requests, None));
    }
    /// A source-supplied representation shares the baseline's reader-driven pump
    /// and warm, bounded queue; it does not allocate per downstream output.
    pub fn supplied(&mut self, codec: VideoCodec, encoding: Encoding, video: Video) {
        let requests = video.requests();
        self.supplied = Some(self.entry(encoding, video, None, codec, requests, None));
    }
    #[cfg(test)]
    pub async fn reconcile(
        &mut self,
        next: &[VideoDemand],
        external: Option<(&Arc<Input>, DecodedFormat)>,
        mut encode: impl FnMut(VideoCodec, u32) -> Result<Encoding>,
    ) -> Vec<(Video, Result<()>)> {
        self.reconcile_current(next, external, EncodingExecution::Auto, || None, |codec, rate, _| encode(codec, rate)).await
    }
    /// `external` is the decoder's selected upstream Input. Forward demands
    /// reuse their supplied feed; Encode requests allocate a compatible output.
    /// Only real demand changes call this method. Adoption merely retires unused
    /// entries, so an allocation failure cannot spin into automatic retries.
    pub async fn reconcile_current(
        &mut self,
        next: &[VideoDemand],
        external: Option<(&Arc<Input>, DecodedFormat)>,
        execution: EncodingExecution,
        updates: impl FnOnce() -> Option<Vec<VideoDemand>>,
        mut encode: impl FnMut(VideoCodec, u32, EncodingExecution) -> Result<Encoding>,
    ) -> Vec<(Video, Result<()>)> {
        let requested = next.iter().map(|d| ((d.output, d.rid.as_str()), &d.input)).collect::<HashMap<_, _>>();
        self.inputs.retain(|(output, rid), input| {
            let keep = requested.get(&(*output, rid.as_str())).is_some_and(|reader| reader.ptr_eq(input));
            if !keep {
                if let Some(input) = input.upgrade() {
                    input.set_active(false);
                }
            }
            keep
        });
        for d in next {
            let key=d.key();
            if self.inputs.insert(key,d.input.clone()).is_none() || !matches!(d.encoding, EncodingRequest::Encode(..)) {
                if let Some(input)=d.input.upgrade() { input.reset_format_rejection(); }
            }
        }
        let mut failed = Vec::new();
        let automatic_capture = cfg!(windows) && external.is_none() && execution == EncodingExecution::Auto;
        let mut groups = std::collections::BTreeMap::<WorkerKey, Vec<&VideoDemand>>::new();
        for demand in next {
            // Only the already-proved source layers may run until the old
            // workers exit. The capture owner then resubmits current grants.
            if demand.encoding == EncodingRequest::Forward {
                if let Some(video) = &demand.source {
                    select(demand, video, false);
                }
            } else if let Some(key) = demand.worker(automatic_capture).filter(|_| self.previous.is_empty()) {
                groups.entry(key).or_default().push(demand);
            } else if let Some(input) = demand.input.upgrade() {
                input.set_active(false);
            }
        }
        let format = external.map(|(_, format)| format);
        let mut pending = Vec::new();
        for (&key, readers) in &groups {
            let exact = self
                .derived
                .iter()
                .position(|e| e.format == format && e.worker == Some(key));
            let incumbent = exact.or_else(|| self.derived.iter().position(|entry| {
                let Some(old) = entry.worker else { return false };
                if entry.format != format || old.codec != key.codec || old.software != key.software || groups.contains_key(&old) {
                    return false;
                }
                let mut seen = false;
                for d in next {
                    if d.input.upgrade().is_some_and(|input| input.needs(&entry.video)) {
                        if d.worker(automatic_capture) != Some(key) { return false; }
                        seen = true;
                    }
                }
                seen
            }));
            if let Some(i) = incumbent {
                let entry = &mut self.derived[i];
                let mut selected = false;
                for d in readers {
                    selected |= select(d, &entry.video, true);
                }
                if selected && entry.worker != Some(key) {
                    if let Err(error) = entry.control.set_bitrate(key.rate.get()) {
                        let entry = self.derived.swap_remove(i);
                        failed.push((entry.video.clone(), Err(error)));
                        entry.retire();
                    } else {
                        entry.worker = Some(key);
                    }
                }
            } else {
                let origin = if external.is_some() { EncodingOrigin::Transcoded } else { EncodingOrigin::CaptureDerived };
                let video = Video::with_origin(self.time.clone(), self.changed.clone(), origin);
                let requests = video.requests();
                for d in readers {
                    select(d, &video, true);
                }
                pending.push((key, video, requests, readers));
            }
        }
        // A later group may take the exact worker an earlier reader just left.
        // Finish selecting all readers before retiring workers to free capacity.
        if !pending.is_empty() {
            failed.extend(self.join_retired().await);
            // A grant may change while we join. Detach only superseded readers
            // before the worker can publish its first frame or report failure.
            let latest = updates();
            let latest = latest.as_ref().map(|rows| rows.iter()
                .map(|d| ((d.output, d.rid.as_str()), d)).collect::<HashMap<_, _>>());
            for (key, video, requests, readers) in pending {
                if let Some(latest) = &latest {
                    for reader in readers {
                        if latest.get(&(reader.output, reader.rid.as_str())) != Some(reader) {
                            if let Some(input) = reader.input.upgrade() {
                                input.retire(&video);
                            }
                        }
                    }
                }
                if !video.needed() {
                    continue;
                }
                let provider = if key.software { EncodingExecution::Software } else { execution };
                // Keep existing feeds and in-place rate changes. Only a new worker needs the executable.
                let allocation = if self.worker_missing {
                    Err(crate::capture::WorkerExecutableMissing.into())
                } else {
                    encode(key.codec, key.rate.get(), provider)
                };
                match allocation {
                    Ok(encoding) => {
                        let entry = self.entry(encoding, video, Some(key), key.codec, requests, external);
                        self.derived.push(entry);
                    }
                    Err(error) => {
                        self.allocation_error(&error);
                        failed.push((video, Err(error.context(EncoderStartup(key.codec)))));
                    }
                }
            }
        }
        self.retire_unused();
        failed
    }
    async fn join_retired(&mut self) -> Vec<(Video, Result<()>)> {
        self.retire_unused();
        let mut failed = Vec::new();
        // Each Entry owns one pump; extra pumps still own retiring encoders.
        while self.pumps.len()
            > usize::from(self.baseline.is_some())
                + usize::from(self.supplied.is_some())
                + self.derived.len()
        {
            let (video, result) = self.pumps.next().await.unwrap();
            if let Some(result) = self.retired_or_failed(&video, result) {
                failed.push((video, result));
            }
        }
        failed
    }
    pub fn retired_or_failed(&mut self, video: &Video, result: Result<()>) -> Option<Result<()>> {
        let owned = if self.supplied.as_ref().is_some_and(|e| e.video.same(video)) {
            self.supplied.take();
            true
        } else if self.baseline.as_ref().is_some_and(|e| e.video.same(video)) {
            self.baseline.take();
            true
        } else {
            self.derived
                .iter()
                .position(|e| e.video.same(video))
                .map(|i| self.derived.swap_remove(i))
                .is_some()
        };
        if let Err(error) = &result {
            if owned {
                self.allocation_error(error);
            }
            log::warn!(
                "Native {} encoding ended: {error:#}",
                if owned { "active" } else { "retired" }
            );
        }
        owned.then_some(result)
    }
    pub fn retire_unused(&mut self) {
        // Selection and IDR adoption wake this existing owner even when a pump
        // is waiting for a static source. Sleep is not a zero-cost observation.
        let now = Instant::now();
        for entry in self
            .baseline
            .iter()
            .chain(self.supplied.iter())
            .chain(self.derived.iter())
        {
            entry.video.observe_rate(entry.video.needed(), now);
        }
        for i in (0..self.derived.len()).rev() {
            if !self.derived[i].video.needed() {
                self.derived.swap_remove(i).retire();
            }
        }
    }
    #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
    pub(super) fn refresh_derived(&self, upstream: &Input, requested: &[super::video::WeakVideo]) {
        let mut refresh = false;
        for entry in &self.derived {
            // The pump owns worker termination. A stopped control needs no refresh.
            if entry.video.codec().is_some() && entry.video.awaiting_refresh()
                && entry.control.force_keyframe().is_ok()
            {
                refresh = true;
            }
        }
        if refresh {
            upstream.request_unless_refreshed(requested);
        }
    }
    pub fn has_derived(&self) -> bool {
        !self.derived.is_empty()
    }
    pub fn take_failed(&mut self) -> Vec<Video> {
        self.derived
            .drain(..)
            .map(|entry| {
                let video = entry.video.clone();
                entry.retire();
                video
            })
            .collect()
    }
    fn retire_all(&mut self) {
        if let Some(entry) = self.supplied.take() {
            entry.retire();
        }
        if let Some(entry) = self.baseline.take() {
            entry.retire();
        }
        for entry in self.derived.drain(..) {
            entry.retire();
        }
    }
    pub(super) fn retire_previous(&mut self, mut previous: Self) {
        debug_assert!(self.previous.is_empty() && previous.previous.is_empty());
        previous.retire_all();
        // A withdrawal can race the completed edit. Reconcile old readers
        // against the latest grants before the reused feed writes again.
        self.inputs = previous.inputs;
        self.previous = previous.pumps;
    }
    pub async fn stop(mut self) {
        self.retire_all();
        tokio::join!(
            async { while self.previous.next().await.is_some() {} },
            async { while self.pumps.next().await.is_some() {} },
        );
    }
}
pub(crate) fn select(demand: &VideoDemand, video: &Video, required: bool) -> bool {
    let Some(input) = demand.input.upgrade() else {
        return false;
    };
    let selection = if required && !demand.codecs.is_empty() {
        input.select_encoded(video, demand)
    } else { input.select(video, required) };
    if selection.is_err() {
        return false;
    }
    input.set_active(true);
    true
}
pub(crate) async fn stop(encoding: Encoding) -> Result<()> {
    encoding.control().stop();
    tokio::task::spawn_blocking(move || encoding.stop()).await?
}
pub(crate) fn first_codec(codec: VideoCodec, frame: &crate::EncodedFrame) -> Result<RtpCodec> {
    anyhow::ensure!(
        frame.keyframe,
        "capture encoding did not start independently"
    );
    match codec {
        #[cfg(feature = "capture")]
        VideoCodec::Hevc { main_tier_ceiling } => {
            let actual = super::hevc::independent_format(&frame.bytes)?;
            anyhow::ensure!(
                codec.accepts_actual(&actual),
                "actual HEVC format exceeds negotiated receiver limits (expected Main profile and tier up to level-id={main_tier_ceiling}, actual {})",
                super::diagnostic_format(&actual)
            );
            Ok(actual)
        }
        #[cfg(feature = "capture")]
        VideoCodec::Av1 => Ok(super::av1::independent_format(&frame.bytes)?.rtp()),
        VideoCodec::H264 => {
            let actual = H264Sps::initial_codec(&frame.bytes)?;
            anyhow::ensure!(
                codec.accepts_actual(&actual),
                "encoder produced a different format than requested (expected H264 Constrained Baseline, actual {})",
                super::diagnostic_format(&actual)
            );
            Ok(actual)
        }
        VideoCodec::Vp8 => {
            anyhow::ensure!(super::incoming::vp8_keyframe_dimensions(&frame.bytes).is_some(), "invalid initial VP8 keyframe");
            Ok(codec.matching_format())
        }
    }
}

fn pump(
    mut encoding: Encoding,
    video: Video,
    mut requests: watch::Receiver<u64>,
    external: Option<Arc<Input>>,
    codec: VideoCodec,
) -> Pump {
    if external.is_none() { video.enable_capture_replay(); }
    Box::pin(async move {
        let control = encoding.control();
        let mut sps = H264Sps::default();
        let result = async {
            while !control.is_stopped() {
                tokio::select! {
                    _ = control.stopped() => break,
                    frame = encoding.recv(), if video.needed() => match frame {
                        Some(frame) => {
                            let frame = frame?;
                            let current = video.codec();
                            if current.is_none() || (frame.keyframe && current.is_some_and(RtpCodec::is_picture_family)) {
                                let actual = first_codec(codec, &frame)?;
                                video.set_codec(actual)?;
                            } else if codec == VideoCodec::H264 {
                                sps.access_unit(&frame.bytes)?;
                                if let Some(actual) = sps.codec() { video.set_codec(actual)?; }
                            }
                            // The last reader can leave while recv is pending. A late
                            // AU must not restart the sleeping feed's rate window.
                            if video.needed() {
                                video.write(frame);
                            }
                        }
                        None => break,
                    },
                    changed = requests.changed() => {
                        changed?;
                        if video.needed() && !control.is_stopped() {
                            control.force_keyframe()?;
                            if let Some(external) = &external {
                                external.request_keyframe();
                            }
                        }
                    }
                }
            }
            Ok(())
        }
        .await;
        // A worker can signal stopped before its receive future yields the error.
        let result = result.and(stop(encoding).await);
        let result = if video.codec().is_none() && video.needed() {
            result.map_err(|error| error.context(EncoderStartup(codec)))
        } else {
            result
        };
        (video, result)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::EncodedFrame;
    use rtc_shared::time::SystemInstant;
    use std::time::Duration;

    #[test]
    fn local_h264_first_frame_requires_constrained_baseline() -> Result<()> {
        use crate::media::{supported, MediaKind};

        let mut frame = EncodedFrame {
            bytes: [
                &[0, 0, 1, 0x67, 0x64, 0, 0x28][..],
                &[0, 0, 1, 0x68, 1],
                &[0, 0, 1, 0x65, 1],
            ].concat(),
            presentation_time: Instant::now(),
            keyframe: true,
            vp8: None,
        };
        let high = H264Sps::initial_codec(&frame.bytes)?;
        assert_eq!(high, RtpCodec::h264([0x64, 0, 0x28]));
        assert!(supported(&high, MediaKind::Video));
        let error = first_codec(VideoCodec::H264, &frame).unwrap_err();
        assert!(error.to_string().contains("expected H264 Constrained Baseline"));

        frame.bytes[4..6].copy_from_slice(&[0x42, 0xc0]);
        assert_eq!(first_codec(VideoCodec::H264, &frame)?, RtpCodec::h264([0x42, 0xc0, 0x28]));
        Ok(())
    }

    fn demands(
        source: &Source,
        output: Uuid,
        inputs: Vec<(String, Weak<Input>)>,
        forwarding: EncodingDemand,
        now: Instant,
    ) -> Vec<VideoDemand> {
        super::demands(
            source,
            output,
            inputs,
            VideoAllocation {
                forwarding,
                encoder_bps: match forwarding {
                    EncodingDemand::Limited(bps) => bps,
                    _ => 0,
                },
            },
            &[RtpCodecParameters {
                rtp_codec: source.codec().clone(),
                payload_type: 108,
            }],
            false,
            now,
        )
    }

    #[cfg(feature = "capture")]
    #[test]
    fn optional_picture_family_keeps_floor_and_binds_only_its_trial_to_the_receiver() -> Result<()> {
        use crate::media::{MediaKind, SourceFeed, SourceOrigin};
        let now = Instant::now();
        let time = SourceTime::local(now, SystemInstant::now(now));
        let changed = Arc::new(Notify::new());
        let floor = Video::new(time.clone(), changed.clone());
        floor.set_codec(VideoCodec::H264.matching_format())?;
        let viewer = Input::new(time.clone(), changed.clone());
        let trial = Input::new(time, changed);
        trial.mark_trial();
        let hevc = VideoCodec::Hevc { main_tier_ceiling: 123 };
        let formats: Vec<_> = [VideoCodec::H264, VideoCodec::Av1, hevc].into_iter().enumerate()
            .map(|(n, codec)| RtpCodecParameters { rtp_codec: codec.matching_format(), payload_type: 100 + n as u8 })
            .collect();
        for expected in [hevc, VideoCodec::Av1] {
            let candidates = vec![VideoCodec::H264, expected];
            let source = Source { id: Uuid::new_v4(), publication_id: Uuid::new_v4(), kind: MediaKind::Video,
                feed: SourceFeed::Video(floor.clone()), layers: None, origin: SourceOrigin::Capture(candidates.into()) };
            let resolve = |input: &Arc<Input>, negotiated: &[RtpCodecParameters]| super::demands(
                &source, Uuid::nil(), vec![(String::new(), Arc::downgrade(input))],
                VideoAllocation { forwarding: EncodingDemand::Original, encoder_bps: 300_000 }, negotiated,
                false,
                now,
            )[0].encoding;
            assert_eq!(resolve(&viewer, &formats), EncodingRequest::Forward);
            assert_eq!(resolve(&trial, &formats), EncodingRequest::Encode(expected, 300_000.try_into().unwrap()));
            assert_eq!(resolve(&trial, &formats[..1]), EncodingRequest::Paused);
        }
        Ok(())
    }

    #[test]
    fn advanced_primary_forwards_or_derives_only_its_own_family() -> Result<()> {
        use crate::media::{MediaKind, SourceFeed, SourceOrigin};
        let now = Instant::now();
        let time = SourceTime::local(now, SystemInstant::now(now));
        let reader = Input::new(time.clone(), Default::default());
        for codec in [VideoCodec::Av1, VideoCodec::Hevc { main_tier_ceiling: 186 }] {
            let primary = Video::new(time.clone(), Default::default());
            primary.set_codec(codec.matching_format())?;
            primary.write(EncodedFrame {
                bytes: vec![1; 125_000], vp8: None, keyframe: true, presentation_time: now,
            });
            let source = Source {
                id: Uuid::new_v4(), publication_id: Uuid::new_v4(), kind: MediaKind::Video,
                origin: SourceOrigin::Capture(Arc::from([codec])), layers: None, feed: SourceFeed::Video(primary),
            };
            assert!(source.picture_candidates().next().is_none());
            let resolve = |source: &Source, remote: VideoCodec, forwarding| {
                super::demands(
                    source, Uuid::nil(), vec![(String::new(), Arc::downgrade(&reader))],
                    VideoAllocation { forwarding, encoder_bps: 300_000 },
                    &[RtpCodecParameters { rtp_codec: remote.matching_format(), payload_type: 100 }],
                    false, now + Duration::from_secs(2),
                )[0].encoding
            };
            assert_eq!(resolve(&source, codec, EncodingDemand::Original), EncodingRequest::Forward);
            assert_eq!(resolve(&source, codec, EncodingDemand::Limited(300_000)),
                EncodingRequest::Encode(codec, 300_000.try_into()?));
            for other in [VideoCodec::H264, VideoCodec::Vp8] {
                assert_eq!(resolve(&source, other, EncodingDemand::Original), EncodingRequest::Paused);
            }
            let relay = Source {
                origin: SourceOrigin::Incoming {
                    pair: Uuid::new_v4(), flow_id: Uuid::new_v4(), stream: "primary".into(), reader: Uuid::new_v4(),
                }, ..source.clone()
            };
            assert_eq!(resolve(&relay, codec, EncodingDemand::Original), EncodingRequest::Forward);
            if matches!(codec, VideoCodec::Hevc { .. }) {
                let lower = VideoCodec::Hevc { main_tier_ceiling: 93 };
                assert_eq!(resolve(&source, lower, EncodingDemand::Original),
                    EncodingRequest::Encode(lower, 300_000.try_into()?));
                assert_eq!(resolve(&relay, lower, EncodingDemand::Original), EncodingRequest::Paused);
            }
        }
        Ok(())
    }

    #[cfg(any(target_os = "windows", target_os = "linux", target_os = "macos"))]
    #[test]
    fn warming_rid_respects_a_smaller_encoder_grant_and_receiver_format() -> Result<()> {
        use crate::media::{video::Layers, MediaKind, SourceFeed, SourceOrigin};

        let epoch = Instant::now();
        let time = SourceTime::local(epoch, SystemInstant::now(epoch));
        let q = Video::new(time.clone(), Default::default());
        let h = Video::new(time.clone(), Default::default());
        let layers = Layers::new(vec!["q".into(), "h".into()]);
        for (rid, video) in [("q", &q), ("h", &h)] {
            video.set_codec(RtpCodec::h264([0x42, 0xe0, 0x1f]))?;
            layers.insert(rid.into(), video.clone());
        }
        let source = Source {
            id: Uuid::new_v4(), publication_id: Uuid::new_v4(), kind: MediaKind::Video,
            origin: SourceOrigin::Incoming {
                pair: Uuid::new_v4(), flow_id: Uuid::new_v4(), stream: "test".into(), reader: Uuid::new_v4(),
            },
            feed: SourceFeed::Video(q.clone()), layers: Some(layers),
        };
        let reader = Input::new(time, Default::default());
        reader.select(&h, false)?;
        h.write(EncodedFrame { bytes: vec![0x65, 1], vp8: None, keyframe: true, presentation_time: epoch });
        let now = Instant::now();
        q.set_test_rate_window(now - Duration::from_secs(1), 125_000);
        assert_eq!((q.bitrate(now), h.bitrate(now)), (Some(1_000_000), None));
        assert!(reader.current_unblocked_feed().is_some_and(|feed| feed.same(&h)));
        let resolve = |grant| demands(
            &source, Uuid::nil(), vec![(String::new(), Arc::downgrade(&reader))], grant, now,
        ).remove(0);
        for grant in [EncodingDemand::Original, EncodingDemand::Limited(1_000_000)] {
            let warm = resolve(grant);
            assert_eq!(warm.encoding, EncodingRequest::Forward);
            assert!(warm.source.unwrap().same(&h));
        }
        let reduced = resolve(EncodingDemand::Limited(200_000));
        assert_eq!(reduced.encoding, EncodingRequest::Encode(VideoCodec::H264, 200_000u32.try_into()?));
        assert!(reduced.source.unwrap().same(&q));
        assert_eq!(resolve(EncodingDemand::Paused).encoding, EncodingRequest::Paused);
        h.observe_large_h264();
        let compatible = resolve(EncodingDemand::Original);
        assert_eq!(compatible.encoding, EncodingRequest::Forward);
        assert!(compatible.source.unwrap().same(&q));
        Ok(())
    }

    #[test]
    fn large_h264_derives_only_for_the_constrained_receiver() -> Result<()> {
        use crate::media::{EncodedFrame, MediaKind, SourceFeed, SourceOrigin};
        let now = Instant::now();
        let time = SourceTime::local(now, SystemInstant::now(now));
        let original = Video::new(time.clone(), Default::default());
        let codec = RtpCodec::h264([0x42, 0xe0, 0x1f]);
        original.set_codec(codec.clone())?;
        let source = Source {
            id: Uuid::new_v4(),
            publication_id: Uuid::new_v4(),
            kind: MediaKind::Video,
            origin: SourceOrigin::Capture(Arc::from([VideoCodec::H264])),
            layers: None,
            feed: SourceFeed::Video(original.clone()),
        };
        let native = Input::new(time.clone(), Default::default());
        let limited = Input::new(time, Default::default());
        let formats = [RtpCodecParameters { rtp_codec: codec, payload_type: 108 }];
        let bitrate = 3_000_000;
        let resolve = |input, can_receive_large_h264| {
            super::demands(
                &source, Uuid::new_v4(), vec![(String::new(), Arc::downgrade(input))],
                VideoAllocation { forwarding: EncodingDemand::Original, encoder_bps: bitrate },
                &formats, can_receive_large_h264, now,
            ).remove(0)
        };
        assert_eq!(resolve(&limited, false).encoding, EncodingRequest::Forward);
        let mut bytes = vec![0x65];
        bytes.resize(3_000_000, 0xa5);
        original.observe_initial_h264(&EncodedFrame {
            bytes, presentation_time: now, keyframe: true, vp8: None,
        });
        let compatible = resolve(&limited, false);
        assert_eq!(compatible.encoding, EncodingRequest::Encode(VideoCodec::H264, bitrate.try_into()?));
        assert!(compatible.source.as_ref().unwrap().same(&original));
        let forwarded = resolve(&native, true);
        assert_eq!(forwarded.encoding, EncodingRequest::Forward);
        assert!(forwarded.source.as_ref().unwrap().same(&original));
        Ok(())
    }

    #[test]
    fn sleeping_supply_keeps_observed_cost_and_resumes_without_counting_the_gap() -> Result<()> {
        use crate::media::{MediaKind, RtpCodec, SourceFeed, SourceOrigin};
        let epoch = Instant::now();
        let time = SourceTime::local(epoch, SystemInstant::now(epoch));
        let changed = Arc::new(Notify::new());
        let baseline = Video::new(time.clone(), changed.clone());
        let limited = Video::new(time.clone(), changed.clone());
        baseline.set_codec(RtpCodec::h264([0x42, 0xe0, 0x1f]))?;
        limited.set_codec(RtpCodec::h264([0x42, 0xe0, 0x1f]))?;
        let input = Input::new(time, changed);
        let frame = |bytes, n| EncodedFrame {
            bytes: vec![1; bytes],
            vp8: None,
            keyframe: true,
            presentation_time: epoch + Duration::from_millis(n),
        };
        input.select(&baseline, true)?;
        input.set_active(true);
        baseline.write(frame(125_000, 1));
        let source = Source {
            id: Uuid::new_v4(),
            publication_id: Uuid::new_v4(),
            origin: SourceOrigin::Local,
            kind: MediaKind::Video,
            feed: SourceFeed::Video(baseline.clone()),
            layers: None,
        };
        let resolve = |now| {
            demands(
                &source,
                Uuid::nil(),
                vec![(String::new(), Arc::downgrade(&input))],
                EncodingDemand::Limited(100_000),
                now,
            )
        };
        let sampled = epoch + Duration::from_secs(2);
        let first = resolve(sampled);
        assert_eq!(first[0].encoding, EncodingRequest::Encode(VideoCodec::H264, std::num::NonZeroU32::new(100_000).unwrap()));
        select(&first[0], &limited, true);
        limited.write(frame(12_000, 2));
        assert!(!baseline.needed() && limited.needed());
        let cost = baseline.bitrate(sampled);
        // The encoding owner pauses observation when its last reader moves away.
        baseline.observe_rate(false, sampled);
        let asleep = resolve(sampled + Duration::from_secs(60));
        assert_eq!(asleep[0].encoding, EncodingRequest::Encode(VideoCodec::H264, std::num::NonZeroU32::new(100_000).unwrap()));
        assert_eq!(baseline.bitrate(sampled + Duration::from_secs(60)), cost);
        assert!(limited.needed());
        // Another real reader can wake this supply without disturbing that output.
        let sibling = baseline.subscribe();
        let resumed = sampled + Duration::from_secs(60);
        baseline.observe_rate(true, resumed);
        baseline.write(frame(125_000, 3));
        assert!(baseline.needed() && limited.needed());
        assert!(baseline.bitrate(resumed + Duration::from_secs(1)).unwrap() > 900_000);
        // A genuinely observed static interval still reports zero normally.
        assert_eq!(baseline.bitrate(resumed + Duration::from_secs(2)), Some(0));
        drop(sibling);
        Ok(())
    }

    #[cfg(all(windows, feature = "capture"))]
    #[tokio::test]
    async fn supplied_low_layer_sleeps_across_steady_grants_and_wakes_for_a_reader() -> Result<()> {
        use crate::media::{video::Layers, MediaKind, SourceFeed, SourceOrigin};
        use futures_util::FutureExt;
        let epoch = Instant::now();
        let time = SourceTime::local(epoch, SystemInstant::now(epoch));
        let changed = Arc::new(Notify::new());
        let mut pool = Encodings::new(time.clone(), changed.clone());
        let low = Video::new(time.clone(), changed.clone());
        let high = Video::new(time.clone(), changed.clone());
        let codec = VideoCodec::Vp8.matching_format();
        low.set_codec(codec.clone())?;
        high.set_codec(codec)?;
        let frame = |size, ms| {
            let mut bytes = vec![0x30, 0, 0, 0x9d, 1, 0x2a, 16, 0, 16, 0, 1];
            bytes.resize(size, 1);
            EncodedFrame {
                bytes,
                vp8: None,
                keyframe: true,
                presentation_time: epoch + Duration::from_millis(ms),
            }
        };
        let encoder = Encoding::with_test_frame(frame(125_000, 1));
        let control = encoder.control();
        pool.supplied(VideoCodec::Vp8, encoder, low.clone());
        let layers = Layers::new(vec!["q".into(), "h".into()]);
        layers.insert("q".into(), low.clone());
        layers.insert("h".into(), high.clone());
        let source = Source {
            id: Uuid::new_v4(),
            publication_id: Uuid::new_v4(),
            origin: SourceOrigin::Local,
            kind: MediaKind::Video,
            feed: SourceFeed::Video(high.clone()),
            layers: Some(layers.clone()),
        };
        let q = Input::new(time.clone(), changed.clone());
        let h = Input::new(time.clone(), changed.clone());
        let resolve = |grant, now| demands(
            &source,
            Uuid::nil(),
            vec![("q".into(), Arc::downgrade(&q)), ("h".into(), Arc::downgrade(&h))],
            EncodingDemand::Limited(grant),
            now,
        );
        let cold = resolve(100_000, epoch);
        assert_eq!(cold[0].encoding, EncodingRequest::Forward);
        assert_eq!(cold[1].encoding, EncodingRequest::Paused);
        assert!(pool.reconcile(&cold, None, |_, _| unreachable!()).await.is_empty());
        // Deliver the first q frame and leave its next recv pending inside the pump.
        assert!(futures_util::poll!(pool.pumps.next()).is_pending());
        assert_eq!(q.recv().now_or_never().flatten().unwrap().bytes.len(), 125_000);
        high.write(frame(500_000, 1));
        let sampled = Instant::now() + Duration::from_secs(1);
        let cost = low.bitrate(sampled).unwrap() as u32;
        let limited = resolve(100_000, sampled);
        assert_eq!(limited[0].encoding, EncodingRequest::Encode(VideoCodec::Vp8, 100_000.try_into()?));
        assert!(pool.reconcile(&limited, None, |_, _| Ok(Encoding::with_test_frame(frame(6_000, 2)))).await.is_empty());
        assert!(futures_util::poll!(pool.pumps.next()).is_pending());
        assert_eq!(q.recv().now_or_never().flatten().unwrap().bytes.len(), 6_000);
        pool.retire_unused();
        assert!(!low.needed());

        // The old receive completes after adoption. Its lone AU must not
        // reopen the sleeping q measurement or make q look affordable.
        control.test_output(3, frame(2_500, 3));
        assert!(futures_util::poll!(pool.pumps.next()).is_pending());
        for seconds in [2, 3, 60] {
            let now = sampled + Duration::from_secs(seconds);
            assert_eq!(resolve(100_000, now)[0].encoding, limited[0].encoding);
            assert_eq!(low.bitrate(now), Some(u64::from(cost)));
        }
        let resumed = sampled + Duration::from_secs(60);
        let recovered = resolve(cost, resumed);
        assert_eq!(recovered[0].encoding, EncodingRequest::Forward);
        assert!(pool.reconcile(&recovered, None, |_, _| unreachable!()).await.is_empty());
        assert!(low.needed());
        control.test_output(4, frame(2_000, 4));
        assert!(futures_util::poll!(pool.pumps.next()).is_pending());
        assert_eq!(q.recv().now_or_never().flatten().unwrap().bytes.len(), 2_000);
        let sibling = low.subscribe();
        q.close();
        assert!(pool.join_retired().await.is_empty());
        assert!(low.needed());
        control.test_output(5, frame(1_000, 5));
        assert!(futures_util::poll!(pool.pumps.next()).is_pending());
        assert_eq!(sibling.recv().now_or_never().flatten().unwrap().bytes.len(), 1_000);
        let refreshed = Instant::now() + Duration::from_secs(1);
        assert!(matches!(low.bitrate(refreshed), Some(1..=100_000)));
        assert_eq!(low.bitrate(refreshed + Duration::from_secs(1)), Some(0));
        pool.stop().await;
        Ok(())
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn strict_av1_different_receiver_limits_keep_their_workers_across_rate_changes() -> Result<()> {
        let now = Instant::now();
        let time = SourceTime::local(now, SystemInstant::now(now));
        let mut pool = Encodings::new(time.clone(), Default::default());
        let primary = Video::new(time.clone(), pool.changed.clone());
        let format = |tier| RtpCodec {
            mime_type: "video/AV1".into(), clock_rate: 90_000,
            sdp_fmtp_line: format!("profile=0;level-idx=9;tier={tier}"), ..Default::default()
        };
        primary.set_codec(format(1))?;
        let readers = [(); 3].map(|_| Input::new(time.clone(), pool.changed.clone()));
        let ids = readers.each_ref().map(|_| Uuid::new_v4());
        let demands = |bps: u32| [0, 1, 2].map(|n| VideoDemand {
            source: Some(primary.clone()), output: ids[n], rid: String::new(), input: Arc::downgrade(&readers[n]),
            codecs: vec![RtpCodecParameters { rtp_codec: format(u8::from(n == 0)), payload_type: 45 }].into(),
            can_receive_large_h264: false,
            allocation: VideoAllocation { forwarding: EncodingDemand::Limited(bps), encoder_bps: bps },
            encoding: EncodingRequest::Encode(VideoCodec::Av1, bps.try_into().unwrap()),
        });
        let mut opened = Vec::new();
        for bps in [300_000, 300_000, 250_000, 300_000] {
            assert!(pool.reconcile(&demands(bps), None, |_, _| {
                let worker = Encoding::with_test_frame(EncodedFrame {
                    bytes: vec![0x0a, 0x0f, 0, 0, 0, 0x4e, 0xab, 0xbf, 0xc3, 0x7e,
                        0, 0x10, 0xcc, 0x81, 0, 0x83, 2, 0x32, 1, 0x10],
                    presentation_time: now, keyframe: true, vp8: None,
                });
                opened.push(worker.control());
                Ok(worker)
            }).await.is_empty());
            assert_eq!(opened.len(), 2);
            assert_eq!(pool.derived.len(), 2);
            let wide = pool.derived.iter().find(|entry| readers[0].needs(&entry.video)).unwrap();
            assert!(readers[1..].iter().all(|input| !input.needs(&wide.video)));
        }
        assert!(pool.reconcile(&demands(300_000)[..1], None, |_, _| panic!("restarted healthy AV1")).await.is_empty());
        assert_eq!(opened.iter().filter(|worker| worker.is_stopped()).count(), 1);
        pool.stop().await;
        assert!(opened.iter().all(|worker| worker.is_stopped()));
        Ok(())
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn a_new_reader_keeps_the_existing_worker_while_its_previous_reader_downgrades() -> Result<()> {
        let now = Instant::now();
        let time = SourceTime::local(now, SystemInstant::now(now));
        let mut pool = Encodings::new(time.clone(), Default::default());
        let first = Input::new(time.clone(), pool.changed.clone());
        let second = Input::new(time, pool.changed.clone());
        let demand = |reader: &Arc<Input>, output, bps| VideoDemand {
            output,
            rid: String::new(),
            input: Arc::downgrade(reader),
            source: None,
            codecs: vec![RtpCodecParameters {
                rtp_codec: VideoCodec::Vp8.matching_format(),
                payload_type: 96,
            }].into(),
            can_receive_large_h264: false,
            allocation: VideoAllocation { forwarding: EncodingDemand::Limited(bps), encoder_bps: bps },
            encoding: EncodingRequest::Encode(VideoCodec::Vp8, std::num::NonZeroU32::new(bps).unwrap()),
        };
        let frame = || Encoding::with_test_frame(EncodedFrame {
            bytes: vec![0x30, 0, 0, 0x9d, 1, 0x2a, 16, 0, 16, 0, 1],
            presentation_time: now,
            keyframe: true,
            vp8: None,
        });
        let id = Uuid::new_v4();
        assert!(pool.reconcile(&[demand(&first, id, 300_000)], None, |_, _| Ok(frame())).await.is_empty());
        let original = pool.derived[0].video.clone();
        let control = pool.derived[0].control.clone();
        // Before its first independent frame one subscriber moves down while
        // another takes the exact same grant on a different output.
        let next = [demand(&first, id, 100_000), demand(&second, Uuid::new_v4(), 300_000)];
        let mut allocated = Vec::new();
        assert!(pool.reconcile(&next, None, |_, bps| {
            allocated.push(bps);
            Ok(frame())
        }).await.is_empty());
        assert_eq!(allocated, [100_000]);
        assert!(!control.is_stopped());
        assert!(second.needs(&original) && !first.needs(&original));
        pool.stop().await;
        Ok(())
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn missing_executable_blocks_new_workers_but_keeps_live_supply() -> Result<()> {
        use crate::capture::WorkerExecutableMissing;
        let now = Instant::now();
        let time = SourceTime::local(now, SystemInstant::now(now));
        let mut pool = Encodings::new(time.clone(), Default::default());
        let live = Input::new(time.clone(), pool.changed.clone());
        let waiting = Input::new(time.clone(), pool.changed.clone());
        let demand = |reader: &Arc<Input>, bps| VideoDemand {
            output: Uuid::new_v4(), rid: String::new(), input: Arc::downgrade(reader),
            source: None, codecs: Default::default(), can_receive_large_h264: false,
            allocation: VideoAllocation { forwarding: EncodingDemand::Limited(bps), encoder_bps: bps },
            encoding: EncodingRequest::Encode(VideoCodec::Vp8, std::num::NonZeroU32::new(bps).unwrap()),
        };
        let frame = || Encoding::with_test_frame(EncodedFrame {
            bytes: vec![0x30, 0, 0, 0x9d, 1, 0x2a, 16, 0, 16, 0, 1],
            presentation_time: now, keyframe: true, vp8: None,
        });
        let old = demand(&live, 100_000);
        let next = [old.clone(), demand(&waiting, 300_000)];
        let failures = pool.reconcile(&next, None, |_, rate| {
            if rate == 100_000 { Ok(frame()) } else { Err(anyhow::anyhow!("busy")) }
        }).await;
        assert_eq!(failures.len(), 1);
        let incumbent = pool.derived[0].video.clone();
        // A transient failure may retry. A supervisor returning a missing executable through
        // the pump must stop new allocations even if the grant or reader subsequently changes.
        assert!(pool.reconcile(&next, None, |_, _| Ok(frame())).await.is_empty());
        let lost = pool.derived[1].video.clone();
        pool.derived[1].control.stop();
        let failure = Err(anyhow::Error::new(WorkerExecutableMissing).context(EncoderStartup(VideoCodec::Vp8)));
        assert!(pool.retired_or_failed(&lost, failure).unwrap().is_err());
        assert!(waiting.failed(&lost));
        let newcomer = Input::new(time.clone(), pool.changed.clone());
        for rate in [200_000, 400_000] {
            let pending = demand(&newcomer, rate);
            let failures = pool.reconcile(&[old.clone(), pending], None, |_, _| panic!("retried worker")).await;
            assert_eq!(failures.len(), 1);
            assert_eq!(startup_codec(&failures[0].1), Some(VideoCodec::Vp8));
            assert!(failures[0].1.as_ref().unwrap_err().is::<WorkerExecutableMissing>());
            assert!(live.needs(&incumbent));
            assert!(!pool.derived[0].control.is_stopped());
        }
        pool.stop().await;
        Ok(())
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn retirement_rechecks_each_reader_before_starting_shared_encoders() -> Result<()> {
        use tokio::sync::oneshot;
        let now = Instant::now();
        let time = SourceTime::local(now, SystemInstant::now(now));
        let mut pool = Encodings::new(time.clone(), Default::default());
        let readers = [(); 3].map(|_| Input::new(time.clone(), pool.changed.clone()));
        let demand = |i: usize, bps| VideoDemand {
            output: Uuid::new_v4(),
            rid: String::new(),
            input: Arc::downgrade(&readers[i]),
            source: None,
            codecs: Default::default(),
            can_receive_large_h264: false,
            allocation: VideoAllocation { forwarding: EncodingDemand::Limited(bps), encoder_bps: bps },
            encoding: EncodingRequest::Encode(VideoCodec::Vp8, std::num::NonZeroU32::new(bps).unwrap()),
        };
        let initial = vec![demand(0, 100_000), demand(1, 300_000), demand(2, 300_000)];
        let (updates, latest) = watch::channel(initial.clone());
        // The old pool can finish with the same Video that the new baseline owns.
        let reused = Video::new(time.clone(), pool.changed.clone());
        let mut previous = Encodings::new(time.clone(), pool.changed.clone());
        let withdrawn = Input::new(time.clone(), pool.changed.clone());
        let mut before = demand(0, 100_000);
        before.input = Arc::downgrade(&withdrawn);
        before.encoding = EncodingRequest::Forward;
        before.source = Some(reused.clone());
        assert!(previous.reconcile(&[before], None, |_, _| unreachable!()).await.is_empty());
        assert!(withdrawn.needs(&reused));
        let (exit, gate) = oneshot::channel();
        let old = reused.clone();
        previous.pumps.push(Box::pin(async move {
            gate.await.unwrap();
            (old, Err(anyhow::anyhow!("retired generation")))
        }));
        pool.retire_previous(previous);
        let baseline = Encoding::with_test_frame(EncodedFrame {
            bytes: vec![0x30, 0, 0, 0x9d, 1, 0x2a, 16, 0, 16, 0, 1],
            presentation_time: now, keyframe: true, vp8: None,
        });
        let control = baseline.control();
        pool.baseline(VideoCodec::Vp8, baseline, reused.clone(), reused.requests());
        assert!(pool.reconcile(&initial, None, |_, _| panic!("previous workers still own capacity")).await.is_empty());
        assert!(!withdrawn.is_active(), "an omitted reader cannot follow a reused source");
        assert!(readers.iter().all(|reader| !reader.is_active()));
        exit.send(()).unwrap();
        assert!(pool.previous.next().await.unwrap().1.is_err());
        assert!(pool.baseline.as_ref().is_some_and(|entry| entry.video.same(&reused)));
        assert!(!control.is_stopped());
        let retired = Video::new(time, pool.changed.clone());
        let (release, joined) = oneshot::channel();
        pool.pumps.push(Box::pin(async move {
            joined.await.unwrap();
            (retired, Ok(()))
        }));
        let mut allocated = Vec::new();
        let mut work = Box::pin(pool.reconcile_current(&initial, None, EncodingExecution::Auto, || {
            latest.has_changed().unwrap().then(|| latest.borrow().clone())
        }, |_, bps, _| {
            allocated.push(bps);
            Ok(Encoding::with_test_frame(EncodedFrame {
                bytes: vec![0x30, 0, 0, 0x9d, 1, 0x2a, 16, 0, 16, 0, 1],
                presentation_time: now,
                keyframe: true,
                vp8: None,
            }))
        }));
        assert!(futures_util::poll!(work.as_mut()).is_pending());
        // One group disappears; only one of the other group's two readers remains.
        updates.send_replace(vec![initial[1].clone()]);
        release.send(()).unwrap();
        assert!(tokio::time::timeout(Duration::from_secs(2), work).await?.is_empty());
        assert!(latest.has_changed()?);
        assert_eq!(allocated, [300_000]);
        let video = pool.derived[0].video.clone();
        assert!(!readers[2].needs(&video));
        tokio::time::timeout(Duration::from_secs(1), async {
            tokio::select! {
                received = readers[1].recv() => assert!(received.unwrap().keyframe),
                _ = pool.pumps.next() => panic!("worker stopped before delivery"),
            }
        }).await?;
        let next = latest.borrow().clone();
        assert!(pool.reconcile(&next, None, |_, _| unreachable!()).await.is_empty());
        assert!(!readers[0].is_active() && !readers[2].is_active());
        pool.stop().await;
        Ok(())
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn shutdown_joins_both_encoding_generations_in_either_order() -> Result<()> {
        use tokio::sync::oneshot;
        let now = Instant::now();
        let time = SourceTime::local(now, SystemInstant::now(now));
        let gated = || {
            let pool = Encodings::new(time.clone(), Default::default());
            let video = Video::new(time.clone(), pool.changed.clone());
            let (release, gate) = oneshot::channel();
            let (done, joined) = oneshot::channel();
            pool.pumps.push(Box::pin(async move {
                gate.await.unwrap();
                done.send(()).unwrap();
                (video, Ok(()))
            }));
            (pool, release, joined)
        };
        for old_first in [false, true] {
            let (previous, old, old_done) = gated();
            let (mut current, new, new_done) = gated();
            current.retire_previous(previous);
            let (first, mut finished, last, mut remaining) = if old_first {
                (old, old_done, new, new_done)
            } else {
                (new, new_done, old, old_done)
            };
            let mut stop = Box::pin(current.stop());
            assert!(futures_util::poll!(stop.as_mut()).is_pending());
            first.send(()).unwrap();
            assert!(futures_util::poll!(stop.as_mut()).is_pending());
            assert_eq!(finished.try_recv(), Ok(()));
            last.send(()).unwrap();
            tokio::time::timeout(Duration::from_secs(2), stop).await?;
            assert_eq!(remaining.try_recv(), Ok(()));
        }
        Ok(())
    }

    #[tokio::test]
    async fn limited_allocation_follows_retirement_and_current_reader() -> Result<()> {
        use std::sync::atomic::{AtomicBool, Ordering};
        use tokio::sync::oneshot;

        for close_reader in [false, true] {
            let epoch = Instant::now();
            let time = SourceTime::local(epoch, SystemInstant::now(epoch));
            let changed = Arc::new(Notify::new());
            let mut encodings = Encodings::new(time.clone(), changed.clone());
            let retired = Video::new(time.clone(), changed.clone());
            let (release, joined) = oneshot::channel();
            encodings.pumps.push(Box::pin(async move {
                joined.await.unwrap();
                (retired, Ok(()))
            }));
            let input = Input::new(time.clone(), changed.clone());
            let demands = [VideoDemand {
                can_receive_large_h264: false,
                allocation: VideoAllocation { forwarding: EncodingDemand::Limited(200_000), encoder_bps: 200_000 },
                codecs: Default::default(),
                output: Uuid::new_v4(),
                rid: String::new(),
                input: Arc::downgrade(&input),
                encoding: EncodingRequest::Encode(VideoCodec::Vp8, std::num::NonZeroU32::new(200_000).unwrap()),
                source: None,
            }];
            let allocated = Arc::new(AtomicBool::new(false));
            let called = allocated.clone();
            let mut reconcile = Box::pin(encodings.reconcile(&demands, None, move |_, _| {
                called.store(true, Ordering::SeqCst);
                Err(anyhow::anyhow!("test allocation boundary"))
            }));
            assert!(futures_util::poll!(reconcile.as_mut()).is_pending());
            assert!(!allocated.load(Ordering::SeqCst));
            if close_reader {
                input.close();
            }
            release.send(()).unwrap();
            let failed = reconcile.await;
            assert_eq!(allocated.load(Ordering::SeqCst), !close_reader);
            assert_eq!(failed.len(), usize::from(!close_reader));
        }
        Ok(())
    }

    #[test]
    fn profile_conversion_uses_one_grant_while_a_compatible_reader_reuses_the_source() -> Result<()>
    {
        use crate::media::{video::Layers, MediaKind, RtpCodec, SourceFeed, SourceOrigin};
        let epoch = Instant::now();
        let time = SourceTime::local(epoch, SystemInstant::now(epoch));
        let changed = Arc::new(Notify::new());
        let low = Video::new(time.clone(), changed.clone());
        let high = Video::new(time.clone(), changed.clone());
        let original_codec = RtpCodec::h264([0x64, 0, 0x1e]);
        low.set_codec(original_codec.clone())?;
        high.set_codec(original_codec.clone())?;
        let layers = Layers::new(vec!["q".into(), "h".into()]);
        layers.insert("q".into(), low.clone());
        layers.insert("h".into(), high.clone());
        let source = Source {
            id: Uuid::new_v4(),
            publication_id: Uuid::new_v4(),
            origin: SourceOrigin::Local,
            kind: MediaKind::Video,
            feed: SourceFeed::Video(high.clone()),
            layers: Some(layers),
        };
        let q = Input::new(time.clone(), changed.clone());
        let h = Input::new(time.clone(), changed.clone());
        let direct = Input::new(time, changed);
        let allocation = VideoAllocation {
            forwarding: EncodingDemand::Original,
            encoder_bps: 2_500_000,
        };
        let converted = super::demands(
            &source,
            Uuid::new_v4(),
            vec![
                ("q".into(), Arc::downgrade(&q)),
                ("h".into(), Arc::downgrade(&h)),
            ],
            allocation,
            &[RtpCodecParameters {
                rtp_codec: RtpCodec::h264([0x42, 0xe0, 0x1f]),
                payload_type: 108,
            }],
            false,
            epoch,
        );
        assert_eq!(converted[0].encoding, EncodingRequest::Encode(VideoCodec::H264, std::num::NonZeroU32::new(2_500_000).unwrap()));
        assert_eq!(converted[1].encoding, EncodingRequest::Paused);
        assert!(converted[0].source.as_ref().unwrap().same(&high));
        let frame = |size| EncodedFrame {
            bytes: vec![0; size],
            presentation_time: epoch,
            keyframe: true,
            vp8: None,
        };
        low.write(frame(12_000));
        high.write(frame(120_000));
        let constrained = super::demands(
            &source,
            Uuid::new_v4(),
            vec![
                ("q".into(), Arc::downgrade(&q)),
                ("h".into(), Arc::downgrade(&h)),
            ],
            VideoAllocation {
                forwarding: EncodingDemand::Limited(300_000),
                encoder_bps: 300_000,
            },
            &[RtpCodecParameters {
                rtp_codec: RtpCodec::h264([0x42, 0xe0, 0x1f]),
                payload_type: 108,
            }],
            false,
            epoch + Duration::from_secs(1),
        );
        assert_eq!(constrained[0].encoding, EncodingRequest::Encode(VideoCodec::H264, std::num::NonZeroU32::new(300_000).unwrap()));
        assert_eq!(constrained[1].encoding, EncodingRequest::Paused);
        let original = super::demands(
            &source,
            Uuid::new_v4(),
            vec![(String::new(), Arc::downgrade(&direct))],
            allocation,
            &[RtpCodecParameters {
                rtp_codec: original_codec.clone(),
                payload_type: 114,
            }],
            false,
            epoch,
        );
        assert_eq!(original[0].encoding, EncodingRequest::Forward);
        assert!(original[0].source.as_ref().unwrap().same(&high));
        // This receiver accepts only the supplied High profile. Its encoder
        // cannot make a smaller compatible representation from the first RID.
        low.write(frame(240_000));
        high.write(frame(12_000));
        let now = epoch + Duration::from_secs(2);
        let floor = source.video_supply(|_| true).floor(now).unwrap() as u32;
        assert_eq!(Some(u64::from(floor)), high.bitrate(now));
        assert!(low.bitrate(now).unwrap() > u64::from(floor));
        for budget in [floor, 1] {
            let next = super::demands(
                &source,
                Uuid::new_v4(),
                vec![
                    ("q".into(), Arc::downgrade(&q)),
                    ("h".into(), Arc::downgrade(&h)),
                ],
                VideoAllocation {
                    forwarding: EncodingDemand::Limited(budget),
                    encoder_bps: budget,
                },
                &[RtpCodecParameters {
                    rtp_codec: original_codec.clone(),
                    payload_type: 114,
                }],
                false,
                now,
            );
            assert_eq!(next[0].encoding, EncodingRequest::Paused);
            assert_eq!(next[1].encoding, EncodingRequest::Forward);
            assert!(next[1].source.as_ref().unwrap().same(&high));
        }
        let incompatible = Video::new(high.time(), high.changed());
        incompatible.set_codec(RtpCodec::h264([0x42, 0xe0, 0x1f]))?;
        incompatible.write(frame(1_000));
        source
            .layers
            .as_ref()
            .unwrap()
            .insert("h".into(), incompatible);
        let supply = source.video_supply(|codec| crate::media::compatible(codec, &original_codec));
        let cost = low.bitrate(now);
        assert_eq!(supply.floor(now), cost);
        assert_eq!(supply.rates(now), (cost, cost));
        let only_high = super::demands(
            &source,
            Uuid::nil(),
            vec![
                ("q".into(), Arc::downgrade(&q)),
                ("h".into(), Arc::downgrade(&h)),
            ],
            VideoAllocation {
                forwarding: EncodingDemand::Limited(cost.unwrap() as u32),
                encoder_bps: 0,
            },
            &[RtpCodecParameters {
                rtp_codec: original_codec,
                payload_type: 114,
            }],
            false,
            now,
        );
        assert_eq!(only_high[0].encoding, EncodingRequest::Forward);
        assert_eq!(only_high[1].encoding, EncodingRequest::Paused);
        Ok(())
    }

    #[tokio::test]
    async fn layered_h264_demands_forward_or_derive_per_reader_with_one_grant() -> Result<()> {
        use crate::media::MediaKind;
        use crate::media::RtpCodec;
        use crate::media::{video::Layers, SourceFeed, SourceOrigin};
        let epoch = Instant::now();
        let time = SourceTime::local(epoch, SystemInstant::now(epoch));
        let changed = Arc::new(Notify::new());
        let q = Video::new(time.clone(), changed.clone());
        let h = Video::new(time.clone(), changed.clone());
        q.set_codec(RtpCodec::h264([0x42, 0xe0, 0x1f]))?;
        h.set_codec(RtpCodec::h264([0x42, 0xe0, 0x1f]))?;
        let frame = |bytes| EncodedFrame {
            bytes: vec![1; bytes],
            vp8: None,
            keyframe: true,
            presentation_time: Instant::now(),
        };
        q.write(frame(125_000));
        h.write(frame(500_000));
        let now = Instant::now() + Duration::from_secs(1);
        let q_cost = q.bitrate(now).unwrap() as u32;
        let layers = Layers::new(vec!["small".into(), "large".into()]);
        layers.insert("small".into(), q.clone());
        layers.insert("large".into(), h.clone());
        let source = Source {
            id: Uuid::new_v4(),
            publication_id: Uuid::new_v4(),
            origin: SourceOrigin::Incoming {
                pair: Uuid::new_v4(),
                flow_id: Uuid::new_v4(),
                stream: "one".into(),
                reader: Uuid::new_v4(),
            },
            kind: MediaKind::Video,
            // q arrived first: it is an anchor, not the permanent decoding source.
            feed: SourceFeed::Video(q.clone()),
            layers: Some(layers.clone()),
        };
        let a = Input::new(time.clone(), changed.clone());
        let b = Input::new(time.clone(), changed.clone());
        let healthy = Input::new(time.clone(), changed.clone());
        let resolve = |input: &Arc<Input>, budget| {
            demands(
                &source,
                Uuid::nil(),
                vec![(String::new(), Arc::downgrade(input))],
                budget,
                now,
            )
        };
        let da = resolve(&a, EncodingDemand::Limited(200_000));
        let db = resolve(&b, EncodingDemand::Limited(400_000));
        assert_eq!(da[0].encoding, EncodingRequest::Encode(VideoCodec::H264, std::num::NonZeroU32::new(200_000).unwrap()));
        assert_eq!(db[0].encoding, EncodingRequest::Encode(VideoCodec::H264, std::num::NonZeroU32::new(400_000).unwrap()));
        assert!(da[0].source.as_ref().unwrap().same(&h));
        assert!(db[0].source.as_ref().unwrap().same(&h));
        let full = resolve(&healthy, EncodingDemand::Original);
        select(&full[0], full[0].source.as_ref().unwrap(), false);
        h.write(frame(20));
        assert!(healthy.recv().await.is_some());
        let fitting = resolve(&a, EncodingDemand::Limited(q_cost + 1));
        assert_eq!(fitting[0].encoding, EncodingRequest::Forward);
        assert!(fitting[0].source.as_ref().unwrap().same(&q));

        let qi = Input::new(time.clone(), changed.clone());
        let hi = Input::new(time.clone(), changed.clone());
        let readers = || {
            vec![
                ("small".into(), Arc::downgrade(&qi)),
                ("large".into(), Arc::downgrade(&hi)),
            ]
        };
        let supply = demands(
            &source,
            Uuid::nil(),
            readers(),
            EncodingDemand::Limited(q_cost + 300_000),
            now,
        );
        assert_eq!(supply[0].encoding, EncodingRequest::Forward);
        assert_eq!(supply[1].encoding, EncodingRequest::Encode(VideoCodec::H264, std::num::NonZeroU32::new(300_000).unwrap()));
        assert_ne!(supply[0].rid, supply[1].rid);
        let limited = demands(
            &source,
            Uuid::nil(),
            readers(),
            EncodingDemand::Limited(200_000),
            now,
        );
        assert_eq!(limited[0].encoding, EncodingRequest::Encode(VideoCodec::H264, std::num::NonZeroU32::new(200_000).unwrap()));
        assert_eq!(limited[1].encoding, EncodingRequest::Paused);
        assert!(
            demands(&source, Uuid::nil(), readers(), EncodingDemand::Paused, now)
                .iter()
                .all(|d| d.encoding == EncodingRequest::Paused)
        );

        // A cost change with an unchanged grant must change the resolved demand.
        q.write(frame(20_000));
        let cheaper = demands(
            &source,
            Uuid::nil(),
            vec![(String::new(), Arc::downgrade(&a))],
            EncodingDemand::Limited(200_000),
            now + Duration::from_secs(1),
        );
        assert_eq!(cheaper[0].encoding, EncodingRequest::Forward);
        assert!(da != cheaper);
        // Replacing an SSRC keeps the source clock but changes the real feed identity.
        let successor = Video::new(time, changed);
        successor.set_codec(RtpCodec::h264([0x42, 0xe0, 0x1f]))?;
        successor.write(frame(500_000));
        layers.insert("large".into(), successor.clone());
        let replaced = demands(
            &source,
            Uuid::nil(),
            vec![(String::new(), Arc::downgrade(&a))],
            EncodingDemand::Original,
            now + Duration::from_secs(1),
        );
        assert!(replaced[0].source.as_ref().unwrap().same(&successor));
        // The same inventory/grant contract applies at the local capture owner,
        // not just after receiving the source over a PC.
        let local = Source {
            origin: SourceOrigin::Local,
            ..source
        };
        let local_low = demands(
            &local,
            Uuid::nil(),
            readers(),
            EncodingDemand::Limited(1),
            now,
        );
        assert_eq!(local_low[0].encoding, EncodingRequest::Encode(VideoCodec::H264, std::num::NonZeroU32::new(1).unwrap()));
        assert_eq!(local_low[1].encoding, EncodingRequest::Paused);
        assert!(local_low[0].source.as_ref().unwrap().same(&successor));
        // Failure of a per-output encoding is not loss of a supplied RID.
        let private = Video::new(successor.time(), successor.changed());
        assert!(!layers.retire(&private));
        assert!(layers.snapshot().iter().all(|(_, video)| video.is_some()));
        // A queued SourceReady holds the same inventory before Driver admission.
        assert!(layers.retire(&q));
        assert!(local.layers.as_ref().unwrap().snapshot()[0].1.is_none());
        assert!(!layers.retire(&q));
        Ok(())
    }
}
