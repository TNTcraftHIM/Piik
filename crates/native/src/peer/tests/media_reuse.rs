//! Repeated output leases share SDP carriers, never RTP or flow generations.
use super::*;
use crate::peer::tests::support::{endpoint, h264, send, vp8, Fixture};

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn companion_rejection_waits_for_its_source_or_flow_to_change() -> Result<()> {
    use crate::peer::{Description, InitialMedia, Signal, SourceReady};
    use piik_core::wire::{Command as WireCommand, FlowState};

    let mut f = Fixture::new(vp8()).await?;
    let result = async {
        let sink = f.sink;
        let flow = f.plans.last().unwrap().outgoing[0];
        let sibling = f.plans.last().unwrap().outgoing[1];
        let other = f.add_remote(Uuid::new_v4()).await?;
        let mut other_plan = f.plans.last().unwrap().clone();
        other_plan.id = other;
        other_plan.peer_id = Uuid::new_v4();
        other_plan.outgoing = vec![piik_core::wire::FlowBinding {
            id: Uuid::new_v4(),
            ..flow
        }];
        f.plans.push(other_plan);
        f.driver.update(f.plans.clone(), vec![f.publication.clone()], vec![], vec![]).await;
        f.until(|f| {
            let pair = &f.driver.pairs[&sink];
            [(flow.id, MediaKind::Audio), (flow.id, MediaKind::Video), (sibling.id, MediaKind::Audio)]
                .iter().all(|key| pair.outputs.get(key).is_some_and(|out| !out.codecs().is_empty()))
                && f.driver.pairs[&other].outputs.len() == 2
        }).await?;
        let video = f.output(flow.id, MediaKind::Video);
        let healthy_audio = f.output(sibling.id, MediaKind::Audio).0;
        let failed_audio = f.driver.pairs[&sink].outputs[&(flow.id, MediaKind::Audio)].source;
        let stream = video.1.clone();
        f.until(|f| f.observed(&stream, MediaKind::Video).is_some()).await?;

        // A real SDP change removes only this receiver's screen-audio direction.
        let remote = f.remote[&sink].clone();
        let (sdp, exchange) = remote.call(move |engine| {
            let mid = engine.tracks.values()
                .find(|input| input.track.stream == stream && input.track.kind == MediaKind::Audio)
                .context("screen audio receiver")?.track.mid;
            let mut changes = engine.rtc.sdp_api();
            changes.set_direction(mid, Direction::Inactive);
            let (offer, pending) = changes.apply().context("audio direction changed")?;
            let sdp = offer.to_sdp_string();
            engine.pending = Some(pending);
            Ok((sdp, Uuid::new_v4()))
        }).await?;
        f.driver.signal(sink, Signal {
            picture: None,
            description: Some(Description { kind: "offer".into(), sdp: Some(sdp) }),
            exchange_id: Some(exchange), tracks: Some(vec![]),
            udp: None, candidate: None, resync: None,
        }).await?;
        f.until(|f| {
            let pair = &f.driver.pairs[&sink];
            pair.rejected_source(&(flow.id, MediaKind::Audio)) == Some(&failed_audio)
                && !pair.outputs.contains_key(&(flow.id, MediaKind::Audio))
        }).await?;
        ensure!(f.output(flow.id, MediaKind::Video).0 == video.0);
        ensure!(f.output(sibling.id, MediaKind::Audio).0 == healthy_audio);
        ensure!(!f.reported.iter().any(|command| matches!(command,
            WireCommand::FlowState { flow_id, state: FlowState::Failed, .. } if *flow_id == flow.id)));

        f.plans.retain(|plan| plan.id != other);
        f.driver.update(f.plans.clone(), vec![f.publication.clone()], vec![], vec![]).await;
        ensure!(!f.driver.pairs[&sink].outputs.contains_key(&(flow.id, MediaKind::Audio)),
            "retiring an unrelated pair retried rejected companion audio");
        ensure!(f.driver.pairs[&sink].rejected_source(&(flow.id, MediaKind::Audio)) == Some(&failed_audio));

        // A new encoded source generation is a real input to the existing owner.
        let mut replacement = f.driver.sources[&failed_audio].clone();
        replacement.id = Uuid::new_v4();
        let replacement_id = replacement.id;
        f.driver.source_ready(SourceReady { source: replacement, media: InitialMedia::Rtp(vec![]) }).await;
        ensure!(f.driver.pairs[&sink].outputs[&(flow.id, MediaKind::Audio)].source == replacement_id);
        ensure!(!f.driver.pairs[&sink].rejected_outputs.contains_key(&(flow.id, MediaKind::Audio)));
        ensure!(f.output(flow.id, MediaKind::Video).0 == video.0);
        ensure!(f.output(sibling.id, MediaKind::Audio).0 == healthy_audio);
        f.until(|f| !f.driver.pairs[&sink].outputs[&(flow.id, MediaKind::Audio)].codecs().is_empty()).await?;
        let before = f.observed(&video.1, MediaKind::Audio);
        let packet = rtp::Packet {
            header: rtp::header::Header { version: 2, marker: true,
                sequence_number: f.frame as u16,
                timestamp: f.parents[0].base.wrapping_add(f.frame * 960),
                ..Default::default() },
            payload: vec![0xf8, 0xff, 0xfe].into(),
        };
        f.driver.relay.write(replacement_id, packet);
        f.until(|f| f.observed(&video.1, MediaKind::Audio).is_some_and(|received| Some(received) != before)).await?;
        Ok(())
    }.await;
    f.close().await;
    result
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn polite_collision_reoffers_a_reused_sender_without_losing_its_live_connection() -> Result<()>
{
    use crate::media::{Output, Source, SourceFeed, SourceOrigin};
    use crate::peer::tests::support::{exchange, open_with_answer};
    use crate::peer::{Description, Driver, NativeEvent, PairInfo, Signal};
    use piik_core::wire::{FlowBinding, Kind, PublicationInfo};

    fn description(kind: String, sdp: String, exchange: Uuid) -> Signal {
        Signal {
            picture: None,
            udp: None,
            description: Some(Description {
                kind,
                sdp: Some(sdp),
            }),
            exchange_id: Some(exchange),
            candidate: None,
            tracks: Some(vec![]),
            resync: None,
        }
    }
    async fn answer(driver: &mut Driver, pair: Uuid, remote: &Transport) -> Result<()> {
        let signal = driver.pairs[&pair]
            .pending_offer
            .as_ref()
            .context("missing Driver offer")?
            .signal
            .clone();
        let offer = signal.description.unwrap();
        let Description { kind, sdp } = remote
            .accept(offer.kind, offer.sdp.unwrap())
            .await?
            .context("missing local answer")?;
        let sdp = sdp.unwrap();
        driver
            .signal(pair, description(kind, sdp, signal.exchange_id.unwrap()))
            .await
    }

    let (mut driver, mut events, mut commands, _stop) = crate::peer::tests::driver();
    let fixed = crate::peer::server_udp::ServerUdp::bind(&[("127.0.0.1:0".parse()?, None)])?;
    let original = std::mem::replace(&mut driver.transport, Runtime::new(Some(fixed.clone())));
    original.close().await;
    driver.server_udp = Some(fixed);
    driver.session = Uuid::from_u128(2);
    let fixed = crate::peer::server_udp::ServerUdp::bind(&[("127.0.0.1:0".parse()?, None)])?;
    let other = Runtime::new(Some(fixed));
    let pair = Uuid::new_v4();
    let first_flow = Uuid::new_v4();
    let publication = PublicationInfo {
        id: Uuid::new_v4(),
        room_id: "glare".into(),
        session_id: driver.session,
        user_id: Uuid::new_v4(),
        kind: Kind::Voice,
        screen: None,
        paused: false,
        audience: vec![],
        video_settings: None,
    };
    let source = Source {
        id: Uuid::new_v4(),
        publication_id: publication.id,
        origin: SourceOrigin::Local,
        kind: MediaKind::Audio,
        feed: SourceFeed::Rtp {
            codec: crate::peer::codec(),
            report: Default::default(),
        },
        layers: None,
    };
    driver
        .publications
        .insert(publication.id, publication.clone());
    driver.sources.insert(source.id, source.clone());
    let binding = |id| FlowBinding {
        id,
        publication_id: publication.id,
        input_flow_id: None,
        presentation: false,
        selected: true,
    };
    let plan = PairInfo {
        id: pair,
        peer_id: Uuid::from_u128(1),
        udp_preparation: None,
        can_receive_large_h264: false,
        can_receive_video_layers: false,
        rooms: vec![],
        incoming: vec![],
        outgoing: vec![binding(first_flow)],
    };
    driver.create_pair(&plan).await?;
    let pc = driver.pairs[&pair].pc.clone();
    let (remote, mut remote_events) = endpoint(&other, pair).await?;
    let result = async {
        let (forward, reverse, initial) = open_with_answer(&pc, &remote, &mut remote_events).await?;
        // The data handshake establishes the bundle's RTP extension mapping without a track.
        let initial = SdpAnswer::from_sdp_string(&initial)?;
        let mut media = initial.media_lines.iter().filter(|line| line.typ.is_media());
        let audio = media.next().context("missing initial RTP section")?;
        ensure!(audio.typ.to_string() == "audio" && audio.direction() == Direction::Inactive);
        ensure!(media.next().is_none());
        let instance = pc.connection_metrics().await?.connection_id;
        let output = Output::new(
            &pc,
            &source,
            "microphone".into(),
            pair,
            (first_flow, MediaKind::Audio),
            driver.events.clone(),
            driver.pairs[&pair].reports.clone(),
            false,
            false,
            false,
        )
        .await?;
        let first = output.id;
        let stream = output.stream.clone();
        driver
            .pairs
            .get_mut(&pair)
            .unwrap()
            .outputs
            .insert((first_flow, MediaKind::Audio), output);
        driver.offer(pair).await?;
        answer(&mut driver, pair, &remote).await?;
        let mid = pc.call(move |e| Ok(e.outputs[&first].mid.unwrap())).await?;
        driver.pairs.get_mut(&pair).unwrap().plan.outgoing.clear();
        driver
            .pairs
            .get_mut(&pair)
            .unwrap()
            .outputs
            .remove(&(first_flow, MediaKind::Audio))
            .unwrap()
            .close(&pc)
            .await;
        driver.offer(pair).await?;
        answer(&mut driver, pair, &remote).await?;
        pc.call(move |e| {
            ensure!(
                e.outputs[&first].reusable
                    && e.rtc.media(mid).unwrap().direction() == Direction::Inactive
            );
            Ok(())
        })
        .await?;

        let next_flow = Uuid::new_v4();
        driver
            .pairs
            .get_mut(&pair)
            .unwrap()
            .plan
            .outgoing
            .push(binding(next_flow));
        let output = Output::new(
            &pc,
            &source,
            "replacement-flow".into(),
            pair,
            (next_flow, MediaKind::Audio),
            driver.events.clone(),
            driver.pairs[&pair].reports.clone(),
            false,
            false,
            false,
        )
        .await?;
        let next = output.id;
        ensure!(
            output.stream == stream,
            "fixture must reuse the original negotiated carrier"
        );
        driver
            .pairs
            .get_mut(&pair)
            .unwrap()
            .outputs
            .insert((next_flow, MediaKind::Audio), output);
        driver.offer(pair).await?;
        let abandoned = driver.pairs[&pair]
            .pending_offer
            .as_ref()
            .unwrap()
            .signal
            .exchange_id
            .unwrap();
        pc.call(move |e| {
            ensure!(
                e.outputs[&next].mid == Some(mid)
                    && e.rtc.media(mid).unwrap().direction() == Direction::SendOnly
            );
            Ok(())
        })
        .await?;
        while events.try_recv().is_ok() {}
        while commands.try_recv().is_ok() {}

        // Ordinary remote source addition races the reused local sending half.
        remote
            .add_output(
                Uuid::new_v4(),
                vp8(),
                MediaKind::Video,
                "remote-new-source".into(),
                vec![String::new()],
            )
            .await?;
        let Description { kind, sdp: offer } = remote.offer().await?.context("missing local offer")?;
        let offer = offer.unwrap();
        let competing = Uuid::new_v4();
        let competing_offer = description(kind, offer, competing);
        driver.signal(pair, competing_offer.clone()).await?;
        let replacement = driver.pairs[&pair]
            .pending_offer
            .as_ref()
            .context("polite collision lost the desired reused sender")?
            .signal
            .clone();
        ensure!(replacement.exchange_id != Some(abandoned));
        let sent: Vec<_> = std::iter::from_fn(|| commands.try_recv().ok())
            .filter_map(|event| match event {
                NativeEvent::Command(crate::peer::Command::Signal { payload, .. }) => Some(payload),
                _ => None,
            })
            .collect();
        let answer_signal = sent
            .iter()
            .find(|s| s.exchange_id == Some(competing))
            .context("competing offer was not answered")?;
        let offer_signal = sent
            .iter()
            .position(|s| s.exchange_id == replacement.exchange_id)
            .context("replacement offer was not sent")?;
        ensure!(
            sent.iter()
                .position(|s| s.exchange_id == Some(competing))
                .unwrap()
                < offer_signal,
            "answer must precede replacement offer"
        );
        driver.replay_pending(pair).await;
        driver.signal(pair, competing_offer).await?;
        let replayed: Vec<_> = std::iter::from_fn(|| commands.try_recv().ok())
            .filter_map(|event| match event {
                NativeEvent::Command(crate::peer::Command::Signal { payload, .. })
                    if payload.description.is_some() =>
                {
                    Some(payload)
                }
                _ => None,
            })
            .collect();
        ensure!(replayed.len() == 2, "expected one replay per exchange");
        for (actual, original) in replayed.iter().zip([&replacement, answer_signal]) {
            let actual_description = actual.description.as_ref().unwrap();
            let original_description = original.description.as_ref().unwrap();
            ensure!(actual.exchange_id == original.exchange_id);
            ensure!(actual_description.kind == original_description.kind);
            ensure!(actual_description.sdp == original_description.sdp);
        }
        let value = answer_signal.description.as_ref().unwrap();
        remote
            .accept(value.kind.clone(), value.sdp.clone().unwrap())
            .await?;
        // An old answer cannot consume the new pending exchange, even if delayed
        // until after the polite side completed the competing offer.
        driver
            .signal(
                pair,
                description(
                    "answer".into(),
                    "old answer must not be parsed".into(),
                    abandoned,
                ),
            )
            .await?;
        ensure!(
            driver.pairs[&pair]
                .pending_offer
                .as_ref()
                .unwrap()
                .signal
                .exchange_id
                == replacement.exchange_id
        );
        answer(&mut driver, pair, &remote).await?;
        ensure!(driver.pairs[&pair]
            .stable_outputs
            .as_ref()
            .is_some_and(|outputs| outputs.contains(&next)));
        ensure!(pc.connection_metrics().await?.connection_id == instance);
        pc.call(move |e| {
            ensure!(
                e.outputs[&next].mid == Some(mid)
                    && e.rtc.media(mid).unwrap().direction().is_sending()
            );
            Ok(())
        })
        .await?;
        while let Ok(event) = events.try_recv() {
            ensure!(
                !matches!(event,Event::OutputFailed{output,..}if output==next),
                "rolled-back output was misreported as failed"
            );
        }
        driver.pairs[&pair].outputs[&(next_flow,MediaKind::Audio)].rtp_sink().context("negotiated audio sink")?
            .send(rtc_rtp::Packet {
                header: rtc_rtp::header::Header {
                    version: 2,
                    marker: true,
                    sequence_number: 1,
                    timestamp: 960,
                    ..Default::default()
                },
                payload: vec![0xf8, 0xff, 0xfe].into(),
            })
            .await?;
        let track = tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(event) = remote_events.recv().await {
                if let Event::Track(_, track) = event {
                    return Ok::<_, anyhow::Error>(track);
                }
            }
            anyhow::bail!("reused sender did not deliver audio")
        })
        .await??;
        tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(event) = track.poll().await {
                if let TrackEvent::Rtp(packet, ..) = event {
                    ensure!(packet.payload.as_ref() == [0xf8, 0xff, 0xfe]);
                    return Ok::<_, anyhow::Error>(());
                }
            }
            anyhow::bail!("audio track retired")
        })
        .await??;
        exchange(&forward, &reverse, "after-collision").await?;
        exchange(&reverse, &forward, "reverse-after-collision").await?;
        Ok::<_, anyhow::Error>(())
    }
    .await;
    driver
        .retire_pair(
            pair,
            crate::diagnostics::RetirementReason::ProjectionRemoved,
        )
        .await;
    driver.bytes.close().await;
    driver.transport.close().await;
    remote.close().await?;
    other.close().await;
    result
}

#[tokio::test]
async fn a_reused_sender_preserves_the_remote_sending_half_of_its_media() -> Result<()> {
    let runtime = Runtime::new(None);
    let other = Runtime::new(None);
    let (pc, mut events) = endpoint(&runtime, Uuid::new_v4()).await?;
    // The remote must accept the track whose ingress counters we read below.
    let (remote, _remote_events) = endpoint(&other, Uuid::new_v4()).await?;
    let result = async {
        let id = Uuid::new_v4();
        let (_, forward_writable, stream) = pc
            .add_output(
                id,
                crate::peer::codec(),
                MediaKind::Audio,
                "duplex".into(),
                vec![String::new()],
            )
            .await?;
        let Description { kind, sdp: offer } = pc.offer().await?.context("missing local offer")?;
        let offer = offer.unwrap();
        let Description { kind, sdp: answer } = remote
            .accept(kind, offer)
            .await?
            .context("missing local answer")?;
        let answer = answer.unwrap();
        pc.accept(kind, answer).await?;
        let mid = pc.call(move |e| Ok(e.outputs[&id].mid.unwrap())).await?;
        // Browser addTrack may attach its microphone to our audio transceiver.
        let reverse = Uuid::new_v4();
        let (_, writable, _) = remote
            .add_output(
                reverse,
                crate::peer::codec(),
                MediaKind::Audio,
                "microphone".into(),
                vec![String::new()],
            )
            .await?;
        remote
            .call(move |e| {
                e.outputs.get_mut(&reverse).unwrap().mid = Some(mid);
                Ok(())
            })
            .await?;
        let Description { kind, sdp: offer } = remote.offer().await?.context("missing local offer")?;
        let offer = offer.unwrap();
        let Description { kind, sdp: answer } = pc
            .accept(kind, offer)
            .await?
            .context("missing local answer")?;
        let answer = answer.unwrap();
        remote.accept(kind, answer).await?;
        ensure!(
            pc.offer().await?.is_none(),
            "active output removed the receiving direction"
        );
        let next = Uuid::new_v4();
        let mut incoming: Option<Track> = None;
        let mut sending = (id, forward_writable);
        let mut measurements = Vec::new();
        for phase in 0..3 {
            if phase == 1 {
                pc.retire_output(id).await?;
            } else if phase == 2 {
                let (_, writable, next_stream) = pc
                    .add_output(
                        next,
                        crate::peer::codec(),
                        MediaKind::Audio,
                        "new-flow".into(),
                        vec![String::new()],
                    )
                    .await?;
                ensure!(next_stream == stream);
                sending = (next, writable);
            }
            if phase > 0 {
                let Description { kind, sdp: offer } = pc.offer().await?.context("missing local offer")?;
                let offer = offer.unwrap();
                let Description { kind, sdp: answer } = remote
                    .accept(kind, offer)
                    .await?
                    .context("missing local answer")?;
                let answer = answer.unwrap();
                pc.accept(kind, answer).await?;
            }
            pc.call(move |e| {
                let expected = if phase == 1 {
                    Direction::RecvOnly
                } else {
                    Direction::SendRecv
                };
                ensure!(e.rtc.media(mid).unwrap().direction() == expected);
                if phase == 1 {
                    ensure!(e.outputs[&id].reusable);
                }
                if phase == 2 {
                    ensure!(e.outputs[&next].mid == Some(mid));
                }
                Ok(())
            })
            .await?;
            let timestamp = (phase + 1) * 960;
            let packet = rtp::Packet {
                header: rtp::header::Header {
                    version: 2,
                    marker: true,
                    sequence_number: phase as u16,
                    timestamp,
                    ..Default::default()
                },
                payload: vec![0xf8, 0xff, 0xfe].into(),
            };
            tokio::time::timeout(Duration::from_secs(5), async {
                send(&remote, reverse, vec![packet], Instant::now(), &writable).await?;
                if incoming.is_none() {
                    while let Some(event) = events.recv().await {
                        if let Event::Track(_, track) = event {
                            incoming = Some(track);
                            break;
                        }
                    }
                }
                let track = incoming.as_ref().context("missing reverse track")?;
                while let Some(event) = track.poll().await {
                    if let TrackEvent::Rtp(packet, ..) = event {
                        ensure!(packet.header.timestamp == timestamp);
                        ensure!(
                            packet.header.ssrc == track.first_ssrc,
                            "reverse sender changed"
                        );
                        return Ok::<_, anyhow::Error>(());
                    }
                }
                anyhow::bail!("reverse audio ended when only our sender retired")
            })
            .await??;
            if phase != 1 {
                let packets = if phase == 0 { 1 } else { 2 };
                for sequence in 0..packets {
                    send(
                        &pc,
                        sending.0,
                        vec![rtp::Packet {
                            header: rtp::header::Header {
                                version: 2,
                                marker: true,
                                sequence_number: sequence as u16,
                                timestamp: (sequence + 1) as u32 * 960,
                                ..Default::default()
                            },
                            payload: vec![0xf8, 0xff, 0xfe].into(),
                        }],
                        Instant::now(),
                        &sending.1,
                    )
                    .await?;
                }
                let counters =
                    tokio::time::timeout(Duration::from_secs(5), async {
                        loop {
                            let counters =
                                pc.connection_metrics().await?.streams.into_iter().find(
                                    |sample| {
                                        sample.outgoing && sample.counters.packets == packets
                                    },
                                );
                            let received =
                                remote.connection_metrics().await?.streams.into_iter().find(
                                    |sample| {
                                        !sample.outgoing
                                            && sample.counters.packets == u64::from(phase) + 1
                                    },
                                );
                            if let (Some(sent), Some(received)) = (counters, received) {
                                ensure!(received.counters.output_id.is_none());
                                break Ok::<_, anyhow::Error>(sent.counters);
                            }
                            tokio::time::sleep(Duration::from_millis(20)).await;
                        }
                    })
                    .await??;
                measurements.push((sending.0, counters));
            }
        }
        ensure!(measurements[0].1.mid == measurements[1].1.mid);
        ensure!(
            measurements[1].1.bytes == measurements[0].1.bytes * 2,
            "reused MID did not start a new SDK egress counter"
        );
        for (output, counters) in measurements {
            ensure!(
                counters.output_id == Some(output),
                "Native metric lost the current Output counter owner"
            );
        }
        Ok::<_, anyhow::Error>(())
    }
    .await;
    pc.close().await?;
    remote.close().await?;
    runtime.close().await;
    other.close().await;
    result
}

#[tokio::test]
async fn rejected_strict_output_does_not_restart_the_pair_or_retire_its_audio() -> Result<()> {
    use crate::peer::NativeEvent;
    use piik_core::wire::{Command as WireCommand, FlowState, StrictCodec};

    let mut f = Fixture::new(vp8()).await?;
    let result = async {
        let sink = f.sink;
        let flow = f.plans.last().unwrap().outgoing[0];
        let key = (flow.id, MediaKind::Video);
        let audio = (flow.id, MediaKind::Audio);
        f.until(|f| f.driver.pairs[&sink].outputs.get(&key).is_some_and(|o| !o.codecs().is_empty())
            && f.driver.pairs[&sink].outputs.contains_key(&audio)).await?;
        let pair = &f.driver.pairs[&sink];
        let audio_id = pair.outputs[&audio].id;
        let generation = pair.pc.instance;
        let output = pair.outputs[&key].id;
        let source = pair.outputs[&key].source;
        f.driver.publications.get_mut(&flow.publication_id).unwrap()
            .video_settings.as_mut().unwrap().strict_codec = Some(StrictCodec::Vp8);
        while f.commands.try_recv().is_ok() {}
        f.driver.retire_output(sink, key, source, Uuid::new_v4(), true).await;
        f.driver.retire_output(sink, key, Uuid::new_v4(), output, true).await;
        ensure!(f.commands.try_recv().is_err());
        f.driver.retire_output(sink, key, source, output, true).await;
        ensure!(matches!(f.commands.try_recv(), Ok(NativeEvent::Command(WireCommand::FlowState {
            flow_id, pair_id, state: FlowState::CodecUnsupportedVp8,
        })) if flow_id == flow.id && pair_id == sink));
        // A queued failure of the rejected writer cannot downgrade its reason to a route failure.
        f.driver.event(Event::OutputFailed { pair: sink, key, source, output }).await?;
        ensure!(f.commands.try_recv().is_err());
        let pair = &f.driver.pairs[&sink];
        ensure!(pair.pc.instance == generation && pair.outputs[&audio].id == audio_id);
        ensure!(!pair.outputs.contains_key(&key) && pair.rejected_source(&key) == Some(&source));
        Ok(())
    }.await;
    f.close().await;
    result
}

#[tokio::test]
async fn ordinary_output_failure_resumes_only_for_the_same_source_and_publication() -> Result<()> {
    use crate::peer::{InitialMedia, NativeEvent, SourceReady};
    use piik_core::wire::{Command as WireCommand, FlowState};

    let mut f = Fixture::new(vp8()).await?;
    let result = async {
        let sink = f.sink;
        let flow = f.plans.last().unwrap().outgoing[0];
        let sibling = f.plans.last().unwrap().outgoing[1];
        let key = (flow.id, MediaKind::Video);
        let audio = (flow.id, MediaKind::Audio);
        let other = (sibling.id, MediaKind::Video);
        f.until(|f| [key, audio, other].iter().all(|k| {
            f.driver.pairs[&sink].outputs.get(k).is_some_and(|out| !out.codecs().is_empty())
        })).await?;
        let healthy = f.driver.pairs[&sink].outputs[&other].id;
        let failures = |f: &mut Fixture| {
            std::iter::from_fn(|| f.commands.try_recv().ok()).filter_map(|event| match event {
                NativeEvent::Command(WireCommand::FlowState {
                    pair_id, flow_id, state: FlowState::Failed,
                }) if pair_id == sink => Some(flow_id),
                _ => None,
            }).collect::<Vec<_>>()
        };

        // Losing the companion alone must never turn into failure of a healthy picture.
        let companion = &f.driver.pairs[&sink].outputs[&audio];
        let (source, output) = (companion.source, companion.id);
        while f.commands.try_recv().is_ok() {}
        f.driver.output_failed(sink, audio, source, output).await;
        f.driver.resumed().await;
        f.driver.update(f.plans.clone(), vec![f.publication.clone()], vec![], vec![]).await;
        f.driver.resync().await;
        ensure!(failures(&mut f).is_empty());

        for replace in [true, false] {
            let output = &f.driver.pairs[&sink].outputs[&key];
            let (source, id) = (output.source, output.id);
            f.driver.output_failed(sink, key, source, id).await;
            let event = f.commands.try_recv()?;
            ensure!(matches!(&event, NativeEvent::Command(WireCommand::FlowState {
                pair_id, flow_id, state: FlowState::Failed,
            }) if *pair_id == sink && *flow_id == flow.id));
            crate::session::consume_offline_report(sink, event).await?;
            if replace {
                f.driver.resumed().await;
                f.driver.update(f.plans.clone(), vec![f.publication.clone()], vec![], vec![]).await;
                f.driver.resync().await;
                ensure!(failures(&mut f) == [flow.id], "ordinary failure lost on resume");
                ensure!(f.driver.pairs[&sink].outputs[&other].id == healthy);
                let mut next = f.driver.sources[&source].clone();
                next.id = Uuid::new_v4();
                let next_id = next.id;
                f.driver.source_ready(SourceReady { source: next, media: InitialMedia::Rtp(vec![]) }).await;
                ensure!(f.driver.pairs[&sink].outputs[&key].source == next_id);
                f.driver.output_failed(sink, key, source, id).await;
            } else {
                // The pair survives, but the publication and all of its leases have ended.
                for plan in &mut f.plans {
                    plan.incoming.clear();
                    plan.outgoing.clear();
                }
            }
            f.driver.resumed().await;
            let publications = if replace { vec![f.publication.clone()] } else { vec![] };
            f.driver.update(f.plans.clone(), publications, vec![], vec![]).await;
            f.driver.resync().await;
            ensure!(failures(&mut f).is_empty(), "retired output failed a new lease");
            ensure!(!f.driver.pairs[&sink].rejected_outputs.contains_key(&key));
        }
        Ok(())
    }.await;
    f.close().await;
    result
}

#[tokio::test]
async fn strict_video_refusal_survives_only_its_own_resumed_lease() -> Result<()> {
    use crate::peer::NativeEvent;
    use piik_core::wire::{Command as WireCommand, FlowState, StrictCodec};

    let mut f = Fixture::new(vp8()).await?;
    let result = async {
        let sink = f.sink;
        let flow = f.plans.last().unwrap().outgoing[0];
        let key = (flow.id, MediaKind::Video);
        let audio = (flow.id, MediaKind::Audio);
        f.until(|f| {
            let pair = &f.driver.pairs[&sink];
            pair.outputs.get(&key).is_some_and(|o| !o.codecs().is_empty())
                && pair.outputs.contains_key(&audio)
        }).await?;
        let pair = &f.driver.pairs[&sink];
        let (source, output) = (pair.outputs[&key].source, pair.outputs[&key].id);
        let audio_id = pair.outputs[&audio].id;
        f.publication.video_settings.as_mut().unwrap().strict_codec = Some(StrictCodec::Vp8);
        f.driver.publications.insert(flow.publication_id, f.publication.clone());
        while f.commands.try_recv().is_ok() {}
        f.driver.retire_output(sink, key, source, output, true).await;
        let first = f.commands.try_recv()?;
        ensure!(matches!(&first, NativeEvent::Command(WireCommand::FlowState {
            pair_id, flow_id, state: FlowState::CodecUnsupportedVp8,
        }) if *pair_id == sink && *flow_id == flow.id));
        crate::session::consume_offline_report(sink, first).await?;

        // Welcome installs the current plan before asking the driver to resync.
        for same in [true, false] {
            if !same {
                f.plans.last_mut().unwrap().outgoing[0].id = Uuid::new_v4();
            }
            f.driver.resumed().await;
            f.driver.update(f.plans.clone(), vec![f.publication.clone()], vec![], vec![]).await;
            f.driver.resync().await;
            let reports: Vec<_> = std::iter::from_fn(|| f.commands.try_recv().ok())
                .filter_map(|event| match event {
                    NativeEvent::Command(WireCommand::FlowState { pair_id, flow_id, state })
                        if pair_id == sink && matches!(state, FlowState::CodecUnsupportedVp8 | FlowState::VideoUnavailable) =>
                            Some((flow_id, state)),
                    _ => None,
                }).collect();
            let pair = &f.driver.pairs[&sink];
            if same {
                ensure!(pair.outputs[&audio].id == audio_id && !pair.outputs.contains_key(&key));
                ensure!(reports == [(flow.id, FlowState::CodecUnsupportedVp8)], "lost refusal: {reports:?}");
            } else {
                ensure!(reports.is_empty(), "replayed a retired refusal: {reports:?}");
                ensure!(pair.outputs.contains_key(&(pair.plan.outgoing[0].id, MediaKind::Video)));
            }
        }
        Ok(())
    }.await;
    f.close().await;
    result
}

#[tokio::test]
async fn rejected_fixed_codec_reuses_inactive_media_after_the_answer() -> Result<()> {
    let runtime = Runtime::ipv4_loopback();
    use crate::media::{Output, Source, SourceFeed, SourceOrigin};
    let pair = Uuid::new_v4();
    let (pc, _) = endpoint(&runtime, pair).await?;
    let source = Source {
        id: Uuid::new_v4(),
        publication_id: Uuid::new_v4(),
        origin: SourceOrigin::Local,
        kind: MediaKind::Video,
        feed: SourceFeed::Video({
            let now = Instant::now();
            let time = crate::media::clock::SourceTime::local(now, rtc_shared::time::SystemInstant::now(now));
            let video = crate::media::video::Video::new(time, Arc::new(Notify::new()));
            video.set_codec(h264())?;
            video
        }),
        layers: None,
    };
    let (events, _events) = mpsc::channel(8);
    let mut remote = Rtc::builder()
        .clear_codecs()
        .enable_vp8(true)
        .set_rtp_mode(true)
        .build(Instant::now());
    remote.add_local_candidate(Candidate::host(
        "127.0.0.1:9".parse::<SocketAddr>()?,
        "udp",
    )?);
    let result = async {
        let mut carrier = None;
        let mut initial_size = 0;
        for attempt in 0..12 {
            let output = Output::new(
                &pc,
                &source,
                Uuid::new_v4().to_string(),
                pair,
                (Uuid::new_v4(), MediaKind::Video),
                events.clone(),
                Default::default(),
                false,
                false,
                false,
            ).await?;
            let id = output.id;
            let stream = output.stream.clone();
            let offer = pc.offer()
                .await?
                .and_then(|offer| offer.sdp)
                .ok_or_else(|| anyhow!("missing local offer"))?;
            ensure!(
                offer
                    .lines()
                    .filter(|line| line.starts_with("m=video "))
                    .count()
                    == 1,
                "retry appended an SDP media section"
            );
            if attempt == 0 {
                initial_size = offer.len();
            }
            ensure!(offer.len() <= initial_size + 32, "retry grew SDP history");
            let answer = remote
                .sdp_api()
                .accept_offer(SdpOffer::from_sdp_string(&offer)?)?;
            ensure!(
                answer
                    .to_sdp_string()
                    .lines()
                    .any(|line| line.starts_with("m=video 9 ")),
                "negative control must accept VP8 on the same media section"
            );
            pc.accept("answer".into(), answer.to_sdp_string()).await?;
            ensure!(
                !output.confirm(pc.confirm(id).await?.context("missing negotiated MID")?, None),
                "fixed H264 was not rejected"
            );
            let mid = pc
                .call(move |engine| {
                    ensure!(
                        engine.outputs.len() == 1,
                        "retired lease records accumulated"
                    );
                    Ok(engine.outputs[&id].mid.unwrap())
                })
                .await?;
            if let Some((previous_mid, previous_stream)) = &carrier {
                ensure!(
                    *previous_mid == mid && *previous_stream == stream,
                    "retry changed its negotiated MID/MSID"
                );
            } else {
                carrier = Some((mid, stream));
            }
            output.close(&pc).await;
            let offer = pc.offer()
                .await?
                .and_then(|offer| offer.sdp)
                .ok_or_else(|| anyhow!("missing local offer"))?;
            let answer = remote
                .sdp_api()
                .accept_offer(SdpOffer::from_sdp_string(&offer)?)?;
            pc.accept("answer".into(), answer.to_sdp_string()).await?;
        }
        // A direction mutation is not acknowledgement. Keep a replacement off
        // a carrier whose active lease has not completed its inactive exchange.
        let id = Uuid::new_v4();
        let (_, _, first_stream) = pc
            .add_output(
                id,
                vp8(),
                MediaKind::Video,
                Uuid::new_v4().to_string(),
                vec![String::new()],
            )
            .await?;
        let offer = pc.offer()
            .await?
            .and_then(|offer| offer.sdp)
            .ok_or_else(|| anyhow!("missing local offer"))?;
        let answer = remote
            .sdp_api()
            .accept_offer(SdpOffer::from_sdp_string(&offer)?)?;
        pc.accept("answer".into(), answer.to_sdp_string()).await?;
        ensure!(
            pc.confirm(id).await?.flatten().is_some(),
            "compatible output did not recover"
        );
        pc.retire_output(id).await?;
        ensure!(pc.offer().await?.is_some());
        let next = Uuid::new_v4();
        let (_, _, next_stream) = pc
            .add_output(
                next,
                vp8(),
                MediaKind::Video,
                Uuid::new_v4().to_string(),
                vec![String::new()],
            )
            .await?;
        ensure!(
            next_stream != first_stream,
            "rebound an unacknowledged carrier"
        );
        pc.call(move |engine| {
            ensure!(engine.outputs[&next].mid.is_none());
            Ok(())
        })
        .await?;
        Ok::<_, anyhow::Error>(())
    }
    .await;
    pc.close().await?;
    runtime.close().await;
    result
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn repeated_media_leases_keep_sibling_av_and_use_fresh_rtp() -> Result<()> {
    let mut fixture = Fixture::new(vp8()).await?;
    let result = async {
        let sink = fixture.sink;
        let pc = fixture.driver.pairs[&sink].pc.clone();
        let sibling = fixture.plans.last().unwrap().outgoing[0].id;
        let mut binding = fixture.plans.last().unwrap().outgoing[1];
        // Both leases are required media. Optional-trial admission is covered
        // by the allocator's own tests.
        binding.selected = true;
        fixture.plans.last_mut().unwrap().outgoing[1] = binding;
        fixture
            .driver
            .update(
                fixture.plans.clone(),
                vec![fixture.publication.clone()],
                vec![],
                vec![],
            )
            .await;
        fixture
            .until(|f| {
                [sibling, binding.id].iter().all(|flow| {
                    [MediaKind::Audio, MediaKind::Video].iter().all(|kind| {
                        f.driver.pairs[&sink]
                            .outputs
                            .get(&(*flow, *kind))
                            .is_some_and(|out| f.observed(&out.stream, *kind).is_some())
                    })
                })
            })
            .await
            .context("initial sibling and replaceable flows emit audio and video")?;
        let sibling_audio = fixture.output(sibling, MediaKind::Audio);
        let sibling_video = fixture.output(sibling, MediaKind::Video);
        let stream = fixture.output(binding.id, MediaKind::Video).1;
        let original_sibling = fixture
            .observed(&sibling_video.1, MediaKind::Video)
            .unwrap();
        let mut previous_audio = fixture.observed(&stream, MediaKind::Audio).unwrap();
        let mut previous_video = fixture.observed(&stream, MediaKind::Video).unwrap();
        let mut sections = fixture.local_sdp(sink).context("missing initial SDP")?
            .lines()
            .filter(|line| line.starts_with("m="))
            .count();
        for cycle in 1..=8 {
            fixture
                .plans
                .last_mut()
                .unwrap()
                .outgoing
                .retain(|flow| flow.id != binding.id);
            fixture
                .driver
                .update(
                    fixture.plans.clone(),
                    vec![fixture.publication.clone()],
                    vec![],
                    vec![],
                )
                .await;
            tokio::time::timeout(Duration::from_secs(5), async {
                while !pc
                    .call(|engine| {
                        Ok(engine.outputs.values().filter(|out| out.reusable).count() == 2)
                    })
                    .await?
                {
                    fixture.step().await?;
                }
                Ok::<_, anyhow::Error>(())
            })
            .await
            .with_context(|| format!("cycle {cycle}: retired audio/video outputs become reusable"))??;
            binding.id = Uuid::new_v4();
            fixture.plans.last_mut().unwrap().outgoing.push(binding);
            fixture
                .driver
                .update(
                    fixture.plans.clone(),
                    vec![fixture.publication.clone()],
                    vec![],
                    vec![],
                )
                .await;
            ensure!(
                fixture.output(binding.id, MediaKind::Audio).1 == stream
                    && fixture.output(binding.id, MediaKind::Video).1 == stream,
                "new flow split its audio/video or stole the sibling stream"
            );
            if cycle == 1 {
                // Peer input can win the actor turn before the queued Negotiate.
                // The reused MIDs still describe the previous lease's withdrawal.
                ensure!(fixture.driver.pairs[&sink].pending_offer.is_none());
                let remote = &fixture.remote[&sink];
                remote.add_output(Uuid::new_v4(), crate::peer::codec(), MediaKind::Audio,
                    "remote-voice".into(), vec![String::new()]).await?;
                let offer = remote.offer().await?.context("remote voice offer")?;
                fixture.driver.signal(sink, crate::peer::Signal {
                    description: Some(offer), exchange_id: Some(Uuid::new_v4()), tracks: Some(vec![]),
                    picture: None, udp: None, candidate: None, resync: None,
                }).await?;
                sections += 1;
            }
            let observed = fixture
                .until(|f| {
                    f.observed(&stream, MediaKind::Audio)
                        .is_some_and(|packet| packet.1 != previous_audio.1)
                        && f.observed(&stream, MediaKind::Video)
                            .is_some_and(|packet| packet.1 != previous_video.1)
                })
                .await;
            if observed.is_err() {
                eprintln!("REUSE cycle={cycle} previous_audio={previous_audio:?} previous_video={previous_video:?}");
                for (id, packets) in &fixture.packets {
                    eprintln!("REUSE history={id} len={} last_ssrc={:?}", packets.len(), packets.last().map(|p| p.header.ssrc));
                }
                let snapshot = async {
                    for flow in [binding.id, sibling] {
                        for kind in [MediaKind::Audio, MediaKind::Video] {
                            let Some(output) = fixture.driver.pairs.get(&sink).and_then(|pair| pair.outputs.get(&(flow, kind))) else {
                                eprintln!("REUSE flow={flow} kind={kind:?} output=None");
                                continue;
                            };
                            let (id, stream) = (output.id, &output.stream);
                            let carrier = pc.call(move |e| {
                                let mid = e.outputs.get(&id).and_then(|out| out.mid);
                                let ssrc = mid.and_then(|m| e.rtc.direct_api().stream_tx_by_mid(m, None).map(|tx| *tx.ssrc()));
                                Ok((mid, ssrc))
                            }).await;
                            let mid = carrier.as_ref().ok().and_then(|(mid, _)| *mid);
                            let rx = fixture.remote[&sink].call(move |e| {
                                Ok(mid.map(|mid| (
                                    e.remote_media.get(&mid).cloned(),
                                    e.rtc.media(mid).map(|m| m.direction()),
                                    e.tracks.get(&mid).map(|t| (t.track.id.clone(), t.track.first_ssrc)),
                                )))
                            }).await;
                            eprintln!("REUSE flow={flow} kind={kind:?} output={id} stream={stream} carrier={carrier:?} rx={rx:?} observed={:?}", fixture.observed(&stream, kind));
                        }
                    }
                    for (side, endpoint) in [("sender", &pc), ("receiver", &fixture.remote[&sink])] {
                        let metrics = match endpoint.connection_metrics().await {
                            Ok(metrics) => metrics,
                            Err(error) => {
                                eprintln!("REUSE side={side} metrics unavailable: {error}");
                                continue;
                            }
                        };
                        for row in metrics.streams {
                            eprintln!("REUSE side={side} stream={} kind={:?} counters={:?}", row.stream, row.media, row.counters);
                        }
                    }
                };
                if tokio::time::timeout(Duration::from_secs(2), snapshot).await.is_err() {
                    eprintln!("REUSE endpoint snapshot timed out");
                }
            }
            observed
                .with_context(|| format!("cycle {cycle}: reused stream emits fresh audio/video SSRCs"))?;
            previous_audio = fixture.observed(&stream, MediaKind::Audio).unwrap();
            previous_video = fixture.observed(&stream, MediaKind::Video).unwrap();
            ensure!(
                fixture.output(sibling, MediaKind::Audio) == sibling_audio
                    && fixture.output(sibling, MediaKind::Video) == sibling_video
            );
            ensure!(fixture.driver.pairs[&sink].connected() && fixture.driver.pairs[&sink].data.control_open());
            let sdp = fixture.local_sdp(sink).context("missing reuse SDP")?;
            ensure!(sdp.lines().filter(|line| line.starts_with("m=")).count() == sections);
            pc.call(|engine| {
                ensure!(engine.outputs.len() == 4, "retired AV leases accumulated");
                Ok(())
            })
            .await?;
        }
        let current_sibling = fixture
            .observed(&sibling_video.1, MediaKind::Video)
            .unwrap();
        ensure!(
            current_sibling.1 == original_sibling.1 && current_sibling.2 != original_sibling.2,
            "healthy sibling stopped or changed RTP identity"
        );
        Ok::<_, anyhow::Error>(())
    }
    .await;
    fixture.close().await;
    result
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SameStreamCase {
    Live,
    Ended,
    Refused,
    NewMid,
    Stopped,
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn same_stream_video_online_and_resumed_reports_ignore_replaced_track() -> Result<()> {
    check_same_stream_video(SameStreamCase::Live).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn same_stream_video_replacement_retires_an_earlier_failure() -> Result<()> {
    check_same_stream_video(SameStreamCase::Ended).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn same_stream_video_replacement_retires_an_earlier_format_refusal() -> Result<()> {
    check_same_stream_video(SameStreamCase::Refused).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn same_stream_video_changes_mid_while_audio_keeps_playing() -> Result<()> {
    check_same_stream_video(SameStreamCase::NewMid).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn same_stream_video_stopped_without_replacement_still_fails() -> Result<()> {
    check_same_stream_video(SameStreamCase::Stopped).await
}

async fn check_same_stream_video(case: SameStreamCase) -> Result<()> {
    use crate::peer::{Signal, WireTrack};
    use piik_core::wire::{Command as WireCommand, FlowState, StrictCodec};

    let mut f = Fixture::new(vp8()).await?;
    let result = async {
        let pair = f.parents[0].pair;
        let stream = f.parents[0].stream.clone();
        let flow = f.plans[0].incoming[0].id;
        let downstream = f.plans.last().unwrap().outgoing[0].id;
        let video = (flow, MediaKind::Video);
        let audio = (flow, MediaKind::Audio);
        let states = |f: &Fixture, since: usize| {
            f.reported[since..].iter().filter_map(|command| match command {
                WireCommand::FlowState { pair_id, flow_id, state }
                    if *pair_id == pair && *flow_id == flow => Some(*state),
                _ => None,
            }).collect::<Vec<_>>()
        };
        f.until(|f| {
            let input = &f.driver.pairs[&pair];
            input.latest.contains_key(&video) && input.latest.contains_key(&audio)
                && f.driver.sources.values().any(|s| s.kind == MediaKind::Video
                    && f.driver.incoming_source_flow(s) == Some((pair, flow)))
                && [MediaKind::Audio, MediaKind::Video].into_iter().all(|kind| {
                    f.driver.pairs[&f.sink].outputs.get(&(downstream, kind))
                        .is_some_and(|out| f.observed(&out.stream, kind).is_some())
                })
        }).await?;
        let original = &f.driver.pairs[&pair];
        let pc = original.pc.clone();
        let reader = original.latest[&video];
        let audio_reader = original.latest[&audio];
        let track = original.tasks[&reader].track.clone();
        let mid = original.tasks[&reader].mid;
        let remote = f.remote[&pair].clone();
        let audio_output = f.output(downstream, MediaKind::Audio);
        let old_video = f.output(downstream, MediaKind::Video);
        f.parents[0].video_enabled = false;
        let drained = f.frame + 10;
        f.until(|f| f.frame >= drained && f.commands.is_empty()).await?;

        let last = f.observed(&old_video.1, MediaKind::Video).context("missing old picture")?;
        let late = pc.call(move |engine| Ok(engine.tracks[&mid].track.clone())).await?;
        if matches!(case, SameStreamCase::Ended | SameStreamCase::Refused) {
            // End the actual reader without altering the negotiated SDP. Its
            // track identity remains in the engine until the next offer.
            let prior = f.reported.len();
            let mut old = pc.call(move |engine| {
                let input = engine.tracks.get(&mid).context("live video track")?;
                input.tx.try_send(TrackEvent::End).map_err(|_| anyhow!("reader queue unavailable"))?;
                Ok(input.track.clone())
            }).await?;
            f.until(|f| !f.driver.pairs[&pair].tasks.contains_key(&reader) && f.commands.is_empty()).await?;
            ensure!(states(&f, prior) == [FlowState::Failed], "old reader failure missing");
            let expected = if case == SameStreamCase::Refused {
                f.publication.video_settings.as_mut().unwrap().strict_codec = Some(StrictCodec::Vp8);
                f.driver.publications.insert(f.publication.id, f.publication.clone());
                old.first_codec.rtp_codec = RtpCodec {
                    mime_type: "video/VP8".into(), clock_rate: 1, ..Default::default()
                };
                let offset = f.reported.len();
                f.driver.event(Event::Track(pair, old)).await?;
                f.until(|f| f.commands.is_empty()).await?;
                ensure!(states(&f, offset) == [FlowState::CodecUnsupportedVp8],
                    "invalid VP8 announcement never reached the refusal path");
                FlowState::CodecUnsupportedVp8
            } else {
                FlowState::Failed
            };
            // A fix that discards all receiver failures must fail here.
            let offset = f.reported.len();
            f.driver.resumed().await;
            f.driver.update(f.plans.clone(), vec![f.publication.clone()], vec![], vec![]).await;
            f.driver.resync().await;
            f.until(|f| f.commands.is_empty()).await?;
            ensure!(states(&f, offset) == [expected], "the old outcome must be replayable before replacement");
        }

        let next_id = Uuid::new_v4().to_string();
        match case {
            SameStreamCase::Stopped => remote.retire_output(f.parents[0].video).await?,
            SameStreamCase::NewMid => {
                // Allocate the successor first so the new video cannot reuse the old MID.
                let next = Uuid::new_v4();
                let (feedback, writable, next_stream) = remote.add_output(
                    next, vp8(), MediaKind::Video, stream.clone(), vec![String::new()],
                ).await?;
                ensure!(next_stream == stream);
                remote.retire_output(f.parents[0].video).await?;
                f.parents[0].video = next;
                f.parents[0].feedback = Arc::new(tokio::sync::Mutex::new(feedback));
                f.writable.insert(next, writable);
            }
            _ => {
                remote.add_output(Uuid::new_v4(), vp8(), MediaKind::Video,
                    Uuid::new_v4().to_string(), vec![String::new()]).await?;
            }
        }
        let mut offer = remote.offer().await?.context("new offer")?;
        if !matches!(case, SameStreamCase::Stopped | SameStreamCase::NewMid) {
            let sdp = offer.sdp.take().context("offer SDP")?;
            let old = format!("{stream} {track}");
            ensure!(sdp.contains(&format!("a=msid:{old}")), "missing original video MSID");
            offer.sdp = Some(sdp.replace(&old, &format!("{stream} {next_id}")));
        }
        let start = f.reported.len();
        f.driver.signal(pair, Signal {
            picture: None, description: Some(offer),
            tracks: Some(vec![WireTrack { flow_id: flow, stream_id: stream.clone(), family: None }]),
            exchange_id: Some(Uuid::new_v4()), candidate: None, udp: None, resync: None,
        }).await?;
        tokio::time::timeout(Duration::from_secs(3), async {
            while !remote.stable().await { f.step().await?; }
            Ok::<_, anyhow::Error>(())
        }).await??;
        if case == SameStreamCase::NewMid {
            ensure!(remote.confirm(f.parents[0].video).await?.flatten().is_some());
        }
        f.until(|f| !f.driver.pairs[&pair].tasks.contains_key(&reader) && f.commands.is_empty()).await?;
        if case != SameStreamCase::Stopped {
            // An earlier Track callback already queued before the SDP must not revive the old reader.
            f.driver.event(Event::Track(pair, late)).await?;
        }
        let current = &f.driver.pairs[&pair];
        ensure!(current.pc.instance == pc.instance && current.remote.get(&stream) == Some(&flow));
        ensure!(!current.latest.contains_key(&video), "successor already delivered a packet");
        ensure!(current.latest.get(&audio) == Some(&audio_reader), "audio reader replaced");
        let online = states(&f, start);

        let offset = f.reported.len();
        f.driver.resumed().await;
        f.driver.update(f.plans.clone(), vec![f.publication.clone()], vec![], vec![]).await;
        f.driver.resync().await;
        f.until(|f| f.commands.is_empty()).await?;
        let resumed = states(&f, offset);
        let before = f.observed(&audio_output.1, MediaKind::Audio).context("audio paused")?;
        f.until(|f| f.observed(&audio_output.1, MediaKind::Audio)
            .is_some_and(|after| after.1 == before.1 && after.2 != before.2)).await?;
        let current = &f.driver.pairs[&pair];
        ensure!(current.latest.get(&audio) == Some(&audio_reader) && current.tasks.contains_key(&audio_reader));
        ensure!(f.output(downstream, MediaKind::Audio) == audio_output);
        ensure!(!current.latest.contains_key(&video), "new RTP masked the recovery check");
        if case == SameStreamCase::Stopped {
            ensure!(online == [FlowState::Failed] && resumed == [FlowState::Failed],
                "real stop was suppressed: online={online:?}, resumed={resumed:?}");
        } else {
            let restart = f.reported.len();
            f.parents[0].video_enabled = true;
            f.until(|f| {
                let current = &f.driver.pairs[&pair];
                current.latest.get(&video).is_some_and(|r| *r != reader
                    && current.tasks.get(r).is_some_and(|t| t.stream == stream && match case {
                        SameStreamCase::NewMid => t.mid != mid,
                        _ => t.mid == mid && t.track == next_id,
                    }))
                    && f.driver.sources.values().any(|s| s.kind == MediaKind::Video
                        && f.driver.incoming_source_flow(s) == Some((pair, flow)))
                    && f.driver.pairs[&f.sink].outputs.get(&(downstream, MediaKind::Video))
                        .is_some_and(|out| out.id != old_video.0 && f.observed(&out.stream, MediaKind::Video)
                            .is_some_and(|now| now.2 != last.2))
                    && f.commands.is_empty()
            }).await?;
            ensure!(states(&f, restart) == [FlowState::Forwardable]);
            ensure!(f.output(downstream, MediaKind::Audio) == audio_output);
            ensure!(online.is_empty() && resumed.is_empty(),
                "retired track leaked a report in {case:?}: online={online:?}, resumed={resumed:?}");
        }
        Ok::<_, anyhow::Error>(())
    }.await;
    f.close().await;
    result
}
