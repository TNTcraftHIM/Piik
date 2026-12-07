use super::*;
use crate::media::{av1::OperatingPoint, packetizer::Packetizer};
use anyhow::Context;
use rtc_shared::time::SystemInstant;
use scuffle_av1::{ObuHeader, ObuType};
use std::{io::Cursor, time::Duration};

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
