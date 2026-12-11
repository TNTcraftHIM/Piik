//! The actual encoder instances and Input selections for one video source.
use super::{
    clock::SourceTime,
    video::{EncodingDemand, Input, Video, VideoAllocation},
    H264Sps, RtpCodec, RtpCodecParameters, Source,
};
use crate::capture::{Encoding, EncodingControl, VideoCodec};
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

const BITRATE_BUCKETS: &[u32] = &[
    100_000, 125_000, 150_000, 200_000, 250_000, 300_000, 400_000, 500_000, 650_000, 800_000,
    1_000_000, 1_250_000, 1_500_000, 2_000_000, 2_500_000, 3_000_000, 3_800_000, 4_800_000,
    6_000_000, 7_500_000, 9_500_000, 12_000_000, 15_000_000, 19_000_000, 24_000_000, 30_000_000,
    38_000_000, 48_000_000, 60_000_000,
];

/// Quantize BWE-constrained demands down to a shared geometric tier so nearby
/// viewers reuse one encoder without exceeding any viewer's grant. Unconstrained
/// ceiling demands keep their exact rate.
fn quantize_bitrate(demand: &VideoDemand, rate: std::num::NonZeroU32) -> std::num::NonZeroU32 {
    if !matches!(demand.allocation.forwarding, EncodingDemand::Limited(_)) {
        return rate;
    }
    let bps = rate.get();
    if bps < BITRATE_BUCKETS[0] || bps > *BITRATE_BUCKETS.last().unwrap() {
        return rate;
    }
    let index = BITRATE_BUCKETS.partition_point(|&bucket| bucket <= bps) - 1;
    std::num::NonZeroU32::new(BITRATE_BUCKETS[index]).unwrap()
}

fn pooled_request(demand: &VideoDemand) -> EncodingRequest {
    match demand.encoding {
        EncodingRequest::Encode(codec, rate) => {
            EncodingRequest::Encode(codec, quantize_bitrate(demand, rate))
        }
        other => other,
    }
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
    let (supply, _) = source.encoding_supply(accepts, can_encode, can_receive_large_h264);
    let feeds: Vec<_> = supply
        .0
        .iter()
        .filter_map(|(rid, video)| video.as_ref().map(|video| (rid, video, video.bitrate(now))))
        .collect();
    let highest = feeds
        .iter()
        .rev()
        .find(|(_, _, rate)| rate.is_some_and(|bps| bps > 0))
        .or_else(|| feeds.last())
        .map(|(_, video, _)| *video);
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
                feeds
                    .iter()
                    .rev()
                    .find(|(_, _, rate)| rate.is_some_and(|bps| bps > 0 && bps <= remaining))
                    .map(|(_, video, _)| *video)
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
struct Entry {
    video: Video,
    control: EncodingControl,
    format: Option<DecodedFormat>,
    encoding: EncodingRequest,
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
    inputs: HashMap<(Uuid, String), Weak<Input>>,
    pub pumps: FuturesUnordered<Pump>,
    time: SourceTime,
    pub changed: Arc<Notify>,
}
impl Encodings {
    pub fn new(time: SourceTime, changed: Arc<Notify>) -> Self {
        Self {
            baseline: None,
            supplied: None,
            derived: Vec::new(),
            inputs: HashMap::new(),
            pumps: FuturesUnordered::new(),
            time,
            changed,
        }
    }
    fn entry(
        &mut self,
        encoding: Encoding,
        video: Video,
        kind: EncodingRequest,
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
            encoding: kind,
        }
    }
    pub fn baseline(&mut self, codec: VideoCodec, encoding: Encoding, video: Video, requests: watch::Receiver<u64>) {
        self.baseline = Some(self.entry(encoding, video, EncodingRequest::Forward, codec, requests, None));
    }
    /// A source-supplied representation shares the baseline's reader-driven pump
    /// and warm, bounded queue; it does not allocate per downstream output.
    pub fn supplied(&mut self, codec: VideoCodec, encoding: Encoding, video: Video) {
        let requests = video.requests();
        self.supplied = Some(self.entry(encoding, video, EncodingRequest::Forward, codec, requests, None));
    }
    pub fn has_supplied(&self) -> bool {
        self.supplied.is_some()
    }
    pub fn retire_unused_supplied(&mut self, layers: &super::video::Layers) -> bool {
        if self.supplied.as_ref().is_some_and(|e| !e.video.needed()) {
            let entry = self.supplied.take().unwrap();
            layers.retire(&entry.video);
            entry.retire();
            return true;
        }
        false
    }
    /// `external` is the decoder's selected upstream Input. Forward demands
    /// reuse their supplied feed; Encode requests allocate a compatible output.
    /// Only real demand changes call this method. Adoption merely retires unused
    /// entries, so an allocation failure cannot spin into automatic retries.
    pub async fn reconcile(
        &mut self,
        next: &[VideoDemand],
        external: Option<(&Arc<Input>, DecodedFormat)>,
        mut encode: impl FnMut(VideoCodec, u32) -> Result<Encoding>,
    ) -> Vec<(Video, Result<()>)> {
        self.inputs.retain(|id, input| {
            let keep = next.iter().any(|d| d.key() == *id && d.input.ptr_eq(input));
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
        for demand in next
            .iter()
            .filter(|d| d.encoding == EncodingRequest::Forward)
        {
            if let Some(video) = &demand.source {
                select(demand, video, false);
            }
        }
        let mut groups = std::collections::BTreeMap::<(VideoCodec, std::num::NonZeroU32), Vec<&VideoDemand>>::new();
        for demand in next {
            match pooled_request(demand) {
                EncodingRequest::Encode(codec, rate) => groups.entry((codec, rate)).or_default().push(demand),
                EncodingRequest::Paused => {
                    if let Some(input) = demand.input.upgrade() {
                        input.set_active(false);
                    }
                }
                EncodingRequest::Forward => {}
            }
        }
        let format = external.map(|(_, format)| format);
        for (&(codec, rate), readers) in &groups {
            let request = EncodingRequest::Encode(codec, rate);
            let exact = self
                .derived
                .iter()
                .position(|e| e.format == format && e.encoding == request)
                .map(|i| (i, false));
            let incumbent = exact
                .or_else(|| {
                    self.derived
                        .iter()
                        .position(|entry| {
                            if entry.format != format
                                || matches!(entry.encoding, EncodingRequest::Encode(family, old) if family != codec || groups.contains_key(&(family, old)))
                            {
                                return false;
                            }
                            let mut seen = false;
                            for d in next {
                                if d.input.upgrade().is_some_and(|input| input.needs(&entry.video)) {
                                    if pooled_request(d) != request {
                                        return false;
                                    }
                                    seen = true;
                                }
                            }
                            seen
                        })
                        .map(|i| (i, true))
                })
                .or_else(|| {
                    if !readers
                        .iter()
                        .all(|d| matches!(d.allocation.forwarding, EncodingDemand::Limited(_)))
                    {
                        return None;
                    }
                    let (min_raw, max_raw) = readers.iter().fold((u32::MAX, 0u32), |(lo, hi), d| {
                        let EncodingRequest::Encode(_, raw) = d.encoding else {
                            return (lo, hi);
                        };
                        (lo.min(raw.get()), hi.max(raw.get()))
                    });
                    self.derived
                        .iter()
                        .enumerate()
                        .filter_map(|(i, entry)| {
                            let EncodingRequest::Encode(family, existing) = entry.encoding else {
                                return None;
                            };
                            let existing = existing.get();
                            (entry.format == format
                                && family == codec
                                && existing <= min_raw
                                && u64::from(existing) * 5 >= u64::from(max_raw) * 4)
                                .then_some((existing, i))
                        })
                        .max_by_key(|&(existing, _)| existing)
                        .map(|(_, i)| (i, false))
                });
            if let Some((i, update_rate)) = incumbent {
                let entry = &mut self.derived[i];
                let mut selected = false;
                for d in readers {
                    selected |= select(d, &entry.video, true);
                }
                if selected && update_rate && entry.encoding != request {
                    if let Err(error) = entry.control.set_bitrate(rate.get()) {
                        let entry = self.derived.swap_remove(i);
                        failed.push((entry.video.clone(), Err(error)));
                        entry.retire();
                    } else {
                        entry.encoding = request;
                    }
                }
            } else {
                let video = Video::new(self.time.clone(), self.changed.clone());
                let requests = video.requests();
                for d in readers {
                    select(d, &video, true);
                }
                failed.extend(self.join_retired().await);
                if !video.needed() {
                    continue;
                }
                match encode(codec, rate.get()) {
                    Ok(encoding) => {
                        let entry = self.entry(encoding, video, request, codec, requests, external);
                        self.derived.push(entry);
                    }
                    Err(error) => failed.push((video, Err(error.context(EncoderStartup(codec))))),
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
    pub async fn stop(mut self) {
        if let Some(entry) = self.supplied.take() {
            entry.retire();
        }
        if let Some(entry) = self.baseline.take() {
            entry.retire();
        }
        for entry in self.derived.drain(..) {
            entry.retire();
        }
        while self.pumps.next().await.is_some() {}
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
                            video.write(frame);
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
    fn manual_picture_family_keeps_floor_and_binds_only_its_trial_to_the_receiver() -> Result<()> {
        use crate::media::{MediaKind, SourceFeed, SourceOrigin};
        use crate::capture::VideoCodecMode;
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
        for (mode, expected) in [(VideoCodecMode::Hevc, hevc), (VideoCodecMode::Av1, VideoCodec::Av1)] {
            assert_eq!(mode.initial(), VideoCodec::H264);
            let mut candidates = vec![VideoCodec::H264];
            candidates.extend([VideoCodec::Av1, VideoCodec::Hevc { main_tier_ceiling: 30 }].into_iter().filter(|c| mode.allows_picture(*c)));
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

    #[tokio::test]
    async fn constrained_bitrate_bucketing_shares_nearby_viewers_and_respects_grants() -> Result<()> {
        let epoch = Instant::now();
        let time = SourceTime::local(epoch, SystemInstant::now(epoch));
        let changed = Arc::new(Notify::new());
        let limited_demand = |input: &Arc<Input>, bps: u32| VideoDemand {
            can_receive_large_h264: false,
            allocation: VideoAllocation {
                forwarding: EncodingDemand::Limited(bps),
                encoder_bps: bps,
            },
            codecs: Default::default(),
            output: Uuid::new_v4(),
            rid: String::new(),
            input: Arc::downgrade(input),
            encoding: EncodingRequest::Encode(
                VideoCodec::H264,
                std::num::NonZeroU32::new(bps).unwrap(),
            ),
            source: None,
        };

        // Every constrained rate rounds down onto a bucket <= its BWE grant.
        let probe = Input::new(time.clone(), changed.clone());
        for bps in [
            1, 99_999, 100_000, 149_999, 300_000, 800_000, 1_150_000, 2_950_000, 3_050_000,
            3_100_000, 4_000_000, 5_999_999, 60_000_000, 75_000_000,
        ] {
            let demand = limited_demand(&probe, bps);
            let quantized = quantize_bitrate(&demand, std::num::NonZeroU32::new(bps).unwrap()).get();
            assert!(quantized <= bps, "bucket {quantized} exceeded grant {bps}");
        }

        // Unconstrained ceiling demands keep their exact bitrate untouched.
        let ceiling_input = Input::new(time.clone(), changed.clone());
        let ceiling = VideoDemand {
            allocation: VideoAllocation {
                forwarding: EncodingDemand::Original,
                encoder_bps: 5_000_000,
            },
            encoding: EncodingRequest::Encode(
                VideoCodec::H264,
                std::num::NonZeroU32::new(5_000_000).unwrap(),
            ),
            ..limited_demand(&ceiling_input, 5_000_000)
        };
        assert_eq!(
            quantize_bitrate(&ceiling, std::num::NonZeroU32::new(5_000_000).unwrap()).get(),
            5_000_000
        );

        // Two constrained viewers within ~15% BWE share one encoder at <= min(grants).
        let a = Input::new(time.clone(), changed.clone());
        let b = Input::new(time.clone(), changed.clone());
        let mut pool = Encodings::new(time.clone(), changed.clone());
        let mut spawned = Vec::new();
        let nearby = [limited_demand(&a, 3_100_000), limited_demand(&b, 3_050_000)];
        let _ = pool
            .reconcile(&nearby, None, |codec, rate| {
                spawned.push((codec, rate));
                Err(anyhow::anyhow!("inspect allocation"))
            })
            .await;
        assert_eq!(spawned.len(), 1);
        assert_eq!(spawned[0].0, VideoCodec::H264);
        assert!(spawned[0].1 <= 3_050_000 && spawned[0].1 >= 2_500_000);

        // Widely separated constrained viewers still allocate distinct workers.
        let low = Input::new(time.clone(), changed.clone());
        let high = Input::new(time, changed);
        let mut separated = Vec::new();
        let wide = [limited_demand(&low, 800_000), limited_demand(&high, 4_000_000)];
        let _ = pool
            .reconcile(&wide, None, |codec, rate| {
                separated.push((codec, rate));
                Err(anyhow::anyhow!("inspect allocation"))
            })
            .await;
        assert_eq!(separated.len(), 2);
        assert!(separated[0].1 <= 800_000);
        assert!(separated[1].1 <= 4_000_000 && separated[1].1 > 3_000_000);
        Ok(())
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn constrained_incumbent_hysteresis_reuses_worker_across_rung_boundary() -> Result<()> {
        use crate::capture::Encoding;

        let epoch = Instant::now();
        let time = SourceTime::local(epoch, SystemInstant::now(epoch));
        let changed = Arc::new(Notify::new());
        let mut pool = Encodings::new(time.clone(), changed.clone());
        let a = Input::new(time.clone(), changed.clone());
        let b = Input::new(time, changed);
        let output_a = Uuid::new_v4();
        let output_b = Uuid::new_v4();
        let demand = |output: Uuid, input: &Arc<Input>, bps: u32| VideoDemand {
            can_receive_large_h264: false,
            allocation: VideoAllocation {
                forwarding: EncodingDemand::Limited(bps),
                encoder_bps: bps,
            },
            codecs: Default::default(),
            output,
            rid: String::new(),
            input: Arc::downgrade(input),
            encoding: EncodingRequest::Encode(
                VideoCodec::Vp8,
                std::num::NonZeroU32::new(bps).unwrap(),
            ),
            source: None,
        };
        let frame = |n: u8| EncodedFrame {
            bytes: vec![0x30, 0, 0, 0x9d, 1, 0x2a, 16, 0, 16, 0, n],
            presentation_time: epoch + Duration::from_millis(u64::from(n)),
            keyframe: true,
            vp8: None,
        };

        // Straddling the 3.0 Mbps rung (2.95 Mbps vs 3.05 Mbps): BTreeMap starts the 2.5 Mbps
        // worker first and the 3.05 Mbps viewer reuses it because 2.5M sits within [80%, 100%].
        let mut spawned = Vec::new();
        let straddling = [demand(output_a, &a, 2_950_000), demand(output_b, &b, 3_050_000)];
        assert!(pool
            .reconcile(&straddling, None, |_, rate| {
                spawned.push(rate);
                Ok(Encoding::with_test_frame(frame(1)))
            })
            .await
            .is_empty());
        assert_eq!(spawned, [2_500_000]);

        // Small upward jitter on b (3.10 Mbps) still reuses the running 2.5 Mbps worker.
        let jittered = [demand(output_a, &a, 2_950_000), demand(output_b, &b, 3_100_000)];
        assert!(pool
            .reconcile(&jittered, None, |_, rate| {
                panic!("unexpected worker spawn at {rate}");
            })
            .await
            .is_empty());

        // Once b climbs well beyond 20% headroom (4.0 Mbps), it splits cleanly to its own worker.
        let diverged = [demand(output_a, &a, 2_950_000), demand(output_b, &b, 4_000_000)];
        assert!(pool
            .reconcile(&diverged, None, |_, rate| {
                spawned.push(rate);
                Ok(Encoding::with_test_frame(frame(2)))
            })
            .await
            .is_empty());
        assert_eq!(spawned, [2_500_000, 3_800_000]);

        pool.stop().await;
        Ok(())
    }
}
