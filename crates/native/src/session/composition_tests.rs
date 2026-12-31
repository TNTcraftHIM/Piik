use super::*;
use anyhow::{ensure, Context as _};
use futures_util::{stream, Sink};
use std::{
    pin::Pin,
    task::{Context, Poll},
};
#[path = "core_burst.rs"]
mod core_burst;
use core_burst::CoreBurst;

pub(super) fn create_from_fixture(policy: &RoomState) -> RoomInstall {
    let room = NewRoom::from_summary(&RoomSummary::from_policy(policy), None, None, None);
    RoomInstall::Create(room, policy.creator_id)
}

fn frames(events: &[Event]) -> Result<Vec<String>> {
    let mut images = piik_core::wire_images::StateImageEncoder::default();
    events
        .iter()
        .map(|e| images.encode(e).map_err(Into::into))
        .collect()
}

#[tokio::test]
async fn restored_host_catalog_preserves_event_order_and_expired_carrier_authority() -> Result<()> {
    let mut core = CoreBurst::new()?;
    core.browse_catalog()?;
    let events = core.recovery()?;
    let texts = frames(&events)?;
    let charged: usize = texts
        .iter()
        .map(|text| text.len() + std::mem::size_of::<Incoming>())
        .sum();
    let host_inputs = events
        .iter()
        .filter(|e| matches!(e, Event::HostInput { .. }))
        .count();
    ensure!(events.len() == 97 && host_inputs == 32);
    let restored = events
        .iter()
        .rev()
        .find_map(|event| match event {
            Event::State { state } => Some(state),
            _ => None,
        })
        .context("missing restored catalog")?;
    ensure!(restored.channel.rooms.len() == 32);
    ensure!(
        restored.channel.rooms.iter().all(|room| {
            room.reads()
                && room.reading
                && room.available
                && room.picture.as_ref().is_some_and(|picture| {
                    picture.len() >= piik_core::wire::IDENTITY_IMAGE_URL_BYTES - 3
                })
        }),
        "restored catalog lost an authorized maximum-size room picture"
    );
    ensure!(
        texts
            .iter()
            .map(|text| text.matches("data:image/png;base64,").count())
            .sum::<usize>()
            == 32
    );
    let mut reader = stream::iter(texts.into_iter().map(|s| Ok(Message::Text(s.into()))))
        .chain(stream::pending());
    let (tx, mut rx) = mpsc::channel(SIGNALING_QUEUE_BYTES / std::mem::size_of::<Incoming>() + 1);
    let mut reading = Box::pin(read_messages(&mut reader, tx));
    let terminal = match futures_util::poll!(&mut reading) {
        Poll::Pending => "pending",
        Poll::Ready(Ok(())) => "carrier_end",
        Poll::Ready(Err(error)) => return Err(error),
    };
    let queued = rx.len();
    let mut decoded = piik_core::wire_images::StateImageDecoder::default();
    let mut semaphore = None;
    let mut peak = 0;
    for (index, expected) in events.iter().take(queued).enumerate() {
        let incoming = rx.recv().await.context("missing queued Core event")?;
        if semaphore.is_none() {
            let budget = incoming._budget.semaphore().clone();
            peak = SIGNALING_QUEUE_BYTES + std::mem::size_of::<Incoming>()
                - budget.available_permits();
            semaphore = Some(budget);
        }
        ensure!(
            serde_json::to_value(decoded.decode(&incoming.text).map_err(anyhow::Error::msg)?)?
                == serde_json::to_value(expected)?,
            "Core event order changed at {index}"
        );
    }
    drop(reading);
    drop(rx);
    let returned = semaphore.as_ref().is_none_or(|s| {
        s.available_permits() == SIGNALING_QUEUE_BYTES + std::mem::size_of::<Incoming>()
    });
    ensure!(returned);
    ensure!(
        peak == charged,
        "raw input budget did not track all queued frames"
    );
    ensure!(queued==events.len() && terminal=="pending", "raw queue interrupted legitimate Core restore: admitted {queued}/{} events; aggregate {charged} bytes exceeds chosen budget {}",events.len(),SIGNALING_QUEUE_BYTES);
    // A queued authentic Welcome must not revive an already expired carrier.
    let welcome = events
        .iter()
        .find(|e| matches!(e, Event::Welcome { .. }))
        .unwrap()
        .clone();
    let state = match &welcome {
        Event::Welcome { state, .. } => state.clone(),
        _ => unreachable!(),
    };
    let mut native = session(&mut core, state);
    let mut source = stream::iter(
        frames(&[welcome])?
            .into_iter()
            .map(|s| Ok(Message::Text(s.into()))),
    );
    let (sender, mut messages) = mpsc::channel(2);
    read_messages(&mut source, sender).await?;
    let (_carrier, ended) = watch::channel(Some(
        Instant::now() - CARRIER_DRAIN_TIMEOUT - Duration::from_millis(1),
    ));
    let mut stopping = Box::pin(std::future::pending::<()>());
    let mut writer = RecordedSink::default();
    let outcome = time::timeout(
        Duration::from_secs(1),
        native.connected_messages(&mut writer, &mut messages, ended, &mut stopping, None),
    )
    .await?;
    let retained = native.live.is_some();
    native.release().await?;
    ensure!(
        !outcome? && retained && writer.messages.is_empty(),
        "queued Welcome revived expired carrier authority"
    );
    Ok(())
}

#[tokio::test]
async fn changing_native_limit_rechecks_a_file_relay_and_reports_one_refusal() -> Result<()> {
    use piik_core::{attachment::AttachmentDescriptor, file_room::FilePlan, wire::Request};
    let mut core = CoreBurst::new()?;
    let mut state = core
        .recovery()?
        .into_iter()
        .find_map(|event| match event {
            Event::Welcome { state, .. } => Some(state),
            _ => None,
        })
        .context("missing current Welcome")?;
    let mut peers = state.sessions.iter().filter(|s| s.id != core.session);
    let recipient = peers.next().context("missing recipient")?;
    let uploader = peers.next().context("missing uploader")?;
    let source = uploader.id;
    let plan = FilePlan {
        author_id: uploader.user_id,
        room_id: core.room_ids[0].clone(),
        message_seq: 1,
        attachment: AttachmentDescriptor {
            id: Uuid::new_v4(),
            name: "held.bin".into(),
            size: 1,
            media_type: String::new(),
            sha256: "0".repeat(64),
        },
        source_id: Some(source),
        upstream: Some(source),
        downstream: vec![recipient.id],
        receiving: false,
    };
    state.files = vec![
        plan.clone(),
        FilePlan {
            author_id: core.user,
            message_seq: 2,
            source_id: Some(core.session),
            upstream: None,
            ..plan.clone()
        },
    ];
    let mut native = session(&mut core, state);
    let mut writer = RecordedSink::default();
    native.set_forwarding_limit(Some(0), Some(&mut writer)).await?;
    native.set_forwarding_limit(Some(0), Some(&mut writer)).await?;
    let declines: Vec<_> = writer
        .messages
        .iter()
        .filter_map(|message| Request::parse(message.to_text().ok()?).ok())
        .filter_map(|request| match request.command {
            Command::ByteBranchRefused {
                room_id,
                target: piik_core::wire::ByteBranchTarget::File { message_seq, attachment_id, source_id },
                downstream_id,
            } => Some((
                room_id,
                message_seq,
                attachment_id,
                source_id,
                downstream_id,
            )),
            _ => None,
        })
        .collect();
    ensure!(
        declines
            == [(
                plan.room_id.clone(),
                1,
                plan.attachment.id,
                source,
                plan.downstream[0]
            )]
    );
    writer.messages.clear();
    // Reapply the same snapshot. Only the personal allowance has changed.
    for _ in 0..2 {
        native.set_forwarding_limit(Some(1), Some(&mut writer)).await?;
    }
    let wakes: Vec<_> = writer.messages.iter()
        .filter_map(|message| Request::parse(message.to_text().ok()?).ok())
        .filter_map(|request| match request.command {
            Command::ForwardingAvailable { room_id, kind } => Some((room_id, kind)),
            _ => None,
        })
        .collect();
    ensure!(wakes == [(plan.room_id.clone(), None)]);
    native.set_forwarding_limit(None, Some(&mut writer)).await?;
    ensure!(writer.messages.iter().all(|message| !message
        .to_text()
        .unwrap_or("")
        .contains("byte_branch_refused")));
    let directory = tempfile::tempdir()?;
    let mut raw = native.live.as_ref().unwrap().room.snapshot.borrow().clone().unwrap();
    let (relay_tx, relay_rx) = watch::channel(None);
    native.hosting = Some(Hosting {
        preparation: None, relay_capacity: Some(relay_tx), directory: directory.path().into(), identity: (raw.channel.id, core.user),
        commands: mpsc::channel(1).1, ready: watch::channel(None).0, desktop: None,
    });
    let linked_seq = native.forwarding_seq;
    raw.linked_forwarding = Some(piik_core::wire::LinkedForwarding {
        screen: None,
        app_session_id: core.session, limit_seq: linked_seq, limit: Some(1),
        admitted: [(piik_core::forwarding::ForwardingKind::File, plan.downstream[0])].into(),
        group_admitted: [(core.session, piik_core::forwarding::ForwardingKind::File, plan.downstream[0])].into(),
        group_selected: Default::default(),
        wake: Default::default(),
    });
    native.forwarding_limit = Some(1);
    native.state(raw.clone(), &mut writer, BTreeSet::new()).await?;
    let mut blocked_writer = RecordedSink { block_after: Some(0), ..Default::default() };
    let blocked = blocked_writer.blocked.clone();
    let (result, _response) = oneshot::channel();
    {
        let changing = native.relay_capacity(
            RelayCapacityRequest::Set { session_id: core.session, capacity: Some(0) },
            result, Some(&mut blocked_writer),
        );
        tokio::pin!(changing);
        tokio::select! {
            _ = blocked.notified() => {},
            result = &mut changing => { result?; anyhow::bail!("expected blocked site write"); },
        }
        // Cancel the blocked write after its local setting was persisted.
    }
    ensure!(Hosting::forwarding_limit(directory.path())? == Some(0));
    let published = relay_rx.borrow().clone().context("missing watch relay_capacity before blocked site write")?;
    ensure!(published.session_id == core.session && published.relay_override == Some(0)
        && published.seq == linked_seq + 1 && published.min_valid_seq == published.seq
        && published.retained == Some(BTreeSet::new()));
    let mut retained = raw.clone();
    native.live.as_mut().unwrap().forwarding_budget.apply_linked_retained(core.session, Some(0), Some(&published.local_forwarding()), &mut retained);
    ensure!(retained.files[0].downstream.is_empty() && retained.files[1].downstream == plan.downstream,
        "local forwarding did not stop before the site writer blocked");
    // A still-current but older shared grant must not reopen the withdrawn send.
    native.state(raw.clone(), &mut writer, BTreeSet::new()).await?;
    let mut replayed = raw.clone();
    native.live.as_mut().unwrap().forwarding_budget.apply_linked_retained(core.session, Some(0), Some(&published.local_forwarding()), &mut replayed);
    ensure!(replayed.files[0].downstream.is_empty() && replayed.files[1].downstream == plan.downstream);
    native.live.as_mut().unwrap().room.disconnected();
    for capacity in [0, 2] {
        let (result, response) = oneshot::channel();
        HostCommand::RelayCapacity { request: RelayCapacityRequest::Set { session_id: core.session, capacity: Some(capacity) }, result }
            .unavailable(&mut native).await?;
        let state = response.await?.map_err(anyhow::Error::msg)?;
        ensure!(state.relay_override == Some(capacity) && state.retained == Some(BTreeSet::new()));
        let room = &native.live.as_ref().unwrap().room;
        ensure!(room.snapshot.borrow().is_none());
        let files = &room.retained_forwarding.as_ref().unwrap().files;
        ensure!(files[0].downstream.is_empty() && files[1].downstream == plan.downstream);
    }
    let raised = relay_rx.borrow().clone().unwrap();
    ensure!(raised.relay_override == Some(2) && raised.seq == published.seq + 1
        && raised.min_valid_seq == published.seq && raised.retained == Some(BTreeSet::new()));
    // Replaying the pre-Off projection after 1 -> 0 -> 2 must not revive the withdrawn file relay.
    native.state(raw.clone(), &mut writer, BTreeSet::new()).await?;
    let mut after_stale = raw.clone();
    native.live.as_mut().unwrap().forwarding_budget.apply_linked_retained(core.session, Some(2), Some(&raised.local_forwarding()), &mut after_stale);
    ensure!(after_stale.files[0].downstream.is_empty() && after_stale.files[1].downstream == plan.downstream);
    ensure!(native.live.as_ref().unwrap().room.snapshot.borrow().as_ref().unwrap().files[0].downstream == plan.downstream);
    // Initial App projection lag: before Native has any matching LinkedForwarding snapshot,
    // saving a positive limit (1) must publish conservative retained=Some({}) across all pages.
    let mut lagging_raw = raw.clone();
    lagging_raw.linked_forwarding = None;
    native.live.as_mut().unwrap().local_retained = None;
    native.live.as_mut().unwrap().confirmed_retained = None;
    native.live.as_mut().unwrap().room.snapshot.send_replace(Some(lagging_raw.clone()));
    native.live.as_mut().unwrap().room.retained_forwarding = Some(lagging_raw);
    let (result, response) = oneshot::channel();
    HostCommand::RelayCapacity { request: RelayCapacityRequest::Set { session_id: core.session, capacity: Some(1) }, result }
        .unavailable(&mut native).await?;
    let lagging_state = response.await?.map_err(anyhow::Error::msg)?;
    ensure!(lagging_state.relay_override == Some(1) && lagging_state.retained == Some(BTreeSet::new()),
        "positive limit without group projection must publish conservative empty retained set");
    native.release().await?;
    Ok(())
}

#[tokio::test]
async fn same_seq_reallocation_after_positive_decrease_retires_stale_page_split() -> Result<()> {
    use piik_core::forwarding::{ForwardingBudget, ForwardingKind};
    use piik_core::wire::{FlowBinding, LinkedForwarding, PairInfo, PublicationInfo};

    let mut core = CoreBurst::new()?;
    let mut base = core.recovery()?.into_iter().find_map(|event| match event {
        Event::Welcome { state, .. } => Some(state),
        _ => None,
    }).context("missing current Welcome")?;
    let page = Uuid::new_v4();
    let peer_a = Uuid::new_v4();
    let peer_b = Uuid::new_v4();
    let speaker = Uuid::new_v4();
    let pub_a = Uuid::new_v4();
    let pub_x = Uuid::new_v4();
    let pub_y = Uuid::new_v4();
    let pub_own = Uuid::new_v4();
    let flow_a = Uuid::new_v4();
    let flow_x = Uuid::new_v4();
    let flow_y = Uuid::new_v4();
    let flow_own = Uuid::new_v4();
    let room_id = core.room_ids[0].clone();
    base.publications = vec![
        PublicationInfo { id: pub_a, session_id: speaker, kind: Kind::Voice, room_id: room_id.clone(), user_id: speaker, paused: false, screen: None, video_settings: None, audience: vec![] },
        PublicationInfo { id: pub_x, session_id: speaker, kind: Kind::Voice, room_id: room_id.clone(), user_id: speaker, paused: false, screen: None, video_settings: None, audience: vec![] },
        PublicationInfo { id: pub_y, session_id: speaker, kind: Kind::Voice, room_id: room_id.clone(), user_id: speaker, paused: false, screen: None, video_settings: None, audience: vec![] },
        PublicationInfo { id: pub_own, session_id: page, kind: Kind::Voice, room_id: room_id.clone(), user_id: core.user, paused: false, screen: None, video_settings: None, audience: vec![] },
    ];
    let make_pair = |peer_id: Uuid, outgoing: Vec<FlowBinding>| PairInfo {
        id: Uuid::new_v4(), udp_preparation: None, peer_id, can_receive_large_h264: false, can_receive_video_layers: true,
        rooms: vec![room_id.clone()], outgoing, incoming: vec![],
    };
    let contrib = |id: Uuid, publication_id: Uuid, selected: bool| FlowBinding {
        id, publication_id, input_flow_id: Some(Uuid::new_v4()), selected, presentation: false,
    };
    let own = FlowBinding { id: flow_own, publication_id: pub_own, input_flow_id: None, selected: false, presentation: false };
    let seq0_decision = LinkedForwarding {
        screen: None,
        app_session_id: core.session,
        limit_seq: 0,
        limit: Some(2),
        admitted: [(ForwardingKind::Voice, peer_a), (ForwardingKind::Voice, peer_b)].into(),
        group_admitted: [
            (page, ForwardingKind::Voice, peer_a),
            (page, ForwardingKind::Voice, peer_b),
        ].into(),
        group_selected: [(ForwardingKind::Voice, peer_a)].into(),
        wake: Default::default(),
    };

    let mut native_seq0 = base.clone();
    native_seq0.linked_forwarding = Some(seq0_decision.clone());
    let mut native = session(&mut core, native_seq0.clone());
    let directory = tempfile::tempdir()?;
    let (relay_tx, relay_rx) = watch::channel(None);
    native.hosting = Some(Hosting {
        preparation: None, relay_capacity: Some(relay_tx), directory: directory.path().into(),
        identity: (native_seq0.channel.id, core.user),
        commands: mpsc::channel(1).1, ready: watch::channel(None).0, desktop: None,
    });
    native.forwarding_limit = Some(2);
    let mut writer = RecordedSink::default();
    native.state(native_seq0, &mut writer, BTreeSet::new()).await?;

    // Page P initially admits A (voice) and B (X, Y) plus its own voice flow at limit 2 / seq 0.
    let mut page_seq0 = base.clone();
    page_seq0.linked_forwarding = Some(seq0_decision);
    page_seq0.pairs = vec![
        make_pair(peer_a, vec![contrib(flow_a, pub_a, true)]),
        make_pair(peer_b, vec![contrib(flow_x, pub_x, false), contrib(flow_y, pub_y, false), own]),
    ];
    let mut page_budget = ForwardingBudget::new(false);
    let mut initial_page = page_seq0.clone();
    page_budget.apply_linked(page, Some(2), None, &mut initial_page);
    let flows_for = |snap: &Snapshot, peer: Uuid| -> Vec<Uuid> {
        snap.pairs.iter().filter(|p| p.peer_id == peer).flat_map(|p| p.outgoing.iter().map(|f| f.id)).collect()
    };
    ensure!(flows_for(&initial_page, peer_a) == vec![flow_a]);
    ensure!(flows_for(&initial_page, peer_b) == vec![flow_x, flow_y, flow_own]);

    // Step 1: Decrease 2 -> 1 locally retains A and withdraws B; min_valid_seq stays 0.
    native.set_forwarding_limit(Some(1), Some(&mut writer)).await?;
    let local_decrease = relay_rx.borrow().clone().context("missing local decrease state")?;
    ensure!(local_decrease.seq == 1 && local_decrease.min_valid_seq == 0
        && local_decrease.retained == Some([(page, ForwardingKind::Voice, peer_a)].into()));

    // Step 2: First matching Domain confirmation at seq 1 keeps A uninterrupted and clears local_retained.
    let mut confirmed_a = base.clone();
    confirmed_a.linked_forwarding = Some(LinkedForwarding {
        screen: None,
        app_session_id: core.session,
        limit_seq: 1,
        limit: Some(1),
        admitted: [(ForwardingKind::Voice, peer_a)].into(),
        group_admitted: [(page, ForwardingKind::Voice, peer_a)].into(),
        group_selected: [(ForwardingKind::Voice, peer_a)].into(),
        wake: Default::default(),
    });
    native.state(confirmed_a, &mut writer, BTreeSet::new()).await?;
    let after_confirm_a = relay_rx.borrow().clone().context("missing first confirmation state")?;
    ensure!(after_confirm_a.seq == 1 && after_confirm_a.min_valid_seq == 0
        && after_confirm_a.retained == Some([(page, ForwardingKind::Voice, peer_a)].into()));
    ensure!(native.live.as_ref().unwrap().local_retained.is_none());
    // An uninterrupted positive decrease retains A on a page that receives the seq 1 bridge update.
    let mut page_uninterrupted = page_seq0.clone();
    let mut uninterrupted_budget = ForwardingBudget::new(false);
    uninterrupted_budget.apply_linked(page, Some(2), None, &mut page_seq0.clone());
    uninterrupted_budget.apply_linked_retained(page, Some(1), Some(&after_confirm_a.local_forwarding()), &mut page_uninterrupted);
    ensure!(flows_for(&page_uninterrupted, peer_a) == vec![flow_a],
        "uninterrupted positive decrease must keep retained A");
    ensure!(flows_for(&page_uninterrupted, peer_b) == vec![flow_own],
        "uninterrupted positive decrease must withdraw B while preserving own flow");

    // Step 3: A leaves; Domain reallocates the free slot at the SAME limit_seq == 1 to B,
    // splitting X to page P and Y to App. Native must advance min_valid_seq to 1.
    let mut reallocated_b = base.clone();
    reallocated_b.linked_forwarding = Some(LinkedForwarding {
        screen: None,
        app_session_id: core.session,
        limit_seq: 1,
        limit: Some(1),
        admitted: [(ForwardingKind::Voice, peer_b)].into(),
        group_admitted: [
            (page, ForwardingKind::Voice, peer_b),
            (core.session, ForwardingKind::Voice, peer_b),
        ].into(),
        group_selected: Default::default(),
        wake: Default::default(),
    });
    native.state(reallocated_b, &mut writer, BTreeSet::new()).await?;
    let after_realloc = relay_rx.borrow().clone().context("missing reallocated state")?;
    ensure!(after_realloc.seq == 1 && after_realloc.min_valid_seq == 1
        && after_realloc.retained == Some([
            (page, ForwardingKind::Voice, peer_b),
            (core.session, ForwardingKind::Voice, peer_b),
        ].into()));

    // Slow page P missed all intermediate snapshots and bridge states: applying only this
    // coalesced bridge update against P's stale seq 0 projection must retire X and Y while keeping own.
    let mut coalesced_page = page_seq0.clone();
    page_budget.apply_linked_retained(page, Some(1), Some(&after_realloc.local_forwarding()), &mut coalesced_page);
    ensure!(flows_for(&coalesced_page, peer_a).is_empty(), "stale A send must retire");
    ensure!(flows_for(&coalesced_page, peer_b) == vec![flow_own],
        "stale seq 0 sends X and Y to B must both retire on same-seq reallocation while own flow survives");

    // Step 4: Page P receives its own fresh seq 1 Domain snapshot granting only X to P (Y is on App).
    let mut fresh_page = base.clone();
    fresh_page.linked_forwarding = Some(LinkedForwarding {
        screen: None,
        app_session_id: core.session,
        limit_seq: 1,
        limit: Some(1),
        admitted: [(ForwardingKind::Voice, peer_b)].into(),
        group_admitted: [
            (page, ForwardingKind::Voice, peer_b),
            (core.session, ForwardingKind::Voice, peer_b),
        ].into(),
        group_selected: Default::default(),
        wake: Default::default(),
    });
    fresh_page.pairs = vec![
        make_pair(peer_b, vec![contrib(flow_x, pub_x, false), own]),
    ];
    page_budget.apply_linked(page, Some(1), Some(&after_realloc.local_forwarding()), &mut fresh_page);
    ensure!(flows_for(&fresh_page, peer_b) == vec![flow_x, flow_own],
        "page must resume only its fresh Domain-granted X (plus own flow) once seq 1 arrives");

    native.release().await?;
    Ok(())
}

#[tokio::test]
async fn capture_end_and_snapshot_preserve_a_pending_screen() -> Result<()> {
    use piik_core::wire::{PublicationInfo, Request};

    let mut core = CoreBurst::new()?;
    let mut state = core.recovery()?.into_iter().find_map(|event| match event {
        Event::Welcome { state, .. } => Some(state),
        _ => None,
    }).context("missing current Welcome")?;
    let pending = Uuid::new_v4();
    let orphan = Uuid::new_v4();
    let voice = Uuid::new_v4();
    let remote = Uuid::new_v4();
    let other = state.sessions.iter().find(|s| s.id != core.session).context("missing peer")?;
    for (id, room, session_id, user_id, kind) in [
        (pending, 0, core.session, core.user, Kind::Screen),
        (orphan, 1, core.session, core.user, Kind::Screen),
        (voice, 0, core.session, core.user, Kind::Voice),
        (remote, 0, other.id, other.user_id, Kind::Screen),
    ] {
        state.publications.push(PublicationInfo {
            id, session_id, kind, room_id: core.room_ids[room].clone(), user_id,
            paused: false, screen: None, video_settings: None, audience: vec![],
        });
    }
    let mut native = session(&mut core, state.clone());
    let mut writer = RecordedSink::default();
    let (result, caller) = oneshot::channel();
    native.pending_captures.insert("replacement".into(), PendingCapture::External(PrepareExternal {
        publication_id: pending, room_id: core.room_ids[0].clone(), replaces: None, offer: String::new(), result,
    }));
    let live = native.live.as_mut().unwrap();
    for publication_id in [pending, voice, remote] {
        live.events.process(
            NativeEvent::CaptureEnded { publication_id, error: None },
            &live.room, &live.peers, &native.pending_captures, &mut writer,
        ).await?;
    }
    ensure!(writer.messages.is_empty(), "an end retired a protected or unrelated publication");
    // A snapshot also makes the session signal for the pairs it names, in a number that
    // follows their discovery. The subject here is what it unpublishes.
    let unpublished = |writer: &RecordedSink| -> Result<Vec<Uuid>> {
        let mut ids = Vec::new();
        for frame in &writer.messages {
            let request = Request::parse(frame.to_text()?).map_err(|(_, code)| anyhow!(code))?;
            if let Command::Unpublish { publication_id, successor_watch_id } = request.command {
                ensure!(successor_watch_id.is_none());
                ids.push(publication_id);
            }
        }
        Ok(ids)
    };
    native.state(state.clone(), &mut writer, BTreeSet::new()).await?;
    ensure!(unpublished(&writer)? == [orphan]);
    drop(caller);
    state.publications.retain(|p| p.id != orphan);
    native.state(state, &mut writer, BTreeSet::new()).await?;
    ensure!(unpublished(&writer)? == [orphan, pending]);
    native.release().await
}

#[derive(Default)]
struct RecordedSink {
    messages: Vec<Message>,
    block_after: Option<usize>,
    blocked: Arc<tokio::sync::Notify>,
}
impl Sink<Message> for RecordedSink {
    type Error = tokio_tungstenite::tungstenite::Error;
    fn poll_ready(
        self: Pin<&mut Self>,
        _: &mut Context<'_>,
    ) -> Poll<std::result::Result<(), Self::Error>> {
        if self.block_after.is_some_and(|n| self.messages.len() >= n) {
            self.blocked.notify_one();
            Poll::Pending
        } else {
            Poll::Ready(Ok(()))
        }
    }
    fn start_send(
        mut self: Pin<&mut Self>,
        message: Message,
    ) -> std::result::Result<(), Self::Error> {
        self.messages.push(message);
        Ok(())
    }
    fn poll_flush(
        self: Pin<&mut Self>,
        _: &mut Context<'_>,
    ) -> Poll<std::result::Result<(), Self::Error>> {
        Poll::Ready(Ok(()))
    }
    fn poll_close(
        self: Pin<&mut Self>,
        _: &mut Context<'_>,
    ) -> Poll<std::result::Result<(), Self::Error>> {
        Poll::Ready(Ok(()))
    }
}
fn session(core: &mut CoreBurst, state: Snapshot) -> Session {
    let (commands, received) = mpsc::channel(64);
    Session {
        release_error: None,
        ingress: signaling_budget(),
        turn: None,
        local_slots: None,
        forwarding_limit: None,
        forwarding_seq: 0,
        last_decrease_seq: 0,
        min_valid_seq: 0,
        service_admission: None,
        signaling_retry: Duration::from_secs(1),
        starting_service: false,
        config: Config {
            url: "ws://owned.invalid".into(),
            origin: "http://owned.invalid".into(),
            name: "Owned Native host".into(),
            owner_key: None,
            credential: Some(core.credential.clone()),
            server_udp: None,
        },
        files: vec![],
        live: Some(Live {
            screen_copy: None,
            room_open_failures: Default::default(),
            forwarding_budget: Default::default(),
            local_retained: None,
            confirmed_retained: None,
            session: core.session,
            room: RoomTurns {
                retained_forwarding: None,
                local: core.session,
                rooms: Rooms::with_execution(
                    std::mem::take(&mut core.hosts),
                    Arc::new(tokio::sync::Semaphore::new(2)),
                ),
                snapshot: watch::channel(Some(state)).0,
            },
            peers: NativePeers::new(core.session, vec![], commands),
            events: PeerEvents::new(received),
        }),
        hosting: None,
        opening: BTreeMap::new(),
        #[cfg(feature = "capture")]
        retained: Default::default(),
        pending_captures: BTreeMap::new(),
        snapshot_jobs: Vec::new(),
        room_discovery: None,
    }
}
fn addressed_input(core: &mut CoreBurst, index: usize, name: &str) -> Result<Event> {
    let e = core.update_room(index, name);
    ensure!(
        !e.events
            .iter()
            .any(|(_, e)| matches!(e, Event::Reply { .. })),
        "room confirmation preceded actual Host storage"
    );
    e.events
        .into_iter()
        .find_map(|(to, e)| {
            (to == core.connection && matches!(e, Event::HostInput { .. })).then_some(e)
        })
        .context("missing actual HostInput")
}

#[tokio::test]
async fn cancelled_release_keeps_snapshot_join_without_repolling_closed_peers() -> Result<()> {
    let mut core = CoreBurst::new()?;
    let state = core
        .recovery()?
        .into_iter()
        .find_map(|event| match event {
            Event::Welcome { state, .. } => Some(state),
            _ => None,
        })
        .context("missing current Welcome")?;
    let mut native = session(&mut core, state);
    let live = native.live.as_mut().unwrap();
    let authority = live.room.snapshot.subscribe();
    let (hold, worker) = std::sync::mpsc::channel();
    let (entered_room, started_room) = oneshot::channel();
    live.room.rooms.post(&core.room_ids[0], true, true, move |_| {
        let _ = entered_room.send(());
        worker.recv()?;
        Ok(Box::new(|_, _| Ok(vec![])))
    })?;
    time::timeout(Duration::from_secs(2), started_room).await??;
    {
        let mut releasing = std::pin::pin!(native.release());
        ensure!(futures_util::poll!(&mut releasing).is_pending());
        ensure!(authority.borrow().is_none(), "room authority survived release while a room worker is held");
    }
    hold.send(())?;
    let mut snapshots = Vec::new();
    for room_id in ["first", "second"] {
        let cancel = Arc::new(AtomicBool::new(false));
        let (release, blocked) = std::sync::mpsc::channel();
        let (entered, started) = oneshot::channel();
        // Control only the blocking I/O wait; Session release and NativePeers are real.
        native.snapshot_jobs.push(SnapshotJob {
            room_id: room_id.into(),
            cancel: cancel.clone(),
            task: tokio::task::spawn_blocking(move || {
                let directory = tempfile::tempdir().expect("snapshot directory");
                let _ = entered.send(directory.path().to_owned());
                let _ = blocked.recv();
            }),
        });
        let directory = time::timeout(Duration::from_secs(2), started).await??;
        snapshots.push((cancel, directory, release));
    }
    time::timeout(Duration::from_secs(2), async {
        loop {
            {
                let releasing = native.release();
                tokio::pin!(releasing);
                ensure!(futures_util::poll!(&mut releasing).is_pending());
            }
            if native.live.is_none() {
                break;
            }
            tokio::task::yield_now().await;
        }
        Ok::<_, anyhow::Error>(())
    })
    .await??;
    ensure!(snapshots.iter().all(|(cancel, directory, _)| cancel.load(Ordering::Acquire) && directory.exists()));
    ensure!(native.snapshot_jobs.len() == 2);
    ensure!(native
        .snapshot_jobs
        .iter()
        .any(|job| !job.task.is_finished()));
    let mut directories = Vec::new();
    for (_, directory, release) in snapshots { directories.push(directory); release.send(())?; }
    time::timeout(Duration::from_secs(2), native.release()).await??;
    ensure!(native.live.is_none() && native.snapshot_jobs.is_empty());
    ensure!(directories.iter().all(|directory| !directory.exists()));
    Ok(())
}

#[tokio::test]
async fn stored_room_commit_precedes_reply_and_stop_discards_queued_work() -> Result<()> {
    let mut core = CoreBurst::new()?;
    let recovery = core.recovery()?;
    let state = recovery
        .iter()
        .find_map(|e| {
            if let Event::Welcome { state, .. } = e {
                Some(state.clone())
            } else {
                None
            }
        })
        .unwrap();
    // Settle real recovery sync before moving the same stored hosts to Native.
    core.settle(piik_core::Effects {
        events: recovery.into_iter().map(|e| (core.connection, e)).collect(),
        ..Default::default()
    })?;
    let mut native = session(&mut core, state);
    let mut sink = RecordedSink::default();
    let Event::HostInput { room_id, mut input } = addressed_input(&mut core, 0, "Future action")? else {
        unreachable!()
    };
    let revision = input.revision;
    let binding = input.binding_id;
    input.action = piik_core::host::HostAction::Unknown;
    native.event(Event::HostInput { room_id: room_id.clone(), input }, &mut sink).await?;
    ensure!(sink.messages.len() == 1);
    let unsupported = piik_core::wire::Request::parse(sink.messages.pop().unwrap().to_text()?)
        .map_err(|e| anyhow!("parse unsupported {e:?}"))?;
    ensure!(matches!(&unsupported.command, Command::HostUnsupported { room_id: target, binding_id, revision: rev }
        if target == &room_id && *binding_id == binding && *rev == revision));
    let refused = core.authority.handle(core.connection, unsupported, core.now);
    ensure!(refused.events.iter().any(|(_, event)| matches!(event, Event::Reply {
        request_id, result: ReplyResult::Error { code }, ..
    } if request_id == "owned-update-0" && code == "unsupported")));
    let first = addressed_input(&mut core, 0, "Committed before reply")?;
    ensure!(core.stored_name(0)? == "Owned room 0");
    native.event(first, &mut sink).await?;
    ensure!(core.stored_name(0)? == "Committed before reply");
    ensure!(sink.messages.len() == 1);
    let request = piik_core::wire::Request::parse(sink.messages[0].to_text()?)
        .map_err(|e| anyhow!("parse output {e:?}"))?;
    ensure!(matches!(request.command, Command::HostOutput { .. }));
    let confirmed = core
        .authority
        .handle(core.connection, request, core.now + 1);
    ensure!(confirmed.events.iter().any(|(_,e)|matches!(e,Event::Reply{request_id:id,result:ReplyResult::Done,..}if id=="owned-update-0")),"actual HostOutput did not confirm stored update");
    let inputs = vec![
        addressed_input(&mut core, 1, "Committed but carrier blocked")?,
        addressed_input(&mut core, 2, "Must remain queued")?,
    ];
    let texts = frames(&inputs)?;
    let mut reader = stream::iter(texts.into_iter().map(|s| Ok(Message::Text(s.into()))))
        .chain(stream::pending());
    let (tx, mut incoming) = mpsc::channel(64);
    let mut reading = Box::pin(read_messages(&mut reader, tx));
    ensure!(matches!(futures_util::poll!(&mut reading), Poll::Pending));
    // Preserve actual incoming permits, including the one held across business work.
    let first = incoming.recv().await.unwrap();
    let budget = first._budget.semaphore().clone();
    let second = incoming.recv().await.unwrap();
    let (qtx, mut queue) = mpsc::channel(2);
    qtx.send(first).await.map_err(|_| anyhow!("queue closed"))?;
    let mut blocked = RecordedSink {
        block_after: Some(1),
        ..Default::default()
    };
    let notice = blocked.blocked.clone();
    let (stop, stopped) = oneshot::channel();
    let mut stopping = Box::pin(async {
        let _ = stopped.await;
    });
    let join = Command::Join {
        app_forwarding_limit: None,
        app_forwarding_seq: 0,
        snapshot_form: Default::default(),
        can_patch_state: false,
        can_page_room_removals: false,
        version: piik_core::PRODUCT_VERSION,
        name: "Owned".into(),
        avatar: None,
        credential: None,
        owner_key: None,
        session_id: None,
        can_use_peer_transport: true,
        can_forward_strict_video: false,
        can_prepare_udp: false,
        can_receive_large_h264: false,
        can_receive_video_layers: false,
    };
    write(&mut blocked, &join, None).await?;
    let (_carrier, carrier_end) = watch::channel(None);
    {
        let mut work = Box::pin(native.connected_messages(
            &mut blocked,
            &mut queue,
            carrier_end,
            &mut stopping,
            None,
        ));
        tokio::select! {_=notice.notified()=>{},result=&mut work=>anyhow::bail!("business ended before blocked HostOutput: {result:?}"),_=time::sleep(Duration::from_secs(2))=>anyhow::bail!("HostOutput did not reach blocked writer")};
        // The second room arrives after Session has entered the blocked wire write.
        qtx.send(second)
            .await
            .map_err(|_| anyhow!("queue closed"))?;

        ensure!(core.stored_name(1)? == "Committed but carrier blocked");
        ensure!(core.stored_name(2)? == "Owned room 2");
        stop.send(()).unwrap();
        ensure!(time::timeout(Duration::from_secs(1), &mut work).await??);
    }
    ensure!(
        blocked.messages.len() == 1,
        "queued storage work or uncommitted reply escaped stop"
    );
    drop(queue);
    drop(reading);
    drop(incoming);
    ensure!(budget.available_permits() == SIGNALING_QUEUE_BYTES + std::mem::size_of::<Incoming>());
    native.release().await?;
    // Reopen from actual committed SQLite policy; no optimistic confirmation required.
    let persisted = core.stored_name(1)?;
    ensure!(persisted == "Committed but carrier blocked");
    ensure!(core.stored_name(2)? == "Owned room 2");
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancelled_release_finishes_sibling_storage_and_returns_first_error() -> Result<()> {
    let mut core = CoreBurst::new()?;
    let state = core
        .recovery()?
        .into_iter()
        .find_map(|event| match event {
            Event::Welcome { state, .. } => Some(state),
            _ => None,
        })
        .context("missing Welcome")?;
    let mut native = session(&mut core, state);
    let rooms = &mut native.live.as_mut().unwrap().room.rooms;
    let (entered, started) = oneshot::channel();
    let (resume, wait) = std::sync::mpsc::channel();
    let (settled, receipt) = oneshot::channel();

    rooms.post(&core.room_ids[1], true, false, move |host| {
        let _ = entered.send(());
        wait.recv()?;
        host.as_mut().context("missing sibling")?.delete_data()?;
        Ok(Box::new(move |_, _| {
            let _ = settled.send(());
            Ok(vec![])
        }))
    })?;
    started.await?;
    let id = core.room_ids[0].clone();
    let path = core.paths[&id].clone();
    let creator = core.user;
    rooms.post(&core.room_ids[0], true, false, move |_| {
        HostedRoom::open(&path, &id, creator)?;
        anyhow::bail!("opened a file with an active room writer")
    })?;
    // Only the other room can publish a result while the sibling is held.
    time::timeout(Duration::from_secs(2), async {
        while rooms.finished.is_empty() {
            tokio::task::yield_now().await;
        }
    })
    .await?;
    {
        let mut closing = Box::pin(native.release());
        ensure!(futures_util::poll!(&mut closing).is_pending());
    }
    resume.send(())?;
    let error = time::timeout(Duration::from_secs(3), native.release())
        .await?
        .unwrap_err();
    ensure!(error.is::<RoomStorageInUse>());
    receipt.await?;
    ensure!(native.live.is_none());
    for id in &core.room_ids[..2] {
        let lock = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(core.paths[id].with_added_extension("lock"))?;
        crate::hosted_room::try_lock_file(&lock)?;
    }
    Ok(())
}

#[tokio::test]
async fn recovery_revocation_releases_reader() -> Result<()> {
    struct NoReads;
    impl crate::byte_delivery::Reader for NoReads {
        fn read(&self, _: Uuid, _: u64, _: Option<usize>) -> Pin<Box<dyn std::future::Future<Output = Result<crate::byte_delivery::ReadResult>> + Send + '_>> {
            panic!("no watch demand")
        }
    }
    let (_core, mut native, _dir, _status, _event) = room_review_session()?;
    let live = native.live.as_ref().unwrap();
    let first = Uuid::new_v4();
    let reader = Arc::new(NoReads);
    let retired = Arc::downgrade(&reader);
    live.peers.register_watch_reader(first, reader).await?;
    assert!(retired.upgrade().is_some());
    HostCommand::RevokeWatchReader { resource_id: first }.unavailable(&mut native).await?;
    // The actor takes its inputs in order, so this registration follows the revocation.
    native.live.as_ref().unwrap().peers.register_watch_reader(Uuid::new_v4(), Arc::new(NoReads)).await?;
    assert!(retired.upgrade().is_none());
    native.release().await
}

fn room_review_session() -> Result<(
    CoreBurst,
    Session,
    tempfile::TempDir,
    watch::Receiver<Option<Result<Uuid, String>>>,
    Event,
)> {
    let mut core = CoreBurst::new()?;
    let welcome = core
        .recovery()?
        .into_iter()
        .find(|e| matches!(e, Event::Welcome { .. }))
        .context("missing state")?;
    let Event::Welcome { state, .. } = &welcome else {
        unreachable!()
    };
    let state = state.clone();
    let identity = (state.channel.id, core.user);
    let mut native = session(&mut core, state);
    let dir = tempfile::tempdir()?;
    let (ready, status) = watch::channel(None);
    let (_sender, commands) = mpsc::channel(4);
    native.hosting = Some(Hosting {
        preparation: None,
        relay_capacity: None,
        directory: dir.path().into(),
        identity,
        ready,
        commands,
        desktop: None,
    });
    Ok((core, native, dir, status, welcome))
}

async fn receive_one_room(native: &mut Session, sink: &mut RecordedSink) -> Result<()> {
    let done = time::timeout(
        Duration::from_secs(3),
        native.live.as_mut().unwrap().room.rooms.finished.recv(),
    )
    .await?
    .context("room stopped")?;
    native.finish_room(done, Some(sink)).await
}

#[tokio::test]
async fn media_cleanup_does_not_compact_a_replacement_writer() -> Result<()> {
    let (core, mut native, _dir, _ready, _welcome) = room_review_session()?;
    let room = &core.room_ids[0];
    native.live.as_mut().unwrap().room.rooms.retain(|id, _| id == room);
    native.files.clear();
    let (answer, result) = oneshot::channel();
    native.clear_media(answer);
    let rooms = &mut native.live.as_mut().unwrap().room.rooms;
    let done = time::timeout(Duration::from_secs(3), rooms.finished.recv()).await?.context("clear")?;
    ensure!(done.id == *room);
    rooms.remove(room);
    rooms.reserve(room, core.user);
    native.finish_room(done, None).await?;
    let report = time::timeout(Duration::from_secs(3), result).await??.map_err(anyhow::Error::msg)?;
    ensure!(report.cleared_rooms == 1 && report.failed_rooms == 0 && report.compaction_failures == 1);
    ensure!(!native.live.as_ref().unwrap().room.rooms.has_pending_turns());
    native.release().await
}

#[tokio::test]
async fn media_cleanup_clears_saved_copy_without_notifying_its_other_writer() -> Result<()> {
    use piik_core::{
        attachment::ImageRendition,
        history::{HistoryRequest, HistoryResult, InlineImages, MessageDraft},
        storage::Storage,
        AttachmentDescriptor,
    };
    let (core, mut native, directory, _ready, _welcome) = room_review_session()?;
    let a = core.room_ids[0].clone();
    let b = core.room_ids[1].clone();
    let live = native.live.as_mut().unwrap();
    live.room.rooms.retain(|id, _| id == &a);
    let mut view = live.room.snapshot.borrow().as_ref().unwrap().clone();
    let current_writer = Uuid::new_v4();
    let room = view
        .channel
        .rooms
        .iter_mut()
        .find(|room| room.id == b)
        .unwrap();
    room.delivery = Some(RoomDelivery {
        host_session_id: current_writer,
        binding_id: Uuid::new_v4(),
    });
    live.room.snapshot.send_replace(Some(view));
    let local_path = directory.path().join("dormant.sqlite");
    let policy = RoomState::new(
        b.clone(),
        "Dormant".into(),
        Default::default(),
        core.user,
        RoomAccess::Public,
        false,
        None,
    )
    .map_err(anyhow::Error::msg)?;
    drop(HostedRoom::create(&local_path, policy)?);
    let file = AttachmentDescriptor {
        id: Uuid::new_v4(),
        name: "sample.gif".into(),
        media_type: "image/gif".into(),
        size: 6,
        sha256: "a".repeat(64),
    };
    let draft = MessageDraft::new(
        core.user,
        "first".into(),
        "kept".into(),
        vec![file.clone()],
        BTreeMap::from([(
            file.id,
            ImageRendition {
                data: "R0lGODlh".into(),
                media_type: "image/gif".into(),
                width: 1,
                height: 1,
            },
        )]),
        vec![],
        None,
        1,
    )
    .map_err(anyhow::Error::msg)?;
    let mut db = Storage::open_existing(&local_path).map_err(storage_error)?;
    db.history(&HistoryRequest::Send {
        room_id: b.clone(),
        draft,
    })
    .map_err(anyhow::Error::msg)?;
    drop(db);
    native.files.push(RoomFile {
        id: b.clone(),
        path: local_path.clone(),
        bootstrap: false,
        name: String::new(),
    });
    let (answer, response) = oneshot::channel();
    native.clear_media(answer);
    let mut sink = RecordedSink::default();
    for _ in 0..2 {
        receive_one_room(&mut native, &mut sink).await?;
    }
    let report = response.await?.map_err(anyhow::Error::msg)?;
    ensure!(report.cleared_rooms == 2 && report.failed_rooms == 0 && report.cache_failures == 0);
    ensure!(sink
        .messages
        .iter()
        .all(|msg| !msg.to_text().unwrap_or("").contains(&b)));
    let mut db = Storage::open_existing(&local_path).map_err(storage_error)?;
    let HistoryResult::Page { messages, .. } = db
        .history(&HistoryRequest::Read {
            room_id: b.clone(),
            before: None,
            inline_images: InlineImages::Full,
        })
        .map_err(anyhow::Error::msg)?
    else {
        bail!("expected history")
    };
    ensure!(messages[0].message.inline_images.is_empty() && messages[0].message.text == "kept");
    ensure!(!native.live.as_ref().unwrap().room.rooms.contains_key(&b));
    native.release().await
}

#[tokio::test]
async fn open_and_snapshot_failures_return_codes_without_platform_details() -> Result<()> {
    let (core, mut native, dir, _ready, _welcome) = room_review_session()?;
    let mut sink = RecordedSink::default();
    let id = Uuid::new_v4().to_string();
    let policy = RoomState::new(id.clone(), "Fixture".into(), Default::default(),
        core.user, RoomAccess::Private, true, None).unwrap();
    let path = dir.path().join(format!("{id}.sqlite"));
    // A directory in place of the lock file gives a real I/O failure even as root.
    let lock = path.with_added_extension("lock");
    std::fs::create_dir(&lock)?;
    let (send, reply) = oneshot::channel();
    native.open_room(create_from_fixture(&policy), send)?;
    receive_one_room(&mut native, &mut sink).await?;
    ensure!(matches!(reply.await?, Err(OpenRoomError::Operation(code)) if code == "storage_failed"));
    ensure!(!native.live.as_ref().unwrap().room.rooms.contains_key(&id));
    std::fs::remove_dir(&lock)?;

    // Opening an existing directory as the SQLite file must not echo the SQLite path.
    std::fs::create_dir(&path)?;
    let (send, reply) = oneshot::channel();
    native.open_room(create_from_fixture(&policy), send)?;
    receive_one_room(&mut native, &mut sink).await?;
    ensure!(matches!(reply.await?, Err(OpenRoomError::Operation(code)) if code == "storage_failed"));
    std::fs::remove_dir(&path)?;

    let host = HostedRoom::create(&path, policy.clone())?;
    let (send, reply) = oneshot::channel();
    native.open_room(create_from_fixture(&policy), send)?;
    receive_one_room(&mut native, &mut sink).await?;
    ensure!(matches!(reply.await?, Err(OpenRoomError::Operation(code)) if code == "room_storage_in_use"));
    native.live.as_mut().unwrap().room.rooms.insert(id.clone(), host);
    std::fs::write(dir.path().join("tmp"), b"occupied")?;
    let (result, response) = oneshot::channel();
    native.snapshot_room(SnapshotRoom { room_id: id, creator: None, own_credential: None, result }).await;
    receive_one_room(&mut native, &mut sink).await?;
    ensure!(matches!(time::timeout(Duration::from_secs(3), response).await??, Err(code) if code == "storage_failed"));
    native.release().await
}

#[tokio::test]
async fn new_room_settings_rejection_precedes_installation() -> Result<()> {
    let (core, mut native, dir, _ready, _welcome) = room_review_session()?;
    let mut sink = RecordedSink::default();
    for (setting, reason) in [
        (serde_json::json!({"password": "a".repeat(129)}), "invalid_room_password"),
        (serde_json::json!({"picture": "invalid"}), "invalid_identity_image"),
    ] {
        let id = Uuid::new_v4().to_string();
        let mut room = serde_json::json!({"id":id,"name":"Fixture","icon":"couch","access":"private","hidden":false});
        room.as_object_mut().unwrap().extend(setting.as_object().unwrap().clone());
        let (reply, response) = oneshot::channel();
        native.open_room(RoomInstall::Create(serde_json::from_value(room)?, core.user), reply)?;
        receive_one_room(&mut native, &mut sink).await?;
        ensure!(matches!(response.await?, Err(OpenRoomError::RejectedSettings(actual)) if actual == reason));
        ensure!(!dir.path().join(format!("{id}.sqlite")).try_exists()?);
        ensure!(!native.live.as_ref().unwrap().room.rooms.contains_key(&id));
    }
    native.release().await
}

#[tokio::test]
async fn room_review_retired_ack_replies_only_to_the_original_opener() -> Result<()> {
    let (core, mut native, _dir, _ready, _welcome) = room_review_session()?;
    let id = Uuid::new_v4().to_string();
    let policy = RoomState::new(
        id.clone(),
        "test".into(),
        Default::default(),
        core.user,
        RoomAccess::Public,
        false,
        None,
    )
    .map_err(anyhow::Error::msg)?;
    let mut sink = RecordedSink::default();
    let (reply, mut old) = oneshot::channel();
    native.open_room(create_from_fixture(&policy), reply)?;
    receive_one_room(&mut native, &mut sink).await?;
    let registration = native.opening[&id].request_id.clone();
    native
        .route_event(
            Event::HostBound {
                room_id: id.clone(),
                binding_id: Uuid::new_v4(),
            },
            &mut sink,
        )
        .await?;
    receive_one_room(&mut native, &mut sink).await?;
    let (resume, wait) = std::sync::mpsc::channel();
    let (entered, started) = oneshot::channel();
    native
        .live
        .as_mut()
        .unwrap()
        .room
        .rooms
        .post(&id, true, false, move |_| {
            let _ = entered.send(());
            wait.recv()?;
            Ok(Box::new(|_, _| Ok(vec![])))
        })?;
    started.await?;
    native
        .route_event(
            Event::Reply { request_id: registration.clone(), room_id: None, result: ReplyResult::Done },
            &mut sink,
        )
        .await?;
    let state = native
        .live
        .as_ref()
        .unwrap()
        .room
        .snapshot
        .borrow()
        .clone()
        .unwrap();
    native
        .route_event(Event::State { state }, &mut sink)
        .await?;
    let (reply, mut new) = oneshot::channel();
    native.open_room(create_from_fixture(&policy), reply)?;
    resume.send(())?;
    // Process the held turn, stale Ack, and replacement open before asking the new writer to bind.
    for _ in 0..3 {
        receive_one_room(&mut native, &mut sink).await?;
    }
    ensure!(
        matches!(old.try_recv(),Ok(Err(code)) if code.reason()=="room_unavailable"),
        "retired registration still owns the old opener"
    );
    ensure!(matches!(
        new.try_recv(),
        Err(oneshot::error::TryRecvError::Empty)
    ));
    let next = native.opening[&id].request_id.clone();
    ensure!(next != registration);
    native
        .route_event(
            Event::HostBound {
                room_id: id.clone(),
                binding_id: Uuid::new_v4(),
            },
            &mut sink,
        )
        .await?;
    native
        .route_event(Event::Reply { request_id: next, room_id: None, result: ReplyResult::Done }, &mut sink)
        .await?;
    for _ in 0..2 {
        receive_one_room(&mut native, &mut sink).await?;
    }
    ensure!(new.await?.map_err(anyhow::Error::msg)?.id == id);
    native.release().await
}

#[tokio::test]
async fn room_review_failing_reservation_releases_last_ready_waiter() -> Result<()> {
    let (core, mut native, dir, ready, _welcome) = room_review_session()?;
    let id = Uuid::new_v4().to_string();
    let policy = RoomState::new(
        id.clone(),
        "other writer".into(),
        Default::default(),
        core.user,
        RoomAccess::Public,
        false,
        None,
    )
    .map_err(anyhow::Error::msg)?;
    let _other_writer =
        HostedRoom::create(&dir.path().join(format!("{id}.sqlite")), policy.clone())?;
    let mut sink = RecordedSink::default();
    let (reply, result) = oneshot::channel();
    native.open_room(create_from_fixture(&policy), reply)?;
    native
        .route_event(
            Event::HostBound {
                room_id: core.room_ids[0].clone(),
                binding_id: Uuid::new_v4(),
            },
            &mut sink,
        )
        .await?;
    // Both turns are posted. Deliver the successful bind first, whichever task completed first.
    let rooms = &mut native.live.as_mut().unwrap().room.rooms;
    let a = rooms.finished.recv().await.unwrap();
    let b = rooms.finished.recv().await.unwrap();
    let (bind, failed) = if a.id == id { (b, a) } else { (a, b) };
    native.finish_room(bind, Some(&mut sink)).await?;
    ensure!(ready.borrow().is_none());
    native.finish_room(failed, Some(&mut sink)).await?;
    ensure!(result.await?.is_err());
    ensure!(
        matches!(&*ready.borrow(), Some(Ok(_))),
        "last reservation disappeared without publishing ready"
    );
    native.release().await
}

#[tokio::test]
async fn room_review_fresh_welcome_settles_saved_registration_when_open_fails() -> Result<()> {
    let (core, mut native, dir, ready, mut welcome) = room_review_session()?;
    let id = Uuid::new_v4().to_string();
    let policy = RoomState::new(
        id.clone(),
        "stored".into(),
        Default::default(),
        core.user,
        RoomAccess::Public,
        false,
        None,
    )
    .map_err(anyhow::Error::msg)?;
    let mut sink = RecordedSink::default();
    let (reply, mut pending) = oneshot::channel();
    native.open_room(create_from_fixture(&policy), reply)?;
    receive_one_room(&mut native, &mut sink).await?;
    ensure!(native.opening.contains_key(&id));
    native.release().await?;
    let _taken = HostedRoom::open(&dir.path().join(format!("{id}.sqlite")), &id, core.user)?;
    let Event::Welcome { state, .. } = &mut welcome else {
        unreachable!()
    };
    let mut entry = state.channel.rooms[0].clone();
    entry.id = id.clone();
    entry.creator_id = core.user;
    state.channel.rooms = vec![entry];
    native.route_event(welcome, &mut sink).await?;
    ensure!(matches!(
        pending.try_recv(),
        Err(oneshot::error::TryRecvError::Empty)
    ));
    receive_one_room(&mut native, &mut sink).await?;
    ensure!(matches!(pending.try_recv(),Ok(Err(code)) if code.reason()=="room_unavailable"));
    ensure!(!native.opening.contains_key(&id) && matches!(&*ready.borrow(), Some(Ok(_))));
    native.release().await
}

#[tokio::test]
async fn confirmed_registration_replies_locally_after_its_carrier_disconnects() -> Result<()> {
    let (mut core, mut native, _directory, _ready, _welcome) = room_review_session()?;
    let id = core.room_ids[0].clone();
    let (summary, installation) = {
        let host = piik_core::StoredRoomHost::open(&core.paths[&id]).map_err(anyhow::Error::from_boxed)?;
        (host.summary(), host.installation())
    };
    let (result, reply) = oneshot::channel();
    let writes = native.register_room(summary, installation, None, false, OpeningReply::new(None, result, None));
    let [(register, request_id)] = writes
        .try_into()
        .map_err(|_| anyhow!("expected one registration"))?;
    let addressed = core.command(register, request_id.clone()).events;
    let mut wire = RecordedSink::default();
    let mut sync = None;
    let mut confirmed = false;
    for (to, event) in addressed {
        if to != core.connection {
            continue;
        }
        let bound = matches!(&event, Event::HostBound { room_id, .. } if room_id == &id);
        let input = matches!(&event, Event::HostInput { room_id, .. } if room_id == &id);
        let ack = matches!(&event, Event::Reply {request_id: returned, result: ReplyResult::Done, ..} if Some(returned) == request_id.as_ref());
        native.route_event(event, &mut wire).await?;
        if bound {
            receive_one_room(&mut native, &mut wire).await?;
        }
        if input {
            // Holding the preceding Sync completion keeps this room's Ack query queued.
            sync = native
                .live
                .as_mut()
                .unwrap()
                .room
                .rooms
                .finished
                .recv()
                .await;
        }
        if ack {
            confirmed = true;
            break;
        }
    }
    ensure!(confirmed && !native.opening.contains_key(&id));
    native.live.as_mut().unwrap().room.disconnected();
    native
        .finish_room(sync.context("missing Core Sync")?, None)
        .await?;
    let queried = time::timeout(
        Duration::from_secs(3),
        native.live.as_mut().unwrap().room.rooms.finished.recv(),
    )
    .await?
    .context("missing Ack query")?;
    native.finish_room(queried, None).await?;
    ensure!(native.live.as_ref().unwrap().room.rooms[&id]
        .binding()
        .is_some());
    ensure!(reply.await?.map_err(anyhow::Error::msg)?.id == id);
    native.release().await
}

#[tokio::test]
async fn streamless_preparation_snapshot_follows_room_publication_and_binding() -> Result<()> {
    use piik_core::wire::{FlowBinding, PairInfo, PublicationInfo, UdpPreparation};
    let (core, mut native, _directory, _ready, _welcome) = room_review_session()?;
    let a = &core.room_ids[0];
    let b = &core.room_ids[1];
    let live = native.live.as_mut().unwrap();
    let snapshot = live.room.snapshot.clone();
    let mut view = snapshot.borrow().as_ref().unwrap().clone();
    for room in &mut view.channel.rooms {
        room.available = true;
        room.can = vec![piik_core::wire::Permission::Read];
        room.delivery = Some(RoomDelivery { host_session_id: core.session, binding_id: Uuid::new_v4() });
    }
    let peer = Uuid::new_v4();
    let screen = PublicationInfo {
        id: Uuid::new_v4(), room_id: a.clone(), session_id: peer, user_id: core.user,
        kind: Kind::Voice, screen: None, paused: false, audience: vec![], video_settings: None,
    };
    let other = PublicationInfo { id: Uuid::new_v4(), room_id: b.clone(), ..screen.clone() };
    let pair = PairInfo {
        id: Uuid::new_v4(), peer_id: peer, udp_preparation: Some(UdpPreparation(Uuid::nil())),
        can_receive_large_h264: false,
        can_receive_video_layers: false, rooms: vec![a.clone(), b.clone()],
        incoming: [&screen, &other].map(|publication| FlowBinding {
            id: Uuid::new_v4(), publication_id: publication.id, input_flow_id: None,
            presentation: false, selected: true,
        }).into(), outgoing: vec![],
    };
    view.channel.rooms.iter_mut().find(|room| &room.id == b).unwrap().can.clear();
    view.pairs = vec![pair];
    view.publications = vec![screen.clone(), other.clone()];
    snapshot.send_replace(Some(view.clone()));
    let first = tokio::net::UdpSocket::bind("127.0.0.1:0").await?;
    let second = tokio::net::UdpSocket::bind("127.0.0.1:0").await?;
    let ice = crate::peer::IceServer {
        urls: vec![format!("stun:{}", first.local_addr()?), format!("stun:{}", second.local_addr()?)],
        username: String::new(), credential: String::new(),
    };
    live.peers.close().await?;
    let (commands, events) = mpsc::channel(64);
    live.peers = NativePeers::with_input(core.session, vec![ice], commands, snapshot.subscribe(), None, None);
    let (updates, mut attempts) = watch::channel(Vec::new());
    live.peers.observe_preparation(updates).await?;
    live.events.commands = events;
    live.events.pairs.insert(view.pairs[0].id);
    live.peers.update(view.pairs.clone(), view.publications.clone(), vec![], vec![]).await?;
    let attempts_json = serde_json::to_value(&*attempts.wait_for(|rows| !rows.is_empty()).await?)?;
    ensure!(attempts_json.as_array().unwrap().len() == 1);
    ensure!(attempts_json[0]["flowId"] == view.pairs[0].incoming[0].id.to_string());
    ensure!(attempts_json[0]["publicationId"] == screen.id.to_string() && attempts_json[0]["state"] == "running");
    let signal = piik_core::wire::Signal {
        picture: None,
        udp: Some(piik_core::wire::UdpSignal::Unavailable {}), candidate: None, description: None,
        tracks: None, resync: None, exchange_id: Some(view.pairs[0].udp_preparation.unwrap().0),
    };
    native.live.as_ref().unwrap().peers.signal(view.pairs[0].id, signal).await?;
    time::timeout(Duration::from_secs(2), attempts.wait_for(|rows| {
        serde_json::to_value(rows).is_ok_and(|rows| rows[0]["state"] == "unsuccessful")
    })).await??;
    let replacement = Uuid::new_v4();
    snapshot.send_modify(|view| {
        let room = view.as_mut().unwrap().channel.rooms.iter_mut().find(|room| &room.id == a).unwrap();
        room.delivery.as_mut().unwrap().binding_id = replacement;
    });
    {
        let latest = time::timeout(Duration::from_secs(2), attempts.wait_for(|rows| {
            rows.iter().any(|row| row.binding_id == replacement)
        })).await??;
        ensure!(latest.len() == 1 && latest[0].room_id == *a && latest[0].publication_id == screen.id);
    }
    snapshot.send_modify(|view| {
        view.as_mut().unwrap().channel.rooms.iter_mut().find(|room| &room.id == a).unwrap().can.clear();
    });
    time::timeout(Duration::from_secs(2), attempts.wait_for(|rows| rows.is_empty())).await??;
    native.live.as_mut().unwrap().peers.close().await?;
    Ok(())
}

#[tokio::test]
async fn cancelled_candidate_write_preserves_only_unsent_current_ice() -> Result<()> {
    let pair = Uuid::new_v4();
    let mut candidates = PeerEvents::new(mpsc::channel(1).1);
    candidates.pairs.insert(pair);
    let event = |pair_id, generation: &str| NativeEvent::Command(Command::Signal {
        pair_id,
        payload: piik_core::wire::Signal {
            picture: None, udp: None, description: None, tracks: None, resync: None, exchange_id: None,
            candidate: Some(piik_core::wire::Candidate {
                origin: None, candidate: Some("candidate:1 1 udp 1 192.0.2.1 50000 typ host".into()),
                sdp_mid: Some("0".into()), sdp_m_line_index: None, username_fragment: Some(generation.into()),
            }),
        },
    });
    let mut sink = RecordedSink::default();
    candidates.collect(event(pair, "sent"), Some(&mut sink)).await?;
    candidates.collect(event(Uuid::new_v4(), "retired"), Some(&mut sink)).await?;
    assert_eq!(sink.messages.len(), 1);
    sink.block_after = Some(1);
    {
        let write = candidates.collect(event(pair, "closing"), Some(&mut sink));
        assert!(futures_util::poll!(Box::pin(write)).is_pending());
    }
    candidates.collect(event(pair, "offline"), None).await?;
    candidates.collect(event(pair, "closing"), None).await?;
    candidates.offline.insert(pair);
    sink.block_after = None;
    candidates.collect(event(pair, "peer-offline"), Some(&mut sink)).await?;
    assert_eq!(sink.messages.len(), 1);
    assert!(candidates.take_ready().is_empty());
    candidates.offline.remove(&pair);
    let replay = candidates.take_ready();
    assert!(candidates.take_ready().is_empty());
    let generations: Vec<_> = replay.iter().map(|(_, signal)| {
        signal.candidate.as_ref().unwrap().username_fragment.as_deref().unwrap()
    }).collect();
    assert_eq!(generations, ["closing", "offline", "peer-offline"]);
    Ok(())
}

#[tokio::test]
async fn resumed_pairs_replay_their_current_offline_candidates() -> Result<()> {
    use piik_core::wire::{PairInfo, Request};
    let mut core = CoreBurst::new()?;
    let mut welcome = core.recovery()?.into_iter()
        .find(|event| matches!(event, Event::Welcome { .. })).context("missing welcome")?;
    let Event::Welcome { state, .. } = &mut welcome else { unreachable!() };
    let mut session = session(&mut core, state.clone());
    let plans: Vec<_> = (0..5).map(|_| PairInfo {
        id: Uuid::new_v4(), peer_id: Uuid::new_v4(), udp_preparation: None,
        can_receive_large_h264: false,
        can_receive_video_layers: false, rooms: vec![], incoming: vec![], outgoing: vec![],
    }).collect();
    // The fixed transport reports both the bound address and the configured mapping.
    let bindings: Vec<_> = (0..16).map(|i| (
        ([127, 0, 0, 1], 0).into(), Some(([127, 0, 0, 1], 31_000 + i).into())
    )).collect();
    let live = session.live.as_mut().unwrap();
    live.peers.close().await?;
    let (commands, events) = mpsc::channel(64);
    live.peers = NativePeers::with_input(core.session, vec![], commands, live.room.snapshot.subscribe(),
        None, Some(crate::peer::server_udp::ServerUdp::bind(&bindings)?));
    live.events.commands = events;
    live.events.pairs = plans.iter().map(|p| p.id).collect();
    live.peers.update(plans.clone(), vec![], vec![], vec![]).await?;
    let mut expected = Vec::new();
    time::timeout(Duration::from_secs(5), async {
        while expected.len() < plans.len() * bindings.len() * 2 {
            let event = session.live.as_mut().unwrap().events.commands.recv().await.context("peer ended")?;
            if let NativeEvent::Command(Command::Signal { pair_id, payload }) = &event {
                if let Some(ice) = &payload.candidate {
                    expected.push((*pair_id, ice.candidate.clone().unwrap()));
                }
            }
            session.offline_peer(Some(event)).await?;
        }
        anyhow::Ok(())
    }).await??;

    // An interrupted Welcome must not take ICE while the peer input queue is full.
    {
        use futures_util::FutureExt;
        let live = session.live.as_mut().unwrap();
        let mut held = Vec::new();
        while let Some(slot) = live.peers.reserve_resync().now_or_never() {
            held.push(slot?);
        }
        assert!(!held.is_empty());
        let mut sink = RecordedSink::default();
        assert!(live.resync(&session.pending_captures, &mut sink).now_or_never().is_none());
        assert_eq!(live.events.held.len(), expected.len());
    }
    let retired = expected[0].0;
    state.pairs = plans.into_iter().filter(|p| p.id != retired).collect();
    expected.retain(|(id, _)| *id != retired);
    // One peer returns after our Welcome. Its resync releases just its held batch.
    let later = state.pairs[0].id;
    let mut remote = state.sessions[0].clone();
    remote.id = state.pairs[0].peer_id;
    remote.online = false;
    state.sessions.push(remote);
    expected.sort_by_key(|(id, _)| *id == later);
    let mut sink = RecordedSink::default();
    session.route_event(welcome, &mut sink).await?;
    let queued = &session.live.as_ref().unwrap().events.held;
    assert_eq!(queued.len(), expected.iter().filter(|(id, _)| *id == later).count());
    assert!(queued.iter().all(|(id, _)| *id == later));
    for _ in 0..2 {
        session.route_event(Event::Signal {
            pair_id: later,
            payload: piik_core::wire::Signal {
                picture: None, udp: None, description: None, tracks: None, candidate: None,
                resync: Some(true), exchange_id: None,
            },
        }, &mut sink).await?;
    }
    let live = session.live.as_mut().unwrap();
    let written = sink.messages.iter().filter_map(|m| Request::parse(m.to_text().ok()?).ok())
        .map(|r| r.command);
    let queued = std::iter::from_fn(|| live.events.commands.try_recv().ok()).filter_map(|e| match e {
        NativeEvent::Command(command) => Some(command), _ => None,
    });
    let replayed: Vec<_> = written.chain(queued).filter_map(|command| match command {
        Command::Signal { pair_id, payload } => Some((pair_id, payload.candidate?.candidate?)),
        _ => None,
    }).collect();
    ensure!(live.events.held.is_empty());
    live.peers.close().await?;
    ensure!(replayed == expected, "replayed {} of {} current candidates", replayed.len(), expected.len());
    Ok(())
}

#[tokio::test]
async fn a_resumed_session_does_not_send_a_refusal_for_its_lost_connection() -> Result<()> {
    use piik_core::wire::{PairInfo, Request, UdpPreparation, UdpSignal};
    let mut core = CoreBurst::new()?;
    let mut welcome = core.recovery()?.into_iter()
        .find(|e| matches!(e, Event::Welcome { .. })).context("missing state")?;
    let Event::Welcome { state, session_id, .. } = &mut welcome else { unreachable!() };
    ensure!(*session_id == core.session, "the welcome does not resume the fixture's session");
    let mut native = session(&mut core, state.clone());
    let granted = |id| PairInfo {
        id, peer_id: Uuid::new_v4(), udp_preparation: Some(UdpPreparation(Uuid::new_v4())),
        can_receive_large_h264: false,
        can_receive_video_layers: false, rooms: vec![], incoming: vec![], outgoing: vec![],
    };
    // The pair the connection carried when it was lost.
    let carried = granted(Uuid::new_v4());
    {
        let live = native.live.as_mut().unwrap();
        live.events.pairs.insert(carried.id);
        live.peers.update(vec![carried.clone()], vec![], vec![], vec![]).await?;
        while live.events.commands.try_recv().is_ok() {}
    }
    // The resumed session's welcome keeps it and plans a new one.
    let renewed = PairInfo { udp_preparation: Some(UdpPreparation(Uuid::new_v4())), ..carried.clone() };
    let planned = granted(Uuid::new_v4());
    state.pairs = vec![renewed.clone(), planned.clone()];
    let mut sink = RecordedSink::default();
    native.route_event(welcome, &mut sink).await?;
    let live = native.live.as_mut().unwrap();
    let queued = std::iter::from_fn(|| live.events.commands.try_recv().ok()).filter_map(|event| match event {
        NativeEvent::Command(command) => Some(command),
        _ => None,
    });
    let written = sink.messages.iter().filter_map(|message| Request::parse(message.to_text().ok()?).ok())
        .map(|request| request.command);
    let told: Vec<_> = written.chain(queued).filter_map(|command| match command {
        Command::Signal { pair_id, payload } if matches!(payload.udp, Some(UdpSignal::Unavailable {})) => Some((pair_id, payload.exchange_id)),
        _ => None,
    }).collect();
    ensure!(told.len() == 2, "expected one refusal for each grant in Welcome, got {told:?}");
    for plan in [renewed, planned] {
        ensure!(told.contains(&(plan.id, plan.udp_preparation.map(|grant| grant.0))), "unexpected refusals {told:?}");
    }
    native.live.as_mut().unwrap().peers.close().await?;
    Ok(())
}

#[tokio::test]
async fn native_service_welcome_keeps_forwarded_screens_on_auto() -> Result<()> {
    use piik_core::wire::{FlowBinding, PairInfo, PublicationInfo};

    let (core, mut native, _directory, _ready, mut welcome) = room_review_session()?;
    native.release_network().await?;
    let (admission, mut admitted) = mpsc::channel(1);
    native.service_admission = Some(admission);
    let Event::Welcome { connection_id, state, .. } = &mut welcome else {
        anyhow::bail!("missing real Core Welcome");
    };
    let connection = *connection_id;
    let publication = Uuid::new_v4();
    let room = core.room_ids[0].clone();
    let upstream = Uuid::new_v4();
    state.publications.push(PublicationInfo {
        id: publication,
        session_id: Uuid::new_v4(),
        user_id: Uuid::new_v4(),
        room_id: room.clone(),
        kind: Kind::Screen,
        screen: None,
        paused: false,
        audience: vec![],
        video_settings: None,
    });
    state.pairs = (1..=3).map(|n| PairInfo {
        id: Uuid::from_u128(n),
        peer_id: Uuid::new_v4(),
        outgoing: vec![FlowBinding {
            id: Uuid::from_u128(n + 10),
            publication_id: publication,
            input_flow_id: Some(upstream),
            selected: true,
            presentation: false,
        }],
        incoming: vec![],
        rooms: vec![],
        udp_preparation: None,
        can_receive_large_h264: false,
        can_receive_video_layers: false,
    }).collect();

    // The service can carry the grant without becoming a private-room reader.
    let mut public_state = state.clone();
    let summary = public_state.channel.rooms.iter_mut().find(|r| r.id == room)
        .context("missing owned room")?;
    summary.relay_capacity = Some(1);
    state.channel.rooms.clear();
    let register = async {
        let (service, ack) = admitted.recv().await.context("missing registered service")?;
        ensure!(service.session_id == core.session && service.connection_id == connection);
        ack.send(()).map_err(|_| anyhow!("Native service registration canceled"))
    };
    let mut writer = RecordedSink::default();
    let (state_result, register_result) =
        tokio::join!(native.route_event(welcome, &mut writer), register);
    state_result?;
    register_result?;
    let budget = &native.live.as_ref().context("missing Native service")?.forwarding_budget;
    let pending = budget.pending_screen_copy().context("service private projection bypassed Auto")?;
    assert_eq!(pending.flow_id, Uuid::from_u128(13));

    native.route_event(Event::State { state: public_state }, &mut writer).await?;
    let budget = &native.live.as_ref().context("missing Native service")?.forwarding_budget;
    assert_eq!(budget.pending_screen_copy(), Some(pending),
        "a room manual default must not replace the site's existing Auto demand");
    native.release().await
}

#[tokio::test]
async fn private_app_transport_keeps_voice_and_file_until_their_last_grants_end() -> Result<()> {
    use piik_core::{
        attachment::AttachmentDescriptor,
        file_room::FilePlan,
        wire::{FlowBinding, PairInfo, PublicationInfo},
    };

    let (_, mut native, _directory, _ready, mut welcome) = room_review_session()?;
    native.release_network().await?;
    let Event::Welcome { state, session_id, .. } = &mut welcome else {
        anyhow::bail!("missing room fixture Welcome");
    };
    let local = *session_id;
    let participants: Vec<_> = state.sessions.iter().filter(|peer| peer.id != local).take(2).cloned().collect();
    ensure!(participants.len() == 2);
    let room = "private-helper";
    let upstream = participants[0].id;
    let downstream = participants[1].id;
    let screen = Uuid::new_v4();
    let voice = Uuid::new_v4();
    state.channel.rooms.clear();
    state.voice.clear();
    state.publications = [(screen, Kind::Screen), (voice, Kind::Voice)].into_iter()
        .map(|(id, kind)| PublicationInfo {
            id, kind, room_id: room.into(), session_id: upstream,
            user_id: participants[0].user_id, screen: None, paused: false,
            audience: vec![], video_settings: None,
        }).collect();
    let incoming = |publication_id| FlowBinding {
        id: Uuid::new_v4(), publication_id, input_flow_id: None,
        selected: true, presentation: false,
    };
    let outbound = |input: FlowBinding| FlowBinding {
        id: Uuid::new_v4(), input_flow_id: Some(input.id), ..input
    };
    let screen_input = incoming(screen);
    let voice_input = incoming(voice);
    let pair = |peer_id, incoming, outgoing| PairInfo {
        id: Uuid::new_v4(), peer_id, incoming, outgoing,
        rooms: vec![room.into()], udp_preparation: None, can_receive_large_h264: false, can_receive_video_layers: false,
    };
    state.pairs = vec![
        pair(upstream, vec![screen_input, voice_input], vec![]),
        pair(downstream, vec![], vec![outbound(screen_input), outbound(voice_input)]),
    ];
    state.files = vec![FilePlan {
        author_id: participants[0].user_id,
        room_id: room.into(), message_seq: 1,
        attachment: AttachmentDescriptor {
            id: Uuid::new_v4(), name: "test.bin".into(), size: 1,
            media_type: String::new(), sha256: "0".repeat(64),
        },
        source_id: Some(upstream), upstream: Some(upstream), downstream: vec![downstream],
        receiving: false,
    }];
    let mut projection = state.clone();
    let mut writer = RecordedSink::default();


    native.route_event(welcome, &mut writer).await?;
    let live = native.live.as_ref().context("missing Native helper")?;
    let before: BTreeMap<_, _> = live.peers.connection_metrics(room.into(), None).await?.into_iter()
        .map(|pc| (pc.pair_id, pc.connection_id)).collect();
    ensure!(before.len() == 2);
    ensure!(live.room.snapshot.borrow().as_ref().is_some_and(|state|
        state.channel.rooms.is_empty() && state.voice.is_empty()));

    projection.publications.retain(|publication| publication.id != screen);
    for pair in &mut projection.pairs {
        pair.incoming.retain(|flow| flow.publication_id != screen);
        pair.outgoing.retain(|flow| flow.publication_id != screen);
    }
    native.route_event(Event::State { state: projection.clone() }, &mut writer).await?;
    let live = native.live.as_ref().context("missing Native helper")?;
    let after: BTreeMap<_, _> = live.peers.connection_metrics(room.into(), None).await?.into_iter()
        .map(|pc| (pc.pair_id, pc.connection_id)).collect();
    assert_eq!(after, before, "screen retirement replaced the voice/file paths");

    projection.publications.clear();
    projection.files.clear();
    projection.pairs.clear();
    native.route_event(Event::State { state: projection }, &mut writer).await?;
    let live = native.live.as_ref().context("missing Native helper")?;
    assert!(live.events.pairs.is_empty());
    assert!(live.peers.connection_metrics(room.into(), None).await?.is_empty(), "last grant left a transport alive");
    native.release().await
}