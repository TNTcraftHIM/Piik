//! Real SDP/DTLS/SRTP/RTCP feedback to the selected complete-frame feed.
use super::*;
use crate::media::{
    self,
    clock::SourceTime,
    video::{EncodingDemand, Layers, Video},
    OutputStreams, Source, SourceFeed, SourceOrigin,
};
use rtc_shared::time::SystemInstant;

async fn receive(track: &Track, ssrc: u32) -> Result<rtc_rtp::Packet> {
    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(event) = track.poll().await {
            if let TrackEvent::Rtp(packet, ..) = event {
                if packet.header.ssrc == ssrc && packet.header.marker {
                    return Ok(packet);
                }
            }
        }
        anyhow::bail!("feedback control lost its live sender")
    })
    .await?
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn keyframe_feedback_preserves_rid_and_shared_siblings() -> Result<()> {
    let (observe_pli, mut received_pli) = mpsc::channel(8);
    let mut left = Runtime::ipv4_loopback();
    left.test_received_pli = Some(observe_pli);
    let right = Runtime::ipv4_loopback();
    let pair = Uuid::new_v4();
    let (tx, _tx_events) = crate::peer::tests::support::endpoint(&left, pair).await?;
    let (rx, mut events) = crate::peer::tests::support::endpoint(&right, pair).await?;
    let now = Instant::now();
    let time = SourceTime::local(now, SystemInstant::now(now));
    let q = Video::new(time.clone(), Arc::new(Notify::new()));
    let h = Video::new(time, Arc::new(Notify::new()));
    let codec = RtpCodec {
        mime_type: "video/VP8".into(),
        clock_rate: 90_000,
        ..Default::default()
    };
    q.set_codec(codec.clone())?;
    h.set_codec(codec)?;
    let healthy = h.subscribe();
    let layers = Layers::new(vec!["q".into(), "h".into()]);
    layers.insert("q".into(), q.clone());
    layers.insert("h".into(), h.clone());
    let source = Source {
        id: Uuid::new_v4(),
        publication_id: Uuid::new_v4(),
        origin: SourceOrigin::Incoming {
            pair: Uuid::new_v4(),
            flow_id: Uuid::new_v4(),
            stream: "shared-feedback-source".into(),
            reader: Uuid::new_v4(),
        },
        kind: MediaKind::Video,
        feed: SourceFeed::Video(h.clone()),
        layers: Some(layers.clone()),
    };
    let (failures, mut failed) = mpsc::channel(8);
    let layered = media::Output::new(
        &tx,
        &source,
        "layered".into(),
        pair,
        (Uuid::new_v4(), MediaKind::Video),
        failures.clone(),
        OutputStreams::default(),
        true,
        false,
        false,
    )
    .await?;
    let ordinary = media::Output::new(
        &tx,
        &source,
        "ordinary".into(),
        pair,
        (Uuid::new_v4(), MediaKind::Video),
        failures,
        OutputStreams::default(),
        false,
        false,
        false,
    )
    .await?;
    let Description { kind, sdp } = tx.offer().await?.context("missing local offer")?;
    let sdp = sdp.unwrap();
    let Description { kind, sdp } = rx
        .accept(kind, sdp)
        .await?
        .context("missing local answer")?;
    let sdp = sdp.unwrap();
    tx.accept(kind, sdp).await?;
    for output in [&layered, &ordinary] {
        output.confirm(tx.confirm(output.id).await?.flatten(), None);
        output.select_layers(&layers, EncodingDemand::Original, now)?;
    }
    let layered_id = layered.id;
    let ordinary_id = ordinary.id;
    let (q_ssrc, h_ssrc, ordinary_ssrc) = tx
        .call(move |e| {
            let mid = e.outputs[&layered_id].mid.unwrap();
            let ordinary = e.outputs[&ordinary_id].mid.unwrap();
            let mut direct = e.rtc.direct_api();
            let q = *direct
                .stream_tx_by_mid(mid, Some(Rid::from("q")))
                .unwrap()
                .ssrc();
            let h = *direct
                .stream_tx_by_mid(mid, Some(Rid::from("h")))
                .unwrap()
                .ssrc();
            let ordinary = *direct.stream_tx_by_mid(ordinary, None).unwrap().ssrc();
            Ok((q, h, ordinary))
        })
        .await?;
    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(event) = events.recv().await {
            if matches!(event, Event::State(_, PeerState::Connected)) {
                return Ok(());
            }
        }
        anyhow::bail!("receiver stopped before DTLS completed")
    }).await??;
    rx.call(move |engine| {
        // The ordinary SSRC was declared by SDP, before a Piik Track can exist.
        let mut api = engine.rtc.direct_api();
        let stream = api.stream_rx(&ordinary_ssrc.into()).context("SDP receive stream missing")?;
        ensure!(stream.last_time().is_none());
        stream.request_keyframe(KeyframeRequestKind::Pli);
        Ok(())
    }).await?;
    let early = tokio::time::timeout(Duration::from_secs(5), received_pli.recv())
        .await?.context("pre-RTP PLI did not reach the publisher")?;
    assert_ne!(*early.sender_ssrc, 0);
    assert_eq!(*early.ssrc, ordinary_ssrc);

    let frame = || crate::EncodedFrame {
        bytes: vec![0; 64],
        presentation_time: Instant::now(),
        keyframe: true,
        vp8: None,
    };
    q.write(frame());
    h.write(frame());
    healthy
        .recv()
        .await
        .context("healthy h reader did not start")?;
    let mut tracks = HashMap::new();
    tokio::time::timeout(Duration::from_secs(5), async {
        while tracks.len() < 2 {
            if let Some(Event::Track(_, track)) = events.recv().await {
                tracks.insert(track.stream.clone(), track);
            }
        }
    })
    .await?;
    let layered_track = &tracks["layered"];
    let ordinary_track = &tracks["ordinary"];
    // Receive both RIDs before issuing feedback, independently of their order.
    tokio::time::timeout(Duration::from_secs(5), async {
        let mut seen = HashSet::new();
        while seen.len() < 2 {
            if let Some(TrackEvent::Rtp(packet, ..)) = layered_track.poll().await {
                seen.insert(packet.header.ssrc);
            }
        }
        ensure!(seen == HashSet::from([q_ssrc, h_ssrc]));
        Ok::<_, anyhow::Error>(())
    })
    .await??;
    receive(ordinary_track, ordinary_ssrc).await?;
    let mut q_requests = q.requests();
    let mut h_requests = h.requests();
    let q_before = *q_requests.borrow_and_update();
    let h_before = *h_requests.borrow_and_update();
    layered_track.request_keyframe(q_ssrc).await?;
    let targeted = tokio::time::timeout(Duration::from_secs(5), received_pli.recv())
        .await?.context("Track PLI did not reach the publisher")?;
    assert_eq!(targeted.sender_ssrc, early.sender_ssrc);
    assert_eq!(*targeted.ssrc, q_ssrc);
    tokio::time::timeout(Duration::from_secs(5), q_requests.changed()).await??;
    h.write(frame());
    let (feed, _) = healthy
        .recv_with_source()
        .await
        .context("healthy h reader stopped")?;
    ensure!(feed.same(&h));
    receive(layered_track, h_ssrc).await?;
    receive(ordinary_track, ordinary_ssrc).await?;
    let q_after = *q_requests.borrow();
    let h_after = *h_requests.borrow();
    println!("RID_KEYFRAME_OBSERVATION qRequests={} hRequests={} healthyFeedRetained=true healthyRtpRetained=true", q_after - q_before, h_after - h_before);
    ensure!(q_after > q_before, "q PLI did not refresh q");
    ensure!(
        h_after == h_before,
        "q PLI refreshed the unrelated shared h feed"
    );

    // An SDK None RID addresses only the ordinary encoding. Missing/unknown
    // RIDs on a simulcast MID do not expand into whole-source requests.
    tx.call(move |e| {
        let mid = e.outputs[&layered_id].mid.unwrap();
        for rid in [None, Some(Rid::from("unknown"))] {
            e.event(RtcEvent::KeyframeRequest(str0m::media::KeyframeRequest {
                mid,
                rid,
                kind: str0m::media::KeyframeRequestKind::Pli,
            }));
        }
        Ok(())
    })
    .await?;
    ordinary_track.request_keyframe(ordinary_ssrc).await?;
    tokio::time::timeout(Duration::from_secs(5), h_requests.changed()).await??;
    ensure!(*q_requests.borrow() == q_after);
    ensure!(*h_requests.borrow() == h_after + 1);
    #[cfg(feature = "capture")]
    {
        // A successful quality change reuses these feed identities. An earlier
        // failure can reach the Driver only after the new supply is installed.
        ensure!(layers.retire(&h));
        layers.insert("h".into(), h.clone());
        ensure!(!layered.encoding_failed(&h, Some(&layers)));
        ensure!(!ordinary.encoding_failed(&h, Some(&layers)));
        let readers = layered.video_inputs();
        ensure!(
            readers
                .iter()
                .all(|(_, input)| !input.upgrade().unwrap().is_closed()),
            "a delayed old encoding failure closed a rebuilt supplied RID"
        );

        let before = frame();
        let before_pts = before.presentation_time;
        h.write(before);
        healthy.recv().await.context("original h reader stopped")?;
        let before = receive(layered_track, h_ssrc).await?;
        let ordinary_before = receive(ordinary_track, ordinary_ssrc).await?;
        let healthy_q = q.subscribe();
        ensure!(layers.retire(&h));
        ensure!(!layered.encoding_failed(&h, Some(&layers)));
        ensure!(
            !ordinary.encoding_failed(&h, Some(&layers)),
            "a surviving supplied q must retain the ordinary Output"
        );
        ensure!(
            readers
                .iter()
                .all(|(_, input)| !input.upgrade().unwrap().is_closed()),
            "a failed supplied encoding ended a reusable RID reader"
        );
        // Use the producer's actual demand resolver and adoption boundary.
        // Original supply must never invoke an encoder allocation here.
        let mut selection = crate::media::encodings::Encodings::new(
            h.time(),
            h.changed(),
        );
        let resolve = || {
            crate::media::encodings::demands(
                &source,
                ordinary.id,
                ordinary.video_inputs(),
                crate::media::video::VideoAllocation {
                    forwarding: EncodingDemand::Original,
                    encoder_bps: 0,
                },
                &ordinary.codecs(),
                ordinary.can_receive_large_h264(),
                Instant::now(),
            )
        };
        let q_demand = resolve();
        ensure!(q_demand.len() == 1 && q_demand[0].source.as_ref().is_some_and(|v| v.same(&q)));
        ensure!(selection
            .reconcile(&q_demand, None, |_, _| anyhow::bail!(
                "unexpected encoder allocation"
            ))
            .await
            .is_empty());
        let mut surviving = frame();
        surviving.presentation_time = before_pts + Duration::from_millis(50);
        q.write(surviving);
        healthy_q.recv().await.context("healthy q reader stopped")?;
        receive(layered_track, q_ssrc).await?;
        let ordinary_q = receive(ordinary_track, ordinary_ssrc).await?;
        ensure!(
            ordinary_q
                .header
                .timestamp
                .wrapping_sub(ordinary_before.header.timestamp)
                == 4_500
        );
        ensure!(
            ordinary_q
                .header
                .sequence_number
                .wrapping_sub(ordinary_before.header.sequence_number)
                == 1
        );

        layers.insert("h".into(), h.clone());
        layered.select_layers(&layers, EncodingDemand::Original, Instant::now())?;
        let h_demand = resolve();
        ensure!(h_demand != q_demand && h_demand[0].source.as_ref().is_some_and(|v| v.same(&h)));
        ensure!(selection
            .reconcile(&h_demand, None, |_, _| anyhow::bail!(
                "unexpected encoder allocation"
            ))
            .await
            .is_empty());
        let mut restored = frame();
        restored.presentation_time = before_pts + Duration::from_millis(100);
        h.write(restored);
        healthy
            .recv()
            .await
            .context("original h reader did not recover")?;
        let restored = receive(layered_track, h_ssrc).await?;
        ensure!(
            restored
                .header
                .timestamp
                .wrapping_sub(before.header.timestamp)
                == 9_000
        );
        ensure!(
            restored
                .header
                .sequence_number
                .wrapping_sub(before.header.sequence_number)
                == 1
        );
        let ordinary_h = receive(ordinary_track, ordinary_ssrc).await?;
        ensure!(
            ordinary_h
                .header
                .timestamp
                .wrapping_sub(ordinary_before.header.timestamp)
                == 9_000
        );
        ensure!(
            ordinary_h
                .header
                .sequence_number
                .wrapping_sub(ordinary_before.header.sequence_number)
                == 2
        );
        ensure!(!layered.encoding_failed(&h, Some(&layers)));
        ensure!(!ordinary.encoding_failed(&h, Some(&layers)));
        ensure!(failed.try_recv().is_err());
        selection.stop().await;
        healthy_q.close();
        println!("SUPPLIED_ENCODING_RECOVERY sameOutput=true sameSsrc=true sourceClockRetained=true healthyQRetained=true staleFailureIgnored=true ordinaryHtoQtoH=true");
    }

    let q_before_retire = *q_requests.borrow();
    let h_before_retire = *h_requests.borrow();
    ordinary.close(&tx).await;
    tx.call(move |e| {
        let mid = e.outputs[&ordinary_id].mid.unwrap();
        e.event(RtcEvent::KeyframeRequest(str0m::media::KeyframeRequest {
            mid,
            rid: None,
            kind: str0m::media::KeyframeRequestKind::Pli,
        }));
        Ok(())
    })
    .await?;
    h.write(frame());
    healthy
        .recv()
        .await
        .context("retiring another output stopped the h reader")?;
    receive(layered_track, h_ssrc).await?;
    ensure!(*q_requests.borrow() == q_before_retire && *h_requests.borrow() == h_before_retire);
    ensure!(failed.try_recv().is_err());
    println!("RID_KEYFRAME_BOUNDARY ordinaryRidEmpty=true unknownRidIgnored=true retiredOutputIgnored=true");
    healthy.close();
    layered.close(&tx).await;
    tx.close().await?;
    rx.close().await?;
    left.close().await;
    right.close().await;
    Ok(())
}
