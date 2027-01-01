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
            p.connected() && p.data.control_open() && f.sink_media_ready()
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

#[tokio::test]
async fn remote_bulk_can_arrive_before_the_old_close_notification() -> Result<()> {
    let mut f = Fixture::new(vp8()).await?;
    let result = tokio::time::timeout(Duration::from_secs(15), async {
        let id = f.sink;
        f.until(|f| f.driver.pairs[&id].data.senders().open()).await?;
        let pair = f.driver.pairs.get_mut(&id).unwrap();
        pair.polite = true;
        let control = pair.dc.as_ref().unwrap().0;
        let (old, channel, _) = pair.bulk.as_ref().unwrap();
        let old = *old;
        let channel = channel.clone();
        let remote = f.remote[&id].clone();
        remote.call(|engine| {
            let old = engine.channels.values()
                .find(|c| c.config.label == "piik-file")
                .and_then(|c| c.id).context("missing remote bulk")?;
            engine.rtc.direct_api().close_data_channel(old);
            Ok(())
        }).await?;
        while !channel.closed.load(Ordering::Acquire) {
            tokio::task::yield_now().await;
        }

        // Deliver the actual DCEP event before the queued close for the old binding.
        let fresh = remote.create_channel("piik-file").await?;
        ensure!(remote.offer().await?.is_none());
        let mut pending = Vec::new();
        let (replacement, installed) = loop {
            match f.events.recv().await.context("event stream ended")? {
                Event::Channel(pair, dc, installed) if pair == id && dc.label == "piik-file" => break (dc, installed),
                other => pending.push(other),
            }
        };
        f.driver.event(Event::Channel(id, replacement.clone(), installed)).await?;
        let token = f.driver.pairs[&id].bulk.as_ref().context("missing bulk")?.0;
        ensure!(token != old && !replacement.closed.load(Ordering::Acquire), "replacement refused");
        for event in pending {
            f.driver.event(event).await?;
        }
        f.driver.event(Event::Bulk(id, old, true)).await?;
        ensure!(matches!(fresh.poll().await, Some(ChannelEvent::Open)));
        f.until(|f| f.driver.pairs[&id].data.senders().open()).await?;
        let pair = &f.driver.pairs[&id];
        ensure!(pair.dc.as_ref().unwrap().0 == control);
        ensure!(pair.bulk.as_ref().unwrap().0 == token);
        crate::peer::tests::support::exchange(&replacement, &fresh, "replacement").await?;
        Ok::<_, anyhow::Error>(())
    }).await;
    f.close().await;
    result?
}

#[tokio::test]
async fn bulk_after_disconnect_reopens_without_another_plan() -> Result<()> {
    for case in ["resume", "late control", "polite", "no rooms", "failed", "no control", "never opened"] {
        bulk_reconnect_case(case).await.with_context(|| case)?;
    }
    Ok(())
}

async fn bulk_reconnect_case(case: &'static str) -> Result<()> {
    let mut f = Fixture::new(vp8()).await?;
    let result = async {
        let id = f.sink;
        f.until(|f| {
            let p = &f.driver.pairs[&id];
            p.connected() && p.data.senders().open()
        }).await?;
        let pair = &f.driver.pairs[&id];
        let state = pair.state.clone();
        let old = pair.bulk.as_ref().unwrap().0;
        ensure!(!pair.polite);
        state.store(PeerState::Disconnected as u8, Ordering::Release);
        f.driver.event(Event::State(id, PeerState::Disconnected)).await?;
        let pair = f.driver.pairs.get_mut(&id).unwrap();
        let (token, dc, _) = pair.dc.as_ref().unwrap();
        let token = *token;
        let opening = (case == "late control").then(|| {
            pair.data.bind(crate::data::Lane::Control, token, dc.clone())
        });
        match case {
            "polite" => pair.polite = true,
            "no control" => pair.data.unbind(crate::data::Lane::Control),
            _ => {}
        }
        f.driver.event(Event::Bulk(id, old, case != "never opened")).await?;
        ensure!(f.driver.pairs[&id].bulk.is_none());
        if case == "no rooms" {
            let mut plan = f.driver.pairs[&id].plan.clone();
            plan.rooms.clear();
            f.driver.apply_pair(plan).await?;
        } else if case == "failed" {
            f.driver.fail_room_data(id).await;
        }
        state.store(PeerState::Connected as u8, Ordering::Release);
        f.driver.event(Event::State(id, PeerState::Connected)).await?;
        if let Some(opening) = opening {
            ensure!(f.driver.pairs[&id].bulk.is_none());
            opening.set(true);
            f.driver.event(Event::Dc(id, Uuid::new_v4(), true)).await?;
            ensure!(f.driver.pairs[&id].bulk.is_none());
            f.driver.event(Event::Dc(id, token, true)).await?;
        } else if case != "resume" {
            ensure!(f.driver.pairs[&id].bulk.is_none());
            return Ok(());
        }
        let next = f.driver.pairs[&id].bulk.as_ref().context("bulk missing after reconnect")?.0;
        ensure!(next != old);
        f.driver.event(Event::Bulk(id, old, true)).await?;
        f.driver.event(Event::State(id, PeerState::Connected)).await?;
        ensure!(f.driver.pairs[&id].bulk.as_ref().unwrap().0 == next);
        f.until(|f| f.driver.pairs[&id].data.senders().open()).await?;
        Ok(())
    }.await;
    f.close().await;
    result
}
