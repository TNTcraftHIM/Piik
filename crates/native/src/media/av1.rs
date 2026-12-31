//! Facts from a locally encoded low-overhead AV1 sequence (AV1 §5.3, §5.5).
use super::RtpCodec;
use anyhow::{anyhow, ensure, Result};
use scuffle_av1::{seq::SequenceHeaderObu, ObuHeader, ObuType};
use std::io::Cursor;

#[derive(Debug, Copy, Clone, PartialEq, Eq)]
pub(super) struct OperatingPoint {
    pub profile: u8,
    pub level: u8,
    pub tier: u8,
}

impl OperatingPoint {
    pub(super) fn receive(format: &RtpCodec) -> Option<Self> {
        let value = |name, default| match super::fmtp(format, name) {
            Some(value) => value.parse::<u8>().ok(),
            None => Some(default),
        };
        let point = Self {
            profile: value("profile", 0)?,
            level: value("level-idx", 5)?,
            tier: value("tier", 0)?,
        };
        (point.profile <= 2 && point.level <= 31 && point.tier <= 1).then_some(point)
    }

    pub(super) fn fits(self, receiver: Self) -> bool {
        self.profile <= receiver.profile
            && self.level <= receiver.level
            && self.tier <= receiver.tier
    }

    pub(super) fn rtp(self) -> RtpCodec {
        RtpCodec {
            mime_type: "video/AV1".into(),
            clock_rate: 90_000,
            sdp_fmtp_line: format!(
                "profile={};level-idx={};tier={}",
                self.profile, self.level, self.tier
            ),
            ..Default::default()
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ObuInput {
    Received,
    #[cfg(any(feature = "capture", test))]
    CaptureFrame,
    #[cfg(any(feature = "capture", test))]
    CaptureConfiguration,
}

#[derive(Default)]
pub(crate) struct Sequence {
    header: Option<(Vec<u8>, OperatingPoint, bool)>,
}

impl Sequence {
    /// Install a separate codec-configuration OBU sequence before its first frame.
    #[cfg(any(feature = "capture", test))]
    pub(crate) fn configure(&mut self, obus: &[u8]) -> Result<()> {
        ensure!(obus.len() <= super::MAX_AU, "AV1 codec configuration exceeds media limit");
        let mut next = Self::default();
        ensure!(
            next.inspect(obus, ObuInput::CaptureConfiguration)?.is_none(),
            "invalid AV1 codec configuration"
        );
        *self = next;
        Ok(())
    }

    /// Validate native low-overhead OBUs and prime a clean displayed key for a cold reader.
    #[cfg(any(feature = "capture", test))]
    pub(crate) fn prepare(&mut self, au: &mut Vec<u8>, clean: bool) -> Result<bool> {
        let (key, insert_at, received_header) = self
            .inspect(au, ObuInput::CaptureFrame)?
            .ok_or_else(|| anyhow!("AV1 frame before sequence header"))?;
        self.prime(au, clean && key, insert_at, received_header)
    }

    pub(super) fn receive(&mut self, au: &mut Vec<u8>) -> Result<Option<bool>> {
        let Some((key, at, header)) = self.inspect(au, ObuInput::Received)? else {
            return Ok(None);
        };
        self.prime(au, key, at, header).map(Some)
    }

    fn prime(
        &self,
        au: &mut Vec<u8>,
        key: bool,
        insert_at: usize,
        received_header: bool,
    ) -> Result<bool> {
        if key && !received_header {
            let header = &self.header.as_ref().unwrap().0;
            ensure!(
                header.len() <= super::MAX_AU.saturating_sub(au.len()),
                "primed AV1 AU exceeds media limit"
            );
            au.splice(insert_at..insert_at, header.iter().copied());
        }
        Ok(key)
    }

    pub(super) fn point(&self) -> Option<OperatingPoint> {
        self.header.as_ref().map(|h| h.1)
    }

    fn inspect(&mut self, au: &[u8], input: ObuInput) -> Result<Option<(bool, usize, bool)>> {
        let mut position = 0;
        let mut insert_at = 0;
        let mut received_header = false;
        let mut displayed_key = false;
        let mut saw_frame = false;
        let mut has_tiles = false;
        while position < au.len() {
            let start = position;
            let mut cursor = Cursor::new(&au[start..]);
            let header = ObuHeader::parse(&mut cursor)?;
            #[cfg(any(feature = "capture", test))]
            if input == ObuInput::CaptureConfiguration {
                ensure!(matches!(header.obu_type, ObuType::SequenceHeader | ObuType::Metadata |
                    ObuType::TemporalDelimiter | ObuType::Padding), "picture data in AV1 codec configuration");
            }
            position += usize::try_from(cursor.position())?;
            let size = header
                .size
                .map(usize::try_from)
                .transpose()?
                .unwrap_or(au.len() - position);
            let end = position
                .checked_add(size)
                .filter(|end| *end <= au.len())
                .ok_or_else(|| anyhow!("truncated AV1 OBU"))?;
            let mut data = &au[position..end];
            ensure!(
                header
                    .extension_header
                    .as_ref()
                    .is_none_or(|x| x.temporal_id == 0 && x.spatial_id == 0),
                "unsupported layered AV1 temporal unit"
            );
            match header.obu_type {
                ObuType::TemporalDelimiter if start == 0 => insert_at = end,
                ObuType::SequenceHeader => {
                    ensure!(
                        !received_header && !saw_frame && header.extension_header.is_none(),
                        "unexpected AV1 sequence header"
                    );
                    let sized = header.size.is_some();
                    let seq = SequenceHeaderObu::parse(header, &mut data)?;
                    let op = seq
                        .operating_points
                        .first()
                        .ok_or_else(|| anyhow!("AV1 sequence has no operating point"))?;
                    ensure!(
                        seq.operating_points.len() == 1,
                        "unsupported multiple AV1 operating points"
                    );
                    let color = seq.color_config;
                    ensure!(
                        seq.seq_profile == 0
                            && matches!(color.bit_depth, 8 | 10)
                            && color.subsampling_x
                            && color.subsampling_y,
                        "unsupported AV1 Main sequence format"
                    );
                    if input != ObuInput::Received {
                        ensure!(color.bit_depth == 8 && !color.mono_chrome,
                            "unexpected AV1 capture format");
                    }
                    let point = OperatingPoint {
                        profile: seq.seq_profile,
                        level: op.seq_level_idx,
                        tier: u8::from(op.seq_tier),
                    };
                    // A standalone unsized header must be delimited before another OBU follows it.
                    let prefix = if sized {
                        au[start..end].to_vec()
                    } else {
                        let mut prefix = vec![au[start] | 2];
                        let mut length = size;
                        while length >= 128 {
                            prefix.push(length as u8 | 0x80);
                            length >>= 7;
                        }
                        prefix.push(length as u8);
                        prefix.extend_from_slice(&au[position..end]);
                        prefix
                    };
                    self.header = Some((
                        prefix,
                        point,
                        seq.reduced_still_picture_header,
                    ));
                    received_header = true;
                }
                ObuType::FrameHeader | ObuType::Frame => {
                    ensure!(
                        !saw_frame,
                        "unsupported multiple AV1 frames in one temporal unit"
                    );
                    let Some((_, _, reduced)) = self.header.as_ref() else {
                        return Ok(None);
                    };
                    let tag = *data
                        .first()
                        .ok_or_else(|| anyhow!("empty AV1 frame header"))?;
                    // show_existing_frame=0, KEY_FRAME, show_frame=1.
                    displayed_key = *reduced || tag >> 4 == 1;
                    saw_frame = true;
                    has_tiles = header.obu_type == ObuType::Frame;
                }
                ObuType::TileGroup if saw_frame && !data.is_empty() => has_tiles = true,
                _ => {}
            }
            position = end;
        }
        // A standalone FRAME_HEADER can signal a displayed key without carrying its tiles.
        if displayed_key && !has_tiles {
            return Ok(None);
        }
        Ok(saw_frame.then_some((displayed_key, insert_at, received_header)))
    }
}

#[cfg(any(feature = "capture", test))]
pub(super) fn independent_format(au: &[u8]) -> Result<OperatingPoint> {
    let mut sequence = Sequence::default();
    let (key, _, _) = sequence
        .inspect(au, ObuInput::CaptureFrame)?
        .ok_or_else(|| anyhow!("AV1 frame before sequence header"))?;
    ensure!(key, "expected independent AV1 frame");
    Ok(sequence.header.unwrap().1)
}

#[cfg(test)]
mod tests {
    use super::*;

    // Synthetic Main/9/1 sequence header followed by a displayed key-frame
    // prefix. These tests exercise format and admission, not a full decoder.
    const KEY: &[u8] = &[
        0x0a, 0x0f, 0, 0, 0, 0x4e, 0xab, 0xbf, 0xc3, 0x7e, 0, 0x10, 0xcc, 0x81, 0, 0x83, 2, 0x32,
        1, 0x10,
    ];

    #[test]
    fn a_split_av1_key_needs_tiles_after_the_frame_header() -> Result<()> {
        let mut key = KEY.to_vec();
        key[KEY.len() - 3] = 0x1a;
        assert_eq!(Sequence::default().receive(&mut key)?, None);
        key.extend_from_slice(&[0x22, 1, 0]);
        assert_eq!(Sequence::default().receive(&mut key)?, Some(true));
        Ok(())
    }

    #[test]
    fn main10_is_a_relay_format_and_not_an_nv12_capture() -> Result<()> {
        // Sequence header from a generated libaom Main 10-bit 4:2:0 keyframe.
        let header = [10, 10, 0, 0, 0, 3, 55, 248, 230, 215, 206, 2];
        let mut sequence = Sequence::default();
        assert_eq!(sequence.receive(&mut header.to_vec())?, None);
        assert_eq!(sequence.point().unwrap().profile, 0);
        assert!(Sequence::default().configure(&header).is_err());
        let frame = [&header[..], &[0x32, 1, 0x10]].concat();
        assert!(Sequence::default().receive(&mut frame.clone())? == Some(true));
        assert!(independent_format(&frame).is_err());
        Ok(())
    }

    #[test]
    fn sequence_header_selects_its_own_level_and_tier() -> Result<()> {
        let mut au = KEY.to_vec();
        let actual = independent_format(&au)?;
        assert_eq!(
            actual,
            OperatingPoint {
                profile: 0,
                level: 9,
                tier: 1
            }
        );
        let mut offer = RtpCodec {
            mime_type: "video/AV1".into(),
            clock_rate: 90000,
            ..Default::default()
        };
        assert!(!actual.fits(OperatingPoint::receive(&offer).unwrap()));
        offer.sdp_fmtp_line = "profile=0;level-idx=9;tier=0".into();
        assert!(!actual.fits(OperatingPoint::receive(&offer).unwrap()));
        assert!(actual.fits(OperatingPoint::receive(&actual.rtp()).unwrap()));
        au[5] &= !0x04; // op0 seq_tier bit in the no-timing, single-point header
        assert_eq!(independent_format(&au)?.tier, 0);
        au.pop();
        assert!(independent_format(&au).is_err());
        Ok(())
    }

    #[test]
    fn incoming_av1_keeps_its_announced_operating_point() -> Result<()> {
        use crate::media::{clock::SourceTime, incoming::Incoming, packetizer::Packetizer};
        use rtc_shared::time::SystemInstant;
        use std::time::{Duration, Instant};

        let high = independent_format(KEY)?;
        let mut low_key = KEY.to_vec();
        low_key[5] &= !0x04;
        let low = independent_format(&low_key)?;
        assert_eq!(
            low,
            OperatingPoint {
                tier: 0,
                ..high
            }
        );
        let mut high_inter = KEY.to_vec();
        *high_inter.last_mut().unwrap() = 0x30;
        let epoch = Instant::now();
        let negotiated = high.rtp();

        for starts_high in [true, false] {
            let mut sender = Packetizer::new(
                &negotiated,
                45,
                17,
                SourceTime::local(epoch, SystemInstant::now(epoch)),
                Default::default(),
            )?;
            let mut input = Incoming::for_codec(
                &negotiated,
                SourceTime::incoming(epoch, 0, Default::default()),
                Default::default(),
            )?;
            let feed = input.video().clone();
            let mut sequence = 0;
            let mut push = |input: &mut Incoming, bytes: &[u8], ms| -> Result<()> {
                let packets = sender.packetize(
                    bytes.to_vec(),
                    epoch + Duration::from_millis(ms),
                    None,
                )?;
                assert!(!packets.is_empty());
                for packet in packets {
                    sequence += 1;
                    input.push(sequence, packet.header.timestamp.into(), packet);
                }
                Ok(())
            };
            push(&mut input, &high_inter, 20)?;
            assert!(input.pop()?.is_none());
            assert!(feed.codec().is_none());

            let first = if starts_high { KEY } else { &low_key };
            let announced = if starts_high { high } else { low };
            push(&mut input, first, 40)?;
            assert!(input.pop()?.unwrap().keyframe);
            assert_eq!(feed.codec(), Some(&announced.rtp()));

            if starts_high {
                for (bytes, ms) in [(low_key.as_slice(), 60), (KEY, 80)] {
                    push(&mut input, bytes, ms)?;
                    assert!(input.pop()?.unwrap().keyframe);
                    assert!(input.video().same(&feed));
                    assert_eq!(feed.codec(), Some(&announced.rtp()));
                }
            } else {
                // An inter frame cannot change the announced feed. A later
                // independent picture is the boundary for a replacement feed.
                push(&mut input, &high_inter, 60)?;
                assert!(input.pop()?.is_none());
                push(&mut input, KEY, 80)?;
                assert!(input.pop()?.unwrap().keyframe);
                assert!(!input.video().same(&feed));
                assert_eq!(input.video().codec(), Some(&high.rtp()));
            }
        }
        Ok(())
    }

    #[test]
    fn separate_configuration_primes_a_displayed_key() -> Result<()> {
        let mut sequence = Sequence::default();
        let split = KEY.len() - 3;
        // Empty configOBUs leaves sequence discovery to the samples.
        sequence.configure(&[])?;
        assert!(sequence.prepare(&mut KEY[split..].to_vec(), true).is_err());
        assert!(sequence.configure(&[0x22, 1, 0]).is_err()); // Tile group.
        sequence.configure(&KEY[..split])?;
        assert!(sequence.configure(KEY).is_err());
        let mut picture = KEY[split..].to_vec();
        assert!(sequence.prepare(&mut picture, true)?);
        assert_eq!(picture, KEY);
        let mut unsized_header = vec![KEY[0] & !2];
        unsized_header.extend_from_slice(&KEY[2..split]);
        sequence.configure(&unsized_header)?;
        let mut picture = KEY[split..].to_vec();
        assert!(sequence.prepare(&mut picture, true)?);
        assert_eq!(picture, KEY);
        Ok(())
    }

    #[cfg(all(windows, feature = "capture"))]
    #[tokio::test]
    async fn primed_av1_admission_is_per_reader() -> Result<()> {
        use crate::{
            media::{
                clock::SourceTime,
                encodings::{EncodingRequest, VideoDemand},
                video::{EncodingDemand, Input, Video, VideoAllocation},
                RtpCodecParameters,
            },
            EncodedFrame,
        };
        use rtc_shared::time::SystemInstant;
        use std::{
            sync::Arc,
            time::{Duration, Instant},
        };
        let mut initial = KEY.to_vec();
        let mut no_header = vec![0x32, 1, 0x10];
        let mut seq = Sequence::default();
        assert!(seq.prepare(&mut initial, true)?);
        assert!(seq.prepare(&mut no_header, true)?);
        assert_eq!(no_header, KEY);
        let at = Instant::now();
        let time = SourceTime::local(at, SystemInstant::now(at));
        let changed = Arc::new(tokio::sync::Notify::new());
        let incumbent = Video::new(time.clone(), changed.clone());
        let h264 = RtpCodec::h264([0x42, 0xe0, 0x1f]);
        incumbent.set_codec(h264.clone())?;
        let kept = incumbent.subscribe();
        let narrow = Input::new(time.clone(), changed.clone());
        let capable = Input::new(time.clone(), changed.clone());
        let frame = |bytes, pts| EncodedFrame {
            bytes,
            presentation_time: pts,
            keyframe: true,
            vp8: None,
        };
        incumbent.write(frame(vec![1], at));
        incumbent.bitrate(Instant::now() + Duration::from_secs(2));
        let _ = kept.recv().await.unwrap();
        let mut pool = crate::media::encodings::Encodings::new(time, changed);
        let demand = |input: &Arc<Input>, high: bool| {
            let low = OperatingPoint {
                profile: 0,
                level: 9,
                tier: u8::from(high),
            }
            .rtp();
            let formats = vec![
                RtpCodecParameters {
                    rtp_codec: low,
                    payload_type: 45,
                },
                RtpCodecParameters {
                    rtp_codec: h264.clone(),
                    payload_type: 108,
                },
            ];
            VideoDemand {
                can_receive_large_h264: false,
                output: uuid::Uuid::new_v4(),
                rid: String::new(),
                input: Arc::downgrade(input),
                codecs: formats.into(),
                allocation: VideoAllocation {
                    forwarding: EncodingDemand::Original,
                    encoder_bps: 6_000_000,
                },
                encoding: EncodingRequest::Encode(
                    crate::capture::VideoCodec::Av1,
                    std::num::NonZeroU32::new(6_000_000).unwrap(),
                ),
                source: None,
            }
        };
        let first_requests = [
            demand(&capable, true),
            demand(&narrow, false),
            demand(&kept, false),
        ];
        let worker = crate::capture::Encoding::with_test_frame(frame(
            no_header.clone(),
            at + Duration::from_millis(1),
        ));
        let control = worker.control();
        let mut worker = Some(worker);
        let mut openings = 0;
        let mut factory = |_, _| {
            openings += 1;
            Ok(worker.take().expect("one initial AV1 worker"))
        };
        assert!(pool
            .reconcile(&first_requests, None, &mut factory)
            .await
            .is_empty());
        let (selected, au) = tokio::time::timeout(Duration::from_secs(1), async {
            use futures_util::StreamExt;
            tokio::select! { received=capable.recv_with_source()=>received.unwrap(),
            ended=pool.pumps.next()=>panic!("AV1 pump ended before admission: {}", ended.is_some())}
        })
        .await?;
        assert_eq!(selected.codec().unwrap().mime_type, "video/AV1");
        assert!(narrow.is_closed());
        assert!(narrow.closed_error().is_some());
        assert!(!kept.is_closed());
        assert_eq!(au.bytes, KEY);
        let announced = independent_format(KEY)?;
        let mut lower_tier = KEY.to_vec();
        lower_tier[5] &= !0x04;
        assert_eq!(
            independent_format(&lower_tier)?,
            OperatingPoint {
                tier: 0,
                ..announced
            }
        );
        for (ms, bytes) in [(2, lower_tier), (3, KEY.to_vec())] {
            let pts = at + Duration::from_millis(ms);
            control.test_output(ms as i64, frame(bytes.clone(), pts));
            let (feed, received) = tokio::time::timeout(Duration::from_secs(1), async {
                use futures_util::StreamExt;
                tokio::select! {
                    received = capable.recv_with_source() => received.unwrap(),
                    _ = pool.pumps.next() => panic!("AV1 pump ended on a compatible keyframe"),
                }
            })
            .await?;
            assert!(feed.same(&selected));
            assert_eq!(feed.codec(), Some(&announced.rtp()));
            assert_eq!(received.bytes, bytes);
            assert_eq!(received.presentation_time, pts);
        }
        incumbent.write(frame(vec![2], at + Duration::from_millis(2)));
        assert!(
            tokio::time::timeout(Duration::from_secs(1), kept.recv_with_source())
                .await?
                .unwrap()
                .0
                .same(&incumbent)
        );
        capable.close();
        assert!(pool
            .reconcile(&first_requests[2..], None, &mut factory)
            .await
            .is_empty());
        assert!(!pool.has_derived());
        // A peer change triggers a full reconciliation, but the remaining reader
        // still rejects this representation. No factory call or warm worker.
        assert!(pool
            .reconcile(&first_requests[2..], None, &mut factory)
            .await
            .is_empty());
        assert!(!pool.has_derived());
        drop(factory);
        assert_eq!(openings, 1);
        let mut changed = first_requests[2].clone();
        changed.codecs = first_requests[0].codecs.clone();
        let mut retried = Some(crate::capture::Encoding::with_test_frame(frame(
            no_header.clone(),
            at + Duration::from_millis(3),
        )));
        assert!(pool
            .reconcile(&[changed], None, |_, _| Ok(retried
                .take()
                .expect("one changed-envelope attempt")))
            .await
            .is_empty());
        assert!(retried.is_none() && pool.has_derived());
        pool.stop().await;
        Ok(())
    }

    #[cfg(all(windows, feature = "capture"))]
    #[tokio::test]
    async fn shared_worker_format_change_preserves_presented_and_pending_readers() -> Result<()> {
        use crate::capture::{Encoding, VideoCodec};
        use crate::media::{
            clock::SourceTime,
            encodings::{EncodingRequest, Encodings, VideoDemand},
            video::{EncodingDemand, Input, Video, VideoAllocation},
            RtpCodecParameters,
        };
        use futures_util::StreamExt;
        use rtc_shared::time::SystemInstant;
        use std::{num::NonZeroU32, sync::Arc, time::{Duration, Instant}};

        let at = Instant::now();
        let time = SourceTime::local(at, SystemInstant::now(at));
        let changed = Arc::new(tokio::sync::Notify::new());
        let prior = Video::new(time.clone(), changed.clone());
        let floor = Video::new(time.clone(), changed.clone());
        let mut initial = KEY.to_vec();
        initial[5] &= !0x0c; // Main/8/0 before the same worker reports Main/9/1.
        let original = independent_format(&initial)?.rtp();
        prior.set_codec(original.clone())?;
        floor.set_codec(RtpCodec::h264([0x42, 0xe0, 0x1f]))?;
        let frame = |bytes: Vec<u8>, ms| crate::EncodedFrame {
            bytes, presentation_time: at + Duration::from_millis(ms), keyframe: true, vp8: None,
        };
        let waiting = prior.subscribe();
        waiting.mark_trial();
        prior.write(frame(initial.clone(), 1));
        waiting.recv().await.unwrap();
        waiting.sent_trial_packet(&prior, original.clone());
        assert!(waiting.promote_trial());

        let serving = Input::new(time.clone(), changed.clone());
        serving.mark_trial();
        let mut pool = Encodings::new(time, changed);
        let demand = |input: &Arc<Input>| VideoDemand {
            can_receive_large_h264: false,
            output: uuid::Uuid::new_v4(), rid: String::new(), input: Arc::downgrade(input),
            codecs: vec![
                RtpCodecParameters { rtp_codec: original.clone(), payload_type: 45 },
                RtpCodecParameters { rtp_codec: floor.codec().unwrap().clone(), payload_type: 96 },
            ].into(),
            allocation: VideoAllocation { forwarding: EncodingDemand::Original, encoder_bps: 5_000_000 },
            encoding: EncodingRequest::Encode(VideoCodec::Av1, NonZeroU32::new(5_000_000).unwrap()),
            source: Some(floor.clone()),
        };
        let serving_demand = demand(&serving);
        let mut worker = Some(Encoding::with_test_frame(frame(initial, 2)));
        let control = worker.as_ref().unwrap().control();
        assert!(pool.reconcile(std::slice::from_ref(&serving_demand), None, |_, _| Ok(worker.take().unwrap())).await.is_empty());
        let (shared, _) = tokio::select! {
            frame = serving.recv_with_source() => frame.unwrap(),
            _ = pool.pumps.next() => panic!("worker ended before its first keyframe"),
        };
        serving.sent_trial_packet(&shared, original.clone());
        assert!(serving.promote_trial());
        assert!(pool.reconcile(&[serving_demand, demand(&waiting)], None, |_, _| panic!("expected shared worker")).await.is_empty());
        assert!(waiting.needs(&shared));
        assert_eq!(waiting.permits_write(&prior), None);
        assert!(waiting.presented_feed().unwrap().same(&prior));

        control.test_output(3, frame(KEY.to_vec(), 3));
        let (failed, result) = tokio::time::timeout(Duration::from_secs(1), pool.pumps.next()).await?.unwrap();
        assert!(failed.same(&shared));
        let error = pool
            .retired_or_failed(&failed, result)
            .unwrap()
            .unwrap_err()
            .to_string();
        assert!(error.contains("encoded video format changed"));
        assert!(error.contains(r#""level-idx":8"#));
        assert!(error.contains(r#""level-idx":9"#));
        assert!(error.contains(r#""tier":0"#));
        assert!(error.contains(r#""tier":1"#));
        for input in [&waiting, &serving] {
            assert!(!input.failed(&failed));
            assert!(!input.wants_picture() && !input.is_closed());
            input.select(&floor, true)?;
        }
        floor.write(frame(vec![0, 0, 1, 0x65, 1], 4));
        for input in [&waiting, &serving] {
            assert!(input.recv_with_source().await.unwrap().0.same(&floor));
        }
        pool.stop().await;
        Ok(())
    }

    #[cfg(feature = "capture")]
    #[tokio::test]
    async fn rejected_h_rid_cannot_keep_more_than_its_own_grant() -> Result<()> {
        use crate::capture::VideoCodec;
        use crate::media::{
            clock::SourceTime,
            encodings::{self, EncodingRequest},
            video::{EncodingDemand, Layers, Video, VideoAllocation},
            MediaKind, RtpCodecParameters, Source, SourceFeed, SourceOrigin,
        };
        use rtc_shared::time::SystemInstant;
        use std::{
            sync::Arc,
            time::{Duration, Instant},
        };
        let epoch = Instant::now();
        let time = SourceTime::local(epoch, SystemInstant::now(epoch));
        let changed = Arc::new(tokio::sync::Notify::new());
        let h = Video::new(time.clone(), changed.clone());
        let q = Video::new(time.clone(), changed.clone());
        let fallback = Video::new(time.clone(), changed.clone());
        let rejected = Video::new(time, changed);
        let h264 = RtpCodec::h264([0x42, 0xe0, 0x1f]);
        for feed in [&h, &q, &fallback] {
            feed.set_codec(h264.clone())?;
        }
        let high = OperatingPoint {
            profile: 0,
            level: 9,
            tier: 1,
        };
        rejected.set_codec(high.rtp())?;
        let frame = |bytes| crate::EncodedFrame {
            bytes: vec![1; bytes],
            keyframe: true,
            presentation_time: epoch,
            vp8: None,
        };
        let prior = fallback.subscribe();
        fallback.write(frame(86_000));
        prior.recv().await.unwrap();
        q.write(frame(98_000));
        h.write(frame(200_000));
        let now = epoch + Duration::from_secs(2);
        let prior_cost = fallback.bitrate(now).unwrap();
        let layers = Layers::new(vec!["q".into(), "h".into()]);
        layers.insert("q".into(), q.clone());
        layers.insert("h".into(), h.clone());
        let source = Source {
            id: uuid::Uuid::new_v4(),
            publication_id: uuid::Uuid::new_v4(),
            origin: SourceOrigin::Capture(vec![VideoCodec::Av1].into()),
            kind: MediaKind::Video,
            feed: SourceFeed::Video(h),
            layers: Some(layers),
        };
        let codecs = [
            RtpCodecParameters {
                rtp_codec: h264,
                payload_type: 108,
            },
            RtpCodecParameters {
                rtp_codec: OperatingPoint { tier: 0, ..high }.rtp(),
                payload_type: 45,
            },
        ];
        let light = q.subscribe();
        let demand = encodings::demands(
            &source,
            uuid::Uuid::new_v4(),
            vec![
                ("q".into(), Arc::downgrade(&light)),
                ("h".into(), Arc::downgrade(&prior)),
            ],
            VideoAllocation {
                forwarding: EncodingDemand::Limited(600_000),
                encoder_bps: 600_000,
            },
            &codecs,
            false,
            now,
        );
        assert_eq!(demand[0].encoding, EncodingRequest::Forward);
        let EncodingRequest::Encode(VideoCodec::Av1, grant) = demand[1].encoding else {
            panic!("h must need its residual grant")
        };
        assert!(u64::from(grant.get()) < prior_cost && prior_cost < 600_000);
        assert!(!encodings::select(&demand[1], &rejected, true));
        assert!(prior.closed_error().is_some());
        assert!(!light.is_closed());
        Ok(())
    }
}
