mod vp8;

use super::{
    clock::SourceTime, video::Video, vp8::Vp8FrameMetadata, EncodedFrame, SourceClockReport,
    SourceReport,
};
use crate::media::RtpCodec;
use anyhow::{ensure, Result};
use bytes::Bytes;
use rtc_rtp::{
    codec::h264::H264Payloader,
    packetizer::{new_packetizer, Packetizer as RtpPacketizer, Payloader},
    sequence::{new_random_sequencer, Sequencer},
    Packet,
};
use std::{
    sync::{atomic::{AtomicBool, Ordering}, Arc},
    time::Instant,
};

const RTP_MTU: usize = 1200;
const BROWSER_H264_PACKETS: usize = 2048;

pub(super) fn large_initial_h264(bytes: &[u8]) -> bool {
    H264Payloader::default()
        .payload(RTP_MTU - 12, &Bytes::copy_from_slice(bytes))
        .is_ok_and(|packets| packets.len() > BROWSER_H264_PACKETS)
}

// Inspect the payloads before the SDK assigns sequence numbers. A skipped
// access unit advances no RTP sequence space and cannot elicit gap recovery.
#[derive(Clone, Debug)]
struct BrowserH264Payloader {
    inner: H264Payloader,
    can_receive_large_h264: Arc<AtomicBool>,
    rejected: Arc<AtomicBool>,
}

impl Payloader for BrowserH264Payloader {
    fn payload(&mut self, mtu: usize, bytes: &Bytes) -> rtc_shared::error::Result<Vec<Bytes>> {
        let packets = self.inner.payload(mtu, bytes)?;
        if packets.len() > BROWSER_H264_PACKETS && !self.can_receive_large_h264.load(Ordering::Relaxed) {
            self.rejected.store(true, Ordering::Relaxed);
            return Ok(Vec::new());
        }
        Ok(packets)
    }

    fn clone_to(&self) -> Box<dyn Payloader> {
        Box::new(self.clone())
    }
}

struct SharedFrame(Arc<EncodedFrame>);

impl AsRef<[u8]> for SharedFrame {
    fn as_ref(&self) -> &[u8] {
        &self.0.bytes
    }
}

/// A stable sender's RTP timeline and its original capture-time correlation.
pub(crate) struct Packetizer {
    inner: Box<dyn RtpPacketizer>,
    vp8: Option<vp8::Descriptor>,
    active_mime: String,
    can_receive_large_h264: Option<Arc<AtomicBool>>,
    rejected_h264: Option<Arc<AtomicBool>>,
    ssrc: u32,
    clock_rate: u32,
    time: SourceTime,
    previous_ticks: i128,
    sequencer: Box<dyn Sequencer>,
    payload_type: u8,
    timestamp_origin: Option<u32>,
    source: Option<Video>,
    pub(super) dimensions: Option<(u32, u32)>,
    offset: i128,
    report: SourceReport,
}
impl Packetizer {
    pub fn new(
        codec: &RtpCodec,
        payload_type: u8,
        ssrc: u32,
        time: SourceTime,
        report: SourceReport,
    ) -> Result<Self> {
        Self::for_output(codec, payload_type, ssrc, time, report, None)
    }

    pub(super) fn for_output(
        codec: &RtpCodec,
        payload_type: u8,
        ssrc: u32,
        time: SourceTime,
        report: SourceReport,
        can_receive_large_h264: Option<Arc<AtomicBool>>,
    ) -> Result<Self> {
        let sequencer: Box<dyn Sequencer> = Box::new(new_random_sequencer());
        let rejected_h264 = can_receive_large_h264.as_ref().map(|_| Arc::new(AtomicBool::new(false)));
        let (inner, vp8) = Self::inner(
            codec, payload_type, ssrc, time.epoch, sequencer.clone(),
            can_receive_large_h264.clone().zip(rejected_h264.clone()),
        )?;
        Ok(Self {
            inner,
            vp8,
            active_mime: codec.mime_type.clone(),
            can_receive_large_h264,
            rejected_h264,
            sequencer,
            payload_type,
            timestamp_origin: None,
            ssrc,
            clock_rate: codec.clock_rate,
            time,
            previous_ticks: 0,
            source: None,
            dimensions: None,
            offset: 0,
            report,
        })
    }

    fn inner(
        codec: &RtpCodec,
        payload_type: u8,
        ssrc: u32,
        epoch: Instant,
        sequencer: Box<dyn Sequencer>,
        h264_limit: Option<(Arc<AtomicBool>, Arc<AtomicBool>)>,
    ) -> Result<(Box<dyn RtpPacketizer>, Option<vp8::Descriptor>)> {
        let vp8 = codec.mime_type.eq_ignore_ascii_case("video/VP8");
        let payloader: Box<dyn rtc_rtp::packetizer::Payloader> = if vp8 {
            let mut payloader = rtc_rtp::codec::vp8::Vp8Payloader::default();
            payloader.enable_picture_id = true;
            Box::new(payloader)
        } else if codec.mime_type.eq_ignore_ascii_case("video/AV1") {
            Box::<rtc_rtp::codec::av1::Av1Payloader>::default()
        } else if codec.mime_type.eq_ignore_ascii_case("video/H265") {
            Box::new(rtc_rtp::codec::h265::HevcPayloader)
        } else if codec.mime_type.eq_ignore_ascii_case("video/H264") {
            match h264_limit {
                Some((can_receive_large_h264, rejected)) => Box::new(BrowserH264Payloader {
                    inner: H264Payloader::default(), can_receive_large_h264, rejected,
                }),
                None => Box::<H264Payloader>::default(),
            }
        } else if codec.mime_type.eq_ignore_ascii_case("audio/opus") {
            Box::<rtc_rtp::codec::opus::OpusPayloader>::default()
        } else {
            return Err(rtc_shared::error::Error::ErrNoPayloaderForCodec.into());
        };
        Ok((
            Box::new(new_packetizer(
                epoch,
                RTP_MTU - if vp8 { vp8::DESCRIPTOR_GROWTH } else { 0 },
                payload_type,
                ssrc,
                payloader,
                sequencer,
                codec.clock_rate,
            )),
            vp8.then(vp8::Descriptor::default),
        ))
    }

    fn source_ticks(&self, presentation_time: Instant) -> i128 {
        super::clock::signed_nanos(presentation_time, self.time.epoch) * i128::from(self.clock_rate)
            / 1_000_000_000
    }

    pub fn packetize_source(
        &mut self,
        video: &Video,
        frame: &Arc<EncodedFrame>,
    ) -> Result<Vec<Packet>> {
        if self
            .source
            .as_ref()
            .is_none_or(|current| !current.same(video))
        {
            if let Some(codec) = video.codec() {
                if !codec.mime_type.eq_ignore_ascii_case(&self.active_mime) {
                    ensure!(
                        frame.keyframe && codec.clock_rate == self.clock_rate,
                        "format change requires independent video at the sender clock rate"
                    );
                    (self.inner, self.vp8) = Self::inner(
                        codec,
                        self.payload_type,
                        self.ssrc,
                        self.time.epoch,
                        self.sequencer.clone(),
                        self.can_receive_large_h264.clone().zip(self.rejected_h264.clone()),
                    )?;
                    self.active_mime.clone_from(&codec.mime_type);
                }
            }
            self.offset = if self.source.is_some() {
                (self.previous_ticks + 1 - self.source_ticks(frame.presentation_time)).max(0)
            } else {
                0
            };
            self.source = Some(video.clone());
            self.dimensions = None;
        }
        if frame.keyframe {
            self.dimensions = if self.vp8.is_some() {
                super::incoming::vp8_keyframe_dimensions(&frame.bytes)
            } else if self.active_mime.eq_ignore_ascii_case("video/H264") {
                super::h264::keyframe_dimensions(&frame.bytes)
            } else if self.active_mime.eq_ignore_ascii_case("video/H265") {
                super::hevc::independent_picture(&frame.bytes).ok().and_then(|(_, size)| size)
            } else { None };
        }
        // H264 can retain NAL slices in packets and in its parameter-set cache.
        let bytes = Bytes::from_owner(SharedFrame(Arc::clone(frame)));
        let packets = self.packetize(bytes, frame.presentation_time, frame.vp8)?;
        if self.active_mime.eq_ignore_ascii_case("video/H264")
            && (packets.len() > BROWSER_H264_PACKETS || self.h264_rejected())
        {
            video.observe_large_h264();
        }
        Ok(packets)
    }

    pub(super) fn h264_rejected(&self) -> bool {
        self.rejected_h264.as_ref().is_some_and(|flag| flag.load(Ordering::Relaxed))
    }

    pub fn packetize(
        &mut self,
        bytes: impl Into<Bytes>,
        presentation_time: Instant,
        metadata: Option<Vp8FrameMetadata>,
    ) -> Result<Vec<Packet>> {
        // Only the hop RTP timeline is translated on a source switch. Retain
        // the offset for this feed, preserving its subsequent frame intervals.
        let ticks = self.source_ticks(presentation_time) + self.offset;
        let bytes = bytes.into();
        ensure!(
            bytes.len() <= super::MAX_AU,
            "encoded video frame exceeds source limit"
        );
        self.packetize_ticks(&bytes, presentation_time, metadata, ticks)
    }

    /// Audio sample positions own RTP spacing; capture time still owns the SR.
    pub fn packetize_audio(
        &mut self,
        bytes: Vec<u8>,
        presentation_time: Instant,
        sample_position: u64,
    ) -> Result<Vec<Packet>> {
        self.packetize_ticks(
            &bytes.into(),
            presentation_time,
            None,
            i128::from(sample_position),
        )
    }

    fn packetize_ticks(
        &mut self,
        bytes: &Bytes,
        presentation_time: Instant,
        metadata: Option<Vp8FrameMetadata>,
        ticks: i128,
    ) -> Result<Vec<Packet>> {
        ensure!(!bytes.is_empty(), "source produced an empty encoded frame");
        let keyframe = bytes[0] & 1 == 0;
        // Advance before packetizing: irregular capture intervals and dropped raw
        // frames must not move the RTP clock onto the encoder's delivery cadence.
        self.inner
            .skip_samples((ticks - self.previous_ticks) as u32);
        self.previous_ticks = ticks;
        if let Some(flag) = &self.rejected_h264 {
            flag.store(false, Ordering::Relaxed);
        }
        let mut packets = self.inner.packetize(Instant::now(), bytes, 0)?;
        if let Some(vp8) = &mut self.vp8 {
            vp8.rewrite(&mut packets, metadata, keyframe)?;
        }
        // The payloader may cache parameter sets or omit non-picture NALs.
        // No RTP was sent, so retain the last sender report correlation.
        let Some(first) = packets.first() else {
            return Ok(packets);
        };
        // Each SDK packetizer chooses a random RTP epoch; this SSRC retains its first one.
        let origin = self
            .timestamp_origin
            .get_or_insert_with(|| first.header.timestamp.wrapping_sub(ticks as u32));
        let timestamp = origin.wrapping_add(ticks as u32);
        for packet in &mut packets {
            packet.header.timestamp = timestamp;
        }
        *self.report.lock().unwrap() = Some((
            SourceClockReport {
                ssrc: self.ssrc,
                ntp_time: self.source.as_ref().map(Video::time).as_ref().unwrap_or(&self.time).ntp(presentation_time).unwrap_or(0),
                rtp_time: timestamp,
            },
            presentation_time,
        ));
        Ok(packets)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rtc_shared::time::SystemInstant;
    use std::time::Duration;

    #[test]
    fn large_h264_boundary_uses_actual_output_parameter_sets() -> Result<()> {
        let epoch = Instant::now();
        let time = SourceTime::local(epoch, SystemInstant::now(epoch));
        let video = Video::new(time.clone(), Default::default());
        let fresh = Video::new(time.clone(), Default::default());
        let codec = RtpCodec::h264([0x42, 0xe0, 0x1f]);
        video.set_codec(codec.clone())?;
        fresh.set_codec(codec.clone())?;
        let mut limited = Packetizer::for_output(&codec, 96, 42, time.clone(), Default::default(), Some(Arc::new(false.into())))?;
        let native_capability = Arc::new(AtomicBool::new(true));
        let mut native = Packetizer::for_output(&codec, 96, 43, time, Default::default(), Some(native_capability.clone()))?;
        let frame = |ms, bytes| Arc::new(EncodedFrame {
            bytes,
            presentation_time: epoch + Duration::from_millis(ms),
            keyframe: true,
            vp8: None,
        });

        // This IDR alone fits. The SDK's cached SPS/PPS emit one extra RTP packet.
        let idr = frame(40, {
            let mut bytes = vec![0x65];
            bytes.resize(1 + (RTP_MTU - 12 - 2) * BROWSER_H264_PACKETS, 0xa5);
            bytes
        });
        video.observe_initial_h264(&idr);
        assert!(video.fits_receiver(false));
        let small = frame(0, vec![0x65, 0xa5, 0xa5]);
        let before = limited.packetize_source(&video, &small)?[0].header.sequence_number;
        let parameters = frame(20, vec![0, 0, 1, 0x67, 0x42, 0, 0, 1, 0x68, 0xa5]);
        assert!(limited.packetize_source(&video, &parameters)?.is_empty());
        assert!(native.packetize_source(&video, &parameters)?.is_empty());
        assert!(limited.packetize_source(&video, &idr)?.is_empty());
        assert!(limited.h264_rejected());
        assert!(!video.fits_receiver(false));
        assert!(video.fits_receiver(true));
        assert!(fresh.fits_receiver(false));
        let full = native.packetize_source(&video, &idr)?;
        assert_eq!(full.len(), BROWSER_H264_PACKETS + 1);
        assert!(full.last().unwrap().header.marker);

        let packets = limited.packetize_source(&video, &idr)?;
        assert_eq!(packets.len(), BROWSER_H264_PACKETS);
        assert_eq!(packets[0].header.sequence_number, before.wrapping_add(1));
        assert!(!limited.h264_rejected());

        let mut oversized_first = idr.bytes.clone();
        oversized_first.push(0xa5);
        fresh.observe_initial_h264(&frame(0, oversized_first));
        assert!(!fresh.fits_receiver(false));
        native_capability.store(false, Ordering::Relaxed);
        assert!(native.packetize_source(&fresh, &frame(60, vec![0x65; 3_000_000]))?.is_empty());
        assert!(native.h264_rejected());
        Ok(())
    }

    #[test]
    fn codec_change_preserves_sender_sequence_and_timestamp() -> Result<()> {
        let epoch = Instant::now();
        let time = SourceTime::local(epoch, SystemInstant::now(epoch));
        let h = Video::new(time.clone(), Default::default());
        h.set_codec(RtpCodec::h264([0x42, 0xe0, 0x1f]))?;
        let v = Video::new(time.clone(), Default::default());
        v.set_codec(RtpCodec {
            mime_type: "video/VP8".into(),
            clock_rate: 90_000,
            ..Default::default()
        })?;
        let h264: &[u8] = &[
            0, 0, 0, 1, 103, 66, 192, 11, 140, 104, 66, 73, 168, 8, 104, 8, 60, 34, 17, 168, 0, 0,
            0, 1, 104, 206, 60, 128, 0, 0, 0, 1, 101, 184, 0, 4, 9, 255, 255, 248, 34, 191, 28, 0,
            4, 7, 35, 128, 0, 129, 188, 152, 172, 156, 157, 98, 181, 215, 93, 117, 215, 93, 117,
            215, 94,
        ];
        let mut sender = Packetizer::new(h.codec().unwrap(), 96, 42, time, Default::default())?;
        let mut previous: Option<(u16, u32)> = None;
        for (i, (video, bytes)) in [
            (&h, h264),
            (&v, super::super::vp8::KEYFRAME_16X16),
            (&h, h264),
        ]
        .into_iter()
        .enumerate()
        {
            let frame = Arc::new(EncodedFrame {
                bytes: bytes.to_vec(),
                presentation_time: epoch + Duration::from_millis(20 * i as u64),
                keyframe: true,
                vp8: None,
            });
            let packets = sender.packetize_source(video, &frame)?;
            let first = packets.first().unwrap();
            let last = packets.last().unwrap();
            assert!(last.header.marker);
            assert_eq!(first.header.ssrc, 42);
            if let Some((seq, timestamp)) = previous {
                assert_eq!(first.header.sequence_number, seq.wrapping_add(1));
                assert_eq!(first.header.timestamp.wrapping_sub(timestamp), 1800);
            }
            if i == 1 {
                assert!(last.payload.ends_with(bytes));
            } else {
                assert_eq!(last.payload[0] & 31, 5);
            }
            previous = Some((last.header.sequence_number, last.header.timestamp));
        }
        Ok(())
    }

    #[test]
    fn early_layer_switch_preserves_frames_before_the_reference_epoch() -> Result<()> {
        let epoch = Instant::now();
        let time = SourceTime::local(epoch, SystemInstant::now(epoch));
        let reference = Video::new(time.clone(), Default::default());
        let early = Video::new(time.clone(), Default::default());
        let mut sender = Packetizer::new(
            &RtpCodec::h264([0x42, 0xe0, 0x1f]),
            96,
            42,
            time,
            Default::default(),
        )?;
        let mut previous = None;
        let mut intervals = Vec::new();
        for (video, at) in [
            (&reference, epoch),
            (&early, epoch - Duration::from_micros(33_334)),
            (&early, epoch - Duration::from_micros(16_667)),
            (&early, epoch),
            (&early, epoch + Duration::from_millis(100)),
            // Resume on the same feed after a full 32-bit RTP clock cycle.
            (&early, epoch + Duration::from_millis(50_000_100)),
            (&early, epoch + Duration::from_millis(50_000_120)),
        ] {
            let frame = Arc::new(EncodedFrame {
                bytes: vec![0x65, 42, 0x80],
                presentation_time: at,
                keyframe: true,
                vp8: None,
            });
            let timestamp = sender.packetize_source(video, &frame)?[0].header.timestamp;
            if let Some(last) = previous {
                intervals.push(timestamp.wrapping_sub(last));
            }
            previous = Some(timestamp);
        }
        assert_eq!(
            intervals,
            [1, 1500, 1500, 9000, 4_500_000_000u64 as u32, 1800]
        );
        Ok(())
    }

    #[test]
    fn vp8_output_size_follows_the_packetized_representation() -> Result<()> {
        let epoch = Instant::now();
        let time = SourceTime::local(epoch, SystemInstant::now(epoch));
        let high = Video::new(time.clone(), Default::default());
        let low = Video::new(time.clone(), Default::default());
        let codec = RtpCodec {
            mime_type: "video/VP8".into(),
            clock_rate: 90_000,
            ..Default::default()
        };
        let mut sender = Packetizer::new(&codec, 96, 42, time, Default::default())?;
        let mut write = |video: &Video, ms: u64, keyframe: bool, width: u16| -> Result<_> {
            let mut bytes = super::super::vp8::KEYFRAME_16X16.to_vec();
            bytes[6..8].copy_from_slice(&width.to_le_bytes());
            if !keyframe {
                bytes[0] |= 1;
            }
            let frame = Arc::new(EncodedFrame {
                bytes,
                keyframe,
                vp8: None,
                presentation_time: epoch + Duration::from_millis(ms),
            });
            assert!(!sender.packetize_source(video, &frame)?.is_empty());
            Ok(sender.dimensions)
        };
        assert_eq!(write(&high, 0, true, 320)?, Some((320, 16)));
        assert_eq!(write(&high, 20, false, 0)?, Some((320, 16)));
        assert_eq!(write(&low, 40, true, 0)?, None);
        assert_eq!(write(&low, 60, true, 160)?, Some((160, 16)));
        Ok(())
    }

    #[test]
    fn h264_packets_and_cached_parameter_sets_share_the_encoded_frame() -> Result<()> {
        let epoch = Instant::now();
        let time = SourceTime::local(epoch, SystemInstant::now(epoch));
        let video = Video::new(time.clone(), Default::default());
        let mut packetizer = Packetizer::new(
            &RtpCodec::h264([0x42, 0xc0, 0x1e]),
            96,
            42,
            time,
            Default::default(),
        )?;
        let frame = Arc::new(EncodedFrame {
            // An IDR followed by SPS/PPS cached until the next picture.
            bytes: vec![
                0, 0, 1, 0x65, 42, 0x80, 0, 0, 1, 0x67, 0x42, 0, 0, 1, 0x68, 0xce,
            ],
            presentation_time: epoch,
            keyframe: true,
            vp8: None,
        });
        let source_frame = Arc::downgrade(&frame);
        let packets = packetizer.packetize_source(&video, &frame)?;
        assert_eq!(packets.len(), 1);
        assert_eq!(packets[0].payload.as_ptr(), frame.bytes[3..].as_ptr());
        drop(frame);
        assert_eq!(&packets[0].payload[..], &[0x65, 42, 0x80]);
        drop(packets);
        assert!(source_frame.upgrade().is_some());

        let next = packetizer.packetize(
            vec![0x65, 24, 0x80],
            epoch + Duration::from_millis(16),
            None,
        )?;
        assert_eq!(
            &next[0].payload[..],
            &[0x78, 0, 2, 0x67, 0x42, 0, 2, 0x68, 0xce]
        );
        assert!(source_frame.upgrade().is_none());
        Ok(())
    }

    #[test]
    fn h264_metadata_preserves_sender_and_source_clock() -> Result<()> {
        let epoch = Instant::now();
        let report: SourceReport = Default::default();
        let mut packetizer = Packetizer::new(
            &RtpCodec {
                mime_type: "video/H264".into(),
                clock_rate: 90_000,
                ..Default::default()
            },
            96,
            42,
            SourceTime::local(epoch, SystemInstant::now(epoch)),
            report.clone(),
        )?;
        let picture = vec![0, 0, 0, 1, 0x65, 42, 0x80];
        let first = packetizer.packetize(picture.clone(), epoch, None)?;
        let last = first.last().unwrap();
        // Parameter sets from the controlled hardware capture fixture.
        let parameters = vec![
            0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x1e, 0x95, 0xa0, 0x28, 0x0b, 0xfe, 0x5c, 5, 0xa8, 8, 8,
            0x0a, 0, 0, 7, 0xd0, 0, 1, 0xd4, 0xc0, 0x1e, 0x38, 0x4d, 0x40, 0, 0, 0, 1, 0x68, 0xce,
            0x3c, 0x80,
        ];
        for (ms, bytes) in [
            (10, parameters),
            (20, vec![0, 0, 0, 1, 9, 0xf0]),
            (30, vec![0, 0, 0, 1, 12, 0xff, 0x80]),
        ] {
            assert!(packetizer
                .packetize(bytes, epoch + Duration::from_millis(ms), None)?
                .is_empty());
            let current = report.lock().unwrap();
            let (current, at) = current.as_ref().unwrap();
            assert_eq!(current.rtp_time, last.header.timestamp);
            assert_eq!(*at, epoch);
        }
        let next = packetizer.packetize(picture, epoch + Duration::from_millis(50), None)?;
        assert_eq!(
            next[0].header.sequence_number,
            last.header.sequence_number.wrapping_add(1)
        );
        assert_eq!(
            next[0].header.timestamp.wrapping_sub(last.header.timestamp),
            4500
        );
        assert_eq!(next[0].payload[0] & 0x1f, 24); // Cached SPS/PPS precede the slice.
        assert!(packetizer
            .packetize(vec![], epoch + Duration::from_millis(60), None)
            .is_err());
        assert!(packetizer
            .packetize(
                vec![0; crate::media::MAX_AU + 1],
                epoch + Duration::from_millis(60),
                None
            )
            .is_err());
        Ok(())
    }
}

#[cfg(test)]
mod vp8_tests {
    use super::*;
    use rtc_rtp::codec::vp8::Vp8Packet;
    use rtc_rtp::packetizer::Depacketizer;
    use rtc_shared::time::SystemInstant;
    use std::time::Duration;

    #[test]
    fn vp8_output_keeps_picture_id_across_complete_frames() -> Result<()> {
        let now = Instant::now();
        let mut output = Packetizer::new(
            &RtpCodec {
                mime_type: "video/VP8".into(),
                clock_rate: 90_000,
                ..Default::default()
            },
            96,
            42,
            SourceTime::local(now, SystemInstant::now(now)),
            Default::default(),
        )?;
        let mut previous = None;
        for index in 0..3 {
            let bytes = [vec![if index == 0 { 0 } else { 1 }], vec![0x55; 3000]].concat();
            let packets =
                output.packetize(bytes.clone(), now + Duration::from_millis(index * 50), None)?;
            assert!(packets.len() > 1);
            let mut assembled = Vec::new();
            let mut picture = None;
            for (part, p) in packets.iter().enumerate() {
                let mut descriptor = Vp8Packet::default();
                assembled.extend_from_slice(&descriptor.depacketize(&p.payload)?);
                assert_eq!(descriptor.i, 1);
                assert_eq!(descriptor.s, if part == 0 { 1 } else { 0 });
                assert_eq!(p.header.marker, part == packets.len() - 1);
                assert_eq!(
                    descriptor.picture_id,
                    *picture.get_or_insert(descriptor.picture_id)
                );
            }
            assert_eq!(assembled, bytes);
            if let Some(last) = previous {
                assert_eq!(picture.unwrap(), (last + 1) & 0x7fff);
            }
            previous = picture;
        }
        Ok(())
    }
}
