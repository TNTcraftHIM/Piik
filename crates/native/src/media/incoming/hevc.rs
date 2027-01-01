use super::{AccessUnit, AuCodec, EncodedFrame, Notify, SourceTime, Video};
use crate::media::{self, RtpCodec, MAX_AU};
use anyhow::{anyhow, ensure, Context, Result};
use bytes::{Bytes, BytesMut};
use cros_codecs::codec::h265::parser::{Nalu, NaluType, Parser};
use rtc_rtp::codec::h265::{H265NALUHeader, H265Packet, H265Payload};
use rtc_rtp::packetizer::Depacketizer;
use rtc_shared::error::Error;
use std::{collections::BTreeMap, io::Cursor, sync::Arc};

const START: &[u8] = &[0, 0, 0, 1];

/// The RTP crate parses packet layouts; Native assembles start-code-delimited NAL units.
#[derive(Default)]
pub(super) struct AnnexB {
    packet: H265Packet,
    fragment: Option<u16>,
}

impl Depacketizer for AnnexB {
    fn depacketize(&mut self, payload: &Bytes) -> Result<Bytes, Error> {
        self.packet.depacketize(payload)?;
        let mut bytes = BytesMut::new();
        match self.packet.payload() {
            H265Payload::H265SingleNALUnitPacket(nal) if self.fragment.is_none() => {
                bytes.extend_from_slice(START);
                bytes.extend_from_slice(&nal.payload_header().0.to_be_bytes());
                bytes.extend_from_slice(&nal.payload());
            }
            H265Payload::H265AggregationPacket(ap) if self.fragment.is_none() => {
                let first = ap.first_unit().ok_or(Error::ErrH265CorruptedPacket)?;
                let mut consumed = 2;
                for unit in std::iter::once(first.nal_unit())
                    .chain(ap.other_units().iter().map(|unit| unit.nal_unit()))
                {
                    if unit.len() < 3 {
                        return Err(Error::ErrH265CorruptedPacket);
                    }
                    let header = H265NALUHeader::new(unit[0], unit[1]);
                    if header.f() || header.nalu_type() >= 48 {
                        return Err(Error::ErrH265CorruptedPacket);
                    }
                    consumed += 2 + unit.len();
                    bytes.extend_from_slice(START);
                    bytes.extend_from_slice(&unit);
                }
                if consumed != payload.len() {
                    return Err(Error::ErrH265CorruptedPacket);
                }
            }
            H265Payload::H265FragmentationUnitPacket(fu) => {
                let header = fu.fu_header();
                let nal = (fu.payload_header().0 & !(0x3f << 9)) | u16::from(header.fu_type()) << 9;
                let data = fu.payload();
                if data.is_empty() || header.fu_type() >= 48 {
                    return Err(Error::ErrH265CorruptedPacket);
                }
                if header.s() {
                    if self.fragment.is_some() || header.e() {
                        return Err(Error::ErrH265CorruptedPacket);
                    }
                    self.fragment = Some(nal);
                    bytes.extend_from_slice(START);
                    bytes.extend_from_slice(&nal.to_be_bytes());
                } else if self.fragment != Some(nal) {
                    return Err(Error::ErrH265CorruptedPacket);
                } else if header.e() {
                    self.fragment = None;
                }
                bytes.extend_from_slice(&data);
            }
            _ => return Err(Error::ErrH265CorruptedPacket),
        }
        Ok(bytes.freeze())
    }

    fn is_partition_head(&self, payload: &Bytes) -> bool {
        let [high, low, ..] = payload.as_ref() else {
            return false;
        };
        let header = H265NALUHeader::new(*high, *low);
        !header.f()
            && (!header.is_fragmentation_unit() || payload.get(2).is_some_and(|b| b & 0x80 != 0))
    }

    fn is_partition_tail(&self, marker: bool, _payload: &Bytes) -> bool {
        marker && self.fragment.is_none()
    }
}

impl AuCodec for AnnexB {
    type Chain = ();

    fn may_start_recovery(&self, payload: &Bytes) -> bool {
        use rtc_rtp::codec::h265::H265FragmentationUnitHeader;
        if !self.is_partition_head(payload) {
            return false;
        }
        // The VPS, SPS and PPS have to arrive before the first IDR slice.
        let header = H265NALUHeader::new(payload[0], payload[1]);
        if header.is_fragmentation_unit() {
            H265FragmentationUnitHeader(payload[2]).fu_type() >= 32
        } else {
            !header.is_type_vcl_unit()
        }
    }

    fn chain_valid(&self, _: &mut (), packet: &rtc_rtp::Packet) -> bool {
        !packet.header.marker || self.fragment.is_none()
    }
}

pub(crate) struct Hevc {
    pub(super) video: Video,
    pub(super) builder: AccessUnit<AnnexB>,
    pub(super) waiting: bool,
    negotiated: RtpCodec,
    parameters: BTreeMap<(u8, u8), Vec<u8>>,
}

impl Hevc {
    pub(super) fn new(negotiated: RtpCodec, time: SourceTime, changed: Arc<Notify>) -> Self {
        Self {
            video: Video::new(time, changed),
            builder: AccessUnit::new(),
            waiting: true,
            negotiated,
            parameters: BTreeMap::new(),
        }
    }

    fn parameter_parser(&self) -> Result<Parser> {
        let mut parser = Parser::default();
        for bytes in self.parameters.values() {
            let nal = Nalu::next(&mut Cursor::new(bytes.as_slice())).map_err(|e| anyhow!(e))?;
            match nal.header.type_ {
                NaluType::VpsNut => {
                    parser.parse_vps(&nal).map_err(|e| anyhow!(e))?;
                }
                NaluType::SpsNut => {
                    parser.parse_sps(&nal).map_err(|e| anyhow!(e))?;
                }
                NaluType::PpsNut => {
                    parser.parse_pps(&nal).map_err(|e| anyhow!(e))?;
                }
                _ => unreachable!("cache contains only HEVC parameter sets"),
            }
        }
        Ok(parser)
    }

    fn picture(&mut self, data: &mut Vec<u8>) -> Result<Option<bool>> {
        let mut cursor = Cursor::new(data.as_slice());
        let mut parser = None;
        let mut picture = None;
        let mut parameter_ids = None;
        let mut changed_parameters = false;
        while cursor.position() < cursor.get_ref().len() as u64 {
            let nal = Nalu::next(&mut cursor).map_err(|e| anyhow!(e))?;
            cursor.set_position(cursor.position() + nal.size as u64);
            ensure!(
                nal.header.nuh_layer_id == 0 && nal.header.nuh_temporal_id_plus1 == 1,
                "unexpected HEVC layer"
            );
            let ty = nal.header.type_;
            if parser.is_none()
                && (matches!(ty, NaluType::VpsNut | NaluType::SpsNut | NaluType::PpsNut)
                    || ty.is_idr())
            {
                parser = Some(self.parameter_parser()?);
            }
            if matches!(ty, NaluType::VpsNut | NaluType::SpsNut | NaluType::PpsNut) {
                let parser = parser.as_mut().context("missing HEVC parser")?;
                let id = match ty {
                    NaluType::VpsNut => {
                        parser
                            .parse_vps(&nal)
                            .map_err(|e| anyhow!(e))?
                            .video_parameter_set_id
                    }
                    NaluType::SpsNut => {
                        parser
                            .parse_sps(&nal)
                            .map_err(|e| anyhow!(e))?
                            .seq_parameter_set_id
                    }
                    _ => {
                        parser
                            .parse_pps(&nal)
                            .map_err(|e| anyhow!(e))?
                            .pic_parameter_set_id
                    }
                };
                ensure!(picture.is_none(), "HEVC parameter set follows picture");
                let key = (ty as u8, id);
                let retained: usize = self
                    .parameters
                    .iter()
                    .filter(|(k, _)| **k != key)
                    .map(|(_, bytes)| bytes.len())
                    .sum();
                ensure!(
                    START.len() + nal.size <= MAX_AU - retained,
                    "HEVC parameters exceed Native media limit"
                );
                let bytes = [START, nal.as_ref()].concat();
                changed_parameters |= self.parameters.get(&key) != Some(&bytes);
                self.parameters.insert(key, bytes);
            } else if (ty as u8) < 32 {
                let key = ty.is_idr();
                ensure!(
                    picture.replace(key).is_none_or(|was| was == key),
                    "mixed HEVC picture types"
                );
                if key && parameter_ids.is_none() {
                    let parser = parser.as_mut().context("missing HEVC parser")?;
                    let (_, pps_id) = media::hevc::idr_slice(&nal)?;
                    let pps = parser
                        .get_pps(pps_id)
                        .context("missing HEVC PPS")?;
                    let sps = parser
                        .get_sps(pps.seq_parameter_set_id)
                        .context("missing HEVC SPS")?;
                    parameter_ids = Some([
                        (NaluType::VpsNut as u8, sps.video_parameter_set_id),
                        (NaluType::SpsNut as u8, sps.seq_parameter_set_id),
                        (NaluType::PpsNut as u8, pps.pic_parameter_set_id),
                    ]);
                }
            }
        }

        if let Some(ids) = parameter_ids {
            let mut frame = Vec::new();
            for id in ids {
                let bytes = self
                    .parameters
                    .get(&id)
                    .context("missing HEVC parameter bytes")?;
                frame.extend_from_slice(bytes);
            }
            // Only referenced parameter sets travel with the independently decodable picture.
            let mut cursor = Cursor::new(data.as_slice());
            while cursor.position() < cursor.get_ref().len() as u64 {
                let nal = Nalu::next(&mut cursor).map_err(|e| anyhow!(e))?;
                cursor.set_position(cursor.position() + nal.size as u64);
                if !matches!(
                    nal.header.type_,
                    NaluType::VpsNut | NaluType::SpsNut | NaluType::PpsNut
                ) {
                    ensure!(
                        START.len() + nal.size <= MAX_AU.saturating_sub(frame.len()),
                        "HEVC picture exceeds Native media limit"
                    );
                    frame.extend_from_slice(START);
                    frame.extend_from_slice(nal.as_ref());
                }
            }
            let actual = media::hevc::independent_format(&frame)?;
            ensure!(
                media::compatible(&actual, &self.negotiated),
                "HEVC picture exceeds negotiated format"
            );
            if self.video.codec().is_some_and(|old| old != &actual) {
                self.video = Video::new(self.video.time(), self.video.changed());
            }
            self.video.set_codec(actual)?;
            *data = frame;
        }
        if changed_parameters && picture != Some(true) && !self.waiting {
            self.waiting = true;
            self.video.request_keyframe();
        }
        Ok(picture)
    }

    pub(super) fn pop(&mut self) -> Result<Option<EncodedFrame>> {
        while let Some(mut sample) = self.builder.pop_or_recover(|data| {
            let Ok(codec) = media::hevc::independent_format(data) else {
                return false;
            };
            if !media::compatible(&codec, &self.negotiated) {
                return false;
            }
            self.parameters.clear();
            true
        })? {
            self.waiting |= sample.discontinuity;
            let picture = self.picture(&mut sample.data);
            if picture.is_err() || (sample.discontinuity && !matches!(picture, Ok(Some(true)))) {
                self.waiting = true;
                self.video.request_keyframe();
            }
            let Ok(Some(keyframe)) = picture else {
                continue;
            };
            if self.waiting && !keyframe {
                continue;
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media::{incoming::Incoming, packetizer::Packetizer};
    use rtc_shared::time::SystemInstant;
    use std::{
        fs,
        time::{Duration, Instant},
    };

    #[test]
    fn hevc_fragment_chain_requires_start_and_end() -> Result<()> {
        use rtc_rtp::packetizer::Payloader;
        let mut picture = vec![38, 1];
        picture.resize(40, 0x55);
        let packets =
            rtc_rtp::codec::h265::HevcPayloader.payload(20, &Bytes::from(picture.clone()))?;
        assert!(packets.len() > 2);
        let mut decoder = AnnexB::default();
        assert!(decoder.is_partition_head(&packets[0]));
        assert!(!decoder.may_start_recovery(&packets[0]));
        assert!(!decoder.may_start_recovery(&Bytes::from_static(&[38, 1, 0x80])));
        assert!(decoder.may_start_recovery(&Bytes::from_static(&[64, 1, 0x80])));
        assert!(!decoder.is_partition_head(&packets[1]));
        assert!(decoder.depacketize(&packets[1]).is_err());
        let mut output = Vec::new();
        for (i, packet) in packets.iter().enumerate() {
            output.extend_from_slice(&decoder.depacketize(packet)?);
            assert_eq!(decoder.is_partition_tail(true, packet), i + 1 == packets.len());
        }
        assert_eq!(output, [START, picture.as_slice()].concat());
        Ok(())
    }

    #[tokio::test]
    #[ignore = "reads the generated self-contained HEVC IDR"]
    async fn complete_hevc_idr_after_a_lost_tail_needs_no_more_packets_or_pli() -> Result<()> {
        let dir = std::path::PathBuf::from(std::env::var("PIIK_HEVC_INPUT")?);
        let bytes = fs::read(dir.join("idr-0.hevc"))?;
        let codec = media::hevc::independent_format(&bytes)?;
        for (primed, resume_at) in [(false, 200), (true, 200), (true, 1_101)] {
            let epoch = Instant::now();
            let clock = SourceTime::local(epoch, SystemInstant::now(epoch));
            let original = Video::new(clock.clone(), Default::default());
            original.set_codec(codec.clone())?;
            let mut sender = Packetizer::new(&codec, 102, 17, clock, Default::default())?;
            let mut input = Incoming::for_codec(
                &codec,
                SourceTime::incoming(epoch, 0, Default::default()),
                Default::default(),
            )?;
            let requests = input.video().requests();
            let mut sequence = 0;
            for ms in [0, 100, resume_at] {
                if !primed && ms == 0 {
                    continue;
                }
                let frame = Arc::new(EncodedFrame {
                    bytes: bytes.clone(),
                    keyframe: true,
                    presentation_time: epoch + Duration::from_millis(ms),
                    vp8: None,
                });
                let packets = sender.packetize_source(&original, &frame)?;
                assert!(packets.len() > 1 && packets.last().unwrap().header.marker);
                for mut packet in packets {
                    sequence += 1;
                    let marker = packet.header.marker;
                    if ms == 100 && marker {
                        continue;
                    }
                    let timestamp = ms * 90;
                    packet.header.timestamp = timestamp as u32;
                    input.push(sequence, timestamp, packet);
                    let received = input.pop()?;
                    if marker {
                        let delivered = received.context("complete IDR blocked by an earlier loss")?;
                        assert!(delivered.keyframe);
                        assert_eq!(delivered.presentation_time, frame.presentation_time);
                        assert_eq!(media::hevc::independent_format(&delivered.bytes)?, codec);
                    } else {
                        assert!(received.is_none());
                    }
                }
                if ms == 100 && !primed {
                    let Incoming::Hevc(relay) = &input else { unreachable!() };
                    assert!(relay.parameters.is_empty());
                }
            }
            assert!(!requests.has_changed()?, "complete recovery requested another keyframe");
        }
        Ok(())
    }

    #[tokio::test]
    #[ignore = "reads generated MFT IDRs and writes the forwarded Annex B access units"]
    async fn generated_hevc_frames_cross_native_relay() -> Result<()> {
        let dir = std::path::PathBuf::from(std::env::var("PIIK_HEVC_INPUT")?);
        let first = fs::read(dir.join("idr-0.hevc"))?;
        let second = fs::read(dir.join("idr-45.hevc"))?;
        let codec = media::hevc::independent_format(&first)?;
        let epoch = Instant::now();
        let clock = SourceTime::local(epoch, SystemInstant::now(epoch));
        let original = Video::new(clock.clone(), Default::default());
        original.set_codec(codec.clone())?;
        let mut sender = Packetizer::new(&codec, 102, 17, clock, Default::default())?;
        let (mut input, mut outgoing, mut final_input) = (None, None, None);
        let mut sequence = 0;
        let mut out_sequence = 0;
        let mut forwarded = Vec::new();
        for (index, bytes) in [first, second].into_iter().enumerate() {
            let bytes = if index == 0 {
                bytes
            } else {
                let mut cursor = Cursor::new(bytes.as_slice());
                let mut stripped = Vec::new();
                while cursor.position() < bytes.len() as u64 {
                    let nal = Nalu::next(&mut cursor).map_err(|e| anyhow!(e))?;
                    cursor.set_position(cursor.position() + nal.size as u64);
                    if !matches!(
                        nal.header.type_,
                        NaluType::VpsNut | NaluType::SpsNut | NaluType::PpsNut
                    ) {
                        stripped.extend_from_slice(START);
                        stripped.extend_from_slice(nal.as_ref());
                    }
                }
                stripped
            };
            if index == 1 {
                let mut unprimed = Hevc::new(
                    codec.clone(),
                    SourceTime::incoming(epoch, 0, Default::default()),
                    Default::default(),
                );
                assert!(unprimed.picture(&mut bytes.clone()).is_err());
                assert!(unprimed.waiting);
            }
            let frame = Arc::new(EncodedFrame {
                bytes,
                keyframe: true,
                presentation_time: epoch + Duration::from_millis(index as u64 * 1_500),
                vp8: None,
            });
            let packets = sender.packetize_source(&original, &frame)?;
            if index == 0 {
                assert_eq!(sender.dimensions, Some((1280, 720)));
            }
            assert!(packets.len() > 1);
            assert_eq!(packets.iter().filter(|p| p.header.marker).count(), 1);
            let input = input.get_or_insert(Incoming::for_codec(
                &codec,
                SourceTime::incoming(epoch, packets[0].header.timestamp, Default::default()),
                Default::default(),
            )?);
            for packet in packets {
                sequence += 1;
                input.push(sequence, u64::from(packet.header.timestamp), packet);
            }
            let frame = input.pop()?.context("HEVC relay frame missing")?;
            assert!(frame.keyframe);
            let feed = input.video();
            let downstream = outgoing.get_or_insert(Packetizer::new(
                &codec,
                105,
                23,
                feed.time(),
                Default::default(),
            )?);
            let packets = downstream.packetize_source(feed, &Arc::new(frame))?;
            assert_eq!(downstream.dimensions, Some((1280, 720)));
            let receiver = final_input.get_or_insert(Incoming::for_codec(
                &codec,
                SourceTime::incoming(epoch, packets[0].header.timestamp, Default::default()),
                Default::default(),
            )?);
            for packet in packets {
                out_sequence += 1;
                receiver.push(out_sequence, u64::from(packet.header.timestamp), packet);
            }
            let frame = receiver.pop()?.context("forwarded HEVC frame missing")?;
            assert!(frame.keyframe);
            assert_eq!(media::hevc::independent_format(&frame.bytes)?, codec);
            forwarded.extend_from_slice(&frame.bytes);
        }
        fs::write(dir.join("forwarded.hevc"), forwarded)?;
        Ok(())
    }
    #[tokio::test]
    #[ignore = "reads generated independent HEVC access units"]
    async fn hevc_successors_keep_actual_format_and_reader_ceiling() -> Result<()> {
        let dir = std::path::PathBuf::from(std::env::var("PIIK_HEVC_INPUT")?);
        let points = [(93, (1280, 720)), (120, (1920, 1080)), (93, (1280, 720))];
        let start = Instant::now();
        let time = SourceTime::incoming(start, 0, Default::default());
        let mut relay = Hevc::new(
            media::hevc::format(0, 1, 0, 180),
            time.clone(),
            Default::default(),
        );
        let low = media::video::Input::new(time.clone(), Default::default());
        let high = media::video::Input::new(time, Default::default());
        let mut previous = None::<Video>;
        for (i, (level, expected_size)) in points.into_iter().enumerate() {
            let mut bytes = fs::read(dir.join(format!("level-{level}.hevc")))?;
            assert_eq!(relay.picture(&mut bytes)?, Some(true));
            assert_eq!(media::hevc::independent_picture(&bytes)?.1, Some(expected_size));
            let feed = relay.video.clone();
            let actual = feed.codec().context("no actual format")?;
            assert_eq!(media::hevc::main_tier_level(actual), Some(level));
            if let Some(old) = &previous {
                assert!(!old.same(&feed));
            }
            for (reader, limit) in [(&high, 123), (&low, 93)] {
                let remote = media::hevc::format(0, 1, 0, limit);
                reader.select_available(
                    std::iter::once(&feed).filter(|v| media::compatible(v.codec().unwrap(), &remote)),
                    media::video::EncodingDemand::Original,
                    Instant::now(),
                )?;
            }
            feed.write(EncodedFrame {
                bytes,
                presentation_time: start + Duration::from_millis(i as u64 * 100),
                keyframe: true,
                vp8: None,
            });
            assert!(high.recv_with_source().await.unwrap().0.same(&feed));
            if level <= 93 {
                assert!(low.recv_with_source().await.unwrap().0.same(&feed));
            } else {
                assert!(
                    tokio::time::timeout(Duration::from_millis(30), low.recv_with_source())
                        .await
                        .is_err()
                );
            }
            let mut requests = feed.requests();
            high.request_keyframe();
            assert!(requests.has_changed()?);
            requests.borrow_and_update();
            previous = Some(feed);
        }
        Ok(())
    }
}
