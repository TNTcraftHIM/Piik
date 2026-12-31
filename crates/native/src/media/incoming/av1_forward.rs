use super::*;
use crate::media::{av1::OperatingPoint, packetizer::Packetizer};
use anyhow::Context;
use rtc_shared::time::SystemInstant;
use scuffle_av1::{ObuHeader, ObuType};
use std::{io::Cursor, time::Duration};

#[test]
fn av1_only_a_self_contained_key_can_skip_a_recent_gap() -> Result<()> {
    // Main/9/1 sequence and displayed-key prefix from media::av1::tests::KEY.
    // As in that fixture, exercise AU admission rather than a full decoder.
    let key = [
        0x0a, 0x0f, 0, 0, 0, 0x4e, 0xab, 0xbf, 0xc3, 0x7e, 0, 0x10, 0xcc, 0x81, 0, 0x83, 2, 0x32,
        1, 0x10,
    ];
    let mut inter = key;
    *inter.last_mut().unwrap() = 0x30;
    let mut header_only = key;
    header_only[key.len() - 3] = 0x1a; // OBU_FRAME_HEADER, no tile group
    let codec = crate::media::av1::independent_format(&key)?.rtp();
    for successor in [&key[key.len() - 3..], &inter[..], &header_only[..], &key[..]] {
        let epoch = Instant::now();
        let mut sender = Packetizer::new(
            &codec,
            45,
            17,
            SourceTime::local(epoch, SystemInstant::now(epoch)),
            Default::default(),
        )?;
        let mut input = Incoming::for_codec(
            &codec,
            SourceTime::incoming(epoch, 0, Default::default()),
            Default::default(),
        )?;
        let mut send = |input: &mut Incoming, bytes: &[u8], seq: u16| -> Result<()> {
            let ms = u64::from(seq - 1) * 20;
            let mut packets =
                sender.packetize(bytes.to_vec(), epoch + Duration::from_millis(ms), None)?;
            assert_eq!(packets.len(), 1);
            let mut packet = packets.pop().unwrap();
            assert!(packet.header.marker);
            packet.header.sequence_number = seq;
            packet.header.timestamp = (ms * 90) as u32;
            input.push(seq.into(), ms * 90, packet);
            Ok(())
        };
        send(&mut input, &key, 1)?;
        assert!(input.pop()?.unwrap().keyframe);
        let requests = input.video().requests();

        // Packet 2 is missing. The old sequence must not prime a bare key,
        // and a new sequence alone cannot make an inter picture independent.
        send(&mut input, successor, 3)?;
        if successor != key.as_slice() {
            assert!(input.pop()?.is_none());
            continue;
        }
        let frame = input.pop()?.context("complete key blocked behind an earlier gap")?;
        assert!(frame.keyframe);
        assert_eq!(frame.presentation_time, epoch + Duration::from_millis(40));
        assert_eq!(frame.bytes, key);
        assert_eq!(*requests.borrow(), 0);
        send(&mut input, &inter, 2)?;
        assert!(input.pop()?.is_none(), "late repair must not rewind recovery");
        send(&mut input, &inter, 4)?;
        assert!(!input.pop()?.unwrap().keyframe);
    }
    Ok(())
}

#[tokio::test]
#[ignore = "reads a recorded AV1 capture from PIIK_AV1_INPUT and writes its forwarded copy beside it"]
async fn received_av1_reuses_sequence_and_forwards_real_payload() -> Result<()> {
    let dir = std::path::PathBuf::from(std::env::var("PIIK_AV1_INPUT")?);
    let data = std::fs::read(dir.join("source.obu"))?;
    let lengths: Vec<usize> = serde_json::from_slice(&std::fs::read(dir.join("source.json"))?)?;
    let first = *lengths.first().context("missing initial AV1 frame")?;
    let mut initial = data.get(..first).context("truncated initial AV1 frame")?.to_vec();
    let mut sequence = crate::media::av1::Sequence::default();
    ensure!(sequence.receive(&mut initial)? == Some(true), "initial AV1 frame is not independent");
    let point = sequence.point().context("missing AV1 operating point")?;
    let codec = point.rtp();
    let epoch = Instant::now();
    let clock = SourceTime::local(epoch, SystemInstant::now(epoch));
    let upstream = Video::new(clock.clone(), Default::default());
    upstream.set_codec(codec.clone())?;
    let mut sender = Packetizer::new(&codec, 45, 17, clock, Default::default())?;
    let mut input = Incoming::for_codec(
        &codec,
        SourceTime::incoming(epoch, 0, Default::default()),
        Default::default(),
    )?;
    let narrow = OperatingPoint { tier: 0, ..point }.rtp();
    let mut denied = Incoming::for_codec(
        &narrow,
        SourceTime::incoming(epoch, 0, Default::default()),
        Default::default(),
    )?;
    let feed = input.video().clone();
    let consumer = feed.subscribe();
    let mut downstream = Packetizer::new(&codec, 51, 23, feed.time(), Default::default())?;
    let mut second = None;
    let (mut offset, mut s1, mut s2) = (0, 0u64, 0u64);
    let mut output = Vec::new();
    let mut sizes = Vec::new();
    let mut primed = None;
    for (i, n) in lengths.iter().enumerate() {
        let mut bytes = data[offset..offset + n].to_vec();
        offset += n;
        let key = crate::media::av1::Sequence::default().receive(&mut bytes)? == Some(true);
        if i > 0 && key && primed.is_none() {
            // Remove one sequence OBU from a known real key AU, retaining its frame bytes.
            let mut pos = 0;
            while pos < bytes.len() {
                let mut c = Cursor::new(&bytes[pos..]);
                let h = ObuHeader::parse(&mut c)?;
                let end =
                    pos + c.position() as usize + usize::try_from(h.size.context("OBU size")?)?;
                if h.obu_type == ObuType::SequenceHeader {
                    bytes.drain(pos..end);
                    primed = Some(i);
                    break;
                }
                pos = end;
            }
        }
        let frame = Arc::new(EncodedFrame {
            bytes,
            presentation_time: epoch + Duration::from_millis(i as u64 * 20),
            keyframe: key,
            vp8: None,
        });
        let packets = sender.packetize_source(&upstream, &frame)?;
        let mut fresh = None;
        for p in packets {
            s1 += 1;
            let ts = p.header.timestamp;
            if i == 0 {
                denied.push(s1, u64::from(ts), p.clone());
            }
            input.push(s1, u64::from(ts), p);
            if let Some(f) = input.pop()? {
                fresh = Some(f);
            }
        }
        if i == 0 {
            assert!(
                denied.pop().is_err() == (point.tier > 0),
                "receiver tier must cover the actual operating point"
            );
        }
        let frame = fresh.context("complete AV1 AU omitted")?;
        ensure!(
            frame.keyframe == key
                && feed
                    .codec()
                    .is_some_and(|f| OperatingPoint::receive(f) == Some(point))
        );
        feed.write(frame);
        let (selected, frame) =
            tokio::time::timeout(Duration::from_secs(1), consumer.recv_with_source())
                .await?
                .context("forwarding input ended")?;
        ensure!(selected.same(&feed));
        let packets = downstream.packetize_source(&selected, &frame)?;
        for p in packets {
            s2 += 1;
            let ts = p.header.timestamp;
            let receiver = second.get_or_insert_with(|| {
                Incoming::for_codec(
                    &codec,
                    SourceTime::incoming(epoch, ts, Default::default()),
                    Default::default(),
                )
                .unwrap()
            });
            receiver.push(s2, u64::from(ts), p);
            if let Some(f) = receiver.pop()? {
                ensure!(f.bytes == frame.bytes);
                sizes.push(f.bytes.len());
                output.extend(f.bytes);
            }
        }
    }
    ensure!(offset == data.len() && sizes.len() == lengths.len() && primed.is_some());
    std::fs::write(dir.join("forwarded.obu"), output)?;
    std::fs::write(
        dir.join("forwarded.json"),
        serde_json::to_vec(&serde_json::json!({"sizes":sizes,"primed":primed,"packets":[s1,s2]}))?,
    )?;
    Ok(())
}
