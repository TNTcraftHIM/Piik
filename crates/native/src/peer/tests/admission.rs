//! Actual-pump admission/Output worker regression. No decoder/network-capacity claim.
use super::*;
use crate::media::{
    self,
    clock::SourceTime,
    video::{EncodingDemand, Layers, Video},
    OutputStreams, Source, SourceFeed, SourceOrigin,
};
use rtc_shared::time::SystemInstant;

async fn add(runtime: &Runtime, pair: Uuid) -> Result<(Transport, mpsc::Receiver<Event>)> {
    crate::peer::tests::support::endpoint(runtime, pair).await
}

fn format() -> RtpCodec {
    RtpCodec {
        mime_type: "video/VP8".into(),
        clock_rate: 90_000,
        ..Default::default()
    }
}
fn packet() -> rtp::Packet {
    rtp::Packet {
        header: rtp::header::Header {
            version: 2,
            marker: true,
            sequence_number: 1,
            timestamp: 90_000,
            ..Default::default()
        },
        payload: vec![0x10, 0, 0, 0].into(),
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Successor {
    Delta,
    Idr,
    Replacement,
    Oversized,
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn pending_au_only_yields_to_an_independent_picture() -> Result<()> {
    pending_before_picture(Successor::Delta, &[1, 2, 3]).await?;
    pending_before_picture(Successor::Idr, &[1, 3]).await?;
    pending_before_picture(Successor::Replacement, &[1, 3]).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn pending_au_keeps_the_first_idr_when_the_next_exceeds_the_receiver_limit() -> Result<()> {
    pending_before_picture(Successor::Oversized, &[2, 4]).await
}

async fn pending_before_picture(case: Successor, expected: &[u8]) -> Result<()> {
    use crate::peer::tests::support::h264;
    let (left, _) = Runtime::fixed_loopback()?;
    let (right, _) = Runtime::fixed_loopback()?;
    let pair = Uuid::new_v4();
    let (tx, _events) = add(&left, pair).await?;
    let (rx, mut events) = add(&right, pair).await?;
    let now = Instant::now();
    let time = SourceTime::local(now, SystemInstant::now(now));
    let first = Video::new(time.clone(), Arc::default());
    first.set_codec(h264())?;
    let source = Source {
        id: Uuid::new_v4(), publication_id: Uuid::new_v4(), origin: SourceOrigin::Local,
        kind: MediaKind::Video, feed: SourceFeed::Video(first.clone()), layers: None,
    };
    let (failures, _failed) = mpsc::channel(32);
    let output = media::Output::new(
        &tx, &source, "pending".into(), pair, (Uuid::new_v4(), MediaKind::Video),
        failures, OutputStreams::default(), false, false, false,
    ).await?;
    let id = output.id;
    let result = tokio::time::timeout(Duration::from_secs(10), async {
        let offer = tx.offer().await?.context("offer")?;
        let answer = rx.accept(offer.kind, offer.sdp.unwrap()).await?.context("answer")?;
        tx.accept(answer.kind, answer.sdp.unwrap()).await?;
        ensure!(output.confirm(tx.confirm(id).await?.flatten(), None));
        let input = output.video_input().unwrap().upgrade().unwrap();
        input.set_active(true);
        let frame = |keyframe: bool, stamp: u8| crate::EncodedFrame {
            bytes: vec![if keyframe { 0x65 } else { 0x41 }, 0xa5, stamp],
            vp8: None, keyframe, presentation_time: now + Duration::from_millis(u64::from(stamp)),
        };
        let opening = case == Successor::Oversized;
        if !opening { first.write(frame(true, 1)); }
        // Only close the admission gate. Keep ICE, the packetizer and the real writer.
        while !tx.call(move |e| {
            let seeded = e.outputs[&id].video_outputs.get("").is_some_and(|v| v.frames > 0);
            if !e.can_send_media() || (!opening && !seeded) {
                return Ok(false);
            }
            e.state.store(PeerState::New as u8, Ordering::Release);
            Ok(true)
        }).await? { tokio::task::yield_now().await; }
        first.write(frame(opening, 2));
        while !tx.call(move |e| Ok(e.outputs[&id].waiting.contains(""))).await? {
            tokio::task::yield_now().await;
        }
        let next = if case == Successor::Replacement {
            let video = Video::new(time, Arc::default());
            video.set_codec(h264())?;
            input.select(&video, false)?;
            video
        } else { first.clone() };
        let mut picture = frame(case != Successor::Delta, 3);
        if opening { picture.bytes.resize(3_000_000, 0xa5); }
        next.write(picture);
        ensure!(input.current_unblocked_feed().is_some_and(|v| v.same(&next)));
        tx.call(move |e| {
            ensure!(e.outputs[&id].waiting.contains(""));
            e.state.store(PeerState::Connected as u8, Ordering::Release);
            e.drain();
            Ok(())
        }).await?;
        if opening {
            // The packetizer rejects the second IDR only after the writer retries.
            while next.fits_receiver(false) || input.current_unblocked_feed().is_some() {
                tokio::task::yield_now().await;
            }
            ensure!(tx.call(move |e| Ok(e.outputs[&id].video_outputs[""].frames)).await? == 1,
                "the first IDR was lost before the oversized IDR was rejected");
            next.write(frame(true, 4));
        }
        let track = loop {
            if let Event::Track(_, track) = events.recv().await.context("missing track")? { break track; }
        };
        let mut seen = Vec::new();
        loop {
            if let TrackEvent::Rtp(packet, ..) = track.poll().await.context("missing picture")? {
                if !packet.header.marker { continue; }
                let stamp = *packet.payload.last().context("empty marker")?;
                seen.push(stamp);
                if Some(&stamp) == expected.last() { break; }
            }
        }
        let admitted = tx.call(move |e| Ok(e.outputs[&id].video_outputs[""].frames)).await?;
        ensure!(seen.as_slice() == expected && admitted == expected.len() as u64, "{case:?} {seen:?} admitted={admitted}");
        Ok::<_, anyhow::Error>(())
    }).await;
    output.close(&tx).await;
    tx.close().await?;
    rx.close().await?;
    left.close().await;
    right.close().await;
    result?
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn padding_only_queue_accepts_the_next_video_access_unit() -> Result<()> {
    use crate::peer::tests::support::{h264, send as send_packets, video_payloads};
    let (left, _left_socket) = Runtime::fixed_loopback()?;
    let (right, _right_socket) = Runtime::fixed_loopback()?;
    let pair = Uuid::new_v4();
    let (events, _tx_events) = mpsc::channel(256);
    let (demand, requested) = watch::channel(BandwidthDemand {
        presentation: false,
        minimum_bps: 0,
        desired: Bitrate::bps(4_000_000),
    });
    let (tx, _) = left.add(
        pair, None, events, Arc::new(AtomicBool::new(false)),
        Arc::new(AtomicU8::new(0)), requested, Arc::new(Notify::new()), &[],
    ).await?;
    let (rx, mut events) = add(&right, pair).await?;
    let result = async {
        let codec = h264();
        let id = Uuid::new_v4();
        let (_, writable, _) = tx.add_output(id, codec.clone(), MediaKind::Video,
            "padding-admission".into(), vec![String::new()]).await?;
        let offer = tx.offer().await?.context("missing video offer")?;
        let answer = rx.accept(offer.kind, offer.sdp.unwrap()).await?.context("missing video answer")?;
        tx.accept(answer.kind, answer.sdp.unwrap()).await?;
        tx.confirm(id).await?.flatten().context("video sender not confirmed")?;
        let packets = |frame, timestamp| -> Result<Vec<rtp::Packet>> {
            let payloads = video_payloads(&codec, frame, true)?;
            let last = payloads.len() - 1;
            Ok(payloads.into_iter().enumerate().map(|(index, payload)| rtp::Packet {
                header: rtp::header::Header {
                    version: 2, marker: index == last, sequence_number: index as u16,
                    timestamp, ..Default::default()
                }, payload,
            }).collect())
        };
        tokio::time::timeout(Duration::from_secs(5),
            send_packets(&tx, id, packets(0, 90_000)?, Instant::now(), &writable)).await??;
        let track = tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(event) = events.recv().await {
                if let Event::Track(_, track) = event { return Ok::<_, anyhow::Error>(track); }
            }
            anyhow::bail!("seed media did not arrive")
        }).await??;
        receive(&track, 90_000).await?;

        let now = Instant::now();
        let feed = Video::new(SourceTime::local(now, SystemInstant::now(now)), Arc::default());
        feed.set_codec(codec.clone())?;
        let next = packets(1, 93_000)?;
        let payload = next.iter().map(|p| p.payload.len() as u64).sum::<u64>();
        // The existing API asks the SDK to sustain the reported OBS-rate supply.
        // No fake estimate, private SDK queue mutation, loss or NACK is injected.
        demand.send(BandwidthDemand { presentation: false, minimum_bps: 8_000_000, desired: Bitrate::bps(8_000_000) })?;
        let padding_packets = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let padding = tx.call(move |engine| {
                    engine.drain();
                    engine.rtc.handle_input(Input::Timeout(Instant::now()))?;
                    engine.drain();
                    let mid = engine.outputs[&id].mid.context("missing sender MID")?;
                    let mut direct = engine.rtc.direct_api();
                    let stream = direct.stream_tx_by_mid(mid, None).context("missing sender stream")?;
                    Ok(stream.queue_info().and_then(|queue| {
                        (queue.packet_count() > 0 && queue.first_unsent().is_none()).then_some(queue.packet_count())
                    }))
                }).await?;
                if let Some(count) = padding { return Ok::<_, anyhow::Error>(count); }
                tokio::task::yield_now().await;
            }
        }).await??;
        // Only this second AU carries the packetizer's keyframe and size evidence.
        let (sent, held) = tx.write_feed_au(
            Some((feed, true)), id, String::new(), codec.clone(), next, Instant::now(), Some((960, 540)),
        ).await?;
        ensure!(sent && held.is_none(), "SDK-only padding blocked the next actual access unit");
        receive(&track, 93_000).await?;
        let admitted = tx.call(move |engine| {
            let output = &engine.outputs[&id].video_outputs[""];
            let submitted = output.last_submitted.context("missing submission sample")?;
            ensure!(submitted.last_known_dimensions == Some((960, 540)));
            ensure!(submitted.encoding_origin == Some(media::video::EncodingOrigin::Supplied));
            let idrs = output.submitted_h264_idrs;
            ensure!(idrs.confirmed == 1 && idrs.adjacent_pairs == 0 && idrs.payload_bytes == payload);
            Ok(output.frames)
        }).await?;
        ensure!(admitted == 2, "next access unit did not reach the real SDK sender");

        // The same live local ICE pair must resume ordinary pacing when the
        // display is withdrawn, without replacing the peer or its estimator.
        for presentation in [true, false] {
            demand.send_modify(|value| value.presentation = presentation);
            tx.call(move |engine| {
                let observed = engine.bandwidth.borrow().feedback();
                engine.drain();
                ensure!(engine.unpaced_display == presentation);
                ensure!(engine.bandwidth.borrow().feedback() == observed);
                Ok(())
            }).await?;
        }
        eprintln!("{}", serde_json::json!({"paddingOnlyPackets":padding_packets,"admittedAccessUnits":admitted,"nextTimestampReceived":true,"decoderClaim":false}));
        Ok(())
    }.await;
    let tx_closed = tx.close().await;
    let rx_closed = rx.close().await;
    left.close().await;
    right.close().await;
    result?;
    tx_closed?;
    rx_closed?;
    Ok(())
}

pub async fn run() -> Result<serde_json::Value> {
    // A negotiated sender without any delivered ICE/DTLS packets has no sampled
    // send queue. None must never be interpreted as permission to enqueue AUs.
    let unconnected = Runtime::ipv4_loopback();
    let pair = Uuid::new_v4();
    let (tx, _) = add(&unconnected, pair).await?;
    let id = Uuid::new_v4();
    let _ = tx
        .add_output(
            id,
            format(),
            MediaKind::Video,
            "unconnected".into(),
            vec![String::new()],
        )
        .await?;
    let sdp = tx.offer()
        .await?
        .and_then(|offer| offer.sdp)
        .ok_or_else(|| anyhow!("missing unconnected offer"))?;
    let mut remote = Rtc::builder()
        .clear_codecs()
        .enable_vp8(true)
        .set_rtp_mode(true)
        .build(Instant::now());
    remote.add_local_candidate(Candidate::host(
        "127.0.0.1:9".parse::<std::net::SocketAddr>()?,
        "udp",
    )?);
    let answer = remote
        .sdp_api()
        .accept_offer(SdpOffer::from_sdp_string(&sdp)?)?;
    tx.accept("answer".into(), answer.to_sdp_string()).await?;
    let mut held = vec![packet()];
    for _ in 0..128 {
        held = tx
            .write_au(id, String::new(), format(), held, Instant::now(), None)
            .await?
            .context("unready sender admitted media")?;
    }
    tx.call(move |e| {
        let video = &e.outputs[&id].video_outputs[""];
        ensure!(video.frames == 0 && video.last_submitted.is_none());
        ensure!(matches!(
            video.last_blocked.map(|blocked| blocked.reason),
            Some(crate::diagnostics::VideoBlockReason::TransportUnavailable)
        ));
        let mid = e.outputs[&id].mid.unwrap();
        ensure!(
            !e.rtc.is_connected(),
            "negative control unexpectedly connected"
        );
        let mut direct = e.rtc.direct_api();
        let stream = direct.stream_tx_by_mid(mid, None).unwrap();
        let blocked = serde_json::to_value(video.last_blocked)?;
        ensure!(blocked["au_packet_count"] == 1 && blocked["au_payload_bytes"] == 4);
        let queue = &blocked["sdk_queue"];
        if !queue.is_null() {
            ensure!(queue["packet_count"] == 0 && queue["byte_size"] == 0);
            ensure!(queue["oldest_unsent_age_ms"].is_null());
        }
        ensure!(
            stream.queue_info().is_none_or(|q| q.packet_count() == 0),
            "unready queue accumulated media"
        );
        Ok(())
    })
    .await?;
    tx.close().await?;
    unconnected.close().await;

    let left = Runtime::ipv4_loopback();
    let right = Runtime::ipv4_loopback();
    let pair = Uuid::new_v4();
    let (tx, _tx_events) = add(&left, pair).await?;
    let (rx, mut events) = add(&right, pair).await?;
    let now = Instant::now();
    let time = SourceTime::local(now, SystemInstant::now(now));
    let q = Video::new(time.clone(), Arc::new(Notify::new()));
    let h = Video::new(time, Arc::new(Notify::new()));
    q.set_codec(format())?;
    h.set_codec(format())?;
    let layers = Layers::new(vec!["q".into(), "h".into()]);
    layers.insert("q".into(), q.clone());
    layers.insert("h".into(), h.clone());
    let source = Source {
        id: Uuid::new_v4(),
        publication_id: Uuid::new_v4(),
        origin: SourceOrigin::Incoming {
            pair: Uuid::new_v4(),
            flow_id: Uuid::new_v4(),
            stream: "generated-encoded-fixture".into(),
            reader: Uuid::new_v4(),
        },
        kind: MediaKind::Video,
        feed: SourceFeed::Video(h.clone()),
        layers: Some(layers.clone()),
    };
    let (failures, mut failed) = mpsc::channel(32);
    let output = media::Output::new(
        &tx,
        &source,
        "queue-output".into(),
        pair,
        (Uuid::new_v4(), MediaKind::Video),
        failures,
        OutputStreams::default(),
        true,
        false,
        false,
    )
    .await?;
    let sibling_id = Uuid::new_v4();
    let (_sibling_feedback, sibling_writable, _) = tx
        .add_output(
            sibling_id,
            format(),
            MediaKind::Video,
            "retirement-survivor".into(),
            vec![String::new()],
        )
        .await?;
    let Description { kind, sdp } = tx.offer().await?.context("missing actual Output offer")?;
    let sdp = sdp.unwrap();
    let Description { kind, sdp } = rx
        .accept(kind, sdp)
        .await?
        .context("missing local answer")?;
    let sdp = sdp.unwrap();
    tx.accept(kind, sdp).await?;
    output.confirm(tx.confirm(output.id).await?.flatten(), None);
    output.select_layers(&source, EncodingDemand::Original, now)?;
    tokio::time::timeout(Duration::from_secs(5), async {
        while !tx.call(|e| Ok(e.rtc.is_connected())).await? {
            tokio::task::yield_now().await;
        }
        Ok::<_, anyhow::Error>(())
    })
    .await??;
    crate::diagnostics::install()?;
    let output_id = output.id;
    let h_ssrc = tx
        .call(move |e| {
            let mid = e.outputs[&output_id].mid.unwrap();
            Ok(*e
                .rtc
                .direct_api()
                .stream_tx_by_mid(mid, Some(Rid::from("h")))
                .unwrap()
                .ssrc())
        })
        .await?;
    let frame = |length, at| crate::EncodedFrame {
        bytes: vec![0; length],
        presentation_time: at,
        keyframe: true,
        vp8: None,
    };
    let mut first = frame(media::MAX_AU, Instant::now());
    // A VP8 keyframe header supplies 960x540. The next, blocked AU has no size.
    first.bytes[..10].copy_from_slice(&[0x30, 0, 0, 0x9d, 1, 0x2a, 0xc0, 3, 0x1c, 2]);
    q.write(first);
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let queued = tx
                .call(move |e| {
                    let mid = e.outputs[&output_id].mid.unwrap();
                    Ok(e.rtc
                        .direct_api()
                        .stream_tx_by_mid(mid, Some(Rid::from("q")))
                        .unwrap()
                        .queue_info()
                        .is_some_and(|q| q.packet_count() > 0))
                })
                .await?;
            if queued {
                return Ok::<_, anyhow::Error>(());
            }
            tokio::task::yield_now().await;
        }
    })
    .await??;
    q.write(frame(512, Instant::now() + Duration::from_millis(1)));
    tokio::time::timeout(Duration::from_secs(5), async {
        while !tx
            .call(move |e| Ok(e.outputs[&output_id].waiting.contains("q")))
            .await?
        {
            tokio::task::yield_now().await;
        }
        Ok::<_, anyhow::Error>(())
    })
    .await??;
    h.write(frame(64, Instant::now()));
    let track = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(event) = events.recv().await {
            if let Event::Track(_, track) = event {
                return Ok::<_, anyhow::Error>(track);
            }
        }
        anyhow::bail!("missing incoming track")
    })
    .await??;
    let h_before_q_drained = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(event) = track.poll().await {
            if let TrackEvent::Rtp(packet, ..) = event {
                if packet.header.ssrc == h_ssrc {
                    return tx
                        .call(move |e| Ok(e.outputs[&output_id].waiting.contains("q")))
                        .await;
                }
            }
        }
        anyhow::bail!("track closed before healthy RID advanced")
    })
    .await??;
    ensure!(
        h_before_q_drained,
        "healthy RID waited behind another RID's pending AU"
    );
    ensure!(
        failed.try_recv().is_err(),
        "temporary admission fullness failed the output"
    );
    let _ = tx.create_channel("withheld-stop-offer").await?;
    let withheld = tx.offer().await?.context("missing withheld signaling offer")?;
    let (retired_ssrcs, queued_before, rtx_enabled) = tx
        .call(move |e| {
            for (rid, expected) in [("q", &q), ("h", &h)] {
                let sample = &e.outputs[&output_id].video_outputs[rid];
                ensure!(sample.frames == 1);
                ensure!(sample.feed.as_ref().is_some_and(|feed| feed.points_to(expected)));
            }
            ensure!(e.pending.is_some(), "offer was not withheld");
            let mid = e.outputs[&output_id].mid.unwrap();
            let mut direct = e.rtc.direct_api();
            let mut streams = Vec::new();
            let mut queued = 0;
            let mut rtx = false;
            for rid in ["q", "h"] {
                let stream = direct
                    .stream_tx_by_mid(mid, Some(Rid::from(rid)))
                    .context("retiring stream missing")?;
                streams.push(*stream.ssrc());
                queued += stream.queue_info().map_or(0, |q| q.packet_count());
                rtx |= stream.rtx().is_some();
            }
            Ok((streams, queued, rtx))
        })
        .await?;
    ensure!(
        queued_before > 0 && rtx_enabled,
        "gate did not own an admitted queue/RTX sender before retirement"
    );
    tokio::time::timeout(Duration::from_secs(2), output.close(&tx)).await?;
    ensure!(tx.write_au(output_id, "q".into(), format(), vec![packet()], Instant::now(), None).await.is_err());
    let retired = retired_ssrcs.clone();
    tx.call(move |e| {
        ensure!(
            e.pending.is_some() && e.outputs[&output_id].retired,
            "retirement depended on SDP answer"
        );
        ensure!(e.outputs[&output_id].video_outputs.get("q").map(|v| v.frames) == Some(1));
        let sibling_mid = e.outputs[&sibling_id].mid.unwrap();
        let mut direct = e.rtc.direct_api();
        ensure!(
            retired
                .iter()
                .all(|ssrc| direct.stream_tx(&(*ssrc).into()).is_none()),
            "retired queue/cache owner remains sendable"
        );
        ensure!(
            direct.stream_tx_by_mid(sibling_mid, None).is_some(),
            "retirement removed sibling sender"
        );
        Ok(())
    })
    .await?;
    send(&tx, sibling_id, &sibling_writable, 90_000).await?;
    let survivor = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(event) = events.recv().await {
            if let Event::Track(_, track) = event {
                if track.stream == "retirement-survivor" {
                    return Ok::<_, anyhow::Error>(track);
                }
            }
        }
        anyhow::bail!("surviving output did not arrive while stop offer was withheld")
    })
    .await??;
    receive(&survivor, 90_000).await?;
    // Finish the already pending exchange, then let the unchanged SDP owner
    // acknowledge the inactive carrier while the other output keeps its stream.
    let Description { kind, sdp } = withheld;
    let answer = rx
        .accept(kind, sdp.unwrap())
        .await?
        .context("missing local answer")?;
    tx.accept(answer.kind, answer.sdp.unwrap()).await?;
    if !tx.call(move |e| Ok(e.outputs[&output_id].reusable)).await? {
        let offer = tx.offer().await?.context("deferred inactive offer missing")?;
        let answer = rx
            .accept(offer.kind, offer.sdp.unwrap())
            .await?
            .context("missing local answer")?;
        tx.accept(answer.kind, answer.sdp.unwrap()).await?;
    }
    tx.call(move |e| {
        ensure!(
            e.outputs[&output_id].reusable,
            "inactive carrier was not acknowledged"
        );
        Ok(())
    })
    .await?;
    send(&tx, sibling_id, &sibling_writable, 93_000).await?;
    receive(&survivor, 93_000).await?;
    let (mid, rids) = tx.call(move |e| {
        let old = &e.outputs[&output_id];
        Ok((old.mid, old.rids.clone()))
    }).await?;
    let replacement = Uuid::new_v4();
    tx.add_output(replacement, format(), MediaKind::Video, "queue-output".into(), rids).await?;
    tx.call(move |e| {
        let new = &e.outputs[&replacement];
        ensure!(mid.is_some() && new.mid == mid && new.video_outputs.is_empty());
        Ok(())
    }).await?;
    let pair_id = pair.to_string();
    let sibling = sibling_id.to_string();
    let retired_output = output_id.to_string();
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let mut bytes = Vec::new();
            crate::diagnostics::snapshot().write_archive(&mut bytes, "test", "revision", "fixture", crate::diagnostics::ExportOptions::default())?;
            let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes))?;
            let mut records = String::new();
            std::io::Read::read_to_string(&mut archive.by_name("events.ndjson")?, &mut records)?;
            let retired = format!("pair={pair} output={output_id} rid=q ");
            ensure!(records.lines().any(|line| line.contains(&retired) && line.contains("admitted_video_aus=1 retired=true")));
            ensure!(!records.contains("retired=false"));
            if let Ok(file) = archive.by_name("video-admission.ndjson") {
                let samples = serde_json::Deserializer::from_reader(file).into_iter::<serde_json::Value>();
                let (mut retired_blocked, mut sibling_advanced) = (false, false);
                for sample in samples {
                    let sample = sample?;
                    if sample["pairId"] != pair_id {
                        continue;
                    }
                    if sample["output"] == retired_output && sample["rid"] == "q"
                        && sample["retired"] == true
                    {
                        ensure!(sample.get("send_window").is_some_and(serde_json::Value::is_null));
                        let ready = &sample["reader"]["last_ready"];
                        let blocked = &sample["last_blocked"];
                        let submitted = &sample["last_submitted"];
                        ensure!(sample["admitted_video_aus"] == 1 && ready["keyframe"] == true);
                        ensure!(sample["submitted_h264_idrs"] == serde_json::json!({
                            "confirmed": 0, "adjacent_pairs": 0, "payload_bytes": 0
                        }));
                        ensure!(blocked["reason"] == "unsent_rtp");
                        ensure!(submitted["last_known_dimensions"] == serde_json::json!([960, 540]));
                        ensure!(submitted["encoding_origin"] == "supplied");
                        ensure!(blocked.get("last_known_dimensions").is_none());
                        ensure!(ready["rtp_timestamp"].is_number()
                            && ready["rtp_timestamp"] == blocked["rtp_timestamp"]
                            && submitted["rtp_timestamp"].is_number()
                            && submitted["rtp_timestamp"] != blocked["rtp_timestamp"]);
                        let queue = &blocked["sdk_queue"];
                        ensure!(blocked["au_packet_count"] == 1);
                        ensure!(blocked["au_payload_bytes"].as_u64().is_some_and(|bytes| bytes > 512));
                        ensure!(submitted["au_packet_count"].as_u64().is_some_and(|count| count > 1));
                        ensure!(submitted["au_payload_bytes"]
                            .as_u64()
                            .is_some_and(|bytes| bytes > media::MAX_AU as u64));
                        ensure!(queue["packet_count"].as_u64().is_some_and(|count| count > 0));
                        ensure!(queue["byte_size"].as_u64().is_some_and(|bytes| bytes > 0));
                        ensure!(queue["oldest_unsent_age_ms"].as_u64().is_some());
                        retired_blocked = true;
                    }
                    if sample["output"] == sibling && sample["rid"] == ""
                        && sample["admitted_video_aus"] == 2
                    {
                        let submitted = &sample["last_submitted"];
                        ensure!(sample["reader"].is_null()
                            && submitted["last_known_dimensions"].is_null()
                            && submitted["encoding_origin"].is_null()
                            && submitted["rtp_timestamp"] == 93_000
                            && submitted["au_packet_count"] == 1
                            && submitted["au_payload_bytes"] == 4);
                        sibling_advanced = true;
                    }
                }
                if retired_blocked && sibling_advanced {
                    return Ok::<_, anyhow::Error>(());
                }
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }).await??;
    tx.close().await?;
    rx.close().await?;
    left.close().await;
    right.close().await;
    Ok(
        serde_json::json!({"passed":true,"unreadyAttempts":128,"unreadyAdmitted":0,"singleAuRepresentationBytes":media::MAX_AU,"oneQueuedAuPerRid":true,"onePendingAuRetained":true,"healthyRidAdvancesWhileOtherPending":true,"blockedOutputCloseJoined":true,"queuedPacketsBeforeRetire":queued_before,"retiredPrimaryStreams":retired_ssrcs.len(),"rtxNegotiatedBeforeRetire":rtx_enabled,"retiredQueueAndRtxOwnerAbsentBeforeSdpAnswer":true,"otherOutputAdvancesWhileStopOfferWithheld":true,"laterInactiveSdpCompletes":true,"otherOutputAdvancesAfterStop":true,"pacerAlgorithm":"unmodified str0m GCC/pacer/RTX","capacityRecoveryClaim":false,"decoderPlaybackClaim":false}),
    )
}

async fn send(tx: &Transport, id: Uuid, writable: &Notify, timestamp: u32) -> Result<()> {
    let mut packet = packet();
    packet.header.timestamp = timestamp;
    let mut pending = vec![packet];
    loop {
        let notified = writable.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        match tx
            .write_au(id, String::new(), format(), pending, Instant::now(), None)
            .await?
        {
            None => return Ok(()),
            Some(au) => pending = au,
        }
        notified.await;
    }
}
async fn receive(track: &Track, timestamp: u32) -> Result<()> {
    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(event) = track.poll().await {
            if let TrackEvent::Rtp(packet, ..) = event {
                if packet.header.timestamp == timestamp {
                    return Ok::<_, anyhow::Error>(());
                }
            }
        }
        anyhow::bail!("surviving sender stopped")
    })
    .await?
}

#[cfg(all(windows, feature = "capture"))]
#[tokio::test]
async fn withdrawn_av1_batch_drops_before_confirmation_and_keeps_the_floor_output() -> Result<()> {
    use crate::media::EncodedFrame;
    let runtime = Runtime::ipv4_loopback();
    let (tx, _events) = add(&runtime, Uuid::new_v4()).await?;
    let result = async {
        let now = Instant::now();
        let id = Uuid::new_v4();
        let actual = RtpCodec {
            mime_type: "video/AV1".into(),
            clock_rate: 90_000,
            sdp_fmtp_line: "profile=0;level-idx=8;tier=1".into(),
            ..Default::default()
        };
        let time = SourceTime::local(now, SystemInstant::now(now));
        let av1 = Video::new(time.clone(), Arc::new(Notify::new()));
        av1.set_codec(actual.clone())?;
        let input = av1.subscribe();
        input.mark_trial();
        let (_feedback, _writable, _stream) = tx
            .add_output(
                id,
                actual.clone(),
                MediaKind::Video,
                "saved-batch".into(),
                vec![],
            )
            .await?;
        tx.picture_output(id, Arc::downgrade(&input)).await?;
        let mut offer = tx.offer().await?.context("initial offer")?.sdp.unwrap();
        let cert = str0m::crypto::from_feature_flags()
            .dtls_provider
            .generate_certificate()
            .unwrap();
        let mut credentials = None;
        for initial in [true, false] {
            if !initial {
                tx.create_channel("piik-room").await?;
                offer = tx.offer().await?.context("second offer")?.sdp.unwrap();
            }
            let mut config = Rtc::builder()
                .clear_codecs()
                .enable_h264(true)
                .enable_av1(initial)
                .set_rtp_mode(true)
                .set_dtls_cert(cert.clone());
            if let Some(creds) = credentials.take() {
                config = config.set_local_ice_credentials(creds);
            }
            let mut remote = config.build(now);
            credentials = Some(remote.direct_api().local_ice_credentials());
            remote.add_local_candidate(Candidate::host(
                "127.0.0.1:9".parse::<std::net::SocketAddr>()?,
                "udp",
            )?);
            let answer = remote
                .sdp_api()
                .accept_offer(SdpOffer::from_sdp_string(&offer)?)?;
            tx.accept("answer".into(), answer.to_sdp_string()).await?;
            if initial {
                let receiver = tx
                    .confirm(id)
                    .await?
                    .flatten()
                    .unwrap()
                    .into_iter()
                    .find(|p| p.rtp_codec.mime_type.eq_ignore_ascii_case("video/AV1"))
                    .context("AV1 offered")?;
                av1.write(EncodedFrame {
                    bytes: vec![1],
                    keyframe: true,
                    presentation_time: now,
                    vp8: None,
                });
                input.recv_with_source().await.unwrap();
                input.sent_trial_packet(&av1, receiver.rtp_codec);
                ensure!(input.promote_trial());
            }
        }
        let media = tx.confirm(id).await?.flatten().unwrap();
        ensure!(
            media.iter().all(|p| p.rtp_codec.mime_type != "video/AV1")
                && media.iter().any(|p| p.rtp_codec.mime_type == "video/H264")
        );
        let (sent, queued) = tx
            .write_feed_au(
                Some((av1, true)),
                id,
                String::new(),
                actual,
                vec![packet()],
                now,
                None,
            )
            .await?;
        ensure!(
            !sent && queued.is_none(),
            "withdrawn exception entered RTP or its retry queue"
        );
        ensure!(input.resume_ordinary(None));
        let floor = Video::new(time, Arc::new(Notify::new()));
        let h264 = media
            .iter()
            .find(|p| p.rtp_codec.mime_type == "video/H264")
            .unwrap()
            .rtp_codec
            .clone();
        floor.set_codec(h264.clone())?;
        input.select(&floor, true)?;
        floor.write(EncodedFrame {
            bytes: vec![1],
            keyframe: true,
            presentation_time: now + Duration::from_millis(33),
            vp8: None,
        });
        ensure!(input.recv_with_source().await.unwrap().0.same(&floor));
        let mut pending = vec![packet()];
        for _ in 0..2 {
            let (sent, queued) = tx.write_feed_au(
                Some((floor.clone(), true)), id, String::new(), h264.clone(), pending, now, Some((16, 16)),
            ).await?;
            ensure!(!sent);
            pending = queued.context("H264 must reach the existing unconnected writer's admission queue")?;
        }
        tx.call(move |e| {
            let output = &e.outputs[&id].video_outputs[""];
            ensure!(output.frames == 0 && output.submitted_h264_idrs.confirmed == 0);
            Ok(())
        }).await?;
        Ok(())
    }
    .await;
    tx.close().await?;
    runtime.close().await;
    result
}
