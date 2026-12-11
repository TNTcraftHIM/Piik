use super::*;
use crate::peer::tests::support::{vp8, Fixture};
use piik_core::wire::{Command as WireCommand, LinkState};

async fn until(
    f: &mut Fixture,
    label: &'static str,
    ready: impl Fn(&Fixture) -> bool,
) -> Result<()> {
    tokio::time::timeout(Duration::from_secs(40), async {
        while !ready(f) {
            f.step().await?;
        }
        Ok::<_, anyhow::Error>(())
    })
    .await
    .context(label)?
}

async fn drop_stun(pc: &Transport, drop: bool) -> Result<()> {
    pc.call(move |engine| {
        engine.test_drop_stun = drop;
        Ok(())
    })
    .await
}

async fn consent_responses(pc: &Transport) -> Result<u64> {
    pc.call(|engine| {
        Ok(engine.peer_stats.as_ref()
            .and_then(|stats| stats.selected_candidate_pair.as_ref())
            .context("selected pair consent statistics unavailable")?.responses_received)
    }).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn native_disconnection_preserves_established_media_until_sdk_consent_expires() -> Result<()>
{
    let mut f = Fixture::new(vp8()).await?;
    let result = tokio::time::timeout(Duration::from_secs(105), async {
        let pair = f.sink;
        let flow = f.plans.last().unwrap().outgoing[0].id;
        f.until(|f| {
            let p = &f.driver.pairs[&pair];
            p.connected() && p.data.control_open() && p.pending_offer.is_none()
                && p.plan.outgoing.iter().all(|flow|
                    [MediaKind::Video, MediaKind::Audio].iter().all(|kind| p.outputs.contains_key(&(flow.id, *kind))))
        }).await?;
        let (_, stream) = f.output(flow, MediaKind::Video);
        f.until(|f| f.driver.pairs[&pair].outputs.iter()
            .filter(|((_, kind), _)| *kind == MediaKind::Video)
            .all(|(_, output)| f.observed(&output.stream, MediaKind::Video).is_some())).await?;
        let left = f.driver.pairs[&pair].pc.clone();
        let right = f.remote[&pair].clone();
        let instance = left.instance;
        let outputs = f.driver.pairs[&pair].output_ids();
        let control = f.driver.pairs[&pair].dc.as_ref().unwrap().0;
        let bulk = f.driver.pairs[&pair].bulk.as_ref().map(|channel| channel.0);
        let source_ids: HashSet<_> = f.driver.sources.keys().copied().collect();
        f.reported.clear();
        drop_stun(&left, true).await?;
        drop_stun(&right, true).await?;
        let cut = Instant::now();
        until(&mut f, "Native did not observe actual SDK disconnection", |f| {
            f.reported.iter().any(|command| matches!(command,
                WireCommand::LinkState {pair_id, state: LinkState::Disconnected} if *pair_id == pair))
                || !f.driver.pairs.contains_key(&pair)
        }).await?;
        ensure!(f.driver.pairs.contains_key(&pair), "Native retired the recoverable RTC");
        ensure!(!f.driver.pairs[&pair].connected() && f.driver.pairs[&pair].established());
        ensure!(left.call(|engine| Ok(engine.rtc.has_send_consent())).await?,
            "disconnected state outlived its send permission");
        eprintln!("RECOVERY disconnected_ms={}", cut.elapsed().as_millis());

        // Signaling restoration reports the current observation, not the old positive one.
        ensure!(f.local_sdp(pair).is_none(), "disconnection renegotiated the RTC");
        f.reported.clear();
        f.driver.resync().await;
        until(&mut f, "disconnected resync was not reported", |f| {
            f.reported.iter().any(|command| matches!(command,
                WireCommand::LinkState {pair_id, state: LinkState::Disconnected} if *pair_id == pair))
        }).await?;
        ensure!(!f.reported.iter().any(|command| matches!(command,
            WireCommand::LinkState {pair_id, state: LinkState::Connected} if *pair_id == pair)));
        f.driver.refresh_outputs().await;
        f.driver.reconcile_pair_events().await;
        let retained = &f.driver.pairs[&pair];
        ensure!(retained.pc.instance == instance, "transport instance changed");
        ensure!(retained.output_ids() == outputs, "outputs changed after resync/refresh: {:?}", retained.outputs.iter().map(|(key, out)| (*key, out.id, out.source)).collect::<Vec<_>>());
        ensure!(retained.dc.as_ref().map(|channel| channel.0) == Some(control));
        ensure!(retained.bulk.as_ref().map(|channel| channel.0) == bulk);
        ensure!(!retained.room_data_failed);
        ensure!(source_ids.iter().all(|source| f.driver.sources.contains_key(source)));

        let before = f.observed(&stream, MediaKind::Video).unwrap();
        until(&mut f, "authorized media stalled during ICE disconnection", |f| {
            f.observed(&stream, MediaKind::Video).is_some_and(|now| now.2.wrapping_sub(before.2) >= 90_000)
        }).await?;
        ensure!(f.driver.pairs[&pair].state.load(Ordering::Acquire) == PeerState::Disconnected as u8);
        eprintln!("RECOVERY disconnected_rtp_advanced_ms={}", cut.elapsed().as_millis());
        let responses_before_recovery = [consent_responses(&left).await?, consent_responses(&right).await?];
        drop_stun(&left, false).await?;
        drop_stun(&right, false).await?;
        until(&mut f, "the same Native RTC did not recover", |f| {
            f.driver.pairs.get(&pair).is_some_and(|p| p.connected())
                && f.reported.iter().any(|command| matches!(command,
                    WireCommand::LinkState {pair_id, state: LinkState::Connected} if *pair_id == pair))
                && f.observed(&stream, MediaKind::Video).is_some_and(|now| now.2 != before.2)
        }).await?;
        ensure!(f.driver.pairs[&pair].pc.instance == instance);
        ensure!(f.driver.pairs[&pair].output_ids() == outputs);
        ensure!(f.local_sdp(pair).is_none(), "recovery renegotiated the RTC");
        ensure!(f.observed(&stream, MediaKind::Video).unwrap().0 == before.0);
        ensure!(f.driver.pairs[&pair].dc.as_ref().unwrap().0 == control);
        eprintln!("RECOVERY same_instance_reconnected_ms={}", cut.elapsed().as_millis());

        // An inbound check can restore Connected without renewing send consent.
        // Start the next outage only after each endpoint received a fresh valid response.
        while consent_responses(&left).await? <= responses_before_recovery[0]
            || consent_responses(&right).await? <= responses_before_recovery[1]
        {
            f.step().await?;
        }
        eprintln!("RECOVERY renewed_responses={:?}", [consent_responses(&left).await?, consent_responses(&right).await?]);

        // A second outage runs through the SDK's own consent deadline. Other pairs keep their resources.
        let _provider = left.candidate_source().context("missing candidate source")?;
        f.reported.clear();
        drop_stun(&left, true).await?;
        drop_stun(&right, true).await?;
        let expired_cut = Instant::now();
        until(&mut f, "consent expiry did not enter ordinary pair retirement", |f| {
            !f.driver.pairs.contains_key(&pair)
                && f.reported.iter().any(|command| matches!(command,
                    WireCommand::LinkState {pair_id, state: LinkState::Failed} if *pair_id == pair))
        }).await?;
        ensure!(expired_cut.elapsed() >= Duration::from_secs(25),
            "pair failed before the SDK's consent-expiry boundary");
        f.driver.finish_pair_retirement().await?;
        ensure!(left.call(|_| Ok(())).await.is_err(), "retired transport still accepted work");
        ensure!(f.driver.pairs.values().all(|p| p.connected() && p.data.control_open()));
        ensure!(source_ids.iter().all(|source| f.driver.sources.contains_key(source)));
        eprintln!("RECOVERY expired_pair_retired_ms={}", expired_cut.elapsed().as_millis());
        Ok::<_, anyhow::Error>(())
    }).await.unwrap_or_else(|error| Err(error.into()));
    f.close().await;
    result
}

#[tokio::test]
async fn ice_observations_do_not_admit_a_transport_before_dtls() -> Result<()> {
    use crate::peer::tests::support::endpoint;
    let runtime = Runtime::new(None);
    let (pc, _) = endpoint(&runtime, Uuid::new_v4()).await?;
    let result = pc
        .call(|engine| {
            ensure!(engine.state.load(Ordering::Acquire) == PeerState::New as u8);
            engine.event(RtcEvent::IceConnectionStateChange(
                str0m::IceConnectionState::Connected,
            ));
            ensure!(engine.state.load(Ordering::Acquire) == PeerState::New as u8);
            ensure!(!engine.can_send_media());
            engine.event(RtcEvent::IceConnectionStateChange(
                str0m::IceConnectionState::Disconnected,
            ));
            ensure!(!PeerState::established(
                engine.state.load(Ordering::Acquire)
            ));
            ensure!(!engine.can_send_media());
            Ok(())
        })
        .await;
    pc.close().await?;
    runtime.close().await;
    result
}

#[tokio::test]
async fn queued_input_is_discarded_at_the_serialized_disconnected_write_boundary() -> Result<()> {
    use crate::data::{DataLink, Lane, Message, MessageScope};
    use crate::peer::tests::support::{endpoint, message, open};
    use piik_core::input::{InputBinding, InputHop};
    let runtime = Runtime::ipv4_loopback();
    let (left, _left_events) = endpoint(&runtime, Uuid::new_v4())
    .await?;
    let (right, mut events) = endpoint(&runtime, Uuid::new_v4())
    .await?;
    let (channel, remote) = open(&left, &right, &mut events).await?;
    let state = left.call(|engine| Ok(engine.state.clone())).await?;
    let (failed, mut failures) = mpsc::channel(8);
    let link = DataLink::new(left.pair, failed);
    let ready = link.bind(Lane::Input, channel.token, channel.clone());
    ensure!(ready.set(true));
    let snapshot = crate::peer::input::tests::state();
    let local = Uuid::from_u128(2);
    let binding = InputBinding {
        publication_id: Uuid::from_u128(4),
        controller_session_id: Uuid::from_u128(3),
        route_id: Uuid::from_u128(6),
        upstream: Some(InputHop {
            pair_id: Uuid::from_u128(7),
            peer_id: Uuid::from_u128(1),
            flow_id: Uuid::from_u128(5),
        }),
        downstream: Some(InputHop {
            pair_id: Uuid::from_u128(8),
            peer_id: Uuid::from_u128(3),
            flow_id: Uuid::from_u128(6),
        }),
    };
    ensure!(binding.current(local, &snapshot));
    let (_snapshot, current) = watch::channel(Some(snapshot));
    let input_scope = MessageScope::Input {
        snapshot: current,
        local,
        binding,
    };
    let sender = link.senders().input;
    let result = async {
        let slots = left.tx.reserve_many(left.tx.max_capacity()).await?;
        sender
            .try_send(Message {
                bytes: b"stale input".to_vec(),
                scope: input_scope.clone(),
                report_failure: Some(crate::data::WriteFailure::Input),
            })
            .map_err(|_| anyhow!("input queue full"))?;
        tokio::time::timeout(Duration::from_secs(2), async {
            while sender.capacity() != sender.max_capacity() {
                tokio::task::yield_now().await;
            }
        })
        .await?;
        // Hold only admission to Runtime; no SDK or Core scope is invalidated.
        state.store(PeerState::Disconnected as u8, Ordering::Release);
        drop(slots);
        let (_, file_scope) = message("surviving file control")?;
        ensure!(
            channel
                .write(false, b"control survives".to_vec(), file_scope, false)
                .await?
        );
        let received = tokio::time::timeout(Duration::from_secs(2), remote.poll()).await?;
        ensure!(
            matches!(received, Some(ChannelEvent::Message(bytes)) if bytes == b"control survives"),
            "queued input entered SCTP after disconnection"
        );
        ensure!(input_scope.allowed());
        ensure!(
            left.call(|engine| Ok(engine.rtc.is_alive() && engine.rtc.has_send_consent()))
                .await?
        );
        ensure!(failures.try_recv().is_err());
        state.store(PeerState::Connected as u8, Ordering::Release);
        sender
            .try_send(Message {
                bytes: b"fresh input".to_vec(),
                scope: input_scope,
                report_failure: Some(crate::data::WriteFailure::Input),
            })
            .map_err(|_| anyhow!("input queue full"))?;
        let received = tokio::time::timeout(Duration::from_secs(2), remote.poll()).await?;
        ensure!(matches!(received, Some(ChannelEvent::Message(bytes)) if bytes == b"fresh input"));
        Ok(())
    }
    .await;
    link.close().await;
    left.close().await?;
    right.close().await?;
    runtime.close().await;
    result
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn consent_expiry_retires_established_transport_while_ice_checks_an_alternate() -> Result<()> {
    let mut f = Fixture::new(vp8()).await?;
    let result = tokio::time::timeout(Duration::from_secs(45), async {
        let pair = f.sink;
        f.until(|f| f.driver.pairs.values().all(|p| p.connected() && p.data.control_open())).await?;
        let transport = f.driver.pairs[&pair].pc.clone();
        let states = Arc::new(Mutex::new(Vec::new()));
        let observed = states.clone();
        transport.call(move |engine| {
            ensure!(engine.rtc.has_send_consent());
            engine.test_drop_stun_responses = true;
            engine.test_ice_states = Some(observed);
            Ok(())
        }).await?;
        let (input, _snapshot, mut verify_holds) = crate::peer::input::tests::held_source(
            f.driver.session, f.publication.clone(), f.driver.pairs[&pair].plan.clone());
        f.driver.inputs = input;
        let cut = Instant::now();
        while cut.elapsed() < Duration::from_secs(23) {
            f.step().await?;
        }
        verify_holds(false);
        ensure!(f.driver.pairs[&pair].connected());
        // An unanswered eligible candidate keeps the SDK Checking when active consent expires.
        let unanswered = std::net::UdpSocket::bind("127.0.0.1:0")?;
        let candidate = Candidate::host(unanswered.local_addr()?, "udp")?.to_sdp_string();
        transport.add_candidate(candidate).await?;
        while cut.elapsed() < Duration::from_secs(33) && f.driver.pairs.contains_key(&pair) {
            f.step().await?;
        }
        let states = states.lock().unwrap().clone();
        eprintln!("EXPIRY elapsed_ms={} sdk_states={states:?} retained={}", cut.elapsed().as_millis(), f.driver.pairs.contains_key(&pair));
        ensure!(states.contains(&str0m::IceConnectionState::Checking), "fixture never reached SDK Checking");
        ensure!(!states.contains(&str0m::IceConnectionState::Disconnected), "fixture crossed the old disconnect guard");
        ensure!(!f.driver.pairs.contains_key(&pair), "expired transport remained established in Checking");
        verify_holds(true);
        f.driver.finish_pair_retirement().await?;
        ensure!(f.driver.pairs.values().all(|p| p.connected() && p.data.control_open()));
        Ok::<_, anyhow::Error>(())
    }).await.unwrap_or_else(|error| Err(error.into()));
    f.close().await;
    result
}

#[tokio::test]
async fn healthy_ice_restart_keeps_the_established_transport_while_consent_is_retained() -> Result<()> {
    use crate::peer::tests::support::{endpoint, exchange, open};
    let runtime = Runtime::ipv4_loopback();
    let (left, _left_events) = endpoint(&runtime, Uuid::new_v4()).await?;
    let (right, mut events) = endpoint(&runtime, Uuid::new_v4()).await?;
    let (send, receive) = open(&left, &right, &mut events).await?;
    let result = async {
        exchange(&send, &receive, "before restart").await?;
        let offer = left.call(|engine| {
            let mut change = engine.rtc.sdp_api();
            change.ice_restart(true);
            let (offer, pending) = change.apply().context("no restart offer")?;
            engine.pending = Some(pending);
            engine.drain();
            ensure!(engine.rtc.is_alive() && engine.rtc.has_send_consent());
            ensure!(PeerState::established(engine.state.load(Ordering::Acquire)));
            Ok(offer.to_sdp_string())
        }).await?;
        let Description { kind, sdp: answer } = right
            .accept("offer".into(), offer)
            .await?
            .context("missing local answer")?;
        let answer = answer.unwrap();
        left.accept(kind, answer).await?;
        exchange(&send, &receive, "after restart").await?;
        ensure!(left.call(|engine| Ok(engine.rtc.is_alive() && engine.rtc.has_send_consent())).await?);
        Ok::<_, anyhow::Error>(())
    }.await;
    left.close().await?;
    right.close().await?;
    runtime.close().await;
    result
}

#[cfg(not(target_os = "android"))]
#[tokio::test]
async fn interface_change_triggers_ice_restart_preserving_dtls_and_sctp() -> Result<()> {
    use crate::peer::tests::support::{endpoint, exchange, open};
    use netwatch::interfaces::State;

    let initial_state = State::fake();
    let fake_ip = initial_state
        .interfaces
        .values()
        .next()
        .unwrap()
        .addrs()
        .next()
        .unwrap()
        .addr();
    let states = n0_watcher::Watchable::new(initial_state.clone());

    let mut left_runtime = Runtime::new(None);
    left_runtime.test_binds = Some(&["0.0.0.0:0", "127.0.0.1:0"]);
    left_runtime.test_interfaces = Some(states.clone());
    let mut net_changes = left_runtime.network_changes();

    let right_runtime = Runtime::ipv4_loopback();
    let pair = Uuid::new_v4();
    let (left, mut left_events) = endpoint(&left_runtime, pair).await?;
    let (right, mut right_events) = endpoint(&right_runtime, pair).await?;
    let (send, receive) = open(&left, &right, &mut right_events).await?;

    let result = async {
        tokio::time::timeout(Duration::from_secs(5), async {
            while left.call(|e| Ok(e.state.load(Ordering::Acquire) != PeerState::Connected as u8)).await? {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            Ok::<_, anyhow::Error>(())
        })
        .await??;

        let (left_ufrag_before, left_fp_before) = left
            .call(|e| {
                Ok((
                    e.rtc.direct_api().local_ice_credentials().ufrag,
                    e.rtc.direct_api().local_dtls_fingerprint().to_string(),
                ))
            })
            .await?;
        let (right_ufrag_before, right_remote_fp_before) = right
            .call(|e| {
                Ok((
                    e.rtc.direct_api().local_ice_credentials().ufrag,
                    e.rtc
                        .direct_api()
                        .remote_dtls_fingerprint()
                        .context("missing remote DTLS fingerprint")?
                        .to_string(),
                ))
            })
            .await?;
        let left_instance = left.instance;

        exchange(&send, &receive, "before-mobility").await?;
        exchange(&receive, &send, "before-mobility-reply").await?;
        while left_events.try_recv().is_ok() {}

        // 1. Default route change alone while selected_ip_gone == false and send consent holds
        //    must keep the healthy nominated path untouched (no ICE restart / no Negotiate).
        let mut route_only_state = initial_state.clone();
        route_only_state.default_route_interface = Some("vpn0".into());
        states.set(route_only_state).unwrap();

        tokio::time::timeout(Duration::from_secs(3), net_changes.changed()).await??;
        let gen_after_route_only = *net_changes.borrow();
        ensure!(gen_after_route_only >= 1, "network change counter did not advance");
        ensure!(
            tokio::time::timeout(Duration::from_millis(120), async {
                while let Some(event) = left_events.recv().await {
                    if matches!(event, Event::Negotiate(id) if id == pair) {
                        return true;
                    }
                }
                false
            })
            .await
            .is_err(),
            "default_route_changed on healthy consented path unexpectedly triggered ICE restart"
        );
        let (restarted_on_route_only, route_updated) = left
            .call(|e| {
                Ok((
                    e.ice_restart_pending || e.mobility_restart_until.is_some(),
                    e.default_route_interface.as_deref() == Some("vpn0"),
                ))
            })
            .await?;
        ensure!(!restarted_on_route_only, "healthy consented path armed mobility restart");
        ensure!(route_updated, "default_route_interface was not updated");

        // 2. When the selected local IP actually disappears (selected_ip_gone == true),
        //    trigger online mobility ICE restart immediately.
        left.call(move |e| {
            e.test_selected_local_ip = Some(fake_ip);
            Ok(())
        })
        .await?;
        let mut next_state = initial_state.clone();
        next_state.interfaces.clear();
        next_state.default_route_interface = Some("cell0".into());
        states.set(next_state).unwrap();

        tokio::time::timeout(Duration::from_secs(3), net_changes.changed()).await??;
        ensure!(*net_changes.borrow() > gen_after_route_only, "network change counter did not advance");

        tokio::time::timeout(Duration::from_secs(3), async {
            while let Some(event) = left_events.recv().await {
                if matches!(event, Event::Negotiate(id) if id == pair) {
                    return Ok::<_, anyhow::Error>(());
                }
            }
            anyhow::bail!("left event stream closed before Negotiate")
        })
        .await??;

        let (pending_restart, has_grace, fake_ip_still_local) = left
            .call(move |e| {
                Ok((
                    e.ice_restart_pending,
                    e.mobility_restart_until.is_some(),
                    e.local_candidates.iter().any(|c| c.local().ip() == fake_ip),
                ))
            })
            .await?;
        ensure!(pending_restart, "interface change did not arm ice_restart_pending");
        ensure!(has_grace, "interface change did not arm mobility_restart_until");
        ensure!(!fake_ip_still_local, "disappeared interface candidate was not invalidated");

        // Glare rollback must retain ice_restart_pending so the polite peer re-emits it.
        let rolled_back_offer = left.offer().await?.context("missing initial restart offer")?;
        ensure!(rolled_back_offer.kind == "offer");
        left.rollback().await?;
        ensure!(
            left.call(|e| Ok(e.ice_restart_pending)).await?,
            "rollback discarded pending ICE restart"
        );

        let Description { kind, sdp } = left
            .offer()
            .await?
            .context("missing mobility restart offer after rollback")?;
        let offer_sdp = sdp.context("missing mobility restart offer SDP")?;
        ensure!(kind == "offer");
        ensure!(
            !offer_sdp.contains(&format!("a=ice-ufrag:{left_ufrag_before}")),
            "restart offer reused old ice-ufrag"
        );
        ensure!(
            !offer_sdp.contains(&fake_ip.to_string()),
            "restart offer still advertised invalidated interface IP"
        );

        let Description { kind: ans_kind, sdp: ans_sdp } = right
            .accept(kind, offer_sdp)
            .await?
            .context("missing restart answer")?;
        let ans_sdp = ans_sdp.context("missing restart answer SDP")?;
        left.accept(ans_kind, ans_sdp).await?;

        let (left_ufrag_after, left_fp_after, pending_after) = left
            .call(|e| {
                Ok((
                    e.rtc.direct_api().local_ice_credentials().ufrag,
                    e.rtc.direct_api().local_dtls_fingerprint().to_string(),
                    e.ice_restart_pending,
                ))
            })
            .await?;
        let (right_ufrag_after, right_remote_fp_after) = right
            .call(|e| {
                Ok((
                    e.rtc.direct_api().local_ice_credentials().ufrag,
                    e.rtc
                        .direct_api()
                        .remote_dtls_fingerprint()
                        .context("missing remote DTLS fingerprint after restart")?
                        .to_string(),
                ))
            })
            .await?;
        ensure!(left_ufrag_after != left_ufrag_before, "left ufrag did not rotate");
        ensure!(right_ufrag_after != right_ufrag_before, "right ufrag did not rotate");
        ensure!(!pending_after, "ice_restart_pending stayed set after answer");
        ensure!(left.instance == left_instance, "transport instance changed across ICE restart");
        ensure!(left_fp_after == left_fp_before, "local DTLS certificate changed");
        ensure!(right_remote_fp_after == right_remote_fp_before, "remote DTLS fingerprint changed");

        tokio::time::timeout(Duration::from_secs(5), async {
            while left
                .call(|e| {
                    Ok(!(e.state.load(Ordering::Acquire) == PeerState::Connected as u8
                        && e.rtc.has_send_consent()
                        && e.mobility_restart_until.is_none()))
                })
                .await?
            {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            Ok::<_, anyhow::Error>(())
        })
        .await??;

        // Same SCTP DataChannel continues exchanging messages with zero PC teardown.
        exchange(&send, &receive, "after-mobility").await?;
        exchange(&receive, &send, "after-mobility-reply").await?;

        // Verify consent-loss grace window: invalidating active candidate withdraws send consent,
        // keeps media blocked (can_send_media == false) in Disconnected until deadline, then fails.
        // Also verify IceConnectionState::Connected does NOT prematurely clear mobility_restart_until
        // while consented_send_path() is None.
        left.call(|e| {
            e.test_selected_local_ip = None;
            e.mobility_restart_until = Some(Instant::now() + Duration::from_millis(250));
            let local_candidates = e.local_candidates.clone();
            for candidate in &local_candidates {
                e.rtc.direct_api().invalidate_candidate(candidate);
            }
            e.drain();
            ensure!(!e.rtc.has_send_consent(), "invalidation did not withdraw send consent");
            ensure!(e.rtc.consented_send_path().is_none(), "expected no consented send path");
            e.event(RtcEvent::IceConnectionStateChange(
                str0m::IceConnectionState::Connected,
            ));
            ensure!(
                e.mobility_restart_until.is_some(),
                "IceConnectionState::Connected cleared mobility_restart_until without consented_send_path"
            );
            e.event(RtcEvent::IceConnectionStateChange(
                str0m::IceConnectionState::Disconnected,
            ));
            ensure!(!e.can_send_media(), "unconsented media was permitted during mobility grace");
            ensure!(e.rtc.is_alive(), "engine failed before mobility grace elapsed");
            ensure!(
                e.state.load(Ordering::Acquire) == PeerState::Disconnected as u8,
                "engine did not report Disconnected during mobility grace"
            );
            Ok(())
        })
        .await?;

        tokio::time::timeout(Duration::from_secs(3), async {
            while left
                .call(|e| Ok(e.state.load(Ordering::Acquire) != PeerState::Failed as u8))
                .await?
            {
                tokio::time::sleep(Duration::from_millis(15)).await;
            }
            Ok::<_, anyhow::Error>(())
        })
        .await??;
        ensure!(
            left.call(|e| Ok(!e.rtc.is_alive())).await?,
            "expired mobility grace did not fail transport"
        );
        Ok::<_, anyhow::Error>(())
    }
    .await;

    left.close().await?;
    right.close().await?;
    left_runtime.close().await;
    right_runtime.close().await;
    result
}

#[cfg(not(target_os = "android"))]
#[tokio::test]
async fn speculative_turn_gate_skips_direct_p2p_and_activates_when_blocked() -> Result<()> {
    use crate::peer::{tests::support::{endpoint, open}, IceServer};
    use netwatch::interfaces::State;
    use rtc_stun::message::{Message, MessageType, CLASS_REQUEST, METHOD_ALLOCATE};

    async fn expect_turn_allocate(socket: &UdpSocket, limit: Duration) -> Result<()> {
        let mut buf = [0u8; 2048];
        let (size, _) = tokio::time::timeout(limit, socket.recv_from(&mut buf))
            .await
            .context("expected TURN Allocate request")??;
        let mut msg = Message::new();
        msg.unmarshal_binary(&buf[..size])?;
        ensure!(
            msg.typ == MessageType::new(METHOD_ALLOCATE, CLASS_REQUEST),
            "unexpected STUN message type {:?}",
            msg.typ
        );
        Ok(())
    }

    let make_turn_ice = |addr: SocketAddr| {
        vec![IceServer {
            urls: vec![format!("turn:{addr}")],
            username: "user".into(),
            credential: "pwd".into(),
        }]
    };

    // 1. Healthy direct P2P connects fast -> cancels gate -> 0 TURN Allocate packets.
    let direct_turn = UdpSocket::bind("127.0.0.1:0").await?;
    let mut left_runtime = Runtime::new(None);
    left_runtime.test_binds = Some(&["0.0.0.0:0", "127.0.0.1:0"]);
    left_runtime.test_interfaces = Some(n0_watcher::Watchable::new(State::fake()));
    left_runtime.test_speculative_turn_delay = Some(Duration::from_millis(400));
    let right_runtime = Runtime::ipv4_loopback();

    let pair = Uuid::new_v4();
    let (events_tx, _left_events) = mpsc::channel(32);
    let (_demand_tx, demand) = watch::channel(BandwidthDemand {
        minimum_bps: 0,
        desired_bps: Some(0),
    });
    let (left, _) = left_runtime
        .add(
            pair,
            None,
            events_tx,
            Arc::default(),
            Arc::new(AtomicU8::new(PeerState::New as u8)),
            demand,
            Arc::default(),
            &make_turn_ice(direct_turn.local_addr()?),
        )
        .await?;
    let (right, mut right_events) = endpoint(&right_runtime, pair).await?;
    let (_send, _receive) = open(&left, &right, &mut right_events).await?;
    ensure!(left.selected_direct().await?, "expected direct P2P path");
    ensure!(
        left.call(|e| Ok(e.turn_gate.is_none())).await?,
        "direct connection did not cancel speculative TURN gate"
    );
    // Wait past the gate delay to prove the cancelled gate never allocates TURN.
    tokio::time::sleep(Duration::from_millis(500)).await;
    let mut buf = [0u8; 2048];
    ensure!(
        matches!(direct_turn.try_recv(&mut buf), Err(e) if e.kind() == std::io::ErrorKind::WouldBlock),
        "healthy direct P2P unexpectedly allocated TURN"
    );
    left.close().await?;
    right.close().await?;
    left_runtime.close().await;
    right_runtime.close().await;

    // 2. Direct path blocked (non-loopback host exists, no connectivity) ->
    //    gate holds initial_candidates during delay, then activates TURN cleanly.
    let blocked_turn = UdpSocket::bind("127.0.0.1:0").await?;
    let mut blocked_runtime = Runtime::new(None);
    blocked_runtime.test_binds = Some(&["0.0.0.0:0", "127.0.0.1:0"]);
    blocked_runtime.test_interfaces = Some(n0_watcher::Watchable::new(State::fake()));
    blocked_runtime.test_speculative_turn_delay = Some(Duration::from_millis(250));
    let (events_tx, _events) = mpsc::channel(32);
    let (_demand_tx, demand) = watch::channel(BandwidthDemand {
        minimum_bps: 0,
        desired_bps: Some(0),
    });
    let (blocked, _) = blocked_runtime
        .add(
            Uuid::new_v4(),
            None,
            events_tx,
            Arc::default(),
            Arc::new(AtomicU8::new(PeerState::New as u8)),
            demand,
            Arc::default(),
            &make_turn_ice(blocked_turn.local_addr()?),
        )
        .await?;
    ensure!(
        blocked.initial_candidates.strong_count() >= 2,
        "speculative TURN gate did not hold initial_candidates"
    );
    tokio::time::sleep(Duration::from_millis(100)).await;
    ensure!(
        matches!(blocked_turn.try_recv(&mut buf), Err(e) if e.kind() == std::io::ErrorKind::WouldBlock),
        "TURN fired before speculative delay elapsed"
    );
    expect_turn_allocate(&blocked_turn, Duration::from_secs(2)).await?;
    blocked.close().await?;
    blocked_runtime.close().await;

    // 3. Zero non-loopback direct host candidates -> TURN activates immediately (bypassing 3s gate).
    let immediate_turn = UdpSocket::bind("127.0.0.1:0").await?;
    let mut empty = State::fake();
    empty.interfaces.clear();
    let mut no_host_runtime = Runtime::new(None);
    no_host_runtime.test_binds = Some(&["0.0.0.0:0"]);
    no_host_runtime.test_interfaces = Some(n0_watcher::Watchable::new(empty));
    // Leave test_speculative_turn_delay = None (full 3.0 s production delay).
    let (events_tx, _events) = mpsc::channel(32);
    let (_demand_tx, demand) = watch::channel(BandwidthDemand {
        minimum_bps: 0,
        desired_bps: Some(0),
    });
    let (no_host, _) = no_host_runtime
        .add(
            Uuid::new_v4(),
            None,
            events_tx,
            Arc::default(),
            Arc::new(AtomicU8::new(PeerState::New as u8)),
            demand,
            Arc::default(),
            &make_turn_ice(immediate_turn.local_addr()?),
        )
        .await?;
    expect_turn_allocate(&immediate_turn, Duration::from_millis(1000)).await?;
    no_host.close().await?;
    no_host_runtime.close().await;

    Ok(())
}

#[cfg(not(target_os = "android"))]
#[tokio::test]
async fn runtime_notify_network_change_triggers_online_ice_restart_and_signaling_probe() -> Result<()> {
    use crate::peer::tests::support::{endpoint, exchange, open};
    use netwatch::interfaces::State;

    let initial_state = State::fake();
    let fake_ip = initial_state
        .interfaces
        .values()
        .next()
        .unwrap()
        .addrs()
        .next()
        .unwrap()
        .addr();
    let states = n0_watcher::Watchable::new(initial_state.clone());

    let mut left_runtime = Runtime::new(None);
    left_runtime.test_binds = Some(&["127.0.0.1:0"]);
    left_runtime.test_interfaces = Some(states.clone());
    let right_runtime = Runtime::ipv4_loopback();
    let mut net_changes = left_runtime.network_changes();

    let pair = Uuid::new_v4();
    let (left, mut left_events) = endpoint(&left_runtime, pair).await?;
    let (right, mut right_events) = endpoint(&right_runtime, pair).await?;
    let (send, receive) = open(&left, &right, &mut right_events).await?;
    tokio::time::timeout(Duration::from_secs(5), async {
        while left.call(|e| Ok(e.state.load(Ordering::Acquire) != PeerState::Connected as u8)).await? {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        Ok::<_, anyhow::Error>(())
    })
    .await??;
    left.call(move |e| {
        e.test_selected_local_ip = Some(fake_ip);
        Ok(())
    })
    .await?;
    while left_events.try_recv().is_ok() {}
    let ufrag_before = left
        .call(|e| Ok(e.rtc.direct_api().local_ice_credentials().ufrag))
        .await?;

    // (a) Platform notify_network_change (e.g. Android onAvailable / onLinkPropertiesChanged)
    //     while the selected IP is still live and send consent holds MUST bump network_changes
    //     (signaling probe) and refresh interfaces WITHOUT forcing an ICE restart.
    let mut refreshed_route_state = initial_state.clone();
    refreshed_route_state.default_route_interface = Some("cell0".into());
    states.set(refreshed_route_state).unwrap();
    left_runtime.notify_network_change();
    tokio::time::timeout(Duration::from_secs(2), net_changes.changed()).await??;
    let gen_after_healthy = *net_changes.borrow();
    ensure!(gen_after_healthy >= 1, "notify_network_change did not bump network_changes");

    let (restarted_on_healthy, route_refreshed) = left
        .call(|e| {
            Ok((
                e.ice_restart_pending || e.mobility_restart_until.is_some(),
                e.default_route_interface.as_deref() == Some("cell0"),
            ))
        })
        .await?;
    ensure!(
        !restarted_on_healthy,
        "notify_network_change forced an ICE restart on a healthy consented path"
    );
    ensure!(route_refreshed, "notify_network_change did not refresh interface state");
    ensure!(
        !std::iter::from_fn(|| left_events.try_recv().ok())
            .any(|event| matches!(event, Event::Negotiate(id) if id == pair)),
        "healthy consented path unexpectedly emitted Negotiate on notify_network_change"
    );

    // (b) When the selected IP actually disappears, notify_network_change MUST trigger online
    //     ICE restart immediately and recover cleanly.
    let mut gone_state = initial_state.clone();
    gone_state.interfaces.clear();
    gone_state.default_route_interface = Some("cell0".into());
    states.set(gone_state).unwrap();
    left_runtime.notify_network_change();
    tokio::time::timeout(Duration::from_secs(2), net_changes.changed()).await??;
    ensure!(*net_changes.borrow() > gen_after_healthy);

    tokio::time::timeout(Duration::from_secs(3), async {
        while let Some(event) = left_events.recv().await {
            if matches!(event, Event::Negotiate(id) if id == pair) {
                return Ok::<_, anyhow::Error>(());
            }
        }
        anyhow::bail!("left event stream closed before Negotiate")
    })
    .await??;

    ensure!(
        left.call(|e| Ok(e.ice_restart_pending && e.mobility_restart_until.is_some())).await?,
        "notify_network_change did not arm online ICE restart after selected IP vanished"
    );

    let Description { kind, sdp } = left.offer().await?.context("missing restart offer")?;
    let offer_sdp = sdp.context("missing restart offer SDP")?;
    ensure!(!offer_sdp.contains(&format!("a=ice-ufrag:{ufrag_before}")));
    let Description { kind: ans_kind, sdp: ans_sdp } = right.accept(kind, offer_sdp).await?.context("missing answer")?;
    left.accept(ans_kind, ans_sdp.context("missing answer SDP")?).await?;
    exchange(&send, &receive, "after-explicit-notify").await?;

    left.close().await?;
    right.close().await?;
    left_runtime.close().await;
    right_runtime.close().await;
    Ok(())
}
