//! Still-applicable source and room data channel lifetime assertions, through current real endpoints.
use super::*;
use support::{vp8, Fixture};

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn returning_voice_reuses_the_pair_and_mid_after_the_old_grant_is_gone() -> Result<()> {
    let mut f = Fixture::new(vp8()).await?;
    let result = tokio::time::timeout(Duration::from_secs(30), async {
        let pair = f.parents[0].pair;
        let stream = f.parents[0].stream.clone();
        let audio = f.parents[0].audio;
        let remote = f.remote[&pair].clone();
        f.parents[0].video_enabled = false;
        let mut voice = f.publication.clone();
        voice.kind = piik_core::wire::Kind::Voice;
        voice.id = Uuid::new_v4();
        voice.screen = None;
        voice.video_settings = None;
        let old = f.plans[0].incoming[0].id;
        f.plans[0].incoming[0].publication_id = voice.id;
        f.plans.last_mut().unwrap().outgoing.retain(|flow| flow.input_flow_id != Some(old));
        let source = |f: &Fixture, flow| f.driver.sources.values().find(|s| {
            s.kind == MediaKind::Audio && f.driver.incoming_source_flow(s) == Some((pair, flow))
        }).map(|s| s.id);
        f.driver.update(f.plans.clone(), vec![f.publication.clone(), voice.clone()], vec![], vec![]).await;
        f.until(|f| source(f, old).is_some()).await?;
        let pc = &f.driver.pairs[&pair];
        let instance = pc.pc.instance;
        let reader = pc.latest[&(old, MediaKind::Audio)];
        let mid = pc.tasks[&reader].mid;

        // The host withdraws the flow but the two endpoints retain the physical pair.
        f.tick.reset_after(Duration::from_secs(30));
        let mut gap = f.plans.clone();
        gap[0].incoming.clear();
        f.driver.update(gap, vec![f.publication.clone()], vec![], vec![]).await;
        ensure!(source(&f, old).is_none() && !f.driver.pairs[&pair].tasks.contains_key(&reader));
        let next = Uuid::new_v4();
        voice.id = Uuid::new_v4();
        f.plans[0].incoming[0].id = next;
        f.plans[0].incoming[0].publication_id = voice.id;
        f.driver.update(f.plans.clone(), vec![f.publication.clone(), voice.clone()], vec![], vec![]).await;
        ensure!(source(&f, next).is_none());

        // Force a new SDP exchange on str0m without replacing the original audio sender.
        let _extra = remote.add_output(Uuid::new_v4(), vp8(), MediaKind::Video,
            Uuid::new_v4().to_string(), vec![String::new()]).await?;
        f.driver.signal(pair, Signal {
            description: Some(remote.offer().await?.context("new offer")?),
            tracks: Some(vec![WireTrack { flow_id: next, stream_id: stream.clone(), family: None }]),
            exchange_id: Some(Uuid::new_v4()), picture: None, candidate: None, udp: None, resync: None,
        }).await?;
        f.tick.reset();
        f.until(|f| source(f, next).is_some()).await?;
        f.tick.reset_after(Duration::from_secs(30));
        let pc = &f.driver.pairs[&pair];
        let current = pc.latest[&(next, MediaKind::Audio)];
        ensure!(pc.pc.instance == instance && reader != current && pc.tasks[&current].mid == mid);
        ensure!(pc.tasks[&current].stream == stream && source(&f, old).is_none());
        let active = source(&f, next).context("new voice source")?;
        ensure!(f.driver.sources[&active].publication_id == voice.id);

        // A stale terminal event can be dequeued after the new reader is already forwarding.
        f.driver.event(Event::SourceEnded {
            pair, key: (old, MediaKind::Audio), reader, failure: None,
        }).await?;
        ensure!(source(&f, next) == Some(active));
        let (audit, mut arrived) = mpsc::channel(16);
        f.driver.relay.set(active, vec![audit]);
        for step in 1..=2 {
            let frame = f.frame + step;
            let timestamp = f.parents[0].base.wrapping_add(frame * 960);
            let packet = rtp::Packet {
                header: rtp::header::Header {
                    version: 2, marker: true, timestamp, sequence_number: frame as u16, ..Default::default()
                },
                payload: vec![0xf8, 0xff, 0xfe].into(),
            };
            support::send(&remote, audio, vec![packet],
                f.epoch + Duration::from_millis(u64::from(frame - 1) * 20), &f.writable[&audio]).await?;
            while arrived.recv().await.context("voice reader retired")?.header.timestamp != timestamp {}
        }
        Ok::<_, anyhow::Error>(())
    }).await;
    f.close().await;
    result?
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn reused_browser_stream_binds_fresh_audio_and_video_readers_to_the_new_flow() -> Result<()> {
    let mut f = Fixture::new(vp8()).await?;
    let result = async {
        let pair = f.parents[0].pair;
        let stream = f.parents[0].stream.clone();
        let initial = f.plans[0].incoming[0].id;
        let kinds = [MediaKind::Audio, MediaKind::Video];
        f.until(|f| {
            kinds
                .iter()
                .all(|kind| f.driver.pairs[&pair].latest.contains_key(&(initial, *kind)))
        })
        .await?;
        let readers = f.driver.pairs[&pair].latest.clone();
        for flow in [initial, Uuid::new_v4()] {
            f.plans[0].incoming[0].id = flow;
            f.plans.last_mut().unwrap().outgoing[0].input_flow_id = Some(flow);
            f.driver
                .update(f.plans.clone(), vec![f.publication.clone()], vec![], vec![])
                .await;
            let remote = f.remote[&pair].clone();
            // An unrelated m-line forces a fresh offer with the original A/V MIDs and MSID.
            remote
                .add_output(
                    Uuid::new_v4(),
                    vp8(),
                    MediaKind::Video,
                    Uuid::new_v4().to_string(),
                    vec![String::new()],
                )
                .await?;
            let Description { kind, sdp } = remote.offer().await?.context("missing local offer")?;
            let sdp = sdp.unwrap();
            f.driver
                .signal(
                    pair,
                    Signal {
                        picture: None,
                        description: Some(Description {
                            kind,
                            sdp: Some(sdp),
                        }),
                        tracks: Some(vec![WireTrack {
                            flow_id: flow,
                            stream_id: stream.clone(),
                            family: None,
                        }]),
                        exchange_id: Some(Uuid::new_v4()),
                        candidate: None,
                        udp: None,
                        resync: None,
                    },
                )
                .await?;
            f.until(|f| {
                kinds
                    .iter()
                    .all(|kind| f.driver.pairs[&pair].latest.contains_key(&(flow, *kind)))
                    && f.driver
                        .sources
                        .values()
                        .any(|source| f.driver.incoming_source_flow(source) == Some((pair, flow)))
            })
            .await?;
            for kind in kinds {
                ensure!(
                    (f.driver.pairs[&pair].latest[&(flow, kind)] == readers[&(initial, kind)])
                        == (flow == initial)
                );
            }
            tokio::time::timeout(Duration::from_secs(3), async {
                while !remote.stable().await {
                    f.step().await?;
                }
                Ok::<_, anyhow::Error>(())
            })
            .await??;
        }
        Ok(())
    }
    .await;
    f.close().await;
    result
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn declared_source_withdrawal_remaps_the_same_flow_without_failing_its_pair() -> Result<()> {
    let mut f = Fixture::new(vp8()).await?;
    let result = async {
        let pair = f.parents[0].pair;
        let input = f.plans[0].incoming[0].id;
        let flow = f.plans.last().unwrap().outgoing[0].id;
        let sibling = f.plans.last().unwrap().outgoing[1].id;
        // The sibling is retained media, not an optional trial admitted
        // against the remapped flow's bandwidth.
        f.plans.last_mut().unwrap().outgoing[1].selected = true;
        f.plans[0].rooms.clear();
        f.driver
            .update(f.plans.clone(), vec![f.publication.clone()], vec![], vec![])
            .await;
        f.until(|f| {
            [flow, sibling].iter().all(|id| {
                f.driver.pairs[&f.sink]
                    .outputs
                    .get(&(*id, MediaKind::Video))
                    .is_some_and(|output| f.observed(&output.stream, MediaKind::Video).is_some())
            })
        })
        .await?;
        let connection = f.driver.pairs[&pair]
            .pc
            .connection_metrics()
            .await?
            .connection_id;
        let sibling_output = f.output(sibling, MediaKind::Video);
        let old_source = f.driver.pairs[&f.sink].outputs[&(flow, MediaKind::Video)].source;
        let parent = f.parents.remove(0);
        let remote = f.remote[&pair].clone();
        remote.retire_output(parent.audio).await?;
        remote.retire_output(parent.video).await?;
        let Description { kind, sdp } = remote.offer().await?.context("missing local offer")?;
        let sdp = sdp.unwrap();
        f.driver
            .signal(
                pair,
                Signal {
                    picture: None,
                    udp: None,
                    description: Some(Description {
                        kind,
                        sdp: Some(sdp),
                    }),
                    exchange_id: Some(Uuid::new_v4()),
                    tracks: Some(vec![]),
                    candidate: None,
                    resync: None,
                },
            )
            .await?;
        f.until(|f| !f.driver.sources.contains_key(&old_source))
            .await?;
        let drained = f.frame + 2;
        f.until(|f| f.frame >= drained).await?;
        ensure!(f.driver.pairs[&pair].remote.is_empty());
        ensure!(!f.reported.iter().any(|command| matches!(command,
            Command::FlowState { flow_id, state: FlowState::Failed, .. } if *flow_id == input)));
        ensure!(f.driver.pairs[&pair].plan.incoming[0].id == input);
        ensure!(
            f.driver.pairs[&pair]
                .pc
                .connection_metrics()
                .await?
                .connection_id
                == connection
        );

        f.start_parent(pair, 1_500_000).await?;
        f.until(|f| {
            f.driver.pairs[&f.sink]
                .outputs
                .get(&(flow, MediaKind::Video))
                .is_some_and(|output| {
                    output.source != old_source
                        && f.observed(&output.stream, MediaKind::Video).is_some()
                })
        })
        .await?;
        ensure!(f.driver.pairs[&pair].connected());
        ensure!(
            f.driver.pairs[&pair]
                .pc
                .connection_metrics()
                .await?
                .connection_id
                == connection
        );
        ensure!(f.output(sibling, MediaKind::Video) == sibling_output);
        ensure!(!f.reported.iter().any(|command| matches!(command,
            Command::FlowState { flow_id, state: FlowState::Failed, .. } if *flow_id == input)));

        // A video ending while its stream remains declared is still a failure.
        let parent = f
            .parents
            .iter_mut()
            .find(|parent| parent.pair == pair)
            .unwrap();
        parent.video_enabled = false;
        let stream = parent.stream.clone();
        remote.retire_output(parent.video).await?;
        let Description { kind, sdp } = remote.offer().await?.context("missing local offer")?;
        let sdp = sdp.unwrap();
        f.driver
            .signal(
                pair,
                Signal {
                    picture: None,
                    udp: None,
                    description: Some(Description {
                        kind,
                        sdp: Some(sdp),
                    }),
                    exchange_id: Some(Uuid::new_v4()),
                    tracks: Some(vec![WireTrack {
                        flow_id: input,
                        stream_id: stream,
                        family: None,
                    }]),
                    candidate: None,
                    resync: None,
                },
            )
            .await?;
        f.until(|f| {
            f.reported.iter().any(|command| {
                matches!(command,
            Command::FlowState { flow_id, state: FlowState::Failed, .. } if *flow_id == input)
            })
        })
        .await?;
        ensure!(f.output(sibling, MediaKind::Video) == sibling_output);
        Ok(())
    }
    .await;
    f.close().await;
    result
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn selected_screen_metrics_keep_room_voice_and_exclude_other_room() -> Result<()> {
    let mut f = Fixture::new(vp8()).await?;
    let mut voice = f.publication.clone();
    voice.id = Uuid::new_v4();
    voice.kind = piik_core::wire::Kind::Voice;
    let voice_input = f.plans[1].incoming[0].id;
    let voice_output = f.plans.iter().find(|p| p.id == f.sink).unwrap().outgoing[1].id;
    for plan in &mut f.plans {
        for flow in plan.incoming.iter_mut().chain(&mut plan.outgoing) {
            if flow.id == voice_input || flow.id == voice_output {
                flow.publication_id = voice.id;
            }
        }
    }
    f.driver
        .update(
            f.plans.clone(),
            vec![f.publication.clone(), voice.clone()],
            vec![],
            vec![],
        )
        .await;
    f.until(|f| f.frame >= 70).await?;
    let measured = f
        .driver
        .connection_metrics("room", Some(f.publication.id))
        .await?;
    let streams: Vec<_> = measured.iter().flat_map(|pair| &pair.streams).collect();
    ensure!(streams
        .iter()
        .any(|stream| stream.publication_id == f.publication.id && stream.media == "video"));
    ensure!(streams
        .iter()
        .any(|stream| stream.publication_id == voice.id && stream.media == "audio"));
    ensure!(f
        .driver
        .connection_metrics("other", Some(f.publication.id))
        .await?
        .is_empty());
    voice.room_id = "other".into();
    f.driver
        .update(
            f.plans.clone(),
            vec![f.publication.clone(), voice.clone()],
            vec![],
            vec![],
        )
        .await;
    let measured = f
        .driver
        .connection_metrics("room", Some(f.publication.id))
        .await?;
    ensure!(measured
        .iter()
        .flat_map(|pair| &pair.streams)
        .all(|stream| stream.publication_id != voice.id));
    let local = f.driver.collect_connection_metrics(None, None).await?;
    ensure!(local.iter().flat_map(|pair| &pair.streams).any(|stream| stream.publication_id == voice.id));
    f.close().await;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn screen_pause_stops_both_outputs_and_resumes_the_same_source_clock() -> Result<()> {
    crate::diagnostics::install()?;
    let mut f = Fixture::new(vp8()).await?;
    let sink = f.sink;
    let flow = f.plans.iter().find(|p| p.id == sink).unwrap().outgoing[0].id;
    f.until(|f| {
        [MediaKind::Audio, MediaKind::Video].iter().all(|kind| {
            f.driver.pairs[&sink]
                .outputs
                .get(&(flow, *kind))
                .is_some_and(|output| f.observed(&output.stream, *kind).is_some())
        })
    })
    .await?;
    let video = f.output(flow, MediaKind::Video);
    let audio = f.output(flow, MediaKind::Audio);
    let video_source = f.driver.pairs[&sink].outputs[&(flow, MediaKind::Video)].source;
    let source = f.driver.sources[&video_source].video().unwrap().clone();
    let before = f.observed(&video.1, MediaKind::Video).unwrap();
    let evidence = |from, to| {
        let window = piik_core::forwarding::Window { from, to, limited: true };
        std::collections::BTreeMap::from([((sink, flow), Some(window))])
    };
    assert!(f.driver.limited_copies.observe(&evidence(0, 5_999)).is_empty());
    assert_eq!(f.driver.limited_copies.observe(&evidence(5_999, 6_000)).len(), 1);
    f.publication.paused = true;
    f.driver
        .update(f.plans.clone(), vec![f.publication.clone()], vec![], vec![])
        .await;
    let plans = f.driver.bandwidth_plans(std::time::Instant::now());
    assert!(!f.driver.screen_copy_limits(&plans).contains_key(&(sink, flow)));
    f.driver.reconcile_encodings().await;
    // Drain the already-transmitted AU; the upstream fixture keeps producing AV.
    let drained = f.frame + 10;
    f.until(|f| f.frame >= drained).await?;
    let silent_video = f.observed(&video.1, MediaKind::Video).unwrap();
    let silent_audio = f.observed(&audio.1, MediaKind::Audio).unwrap();
    let paused = f.frame + 20;
    f.until(|f| f.frame >= paused).await?;
    ensure!(f.observed(&video.1, MediaKind::Video).unwrap() == silent_video);
    ensure!(f.observed(&audio.1, MediaKind::Audio).unwrap() == silent_audio);
    ensure!(source.same(f.driver.sources[&video_source].video().unwrap()));
    ensure!(
        source.time().epoch
            == f.driver.sources[&video_source]
                .video()
                .unwrap()
                .time()
                .epoch
    );
    ensure!(f.driver.pairs[&sink].connected());
    f.publication.paused = false;
    f.driver
        .update(f.plans.clone(), vec![f.publication.clone()], vec![], vec![])
        .await;
    // No limitation sample was taken during the pause. The projection itself ended the run.
    assert!(f.driver.limited_copies.observe(&evidence(36_000, 41_999)).is_empty());
    assert_eq!(f.driver.limited_copies.observe(&evidence(41_999, 42_000)).len(), 1);
    f.driver.reconcile_encodings().await;
    f.until(|f| {
        f.observed(&video.1, MediaKind::Video)
            .is_some_and(|p| p.2.wrapping_sub(silent_video.2) > 0)
            && f.observed(&audio.1, MediaKind::Audio)
                .is_some_and(|p| p.2.wrapping_sub(silent_audio.2) > 0)
    })
    .await?;
    let resumed = f.observed(&video.1, MediaKind::Video).unwrap();
    ensure!(f.output(flow, MediaKind::Video) == video && f.output(flow, MediaKind::Audio) == audio);
    ensure!(
        (resumed.0, resumed.1) == (before.0, before.1),
        "pause replaced the receiver track/SSRC"
    );
    // Signaling authority is absent in this fixture; verified RTP is still being relayed.
    ensure!(f.driver.snapshot.borrow().is_none());
    // Receiving RTP can precede the sender's next statistics sample. Withdraw
    // only once the transport has measured both outputs we expect to retain.
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let measured = f.driver.pairs[&sink].pc.connection_metrics().await?;
            if [video.0, audio.0].iter().all(|id| measured.streams.iter().any(|stream| {
                stream.outgoing && stream.counters.output_id == Some(*id) && stream.counters.packets > 0
            })) {
                return Ok::<_, anyhow::Error>(());
            }
            f.step().await?;
        }
    })
    .await.context("both forwarding outputs must be measured before withdrawal")??;
    let before_withdrawal = crate::diagnostics::current_sequence();
    let connection = f.driver.pairs[&sink].pc.instance;
    let mut retained = f.plans.clone();
    retained.iter_mut().for_each(|pair| pair.outgoing.clear());
    f.driver.withdraw_forwarding(retained, vec![], vec![]).await;
    ensure!(f.driver.pairs[&sink].outputs.is_empty());
    // Every test in this process shares the session tail, and it keeps failures ahead of
    // samples, so other tests' failures can evict one of these. The event log keeps both.
    let terminal: Vec<_> = crate::diagnostics::recent_events(usize::MAX).into_iter()
        .filter(|event| event.sequence > before_withdrawal)
        .filter_map(|event| serde_json::from_str::<serde_json::Value>(&event.message).ok())
        .filter(|detail| detail["event"] == "retired_stream_sample" && detail["connectionId"] == connection.to_string())
        .map(|detail| detail["stream"].clone())
        .collect();
    ensure!(!terminal.is_empty() && terminal.iter().all(|stream| stream["direction"] == "send"));
    for media in ["video", "audio"] {
        ensure!(terminal.iter().any(|stream| {
            stream["media"] == media && stream["flowId"] == flow.to_string()
                && stream["publicationId"] == f.publication.id.to_string()
                && stream["packets"].as_u64().is_some_and(|packets| packets > 0)
        }), "withdrawal did not retain measured {media} under its original flow and publication: {terminal:?}");
    }
    ensure!(source.same(f.driver.sources[&video_source].video().unwrap()));
    let drained = f.frame + 10;
    f.until(|f| f.frame >= drained).await?;
    let last_video = f.observed(&video.1, MediaKind::Video);
    let last_audio = f.observed(&audio.1, MediaKind::Audio);
    let end = f.frame + 10;
    f.until(|f| f.frame >= end).await?;
    ensure!(f.observed(&video.1, MediaKind::Video) == last_video && f.observed(&audio.1, MediaKind::Audio) == last_audio);
    ensure!(f.driver.pairs[&sink].connected());
    f.close().await;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn physical_failure_retires_only_that_source_and_keeps_other_flow_leases() -> Result<()> {
    fn discard_failed(f: &mut Fixture, pair: Uuid) -> usize {
        let mut failures = 0;
        let mut retained = Vec::new();
        while let Ok(event) = f.commands.try_recv() {
            if matches!(&event, NativeEvent::Command(Command::LinkState {
                pair_id, state: LinkState::Failed
            }) if *pair_id == pair)
            {
                failures += 1;
            } else {
                retained.push(event);
            }
        }
        for event in retained {
            f.driver
                .commands
                .try_send(event)
                .unwrap_or_else(|_| panic!("fixture command queue changed"));
        }
        failures
    }
    let mut f = Fixture::new(vp8()).await?;
    let result = async {
        let sink = f.sink;
        // The survivor is retained media, not an optional trial admitted
        // against the failing flow's bandwidth.
        f.plans.last_mut().unwrap().outgoing[1].selected = true;
        f.driver
            .update(f.plans.clone(), vec![f.publication.clone()], vec![], vec![])
            .await;
        let flow = f.plans.iter().find(|p| p.id == sink).unwrap().outgoing[1].id;
        f.until(|f| {
            f.driver.pairs[&sink]
                .outputs
                .contains_key(&(flow, MediaKind::Video))
        })
        .await?;
        let survivor = f.output(flow, MediaKind::Video);
        f.until(|f| f.observed(&survivor.1, MediaKind::Video).is_some())
            .await?;
        let before = f.observed(&survivor.1, MediaKind::Video).unwrap();
        let failed = f.parents[0].pair;
        let failed_pc = f.driver.pairs[&failed].pc.clone();
        let failed_instance = failed_pc.connection_metrics().await?.connection_id;
        let rooms = f.driver.pairs[&sink].plan.rooms.clone();
        let leases: Vec<_> = f.driver.pairs[&sink]
            .plan
            .outgoing
            .iter()
            .map(|flow| flow.id)
            .collect();
        f.driver.fail(failed, crate::diagnostics::RetirementReason::PeerFailed).await;
        f.parents.retain(|parent| parent.pair != failed);
        ensure!(
            !f.driver.pairs.contains_key(&failed)
                && f.driver
                    .sources
                    .values()
                    .all(|s| !matches!(s.origin,SourceOrigin::Incoming{pair,..}if pair==failed)),
            "failed pair retained resources"
        );
        ensure!(
            f.driver.pairs[&sink].plan.rooms == rooms
                && f.driver.pairs[&sink]
                    .plan
                    .outgoing
                    .iter()
                    .map(|f| f.id)
                    .collect::<Vec<_>>()
                    == leases,
            "transport failure revoked domain leases"
        );
        // Losing the socket write consumes the command without informing Core.
        ensure!(
            discard_failed(&mut f, failed) == 1,
            "initial failure not reported"
        );
        // Session::state can already hold this projection while await_peer forwards
        // LinkState::Failed; writing it does not await the authority's next snapshot.
        f.driver
            .update(f.plans.clone(), vec![f.publication.clone()], vec![], vec![])
            .await;
        f.driver.resync().await;
        ensure!(
            discard_failed(&mut f, failed) == 1,
            "resync lost the failed lease"
        );
        let replayed_instance = match f.driver.pairs.get(&failed) {
            Some(pair) => {
                Some(pair.pc.connection_metrics().await?.connection_id)
            }
            _ => None,
        };
        ensure!(
            replayed_instance.is_none(),
            "unchanged authority projection recreated a failed physical pair: pair={failed}, before={failed_instance}, after={replayed_instance:?}"
        );
        ensure!(
            !f.driver.pairs.contains_key(&failed) && f.driver.admitted.contains(&failed),
            "failed runtime must retire without releasing its admitted lease"
        );
        ensure!(
            failed_pc.connection_metrics().await.is_err(),
            "failed pair retained its RTC"
        );
        f.until(|f| {
            f.observed(&survivor.1, MediaKind::Video)
                .is_some_and(|p| p.2.wrapping_sub(before.2) > 9000)
        })
        .await?;
        ensure!(
            f.output(flow, MediaKind::Video) == survivor,
            "unaffected source changed output identity"
        );
        let mut replacement = f.plans
            .iter()
            .find(|plan| plan.id == failed)
            .unwrap()
            .clone();
        f.plans.retain(|plan| plan.id != failed);
        f.driver
            .update(f.plans.clone(), vec![f.publication.clone()], vec![], vec![])
            .await;
        ensure!(
            !f.driver.admitted.contains(&failed),
            "withdrawn lease retained admission"
        );
        f.driver.resync().await;
        ensure!(
            discard_failed(&mut f, failed) == 0,
            "resync reported a withdrawn lease"
        );
        replacement.id = Uuid::new_v4();
        let fresh = replacement.id;
        f.plans.push(replacement);
        f.driver
            .update(f.plans.clone(), vec![f.publication.clone()], vec![], vec![])
            .await;
        let fresh_instance = f.driver.pairs[&fresh].pc
            .connection_metrics()
            .await?
            .connection_id;
        ensure!(
            f.driver.admitted.contains(&fresh) && fresh_instance != failed_instance,
            "fresh authority lease did not acquire a new runtime"
        );
        Ok(())
    }
    .await;
    f.close().await;
    result
}
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn early_room_data_channels_follow_physical_slots_until_room_projection_arrives() -> Result<()> {
    use crate::peer::transport::{Channel, ChannelEvent};

    async fn open(f: &mut Fixture, label: &str) -> Result<Arc<Channel>> {
        let remote = f.remote[&f.sink].clone();
        let channel = remote.create_channel(label).await?;
        if let Some(Description { kind, sdp }) = remote.offer().await? {
            let sdp = sdp.unwrap();
            f.driver
                .signal(
                    f.sink,
                    Signal {
                        picture: None,
                        udp: None,
                        description: Some(Description {
                            kind,
                            sdp: Some(sdp),
                        }),
                        exchange_id: Some(Uuid::new_v4()),
                        tracks: Some(vec![]),
                        candidate: None,
                        resync: None,
                    },
                )
                .await?;
        }
        Ok(channel)
    }
    async fn installed(f: &mut Fixture, channel: &Channel, lane: Lane) -> Result<()> {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let pair = &f.driver.pairs[&f.sink];
                let slot = if lane == Lane::Control { &pair.dc } else { &pair.bulk };
                if slot.as_ref().is_some_and(|(token, _, _)| pair.data.senders().current(lane, *token, true)) {
                    return Ok::<_, anyhow::Error>(());
                }
                tokio::select! {
                    event = channel.poll() => ensure!(!matches!(event, Some(ChannelEvent::Close) | None),
                        "Native closed the actual early channel before its room projection"),
                    step = f.step() => step?,
                }
            }
        }).await?
    }

    let mut f = Fixture::new(vp8()).await?;
    let result = async {
        let sink = f.sink;
        let flow = f.plans.last().unwrap().outgoing[0].id;
        f.until(|f| {
            f.driver
                .pairs
                .values()
                .all(|pair| pair.connected() && pair.data.control_open())
                && f.driver.pairs[&sink]
                    .outputs
                    .get(&(flow, MediaKind::Video))
                    .is_some_and(|output| f.observed(&output.stream, MediaKind::Video).is_some())
        })
        .await?;
        let output = f.output(flow, MediaKind::Video);
        let before = f.observed(&output.1, MediaKind::Video).unwrap();
        let instance = f.driver.pairs[&sink]
            .pc
            .connection_metrics()
            .await?
            .connection_id;
        f.plans.last_mut().unwrap().rooms.clear();
        f.driver
            .update(f.plans.clone(), vec![f.publication.clone()], vec![], vec![])
            .await;
        // The remote endpoint owns creation; the Native receiver sees actual DCEP first.
        f.driver.pairs.get_mut(&sink).unwrap().polite = true;
        let control = open(&mut f, "piik-room").await?;
        let bulk = open(&mut f, "piik-file").await?;
        installed(&mut f, &control, Lane::Control).await?;
        installed(&mut f, &bulk, Lane::Bulk).await?;
        let retired = f.driver.pairs[&sink].dc.as_ref().unwrap().0;
        for _ in 0..2 {
            f.driver
                .update(f.plans.clone(), vec![f.publication.clone()], vec![], vec![])
                .await;
            ensure!(f.driver.pairs[&sink]
                .dc
                .as_ref()
                .is_some_and(|(token, _, _)| *token == retired));
            ensure!(
                f.driver.pairs[&sink].reported.is_empty(),
                "physical Open became room proof"
            );
        }
        control.close().await?;
        f.until(|f| f.driver.pairs[&sink].dc.is_none()).await?;
        let successor = open(&mut f, "piik-room").await?;
        installed(&mut f, &successor, Lane::Control).await?;
        let current = f.driver.pairs[&sink].dc.as_ref().unwrap().0;
        ensure!(current != retired);
        f.driver.event(Event::Dc(sink, retired, false)).await?;
        ensure!(f.driver.pairs[&sink].dc.as_ref().unwrap().0 == current);
        f.plans.last_mut().unwrap().rooms.push("room".into());
        f.driver
            .update(f.plans.clone(), vec![f.publication.clone()], vec![], vec![])
            .await;
        f.until(|f| f.driver.pairs[&sink].reported.contains("room"))
            .await?;
        ensure!(!f.driver.pairs[&sink].room_data_failed);
        let input = f.driver.pairs[&sink].input.as_ref().context("input probe")?.0;
        f.plans.last_mut().unwrap().rooms.clear();
        f.driver
            .update(f.plans.clone(), vec![f.publication.clone()], vec![], vec![])
            .await;
        ensure!(f.driver.pairs[&sink].dc.is_none() && f.driver.pairs[&sink].bulk.is_none());
        ensure!(f.driver.pairs[&sink].input.as_ref().is_some_and(|channel| channel.0 == input));
        ensure!(!f.driver.pairs[&sink]
            .data
            .senders()
            .current(Lane::Control, current, true));
        f.until(|f| {
            f.observed(&output.1, MediaKind::Video)
                .is_some_and(|packet| packet.2.wrapping_sub(before.2) > 9000)
        })
        .await?;
        ensure!(f.output(flow, MediaKind::Video) == output);
        ensure!(
            f.driver.pairs[&sink]
                .pc
                .connection_metrics()
                .await?
                .connection_id
                == instance
        );
        Ok::<_, anyhow::Error>(())
    }
    .await;
    f.close().await;
    result
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn room_data_channel_failure_preserves_media_on_the_same_physical_pair() -> Result<()> {
    fn take_reports(f: &mut Fixture) -> Vec<Command> {
        let mut reports = std::mem::take(&mut f.reported);
        let mut retained = Vec::new();
        while let Ok(event) = f.commands.try_recv() {
            match event {
                NativeEvent::Command(command) if !matches!(&command, Command::Signal { .. }) => {
                    reports.push(command);
                }
                event => retained.push(event),
            }
        }
        for event in retained {
            f.driver
                .commands
                .try_send(event)
                .unwrap_or_else(|_| panic!("fixture command queue changed"));
        }
        reports
    }
    let mut f = Fixture::new(vp8()).await?;
    let result = async {
        let sink = f.sink;
        let flow = f.plans.iter().find(|p| p.id == sink).unwrap().outgoing[0].id;
        f.until(|f| {
            f.driver.pairs.values().all(|p| p.connected() && p.data.control_open())
                && f.driver.pairs[&sink]
                    .outputs
                    .contains_key(&(flow, MediaKind::Video))
        })
        .await?;
        let output = f.output(flow, MediaKind::Video);
        f.until(|f| f.observed(&output.1, MediaKind::Video).is_some())
            .await?;
        let expected: HashSet<_> = f
            .plans
            .iter()
            .flat_map(|plan| plan.incoming.iter().map(|flow| (plan.id, flow.id)))
            .collect();
        // The selected output's first packet does not prove the warm input is ready.
        // Observe both initial picture reports before discarding and replaying them.
        f.until(|f| {
            expected.iter().all(|(pair, flow)| {
                f.reported.iter().any(|command| {
                    matches!(command,
                    Command::FlowState { pair_id, flow_id, state: FlowState::Forwardable }
                    if pair_id == pair && flow_id == flow)
                })
            })
        })
        .await?;
        let before = f.observed(&output.1, MediaKind::Video).unwrap();
        let instance = f.driver.pairs[&sink]
            .pc
            .connection_metrics()
            .await?
            .connection_id;
        // The socket can consume these reports before its failed write. Local
        // readiness remains proved, but the authority never received the facts.
        take_reports(&mut f);
        f.driver
            .update(f.plans.clone(), vec![f.publication.clone()], vec![], vec![])
            .await;
        f.driver.resync().await;
        let replayed = take_reports(&mut f);
        for plan in &f.plans {
            for room in &plan.rooms {
                ensure!(
                    replayed.iter().any(|command| matches!(command,
                    Command::RoomDataState { room_id, pair_id, ready: true }
                    if room_id == room && *pair_id == plan.id)),
                    "resync lost the installed room data channel"
                );
            }
            ensure!(
                replayed.iter().any(|command| matches!(command,
                Command::LinkState { pair_id, state: LinkState::Connected }
                if *pair_id == plan.id)),
                "resync lost the connected pair"
            );
        }
        let forwardable: Vec<_> = replayed
            .iter()
            .filter_map(|command| match command {
                Command::FlowState {
                    pair_id,
                    flow_id,
                    state: FlowState::Forwardable,
                } => Some((*pair_id, *flow_id)),
                _ => None,
            })
            .collect();
        ensure!(
            forwardable.len() == expected.len()
                && forwardable.iter().copied().collect::<HashSet<_>>() == expected,
            "resync must report each current picture flow once, not its source audio"
        );
        let control = f.driver.pairs[&sink].dc.as_ref().unwrap().0;
        f.driver.event(Event::Dc(sink, control, false)).await?;
        let after_loss = f.observed(&output.1, MediaKind::Video).unwrap();
        f.until(|f| {
            f.observed(&output.1, MediaKind::Video)
                .is_some_and(|packet| packet.2.wrapping_sub(after_loss.2) > 9000)
        }).await?;
        ensure!(f.driver.pairs[&sink].room_data_failed && f.driver.pairs[&sink].connected());
        let lost = take_reports(&mut f);
        ensure!(lost.iter().any(|command| matches!(command,
            Command::RoomDataState { pair_id, ready: false, .. } if *pair_id == sink)));
        f.driver.resync().await;
        let replayed = take_reports(&mut f);
        ensure!(
            replayed.iter().any(|command| matches!(command,
            Command::RoomDataState { pair_id, ready: false, .. } if *pair_id == sink))
                && !replayed.iter().any(|command| matches!(command,
                Command::RoomDataState { pair_id, ready: true, .. } if *pair_id == sink)),
            "resync resurrected a failed room data channel"
        );
        f.plans.last_mut().unwrap().rooms = vec!["new-room".into()];
        f.driver.update(f.plans.clone(), vec![f.publication.clone()], vec![], vec![]).await;
        f.until(|f| f.driver.pairs[&sink].reported.contains("new-room")).await?;
        f.driver.resync().await;
        let restored = take_reports(&mut f);
        ensure!(restored.iter().any(|command| matches!(command,
            Command::RoomDataState { pair_id, room_id, ready: true } if *pair_id == sink && room_id == "new-room")));
        ensure!(!restored.iter().any(|command| matches!(command,
            Command::RoomDataState { pair_id, room_id, .. } if *pair_id == sink && room_id == "room")));
        f.until(|f| {
            f.observed(&output.1, MediaKind::Video)
                .is_some_and(|p| p.2.wrapping_sub(before.2) > 9000)
        })
        .await?;
        ensure!(
            f.output(flow, MediaKind::Video) == output
                && f.driver.pairs[&sink]
                    .pc
                    .connection_metrics()
                    .await?
                    .connection_id
                    == instance
                && !f.driver.pairs[&sink].plan.rooms.is_empty()
        );
        Ok(())
    }
    .await;
    f.close().await;
    result
}
