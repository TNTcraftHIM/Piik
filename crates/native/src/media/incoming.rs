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
    fn chain_valid(&self, _previous: Option<bool>, _marker: bool) -> bool {
        true
    }
    fn continuation(&self) -> Option<bool> {
        None
    }
    fn metadata(&self) -> Option<Vp8FrameMetadata> {
        None
    }
}
impl AuCodec for H264Packet {}
impl AuCodec for rtc_rtp::codec::av1::Av1Depacketizer {
    fn chain_valid(&self, previous: Option<bool>, marker: bool) -> bool {
        self.z == previous.unwrap_or(false) && !(marker && self.y)
    }
    fn continuation(&self) -> Option<bool> {
        Some(self.y)
    }
}
impl AuCodec for Vp8Frame {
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
            latest_time: 0,
            discontinuity: false,
            codec: PhantomData,
        }
    }
    fn push(&mut self, sequence: u64, time: u64, packet: Packet) {
        if self.next.is_some_and(|(next, _)| sequence < next) {
            return;
        }
        if !packet.payload.is_empty() {
            self.latest_time = self.latest_time.max(time);
        }
        self.packets
            .entry(sequence)
            .or_insert(Fragment { time, packet });
    }
    fn expired(&self, sequence: u64, time: u64) -> bool {
        self.packets.last_key_value().is_some_and(|(&last, _)| {
            last.saturating_sub(sequence) >= PACKET_WINDOW
                || self.latest_time.saturating_sub(time) >= MEDIA_WINDOW
        })
    }
    fn pop(&mut self) -> Result<Option<Complete>> {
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
                    self.packets = self.packets.split_off(&next);
                }
                // Before the first head, padding cannot establish a rejection floor.
                if let Some((&last, _)) = self.packets.last_key_value() {
                    self.packets = self
                        .packets
                        .split_off(&last.saturating_sub(PACKET_WINDOW - 1));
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
                let timestamp = self.packets[&head_sequence].packet.header.timestamp;
                let mut decoder = D::default();
                let mut metadata = None;
                let mut malformed = false;
                let mut previous_fragment = None;
                let mut data = Vec::new();
                for (&sequence, fragment) in self.packets.range(head_sequence..=end) {
                    if fragment.packet.payload.is_empty() {
                        continue;
                    }
                    let Ok(bytes) = decoder.depacketize(&fragment.packet.payload) else {
                        malformed = true;
                        break;
                    };
                    if !decoder.chain_valid(previous_fragment, fragment.packet.header.marker) {
                        malformed = true;
                        break;
                    }
                    previous_fragment = decoder.continuation();
                    ensure!(
                        bytes.len() <= MAX_AU - data.len(),
                        "access unit exceeds Native media limit"
                    );
                    data.extend_from_slice(&bytes);
                    if sequence == head_sequence {
                        metadata = decoder.metadata();
                    }
                }
                self.packets = self.packets.split_off(&(end + 1));
                self.next = Some((end + 1, time));
                if malformed {
                    self.discontinuity = true;
                    continue;
                }
                return Ok(Some(Complete {
                    data,
                    timestamp,
                    metadata,
                    discontinuity: std::mem::take(&mut self.discontinuity),
                }));
            }
            let time = head.map_or(age, |(_, time)| time);
            if !contiguous_timestamp_change && !self.expired(start, time) {
                self.scanned = head.map(|(sequence, _)| sequence..expected);
                return Ok(None);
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
            let remaining = self.packets.split_off(&cutoff);
            self.discontinuity |=
                first > start || self.packets.values().any(|f| !f.packet.payload.is_empty());
            self.packets = remaining;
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
        while let Some(mut sample) = self.builder.pop()? {
            use super::h264::Picture;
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
                presentation_time: self.video.time().presentation(sample.timestamp),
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
        while let Some(mut sample) = self.builder.pop()? {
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
            if let Some(admitted) = self.video.codec() {
                let limit = super::av1::OperatingPoint::receive(admitted);
                ensure!(
                    limit.is_some_and(|limit| actual.fits(limit)),
                    "AV1 sequence exceeds announced feed format (expected within {limit:?}, actual {actual:?})"
                );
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
                presentation_time: self.video.time().presentation(sample.timestamp),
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
        while let Some(sample) = self.builder.pop()? {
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
                presentation_time: self.video.time().presentation(sample.timestamp),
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
        for independent in [true, false] {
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
                    93_001,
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
                                now + Duration::from_nanos(93_001 * 1_000_000_000 / 90_000)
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
