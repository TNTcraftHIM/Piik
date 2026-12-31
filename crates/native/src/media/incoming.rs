//! Bounded complete access units, shared by every child of an incoming source.
mod hevc;
#[cfg(test)]
use super::SourceReport;
use super::{
    clock::SourceTime,
    video::Video,
    vp8::{Vp8Frame, Vp8FrameMetadata},
    H264Sps, MAX_AU, MAX_AU_PACKETS,
};
use crate::EncodedFrame;
use anyhow::{ensure, Result};
use rtc_rtp::{codec::h264::H264Packet, packetizer::Depacketizer, Packet};
#[cfg(test)]
use std::time::Instant;
use std::{collections::BTreeMap, marker::PhantomData, sync::Arc};
use tokio::sync::Notify;

// Bound assembled AU bytes independently from the packet reordering window.
const PACKET_WINDOW: u64 = MAX_AU_PACKETS as u64;
const MEDIA_WINDOW: u64 = 90_000;

struct Fragment {
    time: u64,
    packet: Packet,
}
struct AccessUnit<D> {
    packets: BTreeMap<u64, Fragment>,
    next: Option<(u64, u64)>,
    scanned: Option<std::ops::Range<u64>>,
    // Markers and out-of-order inserts can finish a picture beyond a gap.
    changed: Option<(u64, u64)>,
    delivered: u64,
    latest_time: u64,
    discontinuity: bool,
    codec: PhantomData<D>,
}
struct Complete {
    data: Vec<u8>,
    timestamp: u32,
    metadata: Option<Vp8FrameMetadata>,
    discontinuity: bool,
}
trait AuCodec: Depacketizer + Default {
    type Chain: Default;
    fn chain_valid(&self, _chain: &mut Self::Chain, _packet: &Packet) -> bool {
        true
    }
    // A cheap necessary condition. Only the full codec parser can admit a picture.
    fn may_start_recovery(&self, payload: &bytes::Bytes) -> bool {
        self.is_partition_head(payload)
    }
    fn metadata(&self) -> Option<Vp8FrameMetadata> {
        None
    }
}
impl AuCodec for H264Packet {
    type Chain = Option<u8>;

    fn may_start_recovery(&self, payload: &bytes::Bytes) -> bool {
        use rtc_rtp::codec::h264::{FUA_NALU_TYPE, NALU_TYPE_BITMASK};
        if !self.is_partition_head(payload) {
            return false;
        }
        // A slice cannot precede the SPS/PPS needed for independent recovery.
        let kind = payload[0] & NALU_TYPE_BITMASK;
        let first = if kind == FUA_NALU_TYPE {
            payload[1] & NALU_TYPE_BITMASK
        } else {
            kind
        };
        !matches!(first, 1..=5)
    }

    fn chain_valid(&self, open: &mut Self::Chain, packet: &Packet) -> bool {
        use rtc_rtp::codec::h264::{
            FUA_NALU_TYPE, FU_END_BITMASK, FU_START_BITMASK, NALU_REF_IDC_BITMASK, NALU_TYPE_BITMASK,
        };
        // The depacketizer silently skips orphan continuations. A valid slice
        // before an unfinished FU-A must not make the whole picture look complete.
        let indicator = packet.payload[0];
        if indicator & NALU_TYPE_BITMASK != FUA_NALU_TYPE {
            return open.is_none();
        }
        let header = packet.payload[1];
        let start = header & FU_START_BITMASK != 0;
        let end = header & FU_END_BITMASK != 0;
        let kind = header & NALU_TYPE_BITMASK;
        let nal = (indicator & NALU_REF_IDC_BITMASK) | kind;
        let expected = if start { None } else { Some(nal) };
        if !(1..=23).contains(&kind) || (start && end) || *open != expected {
            return false;
        }
        *open = (!end).then_some(nal);
        !packet.header.marker || end
    }
}
impl AuCodec for rtc_rtp::codec::av1::Av1Depacketizer {
    type Chain = bool;
    fn chain_valid(&self, continuing: &mut bool, packet: &Packet) -> bool {
        let previous = std::mem::replace(continuing, self.y);
        self.z == previous && !(packet.header.marker && self.y)
    }
    fn may_start_recovery(&self, payload: &bytes::Bytes) -> bool {
        // AV1 RTP aggregation header, N signals the start of a coded video sequence.
        const NEW_SEQUENCE: u8 = 0x08;
        self.is_partition_head(payload) && payload[0] & NEW_SEQUENCE != 0
    }
}
impl AuCodec for Vp8Frame {
    type Chain = ();
    fn metadata(&self) -> Option<Vp8FrameMetadata> {
        Some(Vp8Frame::metadata(self))
    }
}
impl<D: AuCodec> AccessUnit<D> {
    fn new() -> Self {
        Self {
            packets: BTreeMap::new(),
            next: None,
            scanned: None,
            changed: None,
            delivered: 0,
            latest_time: 0,
            discontinuity: false,
            codec: PhantomData,
        }
    }
    fn push(&mut self, sequence: u64, time: u64, packet: Packet) {
        if self.next.is_some_and(|(next, _)| sequence < next) {
            return;
        }
        // A late packet can finish a later picture by filling a hole or
        // supplying its head. Avoid rewalking the tail for each reversed slice.
        let repair = self.packets.last_key_value().is_some_and(|(&last, _)| sequence < last)
            && self.packets.contains_key(&(sequence + 1))
            && (sequence.checked_sub(1).is_some_and(|prev| self.packets.contains_key(&prev))
                || (!packet.payload.is_empty() && D::default().may_start_recovery(&packet.payload)));
        let std::collections::btree_map::Entry::Vacant(slot) = self.packets.entry(sequence) else {
            return;
        };
        if !packet.payload.is_empty() {
            self.latest_time = self.latest_time.max(time);
        }
        if repair || (packet.header.marker && !packet.payload.is_empty()) {
            let (first, last) = self.changed.get_or_insert((sequence, sequence));
            *first = (*first).min(sequence);
            *last = (*last).max(sequence);
        }
        slot.insert(Fragment { time, packet });
    }
    fn expired(&self, sequence: u64, time: u64) -> bool {
        self.packets.last_key_value().is_some_and(|(&last, _)| {
            last.saturating_sub(sequence) >= PACKET_WINDOW
                || self.latest_time.saturating_sub(time) >= MEDIA_WINDOW
        })
    }
    fn assemble(&self, start: u64, end: u64) -> Result<Option<Complete>> {
        let mut decoder = D::default();
        let mut chain = D::Chain::default();
        let mut frame = Complete {
            timestamp: self.packets[&start].packet.header.timestamp,
            metadata: None,
            data: Vec::new(),
            discontinuity: self.discontinuity,
        };
        for (&sequence, fragment) in self.packets.range(start..=end) {
            let packet = &fragment.packet;
            if packet.payload.is_empty() {
                continue;
            }
            let Ok(bytes) = decoder.depacketize(&packet.payload) else {
                return Ok(None);
            };
            if !decoder.chain_valid(&mut chain, packet) {
                return Ok(None);
            }
            if sequence == start {
                frame.metadata = decoder.metadata();
            }
            ensure!(
                bytes.len() <= MAX_AU - frame.data.len(),
                "access unit exceeds Native media limit"
            );
            frame.data.extend_from_slice(&bytes);
        }
        Ok(Some(frame))
    }

    fn commit(&mut self, end: u64, time: u64) {
        self.discard_before(end + 1);
        self.next = Some((end + 1, time));
        self.discontinuity = false;
    }

    fn discard_before(&mut self, cutoff: u64) {
        self.packets = self.packets.split_off(&cutoff);
        self.scanned = None;
        self.changed = self.changed.and_then(|(first, last)| {
            (last >= cutoff).then_some((first.max(cutoff), last))
        });
    }

    // A marker closes a picture, but a gap can leave just its last slice.
    // Require the entire known timestamp, including any reordered prefix.
    fn recovery_head(&self, end: u64, time: u64) -> Option<u64> {
        let mut head = end;
        for (index, (&seq, part)) in self.packets.range(..end).rev().enumerate() {
            if part.packet.payload.is_empty() {
                continue;
            }
            if part.time != time {
                break;
            }
            if part.packet.header.marker || end - seq != index as u64 + 1 {
                return None;
            }
            head = seq;
        }
        (end - head < PACKET_WINDOW
            && D::default().may_start_recovery(&self.packets[&head].packet.payload))
            .then_some(head)
    }

    fn recover(
        &mut self,
        blocked: u64,
        mut independent: impl FnMut(&mut Vec<u8>) -> bool,
    ) -> Option<Complete> {
        // Only newly arrived markers or a repair before a marker can complete
        // another picture. Leave a rejected candidate available for normal drain.
        let (first, last) = self.changed?;
        let markers = self.packets.range(first..)
            .filter(|(_, f)| !f.packet.payload.is_empty() && f.packet.header.marker);
        for (&end, tail) in markers {
            let time = tail.time;
            if time > blocked.max(self.delivered) {
                let candidate = self.recovery_head(end, time)
                    .filter(|&head| head <= last)
                    .and_then(|head| self.assemble(head, end).ok().flatten());
                if let Some(mut sample) = candidate {
                    if independent(&mut sample.data) {
                        self.commit(end, time);
                        self.delivered = time;
                        sample.discontinuity = false;
                        return Some(sample);
                    }
                }
            }
            if end >= last {
                break;
            }
        }
        self.changed = None;
        None
    }

    #[cfg(test)]
    fn pop(&mut self) -> Result<Option<Complete>> {
        self.pop_or_recover(|_| false)
    }

    fn pop_or_recover(
        &mut self,
        independent: impl FnMut(&mut Vec<u8>) -> bool,
    ) -> Result<Option<Complete>> {
        loop {
            let Some((&first, initial)) = self
                .packets
                .iter()
                .find(|(_, f)| !f.packet.payload.is_empty())
            else {
                // After a committed AU, known padding advances continuity without advancing media time.
                if let Some((mut next, time)) = self.next {
                    for (&sequence, _) in self.packets.range(next..) {
                        if sequence != next {
                            break;
                        }
                        next += 1;
                    }
                    self.next = Some((next, time));
                    self.discard_before(next);
                }
                // Before the first head, padding cannot establish a rejection floor.
                if let Some((&last, _)) = self.packets.last_key_value() {
                    self.discard_before(last.saturating_sub(PACKET_WINDOW - 1));
                }
                return Ok(None);
            };
            let (start, age) = self.next.unwrap_or((first, initial.time));
            // Push never replaces a packet. A checked prefix stays valid unless
            // an earlier media head arrives before the first AU is committed.
            let (mut expected, mut head) = match self.scanned.take() {
                Some(prefix) if prefix.start == first => (prefix.end, Some((first, initial.time))),
                _ => (start, None),
            };
            let mut end = None;
            let mut contiguous_timestamp_change = false;
            for (&sequence, fragment) in self.packets.range(expected..) {
                if sequence != expected || sequence.saturating_sub(start) >= PACKET_WINDOW {
                    break;
                }
                expected += 1;
                if fragment.packet.payload.is_empty() {
                    continue;
                }
                if let Some((_, time)) = head {
                    if fragment.time != time {
                        // With no sequence hole before this timestamp, the old marker cannot arrive later.
                        contiguous_timestamp_change = true;
                        break;
                    }
                } else {
                    if !D::default().is_partition_head(&fragment.packet.payload) {
                        break;
                    }
                    head = Some((sequence, fragment.time));
                }
                if fragment.packet.header.marker {
                    end = Some(sequence);
                    break;
                }
            }
            if let (Some((head_sequence, time)), Some(end)) = (head, end) {
                let sample = self.assemble(head_sequence, end)?;
                self.commit(end, time);
                if sample.is_some() {
                    self.delivered = self.delivered.max(time);
                    return Ok(sample);
                }
                self.discontinuity = true;
                continue;
            }
            let time = head.map_or(age, |(_, time)| time);
            if !contiguous_timestamp_change && !self.expired(start, time) {
                self.scanned = head.map(|(sequence, _)| sequence..expected);
                return Ok(self.recover(time, independent));
            }
            // Retire only the blocked AU/prefix. A later complete AU remains in this same drain.
            let successor = self
                .packets
                .range((start + 1)..)
                .find(|(_, f)| {
                    !f.packet.payload.is_empty()
                        && f.time != time
                        && D::default().is_partition_head(&f.packet.payload)
                })
                .map(|(&sequence, _)| sequence);
            let cutoff = successor.unwrap_or_else(|| {
                if let Some((&future, _)) =
                    self.packets.range((start + 1)..).find(|(&sequence, f)| {
                        !f.packet.payload.is_empty()
                            && f.time != time
                            && !self.expired(sequence, f.time)
                    })
                {
                    // The future AU has no head yet. Retire the old prefix while
                    // leaving its preceding gap available for that head's repair.
                    let after_old = self
                        .packets
                        .range(start..future)
                        .rev()
                        .find(|(_, f)| !f.packet.payload.is_empty() && f.time == time)
                        .map_or(start, |(&sequence, _)| sequence + 1);
                    let span_floor = self
                        .packets
                        .last_key_value()
                        .unwrap()
                        .0
                        .saturating_sub(PACKET_WINDOW - 1);
                    after_old.max(span_floor)
                } else {
                    self.packets.last_key_value().unwrap().0 + 1
                }
            });
            self.discontinuity |= first > start || first < cutoff;
            self.discard_before(cutoff);
            self.next = Some((
                cutoff,
                self.packets
                    .values()
                    .find(|f| !f.packet.payload.is_empty())
                    .map_or(self.latest_time, |f| f.time),
            ));
        }
    }
}

pub(crate) struct H264 {
    pub video: Video,
    builder: AccessUnit<H264Packet>,
    sps: H264Sps,
    parameters: super::h264::ParameterSets,
    waiting: bool,
}
impl H264 {
    #[cfg(test)]
    pub fn new(now: Instant, timestamp: u32, report: SourceReport) -> Self {
        Self::with_time(
            SourceTime::incoming(now, timestamp, report),
            Arc::new(Notify::new()),
        )
    }
    fn with_time(time: SourceTime, changed: Arc<Notify>) -> Self {
        Self {
            video: Video::new(time, changed),
            builder: AccessUnit::new(),
            sps: H264Sps::default(),
            parameters: Default::default(),
            waiting: true,
        }
    }
    pub fn push(&mut self, sequence: u64, time: u64, packet: Packet) {
        self.builder.push(sequence, time, packet);
    }
    pub fn pop(&mut self) -> Result<Option<EncodedFrame>> {
        use super::h264::{ParameterSets, Picture};
        while let Some(mut sample) = self.builder.pop_or_recover(|data| {
            // An intervening lost packet may have redefined an existing parameter ID.
            let mut fresh = ParameterSets::default();
            fresh.external_input = self.parameters.external_input;
            let Ok(Picture::Independent(codec)) = fresh.picture(data, &mut H264Sps::default()) else {
                return false;
            };
            if self.video.codec().is_some_and(|old| !super::compatible(&codec, old)) {
                return false;
            }
            self.parameters = fresh;
            true
        })? {
            let picture = self.parameters.picture(&mut sample.data, &mut self.sps)?;
            let missing = matches!(picture, Picture::MissingParameters);
            let keyframe = matches!(picture, Picture::Independent(_));
            if (sample.discontinuity || missing && !self.waiting) && !keyframe {
                self.waiting = true;
                self.video.request_keyframe();
            }
            if matches!(picture, Picture::Configuration) || self.waiting && !keyframe {
                continue;
            }
            if let Picture::Independent(codec) = picture {
                self.video.set_codec(codec)?;
            }
            self.waiting = false;
            return Ok(Some(EncodedFrame {
                bytes: sample.data,
                presentation_time: self.video.time().presentation(sample.timestamp)?,
                keyframe,
                vp8: None,
            }));
        }
        Ok(None)
    }
}

pub(crate) enum Incoming {
    Av1(Av1),
    H264(H264),
    Hevc(Box<hevc::Hevc>),
    Vp8(Vp8),
}
impl Incoming {
    #[cfg(feature = "capture")]
    pub fn external(mime: &str, time: SourceTime, changed: Arc<Notify>) -> Self {
        let mut input = Self::with_time(mime, time, changed);
        if let Self::H264(h264) = &mut input {
            h264.parameters.external_input = true;
        }
        input
    }

    pub fn supported_format(codec: &super::RtpCodec, kind: super::MediaKind) -> bool {
        if codec.mime_type.eq_ignore_ascii_case("video/AV1") {
            return kind == super::MediaKind::Video
                && codec.clock_rate == 90000
                && super::av1::OperatingPoint::receive(codec).is_some();
        }
        (kind == super::MediaKind::Video && super::hevc::main_tier_level(codec).is_some())
            || super::supported(codec, kind)
    }
    pub fn for_codec(
        codec: &super::RtpCodec,
        time: SourceTime,
        changed: Arc<Notify>,
    ) -> Result<Self> {
        if codec.mime_type.eq_ignore_ascii_case("video/AV1") {
            ensure!(codec.clock_rate == 90000, "AV1 clock");
            let max = super::av1::OperatingPoint::receive(codec)
                .ok_or_else(|| anyhow::anyhow!("invalid negotiated AV1 configuration"))?;
            return Ok(Self::Av1(Av1 {
                builder: AccessUnit::new(),
                sequence: Default::default(),
                video: Video::new(time, changed),
                max,
                waiting: true,
            }));
        }
        if codec.mime_type.eq_ignore_ascii_case("video/H265") {
            ensure!(super::hevc::main_tier_level(codec).is_some(), "invalid negotiated HEVC configuration");
            return Ok(Self::Hevc(Box::new(hevc::Hevc::new(codec.clone(), time, changed))));
        }
        ensure!(Self::supports(&codec.mime_type), "unsupported framed video");
        Ok(Self::with_time(&codec.mime_type, time, changed))
    }
    pub fn supports(mime: &str) -> bool {
        if mime.eq_ignore_ascii_case("video/AV1") {
            return true;
        }
        mime.eq_ignore_ascii_case("video/H264") || mime.eq_ignore_ascii_case("video/H265")
            || mime.eq_ignore_ascii_case("video/VP8")
    }
    pub fn with_time(mime: &str, time: SourceTime, changed: Arc<Notify>) -> Self {
        if mime.eq_ignore_ascii_case("video/VP8") {
            Self::Vp8(Vp8::with_time(time, changed))
        } else {
            assert!(
                mime.eq_ignore_ascii_case("video/H264"),
                "use negotiated format for framed input"
            );
            Self::H264(H264::with_time(time, changed))
        }
    }
    pub fn video(&self) -> &Video {
        match self {
            Self::Av1(input) => &input.video,
            Self::H264(input) => &input.video,
            Self::Hevc(input) => &input.video,
            Self::Vp8(input) => &input.video,
        }
    }
    pub fn waiting_for_keyframe(&self) -> bool {
        match self {
            Self::Av1(input) => input.waiting,
            Self::H264(input) => input.waiting,
            Self::Hevc(input) => input.waiting,
            Self::Vp8(input) => input.waiting,
        }
    }
    pub fn push(&mut self, sequence: u64, time: u64, packet: Packet) {
        match self {
            Self::Av1(input) => input.builder.push(sequence, time, packet),
            Self::H264(input) => input.push(sequence, time, packet),
            Self::Hevc(input) => input.builder.push(sequence, time, packet),
            Self::Vp8(input) => input.push(sequence, time, packet),
        }
    }
    pub fn pop(&mut self) -> Result<Option<EncodedFrame>> {
        match self {
            Self::Av1(input) => input.pop(),
            Self::H264(input) => input.pop(),
            Self::Hevc(input) => input.pop(),
            Self::Vp8(input) => input.pop(),
        }
    }
}

pub(crate) struct Av1 {
    video: Video,
    builder: AccessUnit<rtc_rtp::codec::av1::Av1Depacketizer>,
    sequence: super::av1::Sequence,
    max: super::av1::OperatingPoint,
    waiting: bool,
}
impl Av1 {
    fn pop(&mut self) -> Result<Option<EncodedFrame>> {
        while let Some(mut sample) = self.builder.pop_or_recover(|data| {
            let mut fresh = super::av1::Sequence::default();
            if !matches!(fresh.receive(data), Ok(Some(true))) {
                return false;
            }
            let Some(point) = fresh.point() else {
                return false;
            };
            if !point.fits(self.max) {
                return false;
            }
            self.sequence = fresh;
            true
        })? {
            if sample.discontinuity {
                self.sequence = Default::default();
                self.waiting = true;
            }
            let Some(key) = self.sequence.receive(&mut sample.data)? else {
                self.waiting = true;
                self.video.request_keyframe();
                continue;
            };
            let actual = self.sequence.point().expect("parsed frame has a sequence");
            ensure!(
                actual.fits(self.max),
                "AV1 sequence exceeds negotiated configuration"
            );
            if self.video.codec().is_some_and(|old| !super::compatible(&actual.rtp(), old)) {
                if !key {
                    self.waiting = true;
                    self.video.request_keyframe();
                    continue;
                }
                self.video = Video::new(self.video.time(), self.video.changed());
            }
            if self.waiting && !key {
                if sample.discontinuity {
                    self.video.request_keyframe();
                }
                continue;
            }
            if key {
                self.video.set_codec(actual.rtp())?;
                self.waiting = false;
            }
            return Ok(Some(EncodedFrame {
                bytes: sample.data,
                presentation_time: self.video.time().presentation(sample.timestamp)?,
                keyframe: key,
                vp8: None,
            }));
        }
        Ok(None)
    }
}
pub(crate) struct Vp8 {
    video: Video,
    builder: AccessUnit<Vp8Frame>,
    waiting: bool,
}
// RFC 6386 section 9.1. The high two dimension bits are scaling hints.
pub(super) fn vp8_keyframe_dimensions(frame: &[u8]) -> Option<(u32, u32)> {
    let [tag, mid, high, 0x9d, 0x01, 0x2a, w0, w1, h0, h1, partitions @ ..] = frame else {
        return None;
    };
    let size = u32::from_le_bytes([*tag, *mid, *high, 0]) >> 5;
    let width = u16::from_le_bytes([*w0, *w1]) & 0x3fff;
    let height = u16::from_le_bytes([*h0, *h1]) & 0x3fff;
    (*tag & 1 == 0 && size > 0 && size as usize <= partitions.len() && width > 0 && height > 0)
        .then_some((width.into(), height.into()))
}

impl Vp8 {
    #[cfg(test)]
    fn new(now: Instant, timestamp: u32, report: SourceReport) -> Self {
        Self::with_time(
            SourceTime::incoming(now, timestamp, report),
            Arc::new(Notify::new()),
        )
    }
    fn with_time(time: SourceTime, changed: Arc<Notify>) -> Self {
        Self {
            video: Video::new(time, changed),
            builder: AccessUnit::new(),
            waiting: true,
        }
    }
    fn push(&mut self, sequence: u64, time: u64, packet: Packet) {
        self.builder.push(sequence, time, packet);
    }
    fn pop(&mut self) -> Result<Option<EncodedFrame>> {
        while let Some(sample) = self
            .builder
            .pop_or_recover(|data| vp8_keyframe_dimensions(data).is_some())?
        {
            let Some(first) = sample.data.first() else {
                continue;
            };
            let keyframe = first & 1 == 0;
            if keyframe && vp8_keyframe_dimensions(&sample.data).is_none() {
                if !self.waiting {
                    self.video.request_keyframe();
                }
                self.waiting = true;
                continue;
            }
            if sample.discontinuity && !keyframe {
                self.waiting = true;
                self.video.request_keyframe();
            }
            if self.waiting && !keyframe {
                continue;
            }
            if self.video.codec().is_none() {
                self.video.set_codec(super::RtpCodec {
                    mime_type: "video/VP8".into(),
                    clock_rate: 90_000,
                    ..Default::default()
                })?;
            }
            self.waiting = false;
            return Ok(Some(EncodedFrame {
                bytes: sample.data,
                presentation_time: self.video.time().presentation(sample.timestamp)?,
                keyframe,
                vp8: sample.metadata,
            }));
        }
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rtc_rtp::codec::h264::H264Payloader;
    use rtc_rtp::packetizer::Payloader;
    use rtc_rtp::Header;
    use std::{sync::Mutex, time::Duration};

    #[test]
    fn parameter_announcements_wait_for_the_picture_that_uses_them() -> Result<()> {
        let mut input = H264::new(Instant::now(), 0, Default::default());
        let mut send = |sequence: u16, bytes: &[u8]| {
            let timestamp = u32::from(sequence) * 3000;
            let packet = Packet {
                header: Header {
                    marker: true,
                    timestamp,
                    sequence_number: sequence,
                    ..Default::default()
                },
                payload: bytes.to_vec().into(),
            };
            input.push(sequence.into(), timestamp.into(), packet);
            input.pop()
        };
        let sps = [0x67, 0x42, 0xc0, 0x1f, 0xd9];
        let pps0 = [0x68, 0xcb, 0x83, 0xcb, 0x20];
        let pps1 = [0x68, 0x52, 0xe0, 0xf2, 0xc8];
        let idr = [0x65, 0x88, 0x84];
        let dependent = [0x41, 0x99, 0x0e, 0x13, 0xf8];
        assert!(send(1, &sps)?.is_none());
        assert!(send(2, &pps0)?.is_none());
        assert!(send(3, &idr)?.unwrap().keyframe);
        assert!(send(4, &pps1)?.is_none());
        assert!(send(5, &idr)?.unwrap().keyframe);
        let next = send(6, &dependent)?.expect("complete dependent picture");
        assert!(!next.keyframe);
        assert_eq!(
            super::super::h264::nals(&next.bytes)?.collect::<Vec<_>>(),
            [&sps[..], &pps1[..], &dependent[..]]
        );
        let repeated = send(7, &dependent)?.expect("same PPS remains active");
        assert_eq!(
            super::super::h264::nals(&repeated.bytes)?.collect::<Vec<_>>(),
            [&dependent[..]]
        );
        Ok(())
    }

    #[test]
    fn completed_idr_after_loss_does_not_request_another_keyframe() -> Result<()> {
        for (independent, resume_at) in [(true, 6_000), (true, 93_001), (false, 93_001)] {
            let now = Instant::now();
            let mut input = H264::new(now, 0, Arc::new(Mutex::new(None)));
            let requests = input.video.requests();
            let mut payloader = H264Payloader::default();
            let mut sequence = 1;
            let key = [
                vec![
                    0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x1e, 0x80, 0, 0, 0, 1, 0x68, 0xce, 0x33, 0, 0,
                    0, 1, 0x65, 0xb8,
                ],
                vec![0x44; 700],
            ]
            .concat();
            for (timestamp, bytes, missing_tail) in [
                (0, key.clone(), false),
                (
                    3_000,
                    [vec![0, 0, 0, 1, 0x61], vec![0x55; 700]].concat(),
                    true,
                ),
                (
                    resume_at,
                    if independent {
                        key.clone()
                    } else {
                        [vec![0, 0, 0, 1, 0x61], vec![0x66; 700]].concat()
                    },
                    false,
                ),
            ] {
                let payloads = payloader.payload(200, &bytes.into())?;
                assert!(
                    payloads.len() > 2,
                    "fixture must use actual FU fragmentation"
                );
                let last = payloads.len() - 1;
                for (index, payload) in payloads.into_iter().enumerate() {
                    let packet = Packet {
                        header: Header {
                            sequence_number: sequence,
                            timestamp,
                            marker: index == last,
                            ..Default::default()
                        },
                        payload,
                    };
                    sequence += 1;
                    if missing_tail && index == last {
                        continue;
                    }
                    input.push(
                        packet.header.sequence_number.into(),
                        timestamp.into(),
                        packet,
                    );
                }
                let frame = input.pop()?;
                match timestamp {
                    0 => {
                        assert!(frame.is_some_and(|frame| frame.keyframe));
                    }
                    3_000 => {
                        assert!(frame.is_none());
                    }
                    _ => {
                        if independent {
                            let frame = frame.expect("independent successor recovers immediately");
                            assert!(frame.keyframe);
                            assert_eq!(
                                frame.presentation_time,
                                now + Duration::from_nanos(u64::from(resume_at) * 1_000_000_000 / 90_000)
                            );
                            assert_eq!(
                                *requests.borrow(),
                                0,
                                "the recovered IDR needs no redundant PLI"
                            );
                        } else {
                            assert!(
                                frame.is_none(),
                                "dependent successor must wait for recovery"
                            );
                            assert!(input.waiting);
                            assert_eq!(
                                *requests.borrow(),
                                1,
                                "loss still requests independent recovery"
                            );
                        }
                    }
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod vp8_tests {
    use super::*;
    use rtc_rtp::codec::vp8::Vp8Payloader;
    use rtc_rtp::packetizer::Payloader;
    use rtc_rtp::Header;

    #[test]
    #[cfg(feature = "capture")]
    fn external_vp8_preserves_the_negotiated_frame_format() -> Result<()> {
        let key = super::super::vp8::KEYFRAME_16X16;
        let time = SourceTime::incoming(Instant::now(), 0, Default::default());
        let mut input = Incoming::external("video/VP8", time, Arc::new(Notify::new()));
        input.push(
            1,
            0,
            Packet {
                header: Header {
                    marker: true,
                    sequence_number: 1,
                    ..Default::default()
                },
                payload: [&[0x10][..], key].concat().into(),
            },
        );
        let frame = input.pop()?.expect("complete VP8 frame");
        assert!(frame.keyframe && frame.vp8.is_some());
        assert_eq!(frame.bytes, key);
        assert_eq!(input.video().codec().unwrap().mime_type, "video/VP8");
        Ok(())
    }

    #[test]
    fn keyframe_admission_waits_for_a_usable_header() -> Result<()> {
        let key = super::super::vp8::KEYFRAME_16X16;
        let mut input = Vp8::new(Instant::now(), 0, Default::default());
        let requests = input.video.requests();
        let mut sequence = 0u16;
        let mut send = |input: &mut Vp8, bytes: &[u8]| {
            sequence += 1;
            let timestamp = u32::from(sequence) * 3000;
            input.push(
                sequence.into(),
                timestamp.into(),
                Packet {
                    header: Header {
                        sequence_number: sequence,
                        timestamp,
                        marker: true,
                        ..Default::default()
                    },
                    payload: [&[0x10][..], bytes].concat().into(),
                },
            );
            input.pop()
        };
        for bytes in [&key[..3], &key[..10], &[1, 0, 0]] {
            assert!(send(&mut input, bytes)?.is_none());
            assert!(input.video.codec().is_none());
        }
        for offset in [3, 6, 8] {
            let mut invalid = key.to_vec();
            invalid[offset] = 0;
            assert!(send(&mut input, &invalid)?.is_none());
        }
        assert_eq!(send(&mut input, key)?.unwrap().bytes, key);
        assert!(!send(&mut input, &[1, 0, 0])?.unwrap().keyframe);
        assert!(send(&mut input, &key[..3])?.is_none());
        assert!(*requests.borrow() > 0);
        assert!(send(&mut input, &[1, 0, 0])?.is_none());
        assert!(send(&mut input, key)?.unwrap().keyframe);
        Ok(())
    }
    #[test]
    fn complete_frames_keep_partitions_and_recover_after_missing_head_or_tail() -> Result<()> {
        for missing_head in [true, false] {
            let now = Instant::now();
            let mut input = Vp8::new(now, 0, Default::default());
            let requests = input.video.requests();
            let mut payloader = Vp8Payloader::default();
            let mut sequence = 0;
            for (timestamp, keyframe, loss) in [
                (0, true, false),
                (3000, false, true),
                (93001, false, false),
                (96001, true, false),
            ] {
                let head = if keyframe {
                    super::super::vp8::KEYFRAME_16X16
                } else {
                    &[1]
                };
                let bytes = [head, &[0x55; 700]].concat();
                let payloads = payloader.payload(200, &bytes.clone().into())?;
                let last = payloads.len() - 1;
                for (index, payload) in payloads.into_iter().enumerate() {
                    let mut descriptor = payload.to_vec();
                    if index == 1 {
                        descriptor[0] |= 0x11;
                    } // S=1, PID=1 is not a frame head.
                    let packet = Packet {
                        header: Header {
                            sequence_number: sequence,
                            timestamp,
                            marker: index == last,
                            ..Default::default()
                        },
                        payload: descriptor.into(),
                    };
                    sequence += 1;
                    if loss && index == if missing_head { 0 } else { last } {
                        continue;
                    }
                    input.push(
                        packet.header.sequence_number.into(),
                        timestamp.into(),
                        packet,
                    );
                }
                let frame = input.pop()?;
                match timestamp {
                    0 | 96001 => {
                        let frame = frame.expect("complete keyframe recovers");
                        assert!(frame.keyframe);
                        assert_eq!(frame.bytes, bytes);
                    }
                    _ => assert!(
                        frame.is_none(),
                        "incomplete/dependent frame cannot escape recovery"
                    ),
                }
            }
            assert!(*requests.borrow() > 0, "loss requests an independent frame");
        }
        Ok(())
    }
}

#[cfg(test)]
mod partition_head_test {
    use super::*;
    use rtc_rtp::Header;

    #[test]
    fn partition_one_cannot_start_an_independent_frame() -> Result<()> {
        let now = Instant::now();
        let mut input = Vp8::new(now, 0, Default::default());
        // The payload happens to begin with an intra-frame tag. Without PID=0
        // this is still only the tail of an unknown frame, not a keyframe.
        input.push(
            1,
            0,
            Packet {
                header: Header {
                    sequence_number: 1,
                    marker: true,
                    ..Default::default()
                },
                payload: vec![0x11, 0, 0x55, 0x55].into(),
            },
        );
        assert!(input.pop()?.is_none());
        input.push(
            2,
            93_001,
            Packet {
                header: Header {
                    sequence_number: 2,
                    timestamp: 93_001,
                    marker: true,
                    ..Default::default()
                },
                payload: [&[0x10][..], super::super::vp8::KEYFRAME_16X16]
                    .concat()
                    .into(),
            },
        );
        let frame = input
            .pop()?
            .expect("partition-zero keyframe recovers after the reorder window");
        assert!(frame.keyframe);
        assert_eq!(frame.bytes, super::super::vp8::KEYFRAME_16X16);
        Ok(())
    }
}

#[cfg(test)]
mod window_tests {
    use super::*;
    use rtc_rtp::Header;

    fn packet(sequence: u64, timestamp: u32, marker: bool, payload: &[u8]) -> Packet {
        Packet {
            header: Header {
                sequence_number: sequence as u16,
                timestamp,
                marker,
                padding: payload.is_empty(),
                ..Default::default()
            },
            payload: payload.to_vec().into(),
        }
    }
    #[test]
    fn a_final_keyframe_can_pass_a_gap_and_a_dependent_picture() -> Result<()> {
        let mut input = Vp8::new(Instant::now(), 0, Default::default());
        let key = [&[0x10][..], super::super::vp8::KEYFRAME_16X16].concat();
        let delta = [0x10, 1, 1, 1];
        input.push(10, 0, packet(10, 0, true, &key));
        assert!(input.pop()?.unwrap().keyframe);
        input.push(12, 3_000, packet(12, 3_000, true, &delta));
        assert!(input.pop()?.is_none());
        input.push(13, 6_000, packet(13, 6_000, true, &key));
        assert!(input.pop()?.expect("no more packets on a static screen").keyframe);
        input.push(11, 1_500, packet(11, 1_500, true, &delta));
        assert!(input.pop()?.is_none(), "late repair cannot replay old pictures");
        input.push(14, 9_000, packet(14, 9_000, true, &delta));
        assert!(!input.pop()?.unwrap().keyframe);
        assert_eq!(*input.video.requests().borrow(), 0);
        Ok(())
    }

    #[test]
    fn headless_start_can_recover_from_a_reversed_keyframe() -> Result<()> {
        let mut input = Vp8::new(Instant::now(), 0, Default::default());
        input.push(1, 0, packet(1, 0, true, &[0, 1, 1, 1]));
        assert!(input.pop()?.is_none());
        let key = super::super::vp8::KEYFRAME_16X16;
        for (i, chunk) in key.chunks(8).enumerate().rev() {
            let seq = 3 + i as u64;
            let descriptor = if i == 0 { 0x10 } else { 0 };
            let payload = [&[descriptor][..], chunk].concat();
            input.push(seq, 3_000, packet(seq, 3_000, i + 1 == key.len().div_ceil(8), &payload));
            let frame = input.pop()?;
            if i == 0 {
                assert_eq!(frame.unwrap().bytes, key);
            } else {
                assert!(frame.is_none());
            }
        }
        Ok(())
    }

    #[test]
    fn a_batch_can_contain_multiple_recoveries_across_rollover() -> Result<()> {
        let epoch = Instant::now();
        let mut input = Vp8::new(epoch, u32::MAX - 2_999, Default::default());
        let key = [&[0x10][..], super::super::vp8::KEYFRAME_16X16].concat();
        for n in 0..3 {
            let seq = 65_534 + 2 * n;
            let time = (1u64 << 32) - 3_000 + 3_000 * n;
            input.push(seq, time, packet(seq, time as u32, true, &key));
        }
        for _ in 0..3 {
            assert!(input.pop()?.expect("drain all completed keys").keyframe);
        }
        assert!(input.pop()?.is_none());
        Ok(())
    }

    #[test]
    fn a_recovery_picture_must_advance_past_the_last_output() -> Result<()> {
        let mut input = Vp8::new(Instant::now(), 0, Default::default());
        let key = [&[0x10][..], super::super::vp8::KEYFRAME_16X16].concat();
        input.push(10, 9_000, packet(10, 9_000, true, &key));
        assert!(input.pop()?.unwrap().keyframe);
        input.push(11, 3_000, packet(11, 3_000, false, &[0x10, 1, 1, 1]));
        input.push(13, 6_000, packet(13, 6_000, true, &key));
        assert!(input.pop()?.is_none(), "stale recovery would be discarded downstream");
        input.push(14, 12_000, packet(14, 12_000, true, &key));
        assert!(input.pop()?.unwrap().keyframe);
        Ok(())
    }

    #[test]
    fn rejected_recovery_keeps_the_original_parameters_and_late_repair() -> Result<()> {
        let mut input = H264::new(Instant::now(), 0, Default::default());
        let mut send = |seq, at: u32, marker, bytes: &[u8]| {
            input.push(seq, at.into(), packet(seq, at, marker, bytes));
            input.pop()
        };
        let sps = [0x67, 0x42, 0xc0, 0x1f, 0xd9];
        let pps = [0x68, 0xcb, 0x83, 0xcb, 0x20];
        let idr = [0x65, 0xb8, 0x80];
        assert!(send(1, 0, false, &sps)?.is_none());
        assert!(send(2, 0, false, &pps)?.is_none());
        let original = send(3, 0, true, &idr)?.unwrap();
        // A future SPS reuses ID 0. Neither a dependent picture nor a damaged
        // candidate may change the parameter sets used by the delayed packet.
        assert!(send(5, 6_000, false, &[0x67, 0x42, 0xc0, 0x1e, 0xd9])?.is_none());
        assert!(send(6, 6_000, false, &pps)?.is_none());
        assert!(send(7, 6_000, true, &[0x41, 0xe0, 0x80])?.is_none());
        assert!(send(8, 9_000, true, &[0x67, 0x42, 0xc0])?.is_none());
        let repaired = send(4, 3_000, true, &idr)?.expect("late IDR repair");
        assert_eq!(repaired.bytes, original.bytes);
        assert!(!input.pop()?.unwrap().keyframe);
        assert_eq!(*input.video.requests().borrow(), 0);
        Ok(())
    }

    #[test]
    fn reversed_idr_slices_wait_for_a_possible_parameter_prefix() -> Result<()> {
        let mut window = AccessUnit::<H264Packet>::new();
        window.push(1, 0, packet(1, 0, true, &[0x61, 1, 2]));
        assert!(window.pop()?.is_some());
        window.push(6, 3_000, packet(6, 3_000, true, &[0x65, 0x4e, 0x80]));
        assert!(window.pop()?.is_none());
        window.push(5, 3_000, packet(5, 3_000, false, &[0x65, 0xb8, 0x80]));
        assert!(window.changed.is_none(), "no reason to reassemble an IDR suffix");
        window.push(4, 3_000, packet(4, 3_000, false, &[0x68, 0xcb, 0x83, 0xcb, 0x20]));
        window.push(3, 3_000, packet(3, 3_000, false, &[0x67, 0x42, 0xc0, 0x1f, 0xd9]));
        let mut probes = 0;
        let candidate = window.pop_or_recover(|_| {
            probes += 1;
            true
        })?;
        assert!(candidate.is_some());
        assert_eq!(probes, 1);
        Ok(())
    }

    #[test]
    fn a_broken_fu_cannot_complete_an_otherwise_valid_idr() -> Result<()> {
        for fragments in [
            vec![0x45],       // orphan end
            vec![0x85],       // missing end
            vec![0xc5],       // start and end
            vec![0x85, 0x41], // mismatched NAL type
            vec![0x85, 0x85, 0x45], // replacement start
        ] {
            let mut input = H264::new(Instant::now(), 0, Default::default());
            let mut push = |seq, marker, bytes: &[u8]| {
                input.push(seq, 6_000, packet(seq, 6_000, marker, bytes));
            };
            push(1, false, &[0x67, 0x42, 0xc0, 0x1f, 0xd9]);
            push(2, false, &[0x68, 0xcb, 0x83, 0xcb, 0x20]);
            push(3, false, &[0x65, 0xb8, 0x80]);
            for (i, &fu) in fragments.iter().enumerate() {
                push(4 + i as u64, i + 1 == fragments.len(), &[0x7c, fu, 0x4e, 0x80]);
            }
            assert!(input.pop()?.is_none(), "accepted broken FU chain {fragments:?}");
            assert!(input.video.codec().is_none());
        }
        Ok(())
    }

    #[test]
    fn an_early_idr_needs_its_own_parameter_sets_even_when_reordered() -> Result<()> {
        let mut input = H264::new(Instant::now(), 0, Default::default());
        let mut send = |seq, at: u32, marker, payload: &[u8]| {
            input.push(seq, at.into(), packet(seq, at, marker, payload));
            input.pop()
        };
        let sps = [0x67, 0x42, 0xc0, 0x1f, 0xd9];
        let pps = [0x68, 0xcb, 0x83, 0xcb, 0x20];
        let idr = [0x65, 0xb8, 0x80];
        assert!(send(1, 0, false, &sps)?.is_none());
        assert!(send(2, 0, false, &pps)?.is_none());
        assert!(send(3, 0, true, &idr)?.unwrap().keyframe);
        // Packet 4 may have changed the contents of the same SPS/PPS IDs.
        assert!(send(8, 6_000, true, &idr)?.is_none());
        assert!(send(5, 6_000, false, &sps)?.is_none());
        assert!(send(7, 6_000, false, &pps)?.is_none());
        assert!(send(6, u32::MAX, true, &[])?.expect("padding closes the gap").keyframe);
        assert!(!send(9, 9_000, true, &[0x41, 0xe0, 0x80])?.unwrap().keyframe);
        Ok(())
    }

    #[test]
    fn an_idr_tail_after_a_gap_cannot_restart_the_reference_chain() -> Result<()> {
        let mut input = H264::new(Instant::now(), 0, Default::default());
        let mut send = |seq, at: u32, marker, payload: &[u8]| {
            input.push(seq, at.into(), packet(seq, at, marker, payload));
            input.pop()
        };
        // Slice header prefixes for I slices using PPS 0, first_mb_in_slice 0 and 1.
        let start = [0x65, 0xb8, 0x80];
        let tail = [0x65, 0x4e, 0x80];
        let delta = [0x41, 0xe0, 0x80]; // P slice using the same PPS 0.
        assert!(send(1, 0, true, &[0x67, 0x42, 0xc0, 0x1f, 0xd9])?.is_none());
        assert!(send(2, 3000, true, &[0x68, 0xcb, 0x83, 0xcb, 0x20])?.is_none());
        assert!(send(3, 6000, true, &start)?.unwrap().keyframe);

        // Packet 4 carried the first slice. Expire its repair window with the next AU.
        assert!(send(5, 9000, true, &tail)?.is_none());
        let next = 6000 + MEDIA_WINDOW as u32;
        assert!(send(6, next, true, &delta)?.is_none(), "published an IDR tail");
        assert!(send(7, next + 3000, true, &delta)?.is_none());

        // A complete picture can have its later slice arrive before the earlier one.
        assert!(send(9, next + 6000, true, &tail)?.is_none());
        assert!(send(8, next + 6000, false, &start)?.unwrap().keyframe);
        assert!(!send(10, next + 9000, true, &delta)?.expect("resumed P slice").keyframe);
        Ok(())
    }

    #[test]
    fn reordered_final_frame_and_padding_keep_the_media_head() -> Result<()> {
        let mut window = AccessUnit::<Vp8Frame>::new();
        // Padding and marker tail arrive before the head, across raw sequence rollover.
        window.push(65_536, u64::MAX, packet(65_536, u32::MAX, true, &[]));
        window.push(
            65_537,
            1 << 32,
            packet(65_537, 0, true, &[0, 0x55, 0x55, 0x55]),
        );
        assert!(window.pop()?.is_none());
        window.push(
            65_535,
            1 << 32,
            packet(65_535, 0, false, &[0x30, 0, 0x44, 0x44]),
        );
        let frame = window
            .pop()?
            .expect("head repair completes the final AU without a successor");
        assert_eq!(frame.data, [0, 0x44, 0x44, 0x55, 0x55, 0x55]);
        assert!(frame.metadata.unwrap().non_reference);
        assert!(!frame.discontinuity);
        assert_eq!(frame.timestamp, 0);
        assert!(window.pop()?.is_none());
        Ok(())
    }
    #[test]
    fn missing_sequence_waits_for_span_or_advancing_media_not_padding_time() -> Result<()> {
        for by_time in [false, true] {
            let mut window = AccessUnit::<Vp8Frame>::new();
            window.push(10, 0, packet(10, 0, true, &[0x10, 0, 1, 1]));
            assert!(window.pop()?.is_some());
            window.push(12, 1, packet(12, 1, true, &[0x10, 0, 2, 2]));
            window.push(13, u64::MAX, packet(13, u32::MAX, true, &[]));
            assert!(
                window.pop()?.is_none(),
                "padding cannot age a missing sequence"
            );
            if by_time {
                window.push(
                    14,
                    MEDIA_WINDOW,
                    packet(14, MEDIA_WINDOW as u32, true, &[0x10, 0, 3, 3]),
                );
            } else {
                window.push(
                    11 + PACKET_WINDOW,
                    u64::MAX,
                    packet(11 + PACKET_WINDOW, u32::MAX, true, &[]),
                );
            }
            let ready = window
                .pop()?
                .expect("expiry drains the retained complete successor");
            assert_eq!(ready.data, [0, 2, 2]);
            assert!(ready.discontinuity);
        }
        Ok(())
    }
    #[test]
    fn contiguous_h264_timestamp_change_retires_the_unmarked_au() -> Result<()> {
        let mut window = AccessUnit::<H264Packet>::new();
        let time = 2_639_689_175;
        for seq in 28_021..=28_027 {
            let fu = if seq == 28_021 { 0x81 } else { 0x01 };
            window.push(seq, time, packet(seq, time as u32, false, &[0x7c, fu, 1]));
        }
        assert!(window.pop()?.is_none());
        let next = time + 7_380;
        window.push(28_028, next, packet(28_028, next as u32, true, &[0x65, 2, 4]));
        let ready = window
            .pop()?
            .expect("independent successor is ready immediately");
        assert_eq!(ready.timestamp, next as u32);
        assert_eq!(ready.data, [0, 0, 0, 1, 0x65, 2, 4]);
        assert!(ready.discontinuity);
        Ok(())
    }
    #[test]
    fn earlier_h264_nal_joins_the_first_picture_before_its_marker() -> Result<()> {
        let mut window = AccessUnit::<H264Packet>::new();
        for seq in [2, 1] {
            window.push(seq, 0, packet(seq, 0, false, &[0x61, seq as u8, 4]));
            assert!(window.pop()?.is_none());
        }
        window.push(3, 0, packet(3, 0, true, &[0x61, 3, 4]));
        let picture = window.pop()?.expect("first picture is complete");
        assert_eq!(
            picture.data,
            [0, 0, 0, 1, 0x61, 1, 4, 0, 0, 0, 1, 0x61, 2, 4, 0, 0, 0, 1, 0x61, 3, 4]
        );
        Ok(())
    }
    #[test]
    fn a_missing_h264_marker_can_still_arrive_before_the_next_timestamp() -> Result<()> {
        let mut window = AccessUnit::<H264Packet>::new();
        window.push(1, 0, packet(1, 0, false, &[0x7c, 0x81, 1]));
        window.push(3, 3_000, packet(3, 3_000, true, &[0x65, 3, 4]));
        assert!(window.pop()?.is_none());
        window.push(2, 0, packet(2, 0, true, &[0x7c, 0x41, 2]));
        let first = window.pop()?.expect("late marker repairs the original AU");
        assert_eq!(first.data, [0, 0, 0, 1, 0x61, 1, 2]);
        assert!(!first.discontinuity);
        assert!(
            !window
                .pop()?
                .expect("following AU remains intact")
                .discontinuity
        );
        Ok(())
    }
    #[test]
    fn expired_h264_prefix_does_not_restart_at_another_nal_in_that_au() -> Result<()> {
        let mut window = AccessUnit::<H264Packet>::new();
        window.push(1, 0, packet(1, 0, false, &[0x61, 1]));
        window.push(3, 0, packet(3, 0, true, &[0x61, 2]));
        assert!(window.pop()?.is_none());
        window.push(
            4,
            MEDIA_WINDOW,
            packet(4, MEDIA_WINDOW as u32, true, &[0x65, 3, 4]),
        );
        let ready = window
            .pop()?
            .expect("new AU survives retired incomplete prefix");
        assert_eq!(ready.timestamp, MEDIA_WINDOW as u32);
        assert_eq!(ready.data, [0, 0, 0, 1, 0x65, 3, 4]);
        assert!(ready.discontinuity);
        Ok(())
    }
    #[test]
    fn malformed_au_is_retired_without_ending_the_source() -> Result<()> {
        let mut window = AccessUnit::<H264Packet>::new();
        // STAP-A has a complete NAL followed by a truncated two-byte length.
        window.push(1, 0, packet(1, 0, true, &[0x78, 0, 2, 0x61, 1, 0]));
        window.push(2, 3_000, packet(2, 3_000, true, &[0x65, 2, 3]));
        let ready = window
            .pop()?
            .expect("a malformed AU does not terminate the reader");
        assert_eq!(ready.timestamp, 3_000);
        assert!(ready.discontinuity);
        Ok(())
    }
    #[test]
    fn padding_cannot_poison_expiry_when_retiring_a_headless_prefix() -> Result<()> {
        let mut window = AccessUnit::<Vp8Frame>::new();
        window.push(1, 0, packet(1, 0, true, &[0, 1, 1, 1]));
        window.push(2, u64::MAX, packet(2, u32::MAX, true, &[]));
        window.push(
            3,
            MEDIA_WINDOW,
            packet(3, MEDIA_WINDOW as u32, true, &[0, 2, 2, 2]),
        );
        assert!(window.pop()?.is_none());
        window.push(
            4,
            MEDIA_WINDOW * 2,
            packet(4, (MEDIA_WINDOW * 2) as u32, true, &[0x10, 0, 3, 3]),
        );
        let ready = window
            .pop()?
            .expect("media time still expires the headless prefix");
        assert_eq!(ready.timestamp, (MEDIA_WINDOW * 2) as u32);
        assert!(ready.discontinuity);
        Ok(())
    }
    #[test]
    fn retiring_old_prefix_leaves_the_future_aus_head_repairable() -> Result<()> {
        let mut window = AccessUnit::<Vp8Frame>::new();
        window.push(1, 0, packet(1, 0, true, &[0, 1, 1, 1]));
        window.push(
            3,
            MEDIA_WINDOW,
            packet(3, MEDIA_WINDOW as u32, true, &[0, 2, 2, 2]),
        );
        assert!(window.pop()?.is_none());
        window.push(
            2,
            MEDIA_WINDOW,
            packet(2, MEDIA_WINDOW as u32, false, &[0x10, 0, 3, 3]),
        );
        let ready = window
            .pop()?
            .expect("future head is still admitted after old-prefix expiry");
        assert_eq!(ready.data, [0, 3, 3, 2, 2, 2]);
        assert!(ready.discontinuity);
        Ok(())
    }
    #[test]
    fn contiguous_padding_after_committed_media_does_not_invent_loss() -> Result<()> {
        let mut window = AccessUnit::<Vp8Frame>::new();
        window.push(1, 0, packet(1, 0, true, &[0x10, 0, 1, 1]));
        assert!(window.pop()?.is_some());
        for sequence in 2..=PACKET_WINDOW + 2 {
            window.push(sequence, u64::MAX, packet(sequence, u32::MAX, true, &[]));
            assert!(window.pop()?.is_none());
        }
        let sequence = PACKET_WINDOW + 3;
        window.push(
            sequence,
            3_000,
            packet(sequence, 3_000, true, &[0x10, 1, 2, 2]),
        );
        let ready = window
            .pop()?
            .expect("known padding bridges to the next dependent AU");
        assert!(!ready.discontinuity);
        assert_eq!(ready.data, [1, 2, 2]);
        Ok(())
    }
    #[test]
    fn access_unit_size_is_checked_before_depacketization_growth() {
        let mut window = AccessUnit::<Vp8Frame>::new();
        let mut head = vec![0; MAX_AU / 2 + 1];
        head[0] = 0x10;
        let tail = vec![0; MAX_AU / 2 + 1];
        window.push(1, 0, packet(1, 0, false, &head));
        window.push(2, 0, packet(2, 0, true, &tail));
        assert_eq!(window.pop().unwrap().unwrap().data.len(), MAX_AU);
        let mut window = AccessUnit::<Vp8Frame>::new();
        let mut oversized = vec![0; MAX_AU + 2];
        oversized[0] = 0x10;
        window.push(1, 0, packet(1, 0, true, &oversized));
        assert!(window.pop().is_err());
    }
}

#[cfg(test)]
mod av1_forward;
