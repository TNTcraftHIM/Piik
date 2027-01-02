#![cfg(feature = "sqlite")]

mod support;
use piik_core::wire::ReplyResult;
use piik_core::{
    conversation::{ConversationCommand, ConversationResult},
    history::HistoryResult,
    wire::{AudienceState, Event, PairInfo, RoomAccess},
    AttachmentDescriptor,
};
use serde_json::{json, Value};
use support::RoomNetwork;
use uuid::Uuid;

fn join(network: &mut RoomNetwork, connection: Uuid, credential: Option<&str>) -> (Uuid, String) {
    network
        .command(
            connection,
            json!({"type":"join", "name":"Participant", "credential":credential}),
        )
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::Welcome {
                session_id,
                credential,
                ..
            } => Some((session_id, credential)),
            _ => None,
        })
        .unwrap()
}
fn command(network: &mut RoomNetwork, connection: Uuid, command: Value) {
    let effects = network.command(connection, command);
    assert!(
        !effects.events.iter().any(|(_, event)| matches!(
            event,
            Event::Error { .. } | Event::Reply { result: ReplyResult::Error { .. }, .. }
        )),
        "authorized production command failed"
    );
}
fn file_activity(
    network: &RoomNetwork,
    connection: Uuid,
    room: &str,
) -> std::collections::BTreeMap<Uuid, (bool, bool)> {
    network
        .state(connection)
        .channel
        .rooms
        .iter()
        .find(|value| value.id == room)
        .unwrap()
        .file_activity
        .iter()
        .map(|activity| (activity.session_id, (activity.sending, activity.receiving)))
        .collect()
}
fn offer_file(
    network: &mut RoomNetwork,
    connection: Uuid,
    room: &str,
    name: &str,
) -> (u64, AttachmentDescriptor) {
    let attachment = AttachmentDescriptor {
        id: Uuid::new_v4(),
        name: name.into(),
        size: name.len() as u64,
        media_type: "application/octet-stream".into(),
        sha256: piik_core::attachment::sha256_hex(name.as_bytes()),
    };
    let chat = ConversationCommand::Chat {
        mentions: vec![],
        reply: None,
        inline_images: Default::default(),
        text: String::new(),
        nonce: name.into(),
        attachments: vec![attachment.clone()],
    };
    let Ok(ConversationResult::History(HistoryResult::Sent(sent))) =
        network.peer_request(connection, room, chat).result
    else {
        panic!("attachment message was not confirmed");
    };
    let seq = sent.message.message.seq;
    command(
        network,
        connection,
        json!({"type":"file_offer","roomId":room,"messageSeq":seq,"attachmentId":attachment.id,"sha256":attachment.sha256,"available":true}),
    );
    (seq, attachment)
}
fn pair(network: &RoomNetwork, connection: Uuid, peer: Uuid) -> PairInfo {
    network
        .state(connection)
        .pairs
        .iter()
        .find(|pair| pair.peer_id == peer)
        .unwrap()
        .clone()
}
fn connect(network: &mut RoomNetwork, endpoints: [Uuid; 2], pair_id: Uuid) {
    for endpoint in endpoints {
        command(
            network,
            endpoint,
            json!({"type":"link_state","pairId":pair_id,"state":"connected"}),
        );
    }
}

fn physical_pair(network: &RoomNetwork, endpoint: Uuid, peer: Uuid) -> Option<Uuid> {
    network
        .state(endpoint)
        .pairs
        .iter()
        .find(|pair| pair.peer_id == peer)
        .map(|pair| pair.id)
}

fn warm_pair(network: &mut RoomNetwork, source: Uuid, viewer: Uuid, source_session: Uuid) -> Uuid {
    let room = network.create(source, RoomAccess::Private, true);
    let invitation = network
        .command(source, json!({"type":"room_invite","roomId":room,"requestId":"invite"}))
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::Reply { room_id: Some(_), result: ReplyResult::Invite { key }, .. } => Some(key),
            _ => None,
        })
        .unwrap();
    command(
        network,
        viewer,
        json!({"type":"enter_room","roomId":room,"inviteKey":invitation}),
    );
    browse(network, viewer, &room, true);
    let publication = publish(network, source, &room, "screen");
    subscribe_screen(network, viewer, publication);
    let edge = pair(network, viewer, source_session).id;
    connect(network, [source, viewer], edge);
    command(
        network,
        source,
        json!({"type":"unpublish","publicationId":publication}),
    );
    assert_eq!(pair(network, viewer, source_session).id, edge);
    edge
}

fn browse(network: &mut RoomNetwork, connection: Uuid, room: &str, active: bool) {
    command(
        network,
        connection,
        json!({"type":"browse", "roomId":room, "active":active}),
    );
}
fn join_room_interests(network: &mut RoomNetwork, connection: Uuid, room: &str) {
    browse(network, connection, room, true);
    command(
        network,
        connection,
        json!({"type":"voice","roomId":room,"joined":true,"muted":true,"deafened":true}),
    );
}
fn voice(network: &mut RoomNetwork, connection: Uuid, room: &str, joined: bool) {
    command(
        network,
        connection,
        json!({"type":"voice", "roomId":room, "joined":joined, "muted":false, "deafened":false}),
    );
}
fn publish(network: &mut RoomNetwork, connection: Uuid, room: &str, kind: &str) -> Uuid {
    let id = Uuid::new_v4();
    command(
        network,
        connection,
        json!({"type":"publish", "publication":{"id":id,"roomId":room,"kind":kind,"source":if kind == "screen" { Some(json!({"kind":"screen","name":null})) } else { None },"videoSettings":if kind == "screen" { Some(json!({"ceiling":{"resolution":{"width":1280,"height":720},"maxFramerate":29.97,"maxBitrate":2500000},"degradationPreference":"balanced"})) } else { None }}}),
    );
    id
}

fn topology(
    network: &mut RoomNetwork,
    connection: Uuid,
    room: &str,
    publication: Option<Uuid>,
) -> piik_core::topology::RoomTopology {
    let before = serde_json::to_value(network.authority.export_backup()).unwrap();
    let effects = network.authority.handle(connection, piik_core::wire::Request::parse(
        &json!({"type":"room_topology", "roomId":room, "publicationId":publication, "requestId":"topology"}).to_string()).unwrap(), 100);
    assert_eq!(
        effects.events.len(),
        1,
        "read neither broadcasts nor dispatches a storage turn"
    );
    assert_eq!(
        serde_json::to_value(network.authority.export_backup()).unwrap(),
        before
    );
    let (recipient, event) = effects.events.into_iter().next().unwrap();
    assert_eq!(recipient, connection);
    let Event::Reply { room_id: Some(_), request_id, result: ReplyResult::Topology { topology } } = event
    else {
        panic!("scoped topology reply");
    };
    assert_eq!(request_id, "topology");
    topology
}

#[test]
fn online_writer_replays_current_media_when_a_reply_or_expiry_frees_space() {
    use piik_core::{host::HostAction, wire::{FlowState, Request}};
    let mut net = RoomNetwork::new();
    let [owner, source, viewer] = [(); 3].map(|_| Uuid::new_v4());
    join(&mut net, owner, None);
    let sender = join(&mut net, source, None).0;
    join(&mut net, viewer, None);
    let room = net.create(owner, RoomAccess::Public, false);
    for endpoint in [source, viewer] {
        browse(&mut net, endpoint, &room, true);
    }
    let screen = publish(&mut net, source, &room, "screen");
    subscribe_screen(&mut net, viewer, screen);
    let edge = pair(&net, viewer, sender).id;
    connect(&mut net, [source, viewer], edge);
    let (seq, file) = offer_file(&mut net, source, &room, "held.bin");
    command(&mut net, viewer, json!({"type":"file_receive","roomId":room,
        "messageSeq":seq,"attachmentId":file.id,"enabled":true}));
    let (link, flow) = screen_input(&net, viewer, sender, screen).unwrap();
    let parse = |value: Value| Request::parse(&value.to_string()).unwrap();
    // Hold the writer's answers while it processes the full admission budget in order.
    let mut last = None;
    for _ in 0..256 {
        let browse = json!({"type":"browse","roomId":room,"active":true});
        let turn = net.authority.handle(viewer, parse(browse), 100);
        let (_, Event::HostInput { input, .. }) = turn.events.into_iter().next().unwrap() else { panic!() };
        last = Some(net.host_turn(&room, input));
    }
    let mut report = json!({"type":"flow_state","pairId":link,"flowId":flow.id,"state":"decoded"});
    report["requestId"] = json!("explicit");
    let busy = net.authority.handle(viewer, parse(report.clone()), 100);
    assert!(matches!(busy.events.as_slice(), [(_, Event::Reply { request_id, result: ReplyResult::Error { code }, .. })]
        if request_id == "explicit" && code == "room_busy"));
    report.as_object_mut().unwrap().remove("requestId");
    assert!(net.authority.handle(viewer, parse(report), 100).events.is_empty());
    for ready in [false, true] {
        let data = json!({"type":"room_data_state","roomId":room,"pairId":link,"ready":ready});
        assert!(net.authority.handle(viewer, parse(data), 100).events.is_empty());
    }
    // A covering projection frees just one slot. Drop the other replies.
    let reply = json!({"type":"host_output","roomId":room,"output":last.unwrap()});
    let first = net.authority.handle(owner, parse(reply), 101);
    let actions = |events: Vec<(Uuid, Event)>| events.into_iter().filter_map(|(_, event)| match event {
        Event::HostInput { input, .. } if matches!(&input.action,
            HostAction::FlowState { .. } | HostAction::RoomDataState { .. }) => Some(input.action),
        _ => None,
    }).collect::<Vec<_>>();
    assert!(matches!(actions(first.events).as_slice(),
        [HostAction::FlowState { flow_id, state: FlowState::Decoded, .. }] if *flow_id == flow.id));
    // The covered requests expire before the new report. No Sync is required.
    let freed = net.authority.expire(100 + piik_core::ROOM_REQUEST_WAIT_MS);
    assert!(matches!(actions(freed.events).as_slice(),
        [HostAction::RoomDataState { peer, ready: true, .. }] if *peer == sender));
}

#[test]
fn returning_writer_receives_more_than_one_budget_of_media_reports() {
    use piik_core::{host::HostAction, wire::{FlowState, Request}};
    use std::collections::{BTreeSet, VecDeque};

    let mut net = RoomNetwork::new();
    let [owner, source, viewer, resumed] = [(); 4].map(|_| Uuid::new_v4());
    let (host, credential) = join(&mut net, owner, None);
    let sender = join(&mut net, source, None).0;
    let receiver = join(&mut net, viewer, None).0;
    let room = net.create(owner, RoomAccess::Public, false);
    for endpoint in [source, viewer] {
        browse(&mut net, endpoint, &room, true);
    }
    // Three users suffice. Each screen on the same connection has its own assigned flow.
    let screens: Vec<_> = (0..129).map(|i| {
        let id = publish(&mut net, source, &room, "screen");
        subscribe_screen(&mut net, viewer, id);
        if i == 0 {
            let edge = pair(&net, viewer, sender).id;
            connect(&mut net, [source, viewer], edge);
        }
        id
    }).collect();
    let binding = topology(&mut net, owner, &room, Some(screens[0])).binding_id;
    let installation = net.installation(&room);
    let summary = serde_json::to_value(net.state(owner).channel.rooms.iter().find(|r| r.id == room).unwrap()).unwrap();
    let lost = net.authority.disconnect(owner, 100);
    net.deliver(lost);
    let request = |value: Value| Request::parse(&value.to_string()).unwrap();
    let mut expected = BTreeSet::new();
    for screen in screens {
        let (link, flow) = screen_input(&net, viewer, sender, screen).expect("retained screen");
        assert!(flow.selected);
        for (socket, session, state) in [(viewer, receiver, FlowState::Decoded), (source, sender, FlowState::Clear)] {
            assert!(expected.insert((session, flow.id)));
            let report = json!({"type":"flow_state","pairId":link,"flowId":flow.id,"state":state});
            let effects = net.authority.handle(socket, request(report), 100);
            assert!(!effects.events.iter().any(|(_, event)| matches!(event, Event::HostInput { .. })));
        }
    }
    assert_eq!(expected.len(), 258);
    net.command_at(resumed, json!({"type":"join","name":"Returning host","credential":credential,"sessionId":host}), 100);
    net.host_connection(&room, resumed);
    let registration = json!({"type":"host_register","room":summary,"installation":installation,"resumeBinding":binding});
    let mut events = VecDeque::from(net.authority.handle(resumed, request(registration), 100).events);
    let mut synced = false;
    // Observe follow-up inputs as well as the first batch, using the real writer for every turn.
    while let Some((connection, event)) = events.pop_front() {
        if let Event::HostInput { room_id, input } = event {
            assert_eq!((connection, &room_id, input.binding_id), (resumed, &room, binding));
            match &input.action {
                HostAction::Sync => synced = true,
                HostAction::FlowState { context, flow_id, state, .. } => {
                    assert!(synced && context.request_id.is_none());
                    assert_eq!(*state, if context.session_id == receiver { FlowState::Decoded } else { FlowState::Clear });
                    assert!(expected.remove(&(context.session_id, *flow_id)), "duplicate or stale report");
                }
                _ => {}
            }
            let output = net.host_turn(&room, input);
            let reply = json!({"type":"host_output","roomId":room,"output":output});
            events.extend(net.authority.handle(resumed, request(reply), 100).events);
        } else {
            assert!(!matches!(event, Event::Error { .. } | Event::Reply { result: ReplyResult::Error { .. }, .. }));
        }
    }
    assert!(synced);
    assert_eq!(expected.len(), 0, "reports lost after writer recovery");
}

#[test]
fn only_the_surviving_lease_reports_to_a_returning_writer() {
    use piik_core::{host::HostAction, wire::FlowState};
    for case in ["decoded", "failed", "data", "new binding", "viewer left", "pair retired",
        "viewer resumed", "source resumed", "stopped", "first during sync", "again during sync", "private"] {
        let mut net = RoomNetwork::new();
        let [owner, source, viewer, resumed] = [(); 4].map(|_| Uuid::new_v4());
        let (host, credential) = join(&mut net, owner, None);
        let (sender, source_key) = join(&mut net, source, None);
        let (reader, viewer_key) = join(&mut net, viewer, None);
        let room = net.create(owner, RoomAccess::Public, false);
        for endpoint in [source, viewer] {
            browse(&mut net, endpoint, &room, true);
        }
        let screen = publish(&mut net, source, &room, "screen");
        subscribe_screen(&mut net, viewer, screen);
        let edge = pair(&net, viewer, sender).id;
        connect(&mut net, [source, viewer], edge);
        let (link, flow) = screen_input(&net, viewer, sender, screen).expect("confirmed source supplies the viewer");
        assert!(flow.selected && link == edge);
        if case == "data" {
            let (seq, file) = offer_file(&mut net, source, &room, "held.bin");
            command(&mut net, viewer, json!({"type":"file_receive","roomId":room,
                "messageSeq":seq,"attachmentId":file.id,"enabled":true}));
            assert!(pair(&net, viewer, sender).rooms.contains(&room));
        }
        let binding = topology(&mut net, owner, &room, Some(screen)).binding_id;
        let installation = net.installation(&room);
        let summary = serde_json::to_value(net.state(owner).channel.rooms.iter().find(|r| r.id == room).unwrap()).unwrap();
        let lost = net.authority.disconnect(owner, 100);
        net.deliver(lost);
        assert_eq!(screen_input(&net, viewer, sender, screen), Some((link, flow)));
        let last = if case == "failed" { FlowState::Failed } else { FlowState::Decoded };
        for state in [FlowState::Forwardable, last, last] {
            if case == "first during sync" { break; }
            let report = json!({"type":"flow_state","pairId":link,"flowId":flow.id,"state":state});
            let effects = net.authority.handle(viewer, piik_core::wire::Request::parse(&report.to_string()).unwrap(), 100);
            assert!(!effects.events.iter().any(|(_, event)| matches!(event, Event::HostInput { .. })));
            net.deliver(effects);
        }
        if case == "data" {
            for ready in [true, false, false] {
                net.command(viewer, json!({"type":"room_data_state","roomId":room,"pairId":link,"ready":ready}));
            }
        }
        if matches!(case, "viewer resumed" | "source resumed") {
            let (socket, session, key) = if case == "viewer resumed" {
                (viewer, reader, viewer_key)
            } else {
                (source, sender, source_key)
            };
            let lost = net.authority.disconnect(socket, 100);
            net.deliver(lost);
            let fresh = Uuid::new_v4();
            command(&mut net, fresh, json!({"type":"join","name":"Back","credential":key,"sessionId":session}));
            let active = if socket == viewer { fresh } else { viewer };
            assert_eq!(screen_input(&net, active, sender, screen), Some((link, flow)));
        } else if case == "viewer left" {
            command(&mut net, viewer, json!({"type":"leave"}));
        } else if case == "pair retired" {
            command(&mut net, viewer, json!({"type":"link_state","pairId":link,"state":"failed"}));
        }
        net.command_at(resumed, json!({"type":"join","name":"Returning host","credential":credential,"sessionId":host}), 100);
        net.host_connection(&room, resumed);
        let resume = (case != "new binding").then_some(binding);
        let registration = json!({"type":"host_register","room":summary,"installation":installation,"resumeBinding":resume});
        let mut effects = net.authority.handle(resumed, piik_core::wire::Request::parse(&registration.to_string()).unwrap(), 100);
        let position = effects.events.iter().position(|(_, event)| matches!(event, Event::HostInput { .. })).unwrap();
        let (connection, Event::HostInput { room_id, input }) = effects.events.remove(position) else { unreachable!() };
        assert!(connection == resumed && room_id == room && matches!(input.action, HostAction::Sync));
        assert!(!effects.events.iter().any(|(_, event)| matches!(event, Event::HostInput { .. })));
        net.deliver(effects);
        if case == "stopped" {
            command(&mut net, resumed, json!({"type":"host_stop","roomId":room,"bindingId":binding}));
            assert!(screen_input(&net, viewer, sender, screen).is_none());
            let next = net.authority.handle(resumed, piik_core::wire::Request::parse(&registration.to_string()).unwrap(), 100);
            assert!(next.events.iter().any(|(_, e)| matches!(e, Event::HostInput { input, .. }
                if input.binding_id != binding && matches!(input.action, HostAction::Sync))));
            net.deliver(next);
            continue;
        }
        let last = if matches!(case, "first during sync" | "again during sync") {
            let report = json!({"type":"flow_state","pairId":link,"flowId":flow.id,"state":"failed"});
            let pending = net.authority.handle(viewer, piik_core::wire::Request::parse(&report.to_string()).unwrap(), 100);
            assert!(pending.events.is_empty(), "{case}: report bypassed the pending read policy");
            FlowState::Failed
        } else { last };
        let reply = json!({"type":"host_output","roomId":room,"output":net.host_turn(&room, input)});
        if case == "private" {
            let change = json!({"type":"update_room","roomId":room,"access":"private","password":"secret","requestId":"private"});
            let policy = net.authority.handle(resumed, piik_core::wire::Request::parse(&change.to_string()).unwrap(), 100);
            let input = policy.events.into_iter().find_map(|(_, event)| match event {
                Event::HostInput { input, .. } => Some(input),
                _ => None,
            }).unwrap();
            let update = json!({"type":"host_output","roomId":room,"output":net.host_turn(&room, input)});
            for turn in [reply, update] {
                let result = net.authority.handle(resumed, piik_core::wire::Request::parse(&turn.to_string()).unwrap(), 100);
                assert!(!result.events.iter().any(|(_, e)| matches!(e, Event::HostInput { input, .. }
                    if matches!(input.action, HostAction::FlowState { .. }))));
                net.deliver(result);
            }
            assert!(screen_input(&net, viewer, sender, screen).is_none());
            continue;
        }
        let effects = net.authority.handle(resumed, piik_core::wire::Request::parse(&reply.to_string()).unwrap(), 100);
        let actions = effects.events.iter().filter_map(|(_, event)| match event {
            Event::HostInput { room_id, input } if room_id == &room => Some(&input.action),
            _ => None,
        });
        let mut data = Vec::new();
        let reports: Vec<_> = actions.filter_map(|action| match action {
            HostAction::RoomDataState { peer, ready, .. } => { data.push((*peer, *ready)); None }
            HostAction::FlowState { flow_id, state, .. } => Some((*flow_id, *state)),
            _ => None,
        }).collect();
        assert_eq!(data, (case == "data").then_some((sender, false)).into_iter().collect::<Vec<_>>());
        let retained = matches!(case, "decoded" | "failed" | "data" | "first during sync" | "again during sync");
        let expected: Vec<_> = retained.then_some((flow.id, last)).into_iter().collect();
        assert_eq!(reports, expected, "{case}");
        net.deliver(effects);
        if case == "decoded" {
            let view = topology(&mut net, resumed, &room, Some(screen));
            assert!(view.screen.unwrap().edges.iter().any(|edge| edge.selected && edge.proof == Some(last)));
        }
    }
}

#[test]
fn refused_copy_waits_for_a_new_lease_when_the_writer_returns() {
    check_refused_copy(&[3], false, false);
}

#[test]
fn refused_copy_survives_a_lower_limit_without_becoming_a_failed_flow() {
    check_refused_copy(&[2, 3], false, false);
}

#[test]
fn refused_copy_cannot_take_a_playing_viewers_slot() {
    check_refused_copy(&[2, 3], true, false);
}

#[test]
fn refused_copy_limit_arrives_before_the_writer_replays_the_refusal() {
    check_refused_copy(&[3], false, true);
}

#[test]
fn refused_copy_stays_off_without_new_capacity() {
    check_refused_copy(&[], false, false);
}

fn check_refused_copy(limits: &[u32], refused_first: bool, early_limit: bool) {
    use piik_core::{host::HostAction, wire::{Command, FlowState, Request}};
    let mut net = RoomNetwork::new();
    let [owner, source, relay, a, b, last, resumed] = [(); 7].map(|_| Uuid::new_v4());
    let (host, credential) = join(&mut net, owner, None);
    let (origin, _) = join(&mut net, source, None);
    let (sender, _) = join(&mut net, relay, None);
    warm_pair(&mut net, source, relay, origin);
    // Order actual sessions by the manual admission tie-breaker, never by socket ID.
    let mut ends = [a, b, last].map(|socket| (join(&mut net, socket, None).0, socket));
    ends.sort_unstable();
    if refused_first { ends.reverse(); }
    let [(_, a), (_, b), (receiver, last)] = ends;
    for viewer in [a, b, last] {
        warm_pair(&mut net, relay, viewer, sender);
    }
    let room = net.create(owner, RoomAccess::Public, false);
    for endpoint in [source, relay, a, b, last] {
        browse(&mut net, endpoint, &room, true);
    }
    let screen = publish(&mut net, source, &room, "screen");
    subscribe_screen(&mut net, relay, screen);
    let (up, input) = screen_input(&net, relay, origin, screen).unwrap();
    command(&mut net, relay, json!({"type":"flow_state","pairId":up,"flowId":input.id,"state":"decoded"}));
    let mut budget = piik_core::forwarding::ForwardingBudget::default();
    for viewer in [a, b, last] {
        subscribe_screen(&mut net, viewer, screen);
        let (pair, flow) = screen_input(&net, viewer, sender, screen).expect("relay supplies this viewer");
        assert!(flow.selected && flow.input_flow_id == Some(input.id));
        assert!(budget.apply(None, &mut net.state(relay).clone()).is_empty());
        if viewer != last {
            command(&mut net, viewer, json!({"type":"flow_state","pairId":pair,"flowId":flow.id,"state":"decoded"}));
        }
    }
    let playing = [a, b].map(|v| (v, screen_input(&net, v, sender, screen).unwrap()));
    let stable = |net: &RoomNetwork, plan: &piik_core::wire::Snapshot| {
        for (v, (link, flow)) in playing {
            assert_eq!(screen_input(net, v, sender, screen), Some((link, flow)));
            assert!(plan.pairs.iter().any(|p| p.id == link && p.outgoing.contains(&flow)),
                "manual admission displaced a playing viewer");
        }
    };
    let (edge, copy) = screen_input(&net, last, sender, screen).unwrap();
    let pending = budget.pending_screen_copy().unwrap();
    assert_eq!((pending.pair_id, pending.flow_id), (edge, copy.id));
    let binding = topology(&mut net, owner, &room, Some(screen)).binding_id;
    let installation = net.installation(&room);
    let summary = serde_json::to_value(net.state(owner).channel.rooms.iter().find(|r| r.id == room).unwrap()).unwrap();
    let lost = net.authority.disconnect(owner, 100);
    net.deliver(lost);

    let offered = |s: &piik_core::wire::Snapshot| s.pairs.iter().any(|p| p.id == edge && p.outgoing.contains(&copy));
    assert!(budget.resolve_screen_copy(pending, false));
    let mut state = net.state(relay).clone();
    assert!(offered(&state));
    let reports = budget.apply(None, &mut state);
    assert!(!offered(&state));
    stable(&net, &state);
    assert_eq!(reports.len(), 1);
    let refusal = serde_json::to_value(&reports[0]).unwrap();
    assert_eq!(refusal["state"], "capacity_unavailable");
    net.command_at(relay, refusal, 100);
    for &n in limits {
        let mut state = net.state(relay).clone();
        let updates = budget.capacity_updates(sender, Some(n), &state);
        let reports = budget.apply_linked(sender, Some(n), None, &mut state);
        assert!(!offered(&state), "old refusal revived at limit {n}");
        assert!(!reports.iter().any(|r| matches!(r, Command::FlowState { state: FlowState::Failed, .. })),
            "a limit change must not overwrite a pending capacity refusal");
        stable(&net, &state);
        for update in updates {
            let effects = net.authority.handle(relay, update, 100);
            net.deliver(effects);
        }
        for report in reports {
            net.command_at(relay, serde_json::to_value(&report).unwrap(), 100);
        }
    }
    assert_eq!(screen_input(&net, last, sender, screen), Some((edge, copy)));
    net.command_at(resumed, json!({"type":"join","name":"Returning host","credential":credential,"sessionId":host}), 100);
    net.host_connection(&room, resumed);
    let registration = json!({"type":"host_register","room":summary,"installation":installation,"resumeBinding":binding});
    let mut effects = net.authority.handle(resumed, Request::parse(&registration.to_string()).unwrap(), 100);
    let mut queued = piik_core::Effects::default();
    if early_limit {
        // Hold only Sync. Give the relay its real registration snapshot before the writer replies.
        let at = effects.events.iter().position(|(_, e)| matches!(e,
            Event::HostInput { input, .. } if matches!(&input.action, HostAction::Sync))).unwrap();
        queued.events.push(effects.events.remove(at));
    }
    net.deliver(effects);
    let limit = limits.last().copied();
    for update in budget.capacity_updates(sender, limit, net.state(relay)) {
        let effects = net.authority.handle(relay, update, 100);
        queued.events.extend(effects.events);
    }
    if limit.is_some() {
        assert!(queued.events.iter().any(|(_, e)| matches!(e,
            Event::HostInput { room_id, input } if room_id == &room && matches!(&input.action,
                HostAction::Command { command: Command::RelayCapacity { capacity: Some(3), .. }, .. }))),
            "relay did not submit the new room limit");
    }
    net.deliver(queued);
    assert_eq!(topology(&mut net, resumed, &room, Some(screen)).binding_id, binding);
    assert_eq!(screen_input(&net, relay, origin, screen), Some((up, input)));
    let mut state = net.state(relay).clone();
    assert_eq!(state.channel.rooms.iter().find(|r| r.id == room).unwrap().relay_override, limit);
    let reports = budget.apply_linked(sender, limit, None, &mut state);
    stable(&net, &state);
    assert!(!offered(&state));
    for report in reports {
        net.command_at(relay, serde_json::to_value(&report).unwrap(), 100);
    }
    let next = screen_input(&net, last, sender, screen);
    if limit.is_none() {
        assert!(next.is_none());
        return;
    }
    let (link, next) = next.expect("raising the limit must restore the waiting viewer");
    assert_eq!(link, edge);
    assert_ne!(next.id, copy.id);
    assert!(next.selected && next.input_flow_id == Some(input.id));
    let mut plan = net.state(relay).clone();
    assert!(budget.apply_linked(sender, limit, None, &mut plan).is_empty());
    assert!(plan.pairs.iter().any(|p| p.id == link && p.outgoing.contains(&next)));
    command(&mut net, last, json!({"type":"flow_state","pairId":link,"flowId":next.id,"state":"decoded"}));
    assert_eq!(screen_input(&net, last, sender, screen), Some((link, next)));
    let view = topology(&mut net, resumed, &room, Some(screen));
    assert!(view.screen.unwrap().edges.iter().any(|e| e.selected && e.receiver == receiver
        && e.proof == Some(FlowState::Decoded)));
    stable(&net, net.state(relay));
}

#[test]
fn reports_from_both_ends_of_a_flow_keep_their_order_across_a_writer_absence() {
    use piik_core::wire::FlowState;
    let observe = |offline: bool, decoded_last: bool, clear: bool| {
        let mut net = RoomNetwork::new();
        let [owner, a, b, resumed] = [(); 4].map(|_| Uuid::new_v4());
        let (host, credential) = join(&mut net, owner, None);
        let mut ends = [(join(&mut net, a, None).0, a), (join(&mut net, b, None).0, b)];
        ends.sort_unstable();
        // The report from the lower session ID always arrives last, in the same millisecond.
        let [(first, one), (second, two)] = ends;
        let (sender, source, reader, viewer) = if decoded_last {
            (second, two, first, one)
        } else {
            (first, one, second, two)
        };
        let room = net.create(owner, RoomAccess::Public, false);
        for endpoint in [source, viewer] { browse(&mut net, endpoint, &room, true); }
        let screen = publish(&mut net, source, &room, "screen");
        subscribe_screen(&mut net, viewer, screen);
        let edge = pair(&net, viewer, sender).id;
        connect(&mut net, [source, viewer], edge);
        let (link, flow) = screen_input(&net, viewer, sender, screen).unwrap();
        assert!(flow.selected);
        let binding = topology(&mut net, owner, &room, Some(screen)).binding_id;
        let installation = net.installation(&room);
        let summary = serde_json::to_value(net.state(owner).channel.rooms.iter().find(|r| r.id == room).unwrap()).unwrap();
        if offline {
            let effects = net.authority.disconnect(owner, 100);
            net.deliver(effects);
        }
        let mut reports = [(viewer, FlowState::Decoded), (source, FlowState::VideoUnavailable)];
        if decoded_last { reports.reverse(); }
        // Clearing a bandwidth limit cannot clear a video refusal on this lease.
        let reports = reports.into_iter().chain(clear.then_some((source, FlowState::Clear)));
        for (connection, state) in reports {
            net.command_at(connection, json!({"type":"flow_state","pairId":link,"flowId":flow.id,"state":state}), 100);
        }
        if offline {
            net.command_at(resumed, json!({"type":"join","name":"Returning host","credential":credential,"sessionId":host}), 100);
            net.host_connection(&room, resumed);
            net.command_at(resumed, json!({"type":"host_register","room":summary,
                "installation":installation,"resumeBinding":binding}), 100);
        }
        net.state(viewer).publications.iter().find(|p| p.id == screen).unwrap()
            .audience.iter().find(|row| row.session_id == reader).unwrap().state.clone()
    };
    for decoded_last in [false, true] {
        let live = observe(false, decoded_last, false);
        assert_eq!(live, if decoded_last { AudienceState::Active } else { AudienceState::Failed });
        assert_eq!(observe(true, decoded_last, false), live);
        assert_eq!(observe(false, decoded_last, true), live);
        assert_eq!(observe(true, decoded_last, true), live, "bandwidth and delivery are independent");
    }
}

#[test]
fn a_recovered_pair_only_wakes_the_waiting_room_and_updates_its_endpoints() {
    let mut net = RoomNetwork::new();
    let [source, viewer, other, watching] = std::array::from_fn(|_| Uuid::new_v4());
    let [s, _, o, _] = [source, viewer, other, watching].map(|id| join(&mut net, id, None).0);
    let target = net.create(source, RoomAccess::Public, false);
    let healthy = net.create(other, RoomAccess::Public, false);
    for id in [source, viewer] {
        join_room_interests(&mut net, id, &target);
    }
    for id in [source, viewer, other, watching] {
        join_room_interests(&mut net, id, &healthy);
    }
    let playing = publish(&mut net, other, &healthy, "screen");
    subscribe_screen(&mut net, watching, playing);
    let edge = pair(&net, watching, o).id;
    connect(&mut net, [other, watching], edge);
    let current = |net: &RoomNetwork| pair(net, watching, o).incoming.into_iter()
        .find(|f| f.publication_id == playing && f.selected).unwrap().id;
    let selected = current(&net);
    command(&mut net, watching, json!({"type":"flow_state","pairId":edge,"flowId":selected,"state":"decoded"}));

    let link = warm_pair(&mut net, source, viewer, s);
    let screen = publish(&mut net, source, &target, "screen");
    command(&mut net, viewer, json!({"type":"link_state","pairId":link,"state":"disconnected"}));
    recover_idle_spare(&mut net, viewer, link, &[]);
    command(&mut net, viewer, json!({"type":"link_state","pairId":link,"state":"disconnected"}));
    subscribe_screen(&mut net, viewer, screen);
    let recovery = recover_idle_spare(&mut net, viewer, link, &[&target]);
    let recipients: std::collections::BTreeSet<_> = recovery.events.into_iter()
        .filter_map(|(id, event)| matches!(event, Event::State { .. }).then_some(id)).collect();
    assert_eq!(recipients, [source, viewer].into());
    assert!(pair(&net, viewer, s).incoming.iter().any(|f| f.publication_id == screen && f.selected));
    assert_eq!(current(&net), selected);
}

#[test]
fn topology_masks_disconnected_proof_until_both_peers_recover() {
    let mut net = RoomNetwork::new();
    let [host, viewer] = [(); 2].map(|_| Uuid::new_v4());
    let source = join(&mut net, host, None).0;
    let receiver = join(&mut net, viewer, None).0;
    let room = net.create(host, RoomAccess::Public, false);
    let screen = publish(&mut net, host, &room, "screen");
    subscribe_screen(&mut net, viewer, screen);
    let link = pair(&net, viewer, source).id;
    connect(&mut net, [host, viewer], link);
    let flow = pair(&net, viewer, source).incoming.into_iter()
        .find(|f| f.publication_id == screen && f.selected).unwrap().id;
    command(&mut net, viewer, json!({"type":"flow_state","pairId":link,"flowId":flow,"state":"decoded"}));
    let check = |net: &mut RoomNetwork, ready: bool| {
        let view = topology(net, viewer, &room, Some(screen));
        assert!(view.session_ids.contains(&source) && view.session_ids.contains(&receiver));
        let edge = view.screen.unwrap().edges.into_iter()
            .find(|e| e.sender == source && e.receiver == receiver && e.selected).unwrap();
        assert_eq!(edge.proof, ready.then_some(piik_core::wire::FlowState::Decoded));
        assert_eq!(view.pairs.iter().find(|p| (p.first, p.second) ==
            (source.min(receiver), source.max(receiver))).unwrap().confirmed, ready);
        assert!(pair(net, viewer, source).incoming.iter().any(|f| f.id == flow && f.selected));
    };
    check(&mut net, true);
    for (peer, state, ready) in [
        (viewer, "disconnected", false), (host, "disconnected", false),
        (viewer, "connected", false), (host, "connected", true),
    ] {
        command(&mut net, peer, json!({"type":"link_state","pairId":link,"state":state}));
        check(&mut net, ready);
    }
}

#[test]
fn picture_failure_is_projected_only_to_the_authorized_receiving_watch() {
    let mut network = RoomNetwork::new();
    let host = Uuid::new_v4();
    let viewer = Uuid::new_v4();
    let observer = Uuid::new_v4();
    let (source, _) = join(&mut network, host, None);
    join(&mut network, viewer, None);
    join(&mut network, observer, None);
    let room = network.create(host, RoomAccess::Public, false);
    let screen = publish(&mut network, host, &room, "screen");
    command(
        &mut network,
        viewer,
        json!({"type":"subscribe", "publicationId":screen, "enabled":true}),
    );
    let edge = pair(&network, viewer, source).id;
    connect(&mut network, [host, viewer], edge);
    let receiving = network
        .state(viewer)
        .pairs
        .iter()
        .find(|pair| pair.peer_id == source && !pair.incoming.is_empty())
        .unwrap()
        .clone();
    let flow = receiving.incoming[0].id;
    command(
        &mut network,
        host,
        json!({"type":"flow_state", "pairId":receiving.id, "flowId":flow, "state":"failed"}),
    );
    assert_eq!(network.failed_screens(viewer), [screen]);
    for unrelated in [host, observer] {
        assert!(network.failed_screens(unrelated).is_empty());
    }
    assert!(network
        .state(viewer)
        .publications
        .iter()
        .any(|publication| publication.id == screen));
    let late = network.command(
        viewer,
        json!({"type":"flow_state", "pairId":receiving.id, "flowId":flow, "state":"decoded"}),
    );
    assert!(
        late.events.is_empty(),
        "retired reports never reach the room host"
    );
    assert_eq!(network.failed_screens(viewer), [screen]);
}

#[test]
fn assisted_viewing_projects_new_transit_and_keeps_the_local_transport_through_commit() {
    let mut network = RoomNetwork::new();
    let host = Uuid::new_v4();
    let viewer = Uuid::new_v4();
    let native = Uuid::new_v4();
    let (source, _) = join(&mut network, host, None);
    let (viewing_session, credential) = join(&mut network, viewer, None);
    let (helper, _) = join(&mut network, native, Some(&credential));
    let room = network.create(host, RoomAccess::Public, false);
    let screen = publish(&mut network, host, &room, "screen");
    command(
        &mut network,
        viewer,
        json!({"type":"subscribe", "publicationId":screen, "enabled":true}),
    );
    let edge = pair(&network, viewer, source).id;
    connect(&mut network, [host, viewer], edge);
    let incumbent = network
        .state(viewer)
        .pairs
        .iter()
        .find(|pair| pair.peer_id == source && !pair.incoming.is_empty())
        .unwrap()
        .clone();
    let old = incumbent.incoming[0].id;
    let unproved = topology(&mut network, viewer, &room, Some(screen));
    assert!(unproved
        .screen
        .unwrap()
        .edges
        .iter()
        .all(|edge| edge.selected && edge.proof.is_none()));
    command(
        &mut network,
        viewer,
        json!({"type":"flow_state", "pairId":incumbent.id, "flowId":old, "state":"decoded"}),
    );
    command(&mut network, viewer, json!({"type":"set_helper","helperSessionId":helper}));
    assert!(network.state(native).subscriptions.is_empty());
    let mut confirmed = None;
    for _ in 0..2 {
        let (endpoint, edge) = [(host, source), (viewer, viewing_session)]
            .into_iter()
            .find_map(|(endpoint, peer)| {
                let edge = physical_pair(&network, native, peer)?;
                (Some(edge) != confirmed).then_some((endpoint, edge))
            })
            .expect("assisted viewing must propose both physical legs");
        assert!(screen_input(&network, native, source, screen).is_none());
        assert_eq!(
            screen_input(&network, viewer, source, screen).unwrap().1.id,
            old
        );
        connect(&mut network, [endpoint, native], edge);
        confirmed = Some(edge);
    }
    let upstream = network
        .state(native)
        .pairs
        .iter()
        .find(|pair| pair.peer_id == source && !pair.incoming.is_empty())
        .unwrap()
        .clone();
    let local = network
        .state(viewer)
        .pairs
        .iter()
        .find(|pair| pair.peer_id == helper)
        .unwrap()
        .clone();
    assert!(!upstream.incoming[0].selected);
    assert_eq!(
        local.incoming[0].input_flow_id,
        Some(upstream.incoming[0].id)
    );
    let mut helper_state = network.state(native).clone();
    let reports = piik_core::forwarding::ForwardingBudget::default()
        .apply(Some(0), &mut helper_state);
    assert!(reports.is_empty(), "the local display must survive forwarding Off");
    assert!(helper_state.pairs.iter().any(|pair| pair.peer_id == viewing_session
        && pair.outgoing.iter().any(|flow| flow.id == local.incoming[0].id)));
    let preparing = topology(&mut network, viewer, &room, Some(screen));
    let edges = &preparing.screen.as_ref().unwrap().edges;
    assert!(edges.iter().any(
        |edge| edge.selected && edge.proof == Some(piik_core::wire::FlowState::Decoded)
    ));
    assert_eq!(edges.iter().filter(|edge| !edge.selected).count(), 2);
    assert!(edges
        .iter()
        .filter(|edge| !edge.selected)
        .all(|edge| edge.proof.is_none()));
    assert!(edges
        .iter()
        .any(|edge| edge.sender == helper && edge.presentation));
    assert!(!edges
        .iter()
        .any(|edge| edge.sender == source && edge.presentation));
    let serialized = serde_json::to_string(&preparing).unwrap();
    for secret in [
        old,
        incumbent.id,
        upstream.incoming[0].id,
        upstream.id,
        local.id,
    ] {
        assert!(
            !serialized.contains(&secret.to_string()),
            "read projection exposes no flow or pair IDs"
        );
    }
    command(
        &mut network,
        native,
        json!({"type":"flow_state", "pairId":upstream.id, "flowId":upstream.incoming[0].id, "state":"forwardable"}),
    );
    command(
        &mut network,
        viewer,
        json!({"type":"flow_state", "pairId":local.id, "flowId":local.incoming[0].id, "state":"decoded"}),
    );
    assert!(network
        .state(viewer)
        .pairs
        .iter()
        .flat_map(|pair| &pair.incoming)
        .any(|flow| flow.id == old && flow.selected));
    let proved = topology(&mut network, viewer, &room, Some(screen));
    let edges = proved.screen.unwrap().edges;
    assert!(edges.iter().any(|edge| edge.receiver == helper
        && edge.proof == Some(piik_core::wire::FlowState::Forwardable)
        && !edge.selected));
    assert!(edges.iter().any(|edge| edge.receiver == viewing_session
        && edge.proof == Some(piik_core::wire::FlowState::Decoded)
        && !edge.selected));
    command(
        &mut network,
        viewer,
        json!({"type":"flow_state", "pairId":local.id, "flowId":local.incoming[0].id, "state":"switch_ready"}),
    );
    let selected = network
        .state(viewer)
        .pairs
        .iter()
        .find(|pair| pair.peer_id == helper)
        .unwrap();
    assert_eq!(selected.id, local.id);
    assert_eq!(selected.incoming[0].id, local.incoming[0].id);
    assert!(selected.incoming[0].selected);
    assert!(!network
        .state(viewer)
        .pairs
        .iter()
        .flat_map(|pair| &pair.incoming)
        .any(|flow| flow.id == old));
    let committed = topology(&mut network, viewer, &room, Some(screen));
    assert!(committed
        .screen
        .unwrap()
        .edges
        .iter()
        .all(|edge| edge.selected));
    command(
        &mut network,
        viewer,
        json!({"type":"subscribe", "publicationId":screen, "enabled":false}),
    );
    assert!(network
        .state(native)
        .pairs
        .iter()
        .all(|pair| pair.incoming.is_empty() && pair.outgoing.is_empty()));
}

#[test]
fn screen_pause_is_authoritative_and_retains_voice_and_transport() {
    let mut network = RoomNetwork::new();
    let host = Uuid::new_v4();
    let viewer = Uuid::new_v4();
    let (source, _) = join(&mut network, host, None);
    let (receiver, _) = join(&mut network, viewer, None);
    let room = network.create(host, RoomAccess::Public, false);
    join_room_interests(&mut network, viewer, &room);
    for connection in [host, viewer] {
        voice(&mut network, connection, &room, true);
    }
    let speech = publish(&mut network, host, &room, "voice");
    let transport = pair(&network, viewer, source);
    assert!(topology(&mut network, viewer, &room, None)
        .pairs
        .iter()
        .all(|edge| !edge.confirmed));
    for connection in [host, viewer] {
        command(
            &mut network,
            connection,
            json!({"type":"link_state", "pairId":transport.id, "state":"connected"}),
        );
    }
    let graph = topology(&mut network, viewer, &room, None);
    assert!(graph.screen.is_none());
    assert!(graph.session_ids.contains(&source));
    assert!(graph.pairs.iter().any(|pair| pair.confirmed
        && [pair.first, pair.second].contains(&source)
        && [pair.first, pair.second].contains(&receiver)));
    let screen = publish(&mut network, host, &room, "screen");
    command(
        &mut network,
        viewer,
        json!({"type":"subscribe", "publicationId":screen, "enabled":true}),
    );
    let before = pair(&network, viewer, source);
    let flow = before
        .incoming
        .iter()
        .find(|flow| flow.publication_id == screen)
        .unwrap()
        .id;
    for (connection, publication, code) in [
        (viewer, screen, "not_publication_owner"),
        (host, speech, "invalid_screen_publication"),
    ] {
        let rejected = network.command(
            connection,
            json!({"type":"set_paused", "publicationId":publication, "paused":true}),
        );
        assert!(
            rejected.events.iter().any(|(_, event)| matches!(event,
            Event::Error { room_id: Some(_), code: actual } if actual == code))
        );
    }
    command(
        &mut network,
        host,
        json!({"type":"set_paused", "publicationId":screen, "paused":true}),
    );
    let state = network.state(viewer);
    assert!(
        state
            .publications
            .iter()
            .find(|p| p.id == screen)
            .unwrap()
            .paused
    );
    assert!(
        !state
            .publications
            .iter()
            .find(|p| p.id == speech)
            .unwrap()
            .paused
    );
    assert_eq!(state.voice.len(), 2);
    assert!(state.voice.iter().all(|v| !v.muted && !v.deafened));
    assert_eq!(pair(&network, viewer, source).id, before.id);
    assert!(
        network.authority.expire(30_000).events.is_empty(),
        "pause must not expire picture preparation"
    );
    assert_eq!(
        pair(&network, viewer, source)
            .incoming
            .iter()
            .map(|f| f.id)
            .collect::<Vec<_>>(),
        before.incoming.iter().map(|f| f.id).collect::<Vec<_>>()
    );

    network.command_at(
        host,
        json!({"type":"set_paused", "publicationId":screen, "paused":false}),
        30_001,
    );
    command(
        &mut network,
        viewer,
        json!({"type":"flow_state", "pairId":before.id, "flowId":flow, "state":"decoded"}),
    );
    assert_eq!(pair(&network, host, receiver).id, before.id);
    assert!(
        !network
            .state(viewer)
            .publications
            .iter()
            .find(|p| p.id == screen)
            .unwrap()
            .paused
    );

    command(
        &mut network,
        host,
        json!({"type":"set_paused", "publicationId":screen, "paused":true}),
    );
    network.command_at(
        viewer,
        json!({"type":"link_state", "pairId":before.id, "state":"failed"}),
        31_000,
    );
    assert!(network
        .state(viewer)
        .pairs
        .iter()
        .all(|pair| pair.id != before.id));
    let repair = network.authority.expire(36_000);
    network.deliver(repair);
    assert!(
        network
            .state(viewer)
            .publications
            .iter()
            .find(|p| p.id == screen)
            .unwrap()
            .paused
    );
}

#[test]
fn required_physical_repair_renews_only_retired_transport() {
    use piik_core::StandbyScope;
    for scope in [StandbyScope::Channel, StandbyScope::Room, StandbyScope::Activity] {
        let mut network = RoomNetwork::new();
        network.authority.set_standby_scope(scope);
        let host = Uuid::new_v4();
        let viewer = Uuid::new_v4();
        let (source, _) = join(&mut network, host, None);
        let (receiver, _) = join(&mut network, viewer, None);
        let room = network.create(host, RoomAccess::Public, false);
        join_room_interests(&mut network, viewer, &room);
        let publication = publish(&mut network, host, &room, "screen");
        command(
            &mut network,
            viewer,
            json!({"type":"subscribe", "publicationId":publication, "enabled":true}),
        );
        let published_state = |state: &piik_core::wire::Snapshot| {
            state
                .publications
                .iter()
                .find(|p| p.id == publication)
                .unwrap()
                .audience
                .iter()
                .find(|viewer| viewer.session_id == receiver)
                .unwrap()
                .state
                .clone()
        };
        let no_failed_delivery = |effects: piik_core::Effects| {
            for (target, event) in effects.events {
                if target == viewer {
                    if let Event::State { state } = event {
                        assert_ne!(published_state(&state), AudienceState::Failed);
                    }
                }
            }
        };
        let old = pair(&network, viewer, source);
        connect(&mut network, [host, viewer], old.id);
        let old_flow = pair(&network, viewer, source).incoming[0].id;
        command(
            &mut network,
            viewer,
            json!({"type":"flow_state", "pairId":old.id, "flowId":old_flow, "state":"decoded"}),
        );
        assert_eq!(published_state(network.state(viewer)), AudienceState::Active);
        no_failed_delivery(network.command_at(
            viewer,
            json!({"type":"link_state","pairId":old.id,"state":"failed"}),
            200,
        ));
        assert!(network
            .state(viewer)
            .pairs
            .iter()
            .all(|edge| edge.id != old.id));
        assert_eq!(published_state(network.state(viewer)), AudienceState::Preparing);
        assert!(network.authority.expire(5_199).events.is_empty());
        let wake = network.authority.expire(5_200);
        assert!(wake.events.iter().any(|(_, event)| matches!(event,
            Event::State { state } if state.pairs.iter().any(|p| p.peer_id == source && p.id != old.id))));
        assert!(!wake.events.iter().any(|(_, event)| matches!(event, Event::HostInput { .. })));
        assert!(
            network.authority.expire(5_200).events.is_empty(),
            "physical retry is admitted once without a room wake"
        );
        no_failed_delivery(network.deliver(wake));
        assert!(
            physical_pair(&network, viewer, source).is_some(),
            "active demand retries after cooldown on the existing signaling sockets"
        );
        let restored = pair(&network, viewer, source);
        assert_ne!(restored.id, old.id);
        assert!(restored.incoming.is_empty());
        assert_eq!(published_state(network.state(viewer)), AudienceState::Preparing);
        assert!(network.state(viewer).subscriptions.contains(&publication));
        assert!(network
            .state(viewer)
            .sessions
            .iter()
            .any(|session| session.id == receiver));
        // A completion from the retired transport cannot retire the new attempt.
        {
            network.command_at(
                viewer,
                json!({"type":"link_state", "pairId":old.id, "state":"failed"}),
                5_201,
            );
            let late = network.command_at(
                viewer,
                json!({"type":"signal", "pairId":old.id, "payload":{
                    "exchangeId":Uuid::new_v4(),
                    "description":{"type":"offer", "sdp":"retired-transport"}
                }}),
                5_201,
            );
            assert!(
                late.events.is_empty(),
                "retired signaling must neither forward nor report a room error"
            );
            assert_eq!(pair(&network, viewer, source).id, restored.id);
        }
        for connection in [host, viewer] {
            no_failed_delivery(network.command_at(
                connection,
                json!({"type":"link_state","pairId":restored.id,"state":"connected"}),
                5_202,
            ));
        }
        assert_eq!(published_state(network.state(viewer)), AudienceState::Preparing);
        let flow = pair(&network, viewer, source).incoming[0].id;
        assert_ne!(flow, old_flow);
        network.command_at(
            viewer,
            json!({"type":"flow_state", "pairId":restored.id, "flowId":flow, "state":"decoded"}),
            5_203,
        );
        assert_eq!(published_state(network.state(viewer)), AudienceState::Active);
        assert!(network.authority.expire(30_000).events.is_empty());
        assert_eq!(pair(&network, viewer, source).id, restored.id);
    }
}

#[test]
fn room_participants_follow_personal_activity_and_clear_when_the_host_is_offline() {
    let mut network = RoomNetwork::new();
    let connections: Vec<_> = (0..5).map(|_| Uuid::new_v4()).collect();
    let sessions: Vec<_> = connections
        .iter()
        .map(|c| join(&mut network, *c, None).0)
        .collect();
    let room = network.create(connections[0], RoomAccess::Public, false);
    let participants = |network: &RoomNetwork| {
        network
            .state(connections[1])
            .channel
            .rooms
            .iter()
            .find(|r| r.id == room)
            .unwrap()
            .participant_session_ids
            .iter()
            .copied()
            .collect::<std::collections::BTreeSet<_>>()
    };
    assert!(
        participants(&network).is_empty(),
        "hosting alone is not personal activity"
    );
    browse(&mut network, connections[1], &room, true);
    command(
        &mut network,
        connections[2],
        json!({
            "type":"voice", "roomId":room, "joined":true, "muted":true, "deafened":true
        }),
    );
    let publication = publish(&mut network, connections[3], &room, "screen");
    command(
        &mut network,
        connections[4],
        json!({
            "type":"subscribe", "publicationId":publication, "enabled":true
        }),
    );
    assert_eq!(
        participants(&network),
        sessions[1..].iter().copied().collect()
    );
    browse(&mut network, connections[1], &room, false);
    voice(&mut network, connections[2], &room, false);
    assert_eq!(
        participants(&network),
        sessions[3..].iter().copied().collect()
    );
    command(
        &mut network,
        connections[3],
        json!({"type":"unpublish", "publicationId":publication}),
    );
    assert!(
        participants(&network).is_empty(),
        "retiring a publication also retires its watching activity"
    );

    // The room host has its own authenticated access, without needing a seat.
    let actor = network
        .state(connections[0])
        .sessions
        .iter()
        .find(|s| s.id == sessions[0])
        .unwrap()
        .user_id;
    assert!(network
        .peer_request(
            connections[0],
            &room,
            ConversationCommand::React {
                nonce: 1,
                reaction: "wave".into(),
                target: piik_core::conversation::ReactionTarget::Person { user_id: actor },
            }
        )
        .result
        .is_ok());
    assert!(
        participants(&network).is_empty(),
        "interaction cooldown is not personal activity"
    );
    browse(&mut network, connections[1], &room, true);
    assert_eq!(
        participants(&network),
        std::collections::BTreeSet::from([sessions[1]])
    );
    let effects = network.authority.disconnect(connections[0], 200);
    network.deliver(effects);
    assert!(
        participants(&network).is_empty(),
        "an unavailable room has no live participant projection"
    );
    let effects = network
        .authority
        .expire(200 + piik_core::RECOVERY_MS);
    network.deliver(effects);
    assert!(
        participants(&network).is_empty(),
        "retired host projection stays empty"
    );
}

#[test]
fn sharing_source_receives_registration_changes_and_recovers_missed_clears() {
    let mut network = RoomNetwork::new();
    network.authority.set_standby_scope(piik_core::StandbyScope::Room);
    let [writer, source, viewer, outsider] = [(); 4].map(|_| Uuid::new_v4());
    join(&mut network, writer, None);
    let (session, credential) = join(&mut network, source, None);
    join(&mut network, viewer, None);
    let room = network.create(writer, RoomAccess::Public, false);
    for c in [source, viewer] { browse(&mut network, c, &room, true); }
    let screen = publish(&mut network, source, &room, "screen");
    subscribe_screen(&mut network, viewer, screen);
    let edge = pair(&network, viewer, session).id;
    connect(&mut network, [source, viewer], edge);
    let flow = pair(&network, viewer, session).incoming.iter()
        .find(|flow| flow.publication_id == screen && flow.selected).unwrap().id;
    let registered = network.command(viewer, json!({"type":"input_register","publicationId":screen,
        "flowId":flow,"secret":vec![7u8;32]}));
    assert!(registered.events.iter().any(|(to, e)| *to == source &&
        matches!(e, Event::InputState { registrations, .. } if registrations.len() == 1)));
    let noise = network.command(outsider, json!({"type":"join","name":"Other"}));
    assert!(!noise.events.iter().any(|(_, e)| matches!(e, Event::InputState { .. })));

    let resume = |authority: &mut piik_core::Authority, expected: usize| {
        let socket = Uuid::new_v4();
        let request = json!({"type":"join","name":"Source","credential":credential,"sessionId":session,
            "major":piik_core::PRODUCT_VERSION.major,"minor":piik_core::PRODUCT_VERSION.minor,"canUsePeerTransport":true});
        // Check the resumed connection before the writer can replan its media routes.
        let result = authority.handle(socket, piik_core::wire::Request::parse(&request.to_string()).unwrap(), 100);
        let mut received = result.events.iter().filter(|(to, _)| *to == socket);
        assert!(matches!(received.next(), Some((_, Event::Welcome { session_id, .. })) if *session_id == session));
        let sizes: Vec<_> = received.filter_map(|(_, event)| match event {
            Event::InputState { registrations, .. } => Some(registrations.len()),
            _ => None,
        }).collect();
        assert_eq!(sizes, [expected]);
    };
    resume(&mut network.authority.clone(), 1);
    let lost = network.authority.disconnect(source, 100);
    network.deliver(lost);
    command(&mut network, viewer, json!({"type":"subscribe","publicationId":screen,"enabled":false}));
    resume(&mut network.authority, 0);
}

#[test]
fn input_registration_is_private_and_follows_only_the_committed_picture() {
    use piik_core::input::{self, InputFrame};
    use std::collections::BTreeMap;

    for outcome in ["trial failed", "re-register", "never approved", "unsubscribe", "pause", "rapid", "repeat", "rekey"] {
        let commit = outcome != "trial failed";
        let mut network = RoomNetwork::new();
        // The room operator is not the publisher: it must never receive keys.
        let connections: Vec<_> = (0..4).map(|_| Uuid::new_v4()).collect();
        let sessions: Vec<_> = connections
            .iter()
            .map(|c| join(&mut network, *c, None).0)
            .collect();
        let room = network.create(connections[0], RoomAccess::Public, false);
        for index in 1..4 {
            join_room_interests(&mut network, connections[index], &room);
        }
        for (from, to) in [(2, 0), (0, 1), (1, 3)] {
            warm_pair(
                &mut network,
                connections[from],
                connections[to],
                sessions[from],
            );
        }
        let relay = 1;
        let source = 2;
        let publication = publish(&mut network, connections[source], &room, "screen");
        command(
            &mut network,
            connections[3],
            json!({"type":"subscribe","publicationId":publication,"enabled":true}),
        );
        let incoming = |network: &RoomNetwork, index: usize, selected: bool| {
            network
                .state(connections[index])
                .pairs
                .iter()
                .find_map(|pair| {
                    pair.incoming
                        .iter()
                        .find(|flow| {
                            flow.publication_id == publication && flow.selected == selected
                        })
                        .map(|flow| (pair.id, flow.id))
                })
                .unwrap()
        };
        let operator_flow = incoming(&network, 0, true).1;
        let denied = network.command(connections[0], json!({"type":"input_register","publicationId":publication,"flowId":operator_flow,"secret":vec![7u8;32]}));
        assert!(denied.events.iter().any(|(_, event)| matches!(event, Event::Error { code, .. } | Event::Reply { result: ReplyResult::Error { code }, .. } if code == "unassigned_input_route")), "room administration without watching does not grant input");
        for index in [0, relay] {
            command(
                &mut network,
                connections[index],
                json!({"type":"subscribe","publicationId":publication,"enabled":true}),
            );
        }
        let leaf = incoming(&network, 3, true).1;
        let registered = network.command(connections[3], json!({"type":"input_register","publicationId":publication,"flowId":leaf,"secret":vec![7u8;32]}));
        let private: Vec<_> = registered
            .events
            .iter()
            .filter_map(|(connection, event)| {
                if let Event::InputState { registrations, .. } = event {
                    Some((*connection, registrations))
                } else {
                    None
                }
            })
            .collect();
        assert!(private.len() == 1 && private[0].0 == connections[source]);
        assert!(
            private[0].1.len() == 1
                && private[0].1[0].secret == [7; 32]
                && private[0].1[0].flow_id == leaf
        );
        for connection in &connections {
            assert!(!serde_json::to_string(network.state(*connection))
                .unwrap()
                .contains("\"secret\""));
        }
        let controllers = json!([{ "controllerSessionId": sessions[3], "flowId": leaf }]);
        let control_visible = |network: &RoomNetwork, connection| network.state(connection).publications.iter()
            .find(|p| p.id == publication).unwrap().audience.iter()
            .find(|person| person.session_id == sessions[3]).is_some_and(|person| person.controlling);
        assert!(!control_visible(&network, connections[0]), "registering encryption is not device approval");
        let forbidden = network.command(connections[3], json!({"type":"input_presence", "publicationId": publication, "controllers":controllers}));
        assert!(forbidden.events.iter().any(|(_, event)| matches!(event,
            Event::Reply { result: ReplyResult::Error { code }, .. } | Event::Error { code, .. } if code == "forbidden")));
        command(&mut network, connections[source], json!({"type":"input_presence", "publicationId":publication, "controllers":controllers}));
        assert!(connections.iter().all(|connection| control_visible(&network, *connection)), "all admitted viewers receive the same source-owned fact");
        for connection in &connections {
            let snapshot = serde_json::to_value(network.state(*connection)).unwrap();
            let person = snapshot["publications"].as_array().unwrap().iter()
                .find(|source| source["id"] == publication.to_string()).unwrap()["audience"].as_array().unwrap().iter()
                .find(|person| person["sessionId"] == sessions[3].to_string()).unwrap();
            assert_eq!(person["controlling"], true);
            for private in ["secret", "grant", "password", "flowId"] { assert!(person.get(private).is_none()); }
        }
        command(&mut network, connections[source], json!({"type":"input_presence", "publicationId":publication, "controllers":[]}));
        assert!(!control_visible(&network, connections[0]), "release retires presence without retiring the picture");
        command(&mut network, connections[source], json!({"type":"input_presence", "publicationId":publication, "controllers":controllers}));
        command(&mut network, connections[source], json!({"type":"set_paused", "publicationId":publication, "paused":true}));
        assert!(!control_visible(&network, connections[0]), "paused sharing cannot keep a control emblem");
        command(&mut network, connections[source], json!({"type":"set_paused", "publicationId":publication, "paused":false}));
        assert!(!control_visible(&network, connections[0]), "resume alone cannot revive a former approval");
        command(&mut network, connections[source], json!({"type":"input_presence", "publicationId":publication, "controllers":controllers}));
        assert!(!serde_json::to_string(&network.authority.export_state())
            .unwrap()
            .contains("\"secret\""));

        // Exercise the actual projected multi-hop lineage in both directions.
        let mut frame = InputFrame {
            publication_id: publication,
            controller_session_id: sessions[3],
            route_id: leaf,
            flow_id: leaf,
            data: Some(json!({"opaque":"encrypted payload"})),
            closed: None,
            ready: None,
        };
        let mut bindings = BTreeMap::new();
        let (mut endpoint, mut from) = (sessions[3], None);
        loop {
            let index = sessions.iter().position(|s| *s == endpoint).unwrap();
            let routed = input::route(
                &mut frame,
                endpoint,
                network.state(connections[index]),
                from,
                None,
            )
            .unwrap();
            bindings.insert(endpoint, routed.binding);
            let Some(next) = routed.next_hop else {
                assert_eq!(endpoint, sessions[source]);
                break;
            };
            from = Some(endpoint);
            endpoint = next;
        }
        assert_eq!(
            bindings.len(),
            4,
            "the fixture must cover an internal relay, not only a direct pair"
        );
        from = None;
        loop {
            let index = sessions.iter().position(|s| *s == endpoint).unwrap();
            let routed = input::route(
                &mut frame,
                endpoint,
                network.state(connections[index]),
                from,
                bindings.get(&endpoint),
            )
            .unwrap();
            let Some(next) = routed.next_hop else {
                assert_eq!(endpoint, sessions[3]);
                break;
            };
            from = Some(endpoint);
            endpoint = next;
        }
        assert_eq!(frame.route_id, leaf);
        assert_eq!(frame.flow_id, leaf);
        assert_eq!(frame.data, Some(json!({"opaque":"encrypted payload"})));

        for index in [0, relay, 3] {
            let (pair, flow) = incoming(&network, index, true);
            command(
                &mut network,
                connections[index],
                json!({"type":"flow_state","pairId":pair,"flowId":flow,"state":"decoded"}),
            );
        }
        let warm_room = network.create(connections[source], RoomAccess::Public, false);
        let warm_screen = publish(&mut network, connections[source], &warm_room, "screen");
        subscribe_screen(&mut network, connections[relay], warm_screen);
        let warm_edge = physical_pair(&network, connections[relay], sessions[source])
            .expect("direct relay shortcut");
        connect(
            &mut network,
            [connections[source], connections[relay]],
            warm_edge,
        );
        let trial = incoming(&network, 3, false);
        let denied = network.command(connections[3], json!({"type":"input_register","publicationId":publication,"flowId":trial.1,"secret":vec![9u8;32]}));
        assert!(denied.events.iter().any(|(_, event)| matches!(event, Event::Error { code, .. } | Event::Reply { result: ReplyResult::Error { code }, .. } if code == "unassigned_input_route")), "a prepared trial cannot replace the committed input secret");
        if outcome == "never approved" {
            command(&mut network, connections[source], json!({
                "type":"input_presence","publicationId":publication,"controllers":[]
            }));
        }
        let proof = piik_core::input::InputReroute {
            publication_id: publication, controller_session_id: sessions[3], flow_id: leaf,
        };
        if commit {
            for index in [relay, 3] {
                let (pair, flow) = incoming(&network, index, false);
                let effects = network.command(
                    connections[index],
                    json!({"type":"flow_state","pairId":pair,"flowId":flow,"state":"switch_ready"}),
                );
                if index == 3 {
                    let mut updates = effects.events.iter().filter(|(_, event)| matches!(event, Event::InputState { .. }));
                    let (to, event) = updates.next().expect("old route retired");
                    assert!(updates.next().is_none());
                    assert_eq!(*to, connections[source]);
                    let Event::InputState { registrations, rerouting } = event else { unreachable!() };
                    assert!(registrations.is_empty());
                    if outcome == "never approved" {
                        assert!(rerouting.is_empty());
                        assert!(json!(event).get("rerouting").is_none());
                    } else {
                        assert_eq!(rerouting.as_slice(), &[proof]);
                        assert_eq!(json!(event)["rerouting"], json!([{
                            "publicationId":publication,"controllerSessionId":sessions[3],"flowId":leaf
                        }]));
                    }
                }
            }
            assert!(
                !bindings[&sessions[3]].current(sessions[3], network.state(connections[3])),
                "queued old input cannot use a newly committed path"
            );
            assert!(!control_visible(&network, connections[0]), "route replacement retires old control presence");
            let stale = network.command(connections[3], json!({"type":"input_register","publicationId":publication,"flowId":leaf,"secret":vec![7u8;32]}));
            assert!(stale
                .events
                .iter()
                .any(|(_, event)| matches!(event, Event::Error { .. } | Event::Reply { result: ReplyResult::Error { .. }, .. })));
            if outcome == "never approved" { continue; }
            if outcome == "pause" || outcome == "unsubscribe" {
                let cleared = if outcome == "pause" {
                    network.command(connections[source], json!({"type":"set_paused","publicationId":publication,"paused":true}))
                } else {
                    network.command(connections[3], json!({"type":"subscribe","publicationId":publication,"enabled":false}))
                };
                assert!(cleared.events.iter().any(|(to, event)| *to == connections[source] && matches!(event,
                    Event::InputState { registrations, rerouting } if registrations.is_empty() && rerouting.is_empty())));
                continue;
            }
            // The device reports the old grant released. This cannot resurrect presence
            // or erase a route change before the new registration reaches the source.
            command(&mut network, connections[source], json!({"type":"input_presence","publicationId":publication,"controllers":[]}));
            let fresh = incoming(&network, 3, true).1;
            assert_ne!(fresh, leaf);
            let registered = network.command(connections[3], json!({"type":"input_register","publicationId":publication,"flowId":fresh,"secret":vec![9u8;32]}));
            assert!(registered.events.iter().any(|(connection, event)| *connection == connections[source] && matches!(event, Event::InputState { registrations, rerouting } if rerouting.is_empty() && registrations.len() == 1 && registrations[0].secret == [9;32] && registrations[0].flow_id == fresh)));
            assert!(!control_visible(&network, connections[0]), "registration cannot restore consent");
            if matches!(outcome, "rapid" | "repeat" | "rekey") {
                // A -> B is registered, but the source has not granted B yet.
                if outcome != "rapid" {
                    let byte = if outcome == "repeat" { 9u8 } else { 10u8 };
                    command(&mut network, connections[3], json!({
                        "type":"input_register","publicationId":publication,"flowId":fresh,"secret":vec![byte;32]
                    }));
                }
                let (old_pair, _) = incoming(&network, 3, true);
                command(&mut network, connections[3], json!({
                    "type":"flow_state","pairId":old_pair,"flowId":fresh,"state":"decoded"
                }));
                let direct = warm_pair(&mut network, connections[source], connections[3], sessions[source]);
                let (pair, next) = incoming(&network, 3, false);
                assert_eq!(pair, direct);
                assert_ne!(next, fresh);
                let switched = network.command(connections[3], json!({
                    "type":"flow_state","pairId":pair,"flowId":next,"state":"switch_ready"
                }));
                assert_eq!(incoming(&network, 3, true), (direct, next));
                let (to, update) = switched.events.iter().find(|(_, e)| matches!(e, Event::InputState { .. })).unwrap();
                assert_eq!(*to, connections[source]);
                let Event::InputState { registrations, rerouting } = update else { unreachable!() };
                assert!(registrations.is_empty());
                if outcome == "rapid" {
                    assert_eq!(rerouting.as_slice(), &[input::InputReroute { flow_id: fresh, ..proof }]);
                } else {
                    assert!(rerouting.is_empty());
                }
                assert!(!control_visible(&network, connections[0]));
                continue;
            }
            command(&mut network, connections[source], json!({"type":"input_presence", "publicationId":publication, "controllers":controllers}));
            assert!(!control_visible(&network, connections[0]), "late old-flow approval cannot color a new route");
            command(&mut network, connections[source], json!({"type":"input_presence", "publicationId":publication,
                "controllers":[{"controllerSessionId":sessions[3],"flowId":fresh}]}));
            assert!(control_visible(&network, connections[0]));
        } else {
            let effects = network.command(
                connections[3],
                json!({"type":"flow_state","pairId":trial.0,"flowId":trial.1,"state":"failed"}),
            );
            assert!(bindings[&sessions[3]].current(sessions[3], network.state(connections[3])));
            assert!(!effects.events.iter().any(|(_, event)| matches!(event, Event::InputState { .. })));
            assert!(control_visible(&network, connections[0]), "a failed trial retains the current registration");
        }
        let stopped = network.command(
            connections[3],
            json!({"type":"subscribe","publicationId":publication,"enabled":false}),
        );
        assert!(stopped.events.iter().any(|(connection, event)| *connection == connections[source] && matches!(event, Event::InputState { registrations, rerouting } if registrations.is_empty() && rerouting.is_empty())));
        assert!(!control_visible(&network, connections[0]), "stop watching retires the corresponding emblem");
    }
}

#[test]
fn revoking_a_private_transit_retires_its_branch_and_keeps_its_public_pair() {
    let mut network = RoomNetwork::new();
    let connections: Vec<_> = (0..4).map(|_| Uuid::new_v4()).collect();
    let sessions: Vec<_> = connections
        .iter()
        .map(|connection| join(&mut network, *connection, None).0)
        .collect();
    let room = network.create(connections[0], RoomAccess::Private, true);
    let invitation = network
        .command(connections[0], json!({"type":"room_invite","roomId":room,"requestId":"invite"}))
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::Reply { room_id: Some(_), result: ReplyResult::Invite { key }, .. } => Some(key),
            _ => None,
        })
        .unwrap();
    for index in 1..4 {
        command(
            &mut network,
            connections[index],
            json!({"type":"enter_room","roomId":room,"inviteKey":invitation}),
        );
        join_room_interests(&mut network, connections[index], &room);
    }
    let relay = 1;
    let relay_session = sessions[relay];
    for (from, to) in [(0, 1), (0, 2), (1, 3)] {
        warm_pair(
            &mut network,
            connections[from],
            connections[to],
            sessions[from],
        );
    }
    let private = publish(&mut network, connections[0], &room, "screen");
    for index in 1..4 {
        command(
            &mut network,
            connections[index],
            json!({"type":"subscribe","publicationId":private,"enabled":true}),
        );
    }
    let public_room = network.create(connections[0], RoomAccess::Public, false);
    let public = publish(&mut network, connections[0], &public_room, "screen");
    command(
        &mut network,
        connections[relay],
        json!({"type":"subscribe","publicationId":public,"enabled":true}),
    );
    let shared_pair = network
        .state(connections[relay])
        .pairs
        .iter()
        .find(|pair| {
            pair.incoming
                .iter()
                .any(|flow| flow.publication_id == public)
        })
        .unwrap()
        .id;
    assert!(network
        .state(connections[relay])
        .pairs
        .iter()
        .find(|pair| pair.id == shared_pair)
        .unwrap()
        .incoming
        .iter()
        .any(|flow| flow.publication_id == private));
    let public_flow = network
        .state(connections[relay])
        .pairs
        .iter()
        .find(|pair| pair.id == shared_pair)
        .unwrap()
        .incoming
        .iter()
        .find(|flow| flow.publication_id == public)
        .unwrap()
        .id;
    let user = network
        .state(connections[relay])
        .sessions
        .iter()
        .find(|session| session.id == relay_session)
        .unwrap()
        .user_id;
    command(
        &mut network,
        connections[0],
        json!({"type":"revoke_room_access","roomId":room,"userId":user}),
    );
    let retired = network.state(connections[relay]);
    assert!(!retired
        .publications
        .iter()
        .any(|publication| publication.id == private));
    assert!(retired.pairs.iter().any(|pair| pair.id == shared_pair
        && pair
            .incoming
            .iter()
            .any(|flow| flow.publication_id == public)));
    let replacement = network
        .state(connections[3])
        .pairs
        .iter()
        .find(|p| p.peer_id == sessions[0])
        .unwrap()
        .id;
    connect(&mut network, [connections[0], connections[3]], replacement);
    assert!(network
        .state(connections[3])
        .pairs
        .iter()
        .any(|pair| pair.peer_id != relay_session
            && pair
                .incoming
                .iter()
                .any(|flow| flow.publication_id == private)));
    assert!(!network
        .state(connections[3])
        .pairs
        .iter()
        .any(|pair| pair.peer_id == relay_session
            && pair
                .incoming
                .iter()
                .any(|flow| flow.publication_id == private)));
    command(
        &mut network,
        connections[0],
        json!({"type":"unpublish", "publicationId":private}),
    );
    assert!(
        network.state(connections[relay]).pairs.iter().any(|pair| {
            pair.id == shared_pair && pair.incoming.iter().any(|flow| flow.id == public_flow)
        }),
        "retiring one room's source preserves the other room's physical and media leases"
    );
    command(
        &mut network,
        connections[relay],
        json!({"type":"subscribe", "publicationId":public, "enabled":false}),
    );
    assert!(
        !network
            .state(connections[relay])
            .pairs
            .iter()
            .any(|pair| pair.id == shared_pair
                && (!pair.incoming.is_empty()
                    || !pair.outgoing.is_empty()
                    || !pair.rooms.is_empty())),
        "ending the public watch releases the final business lease"
    );
}

#[test]
fn current_host_session_and_stopping_reading_preserve_activity() {
    let mut network = RoomNetwork::new();
    let host = Uuid::new_v4();
    let other_page = Uuid::new_v4();
    let viewer = Uuid::new_v4();
    let (host_session, credential) = join(&mut network, host, None);
    let (other_session, _) = join(&mut network, other_page, Some(&credential));
    let (viewer_session, _) = join(&mut network, viewer, None);
    let room = network.create(host, RoomAccess::Public, false);
    join_room_interests(&mut network, viewer, &room);
    let pair_id = pair(&network, viewer, host_session).id;
    let delivery = network
        .state(viewer)
        .channel
        .rooms
        .iter()
        .find(|entry| entry.id == room)
        .unwrap()
        .delivery
        .as_ref()
        .unwrap();
    assert_eq!(delivery.host_session_id, host_session);
    assert_ne!(delivery.host_session_id, other_session);
    assert!(
        network
            .state(viewer)
            .channel
            .rooms
            .iter()
            .find(|entry| entry.id == room)
            .unwrap()
            .reading
    );
    voice(&mut network, host, &room, true);
    voice(&mut network, viewer, &room, true);
    let speaking = publish(&mut network, viewer, &room, "voice");
    command(
        &mut network,
        viewer,
        json!({"type":"link_state","pairId":pair_id,"state":"connected"}),
    );
    assert!(
        !pair(&network, host, viewer_session)
            .incoming
            .iter()
            .any(|flow| flow.publication_id == speaking),
        "one endpoint report is insufficient"
    );
    command(
        &mut network,
        host,
        json!({"type":"link_state","pairId":pair_id,"state":"connected"}),
    );
    assert!(
        pair(&network, host, viewer_session)
            .incoming
            .iter()
            .any(|flow| flow.publication_id == speaking),
        "both reports establish the voice path"
    );
    voice(&mut network, host, &room, false);
    let screen = publish(&mut network, viewer, &room, "screen");
    let manager = Uuid::new_v4();
    command(
        &mut network,
        manager,
        json!({"type":"join","name":"Owner","ownerKey":"owner"}),
    );
    let before = network.state(viewer).clone();
    command(
        &mut network,
        manager,
        json!({"type":"update_domain","name":"Friends domain","icon":"future_domain-v2"}),
    );
    command(
        &mut network,
        host,
        json!({"type":"update_room","roomId":room,"name":"Session room","icon":"future_room-v2","access":"public","hidden":false}),
    );
    let after = network.state(viewer);
    assert_eq!(after.channel.name, "Friends domain");
    assert_eq!(
        serde_json::to_value(&after.channel.icon).unwrap(),
        "future_domain-v2"
    );
    assert_eq!(
        after
            .channel
            .rooms
            .iter()
            .find(|entry| entry.id == room)
            .unwrap()
            .name,
        "Session room"
    );
    assert_eq!(
        serde_json::to_value(
            &after
                .channel
                .rooms
                .iter()
                .find(|entry| entry.id == room)
                .unwrap()
                .icon
        )
        .unwrap(),
        "future_room-v2"
    );
    assert_eq!(
        serde_json::to_value(&after.pairs).unwrap(),
        serde_json::to_value(&before.pairs).unwrap(),
        "metadata preserves transport and flow leases"
    );
    assert_eq!(
        serde_json::to_value(&after.publications).unwrap(),
        serde_json::to_value(&before.publications).unwrap()
    );
    assert_eq!(
        serde_json::to_value(&after.voice).unwrap(),
        serde_json::to_value(&before.voice).unwrap()
    );
    let durable_policy = serde_json::to_value(network.policy(&room)).unwrap();
    browse(&mut network, viewer, &room, false);
    let other_room = network.create(other_page, RoomAccess::Public, false);
    browse(&mut network, viewer, &other_room, true);
    let state = network.state(viewer);
    assert!(
        !state
            .channel
            .rooms
            .iter()
            .find(|entry| entry.id == room)
            .unwrap()
            .reading
    );
    assert!(state.publications.iter().any(|entry| entry.id == screen));
    assert!(state
        .voice
        .iter()
        .any(|entry| entry.session_id == viewer_session && entry.room_id == room));
    assert_eq!(pair(&network, viewer, host_session).id, pair_id);
    voice(&mut network, viewer, &room, false);
    assert_eq!(
        pair(&network, viewer, host_session).id,
        pair_id,
        "the shared physical connection remains usable after leaving voice"
    );
    command(
        &mut network,
        viewer,
        json!({"type":"unpublish", "publicationId":screen}),
    );
    assert_eq!(
        serde_json::to_value(network.policy(&room)).unwrap(),
        durable_policy,
        "room activity stays out of durable policy"
    );
    assert!(
        !network
            .state(viewer)
            .pairs
            .iter()
            .any(|entry| entry.rooms.contains(&room)),
        "ending room activities releases their data grants"
    );
}

// Inspect the authority turn before RoomNetwork consumes its writer inputs.
fn recover_idle_spare(net: &mut RoomNetwork, reporter: Uuid, backup: Uuid, rooms: &[&str]) -> piik_core::Effects {
    let report = json!({"type":"link_state","pairId":backup,"state":"connected"});
    let restored = net.authority.handle(reporter, piik_core::wire::Request::parse(&report.to_string()).unwrap(), 100);
    let notified: Vec<_> = restored.events.iter().filter_map(|(_, event)| match event {
        Event::HostInput { room_id, .. } => Some(room_id.as_str()),
        _ => None,
    }).collect();
    assert_eq!(notified.as_slice(), rooms);
    let delivered = net.deliver(restored);
    assert!(!delivered.events.iter().any(|(_, event)| matches!(event,
        Event::Error { .. } | Event::Reply { result: ReplyResult::Error { .. }, .. })));
    delivered
}

#[test]
fn recovered_idle_spare_serves_voice_independently_of_screen_policy() {
    use piik_core::host::{TransitMode, TransitPolicy};
    let mut net = RoomNetwork::new();
    let [source, listener, spare] = std::array::from_fn(|_| Uuid::new_v4());
    let [s, _, c] = [source, listener, spare].map(|id| join(&mut net, id, None).0);
    let room = net.create(source, RoomAccess::Public, false);
    for id in [source, listener, spare] {
        join_room_interests(&mut net, id, &room);
    }
    let old = warm_pair(&mut net, source, listener, s);
    let upstream = warm_pair(&mut net, source, spare, s);
    let backup = warm_pair(&mut net, spare, listener, c);
    net.authority.set_transit_policy(TransitPolicy { screen: TransitMode::Required,
        voice: TransitMode::Off, files: TransitMode::Off });
    let voice = publish(&mut net, source, &room, "voice");
    for (who, edge) in [(listener, old), (spare, upstream)] {
        let flow = pair(&net, who, s).incoming.into_iter().find(|f| f.publication_id == voice && f.selected).unwrap();
        command(&mut net, who, json!({"type":"flow_state","pairId":edge,"flowId":flow.id,"state":"forwardable"}));
    }
    // A sender-only loss cannot authorize a listener repair.
    command(&mut net, source, json!({"type":"link_state","pairId":old,"state":"disconnected"}));
    command(&mut net, listener, json!({"type":"link_state","pairId":backup,"state":"disconnected"}));
    recover_idle_spare(&mut net, listener, backup, &[]);
    assert!(!pair(&net, listener, c).incoming.iter().any(|f| f.publication_id == voice));
    command(&mut net, source, json!({"type":"link_state","pairId":old,"state":"connected"}));
    for (edge, state) in [(backup, "disconnected"), (old, "disconnected"), (backup, "connected")] {
        command(&mut net, listener, json!({"type":"link_state","pairId":edge,"state":state}));
    }
    assert!(pair(&net, listener, s).incoming.iter().any(|f| f.publication_id == voice && f.selected));
    assert!(pair(&net, listener, c).incoming.iter().any(|f| f.publication_id == voice && !f.selected));
}

#[test]
fn a_recovered_idle_spare_can_reach_a_viewer_below_the_cut() {
    let mut net = RoomNetwork::new();
    let [source, relay, viewer, spare] = std::array::from_fn(|_| Uuid::new_v4());
    let [s, r, _, c] = [source, relay, viewer, spare].map(|id| join(&mut net, id, None).0);
    let room = net.create(source, RoomAccess::Public, false);
    for id in [source, relay, viewer, spare] {
        join_room_interests(&mut net, id, &room);
    }
    let cut = warm_pair(&mut net, source, relay, s);
    warm_pair(&mut net, relay, viewer, r);
    warm_pair(&mut net, source, spare, s);
    let screen = publish(&mut net, source, &room, "screen");
    for (who, parent) in [(relay, s), (spare, s), (viewer, r)] {
        subscribe_screen(&mut net, who, screen);
        let incoming = pair(&net, who, parent);
        let flow = incoming.incoming.iter().find(|f| f.publication_id == screen && f.selected).unwrap();
        command(&mut net, who, json!({"type":"flow_state","pairId":incoming.id,"flowId":flow.id,"state":"decoded"}));
    }
    let backup = warm_pair(&mut net, spare, viewer, c);
    let old = pair(&net, viewer, r).incoming.into_iter().find(|f| f.publication_id == screen && f.selected).unwrap();
    let trial = |net: &RoomNetwork| pair(net, viewer, c).incoming.iter().any(|f| f.publication_id == screen && !f.selected);
    command(&mut net, viewer, json!({"type":"link_state","pairId":backup,"state":"disconnected"}));
    command(&mut net, relay, json!({"type":"link_state","pairId":cut,"state":"disconnected"}));
    assert!(!trial(&net));
    // warm_pair left both endpoints in another room, with no screen demand there.
    recover_idle_spare(&mut net, viewer, backup, &[room.as_str()]);
    assert!(pair(&net, viewer, r).incoming.iter().any(|f| f.id == old.id && f.selected));
    assert!(trial(&net));
}

#[test]
fn voice_uses_only_mutually_confirmed_paths_and_non_listeners_can_forward_both_directions() {
    let mut network = RoomNetwork::new();
    let b = Uuid::new_v4();
    let c = Uuid::new_v4();
    let d = Uuid::new_v4();
    let (bs, _) = join(&mut network, b, None);
    let (cs, _) = join(&mut network, c, None);
    let (ds, _) = join(&mut network, d, None);
    let room = network.create(b, RoomAccess::Public, false);
    browse(&mut network, c, &room, true);
    let relay_picture = publish(&mut network, c, &room, "screen");
    join_room_interests(&mut network, d, &room);
    voice(&mut network, b, &room, true);
    voice(&mut network, d, &room, true);
    subscribe_screen(&mut network, b, relay_picture);
    let from_b = publish(&mut network, b, &room, "voice");
    let from_d = publish(&mut network, d, &room, "voice");
    let bc = pair(&network, b, cs);
    command(
        &mut network,
        c,
        json!({"type":"link_state", "pairId":bc.id, "state":"connected"}),
    );
    assert!(
        network.state(c).pairs.iter().all(|p| !p
            .incoming
            .iter()
            .any(|flow| flow.publication_id == from_b)
            && !p.incoming.iter().any(|flow| flow.publication_id == from_d)),
        "one endpoint's open report cannot make a usable connection"
    );
    command(
        &mut network,
        b,
        json!({"type":"link_state", "pairId":bc.id, "state":"connected"}),
    );
    command(
        &mut network,
        b,
        json!({"type":"subscribe","publicationId":relay_picture,"enabled":false}),
    );
    let bd = pair(&network, b, ds);
    command(
        &mut network,
        d,
        json!({"type":"link_state", "pairId":bd.id, "state":"failed"}),
    );
    let cd = physical_pair(&network, c, ds).unwrap();
    command(
        &mut network,
        d,
        json!({"type":"link_state", "pairId":cd, "state":"connected"}),
    );
    assert!(
        network
            .state(d)
            .pairs
            .iter()
            .all(|p| !p.incoming.iter().any(|flow| flow.publication_id == from_b)),
        "the replacement also needs both endpoint reports"
    );
    command(
        &mut network,
        c,
        json!({"type":"link_state", "pairId":cd, "state":"connected"}),
    );
    fn flow_pair(net: &RoomNetwork, socket: Uuid, peer: Uuid) -> PairInfo {
        net.state(socket)
            .pairs
            .iter()
            .find(|edge| edge.peer_id == peer)
            .unwrap()
            .clone()
    }

    let cb = flow_pair(&network, c, bs);
    let cd = flow_pair(&network, c, ds);
    assert!(
        cb.incoming.iter().any(|flow| flow.publication_id == from_b)
            && cb.outgoing.iter().any(|flow| flow.publication_id == from_d)
    );
    assert!(
        cd.incoming.iter().any(|flow| flow.publication_id == from_d)
            && cd.outgoing.iter().any(|flow| flow.publication_id == from_b)
    );
    assert!(
        !network.state(c).subscriptions.contains(&from_b)
            && !network.state(c).subscriptions.contains(&from_d)
    );
    assert!(
        !network.state(c).voice.iter().any(|v| v.session_id == cs),
        "transit does not join local microphone or listening"
    );
    let input = cb.incoming.iter().find(|f| f.publication_id == from_b).unwrap();
    let output = cd.outgoing.iter().find(|f| f.publication_id == from_b).unwrap();
    let browser = flow_pair(&network, d, cs);
    let delivered = browser.incoming.iter().find(|f| f.publication_id == from_b).unwrap();
    assert!(input.selected && output.selected && delivered.selected);
    assert_eq!(delivered.id, output.id);
    assert_eq!(delivered.input_flow_id, Some(input.id));
    let before_mute = serde_json::to_value(&network.state(d).publications).unwrap();
    let before_flows = serde_json::to_value(&network.state(d).pairs).unwrap();
    command(
        &mut network,
        d,
        json!({"type":"voice","roomId":room,"joined":true,"muted":true,"deafened":true}),
    );
    command(
        &mut network,
        d,
        json!({"type":"publish","publication":{"id":from_d,"roomId":room,"kind":"voice"}}),
    );
    assert!(
        network
            .state(d)
            .voice
            .iter()
            .find(|voice| voice.session_id == ds)
            .unwrap()
            .muted
    );
    assert_eq!(
        serde_json::to_value(&network.state(d).publications).unwrap(),
        before_mute
    );
    assert_eq!(
        serde_json::to_value(&network.state(d).pairs).unwrap(),
        before_flows
    );
    assert!(network.state(d).subscriptions.contains(&from_b));
    assert!(network.state(b).subscriptions.contains(&from_d));
    assert_eq!(flow_pair(&network, c, ds).id, cd.id);
    voice(&mut network, d, &room, true);
    for (connection, own_voice) in [(b, from_b), (d, from_d)] {
        assert!(
            network.state(connection).pairs.iter().all(|p| !p
                .incoming
                .iter()
                .any(|flow| flow.publication_id == own_voice)),
            "a speaker never gets its own publication back"
        );
    }
    subscribe_screen(&mut network, b, relay_picture);
    let (screen_pair, screen_flow) = screen_input(&network, b, cs, relay_picture).unwrap();
    assert_eq!(screen_pair, cb.id);
    let live_cd = flow_pair(&network, d, cs);
    assert!(live_cd
        .incoming
        .iter()
        .any(|flow| flow.publication_id == from_b));
    command(
        &mut network,
        d,
        json!({"type":"link_state","pairId":live_cd.id,"state":"failed"}),
    );
    let (retained_pair, retained_flow) = screen_input(&network, b, cs, relay_picture).unwrap();
    assert_eq!(
        (retained_pair, retained_flow.id),
        (screen_pair, screen_flow.id)
    );
    command(
        &mut network,
        c,
        json!({"type":"unpublish","publicationId":relay_picture}),
    );
    browse(&mut network, c, &room, false);
    assert!(
        !network
            .state(c)
            .channel
            .rooms
            .iter()
            .find(|r| r.id == room)
            .unwrap()
            .participant_session_ids
            .contains(&cs),
        "media transit does not create a seat"
    );
    assert!(network.state(c).pairs.iter().all(|pair| pair
        .incoming
        .iter()
        .chain(&pair.outgoing)
        .all(|flow| flow.publication_id != from_b && flow.publication_id != from_d)));
    browse(&mut network, c, &room, true);
    let screen = publish(&mut network, c, &room, "screen");
    command(
        &mut network,
        b,
        json!({"type":"subscribe", "publicationId":screen, "enabled":true}),
    );
    let physical = network
        .state(b)
        .pairs
        .iter()
        .find(|edge| edge.peer_id == cs)
        .unwrap()
        .id;
    connect(&mut network, [b, c], physical);
    let independent = network
        .state(b)
        .pairs
        .iter()
        .find(|p| p.incoming.iter().any(|flow| flow.publication_id == screen))
        .unwrap()
        .id;
    assert_eq!(flow_pair(&network, c, bs).id, independent);
    voice(&mut network, b, &room, false);
    voice(&mut network, d, &room, false);
    assert_eq!(
        flow_pair(&network, c, bs).id,
        independent,
        "screen and remaining room demand retain the shared pair"
    );
    command(
        &mut network,
        b,
        json!({"type":"subscribe", "publicationId":screen, "enabled":false}),
    );
    assert_eq!(
        flow_pair(&network, c, bs).id,
        independent,
        "removing the media lease keeps the confirmed pool connection"
    );
    let user = network
        .state(c)
        .sessions
        .iter()
        .find(|s| s.id == cs)
        .unwrap()
        .user_id;
    command(
        &mut network,
        c,
        json!({"type":"unpublish","publicationId":screen}),
    );
    assert!(network.state(c).sessions.iter().any(|s| s.id == cs));
    assert!(network.state(c).users.iter().any(|u| u.id == user));
    assert!(!network.state(b).publications.iter().any(|p| p.id == screen));
}

#[test]
fn failed_room_data_channel_repairs_file_without_closing_a_shared_screen_pair() {
    let mut network = RoomNetwork::new();
    let [source, relay, viewer] = [(); 3].map(|_| Uuid::new_v4());
    let [source_id, relay_id, viewer_id] =
        [source, relay, viewer].map(|socket| join(&mut network, socket, None).0);
    let room = network.create(source, RoomAccess::Public, false);
    browse(&mut network, relay, &room, true);
    for (from, to, id) in [
        (source, viewer, source_id),
        (source, relay, source_id),
        (relay, viewer, relay_id),
    ] {
        warm_pair(&mut network, from, to, id);
    }
    let screen = publish(&mut network, source, &room, "screen");
    subscribe_screen(&mut network, viewer, screen);
    let active = screen_input(&network, viewer, source_id, screen).unwrap();
    command(
        &mut network,
        viewer,
        json!({"type":"flow_state","pairId":active.0,"flowId":active.1.id,"state":"decoded"}),
    );
    let (seq, file) = offer_file(&mut network, source, &room, "data.bin");
    command(
        &mut network,
        viewer,
        json!({"type":"file_receive","roomId":room,"messageSeq":seq,"attachmentId":file.id,"enabled":true}),
    );
    assert_eq!(network.state(viewer).files[0].upstream, Some(source_id));
    assert!(pair(&network, viewer, source_id).rooms.contains(&room));
    for endpoint in [source, viewer] {
        command(
            &mut network,
            endpoint,
            json!({"type":"room_data_state","roomId":room,"pairId":active.0,"ready":true}),
        );
    }
    command(
        &mut network,
        viewer,
        json!({"type":"room_data_state","roomId":room,"pairId":active.0,"ready":false}),
    );
    assert_eq!(
        screen_input(&network, viewer, source_id, screen),
        Some(active)
    );
    assert!(pair(&network, viewer, source_id).rooms.is_empty());
    assert_eq!(network.state(viewer).files[0].upstream, Some(relay_id));
    assert!(network.state(relay).files[0]
        .downstream
        .contains(&viewer_id));
    for ready in [true, false] {
        let ignored = network.command(
            viewer,
            json!({"type":"room_data_state","roomId":room,"pairId":active.0,"ready":ready}),
        );
        assert!(!ignored
            .events
            .iter()
            .any(|(_, event)| matches!(event, Event::HostInput { .. })));
    }
    assert_eq!(network.state(viewer).files[0].upstream, Some(relay_id));
}

#[test]
fn uploader_endpoint_selection_uses_the_last_link_confirmation_without_an_extra_sync() {
    let mut network = RoomNetwork::new();
    let host = Uuid::new_v4();
    let source = Uuid::new_v4();
    let copy = Uuid::new_v4();
    let viewer = Uuid::new_v4();
    join(&mut network, host, None);
    let (source_session, credential) = join(&mut network, source, None);
    let (copy_session, _) = join(&mut network, copy, Some(&credential));
    let (viewer_session, _) = join(&mut network, viewer, None);
    let room = network.create(host, RoomAccess::Public, false);
    command(
        &mut network,
        host,
        json!({"type":"update_room","roomId":room,"name":"Friends","icon":"couch","access":"public","hidden":false,"relayCapacity":1}),
    );
    for endpoint in [source, viewer] {
        browse(&mut network, endpoint, &room, true);
        command(
            &mut network,
            endpoint,
            json!({"type":"relay_capacity","roomId":room,"capacity":0}),
        );
    }
    let attachment = json!({"id":Uuid::new_v4(),"name":"committed-copy.bin","size":3,"mediaType":"application/octet-stream",
        "sha256":piik_core::attachment::sha256_hex(b"abc")});
    assert!(network
        .peer_request(
            source,
            &room,
            ConversationCommand::Chat {
                mentions: vec![],
                reply: None,
                inline_images: Default::default(),
                text: String::new(),
                nonce: "committed-copy".into(),
                attachments: vec![serde_json::from_value(attachment.clone()).unwrap()],
            }
        )
        .result
        .is_ok());
    command(
        &mut network,
        source,
        json!({"type":"file_offer","roomId":room,"messageSeq":1,"attachmentId":attachment["id"],"sha256":attachment["sha256"],"available":true}),
    );
    command(
        &mut network,
        viewer,
        json!({"type":"file_receive","roomId":room,"messageSeq":1,"attachmentId":attachment["id"],"enabled":true}),
    );
    assert_eq!(
        network.state(viewer).files[0].source_id,
        Some(source_session)
    );
    assert_eq!(network.state(viewer).files[0].upstream, None);
    command(
        &mut network,
        copy,
        json!({"type":"file_offer","roomId":room,"messageSeq":1,"attachmentId":attachment["id"],"sha256":attachment["sha256"],"available":true}),
    );
    assert_eq!(
        network.state(viewer).files[0].source_id,
        Some(source_session),
        "a complete copy without a committed path is not a usable replacement"
    );
    if let Some(original) = physical_pair(&network, viewer, source_session) {
        command(
            &mut network,
            viewer,
            json!({"type":"link_state","pairId":original,"state":"failed"}),
        );
    }
    browse(&mut network, copy, &room, true);
    let warm_room = network.create(copy, RoomAccess::Private, true);
    let invitation = network
        .command(copy, json!({"type":"room_invite","roomId":warm_room,"requestId":"invite"}))
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::Reply { room_id: Some(_), result: ReplyResult::Invite { key }, .. } => Some(key),
            _ => None,
        })
        .unwrap();
    command(
        &mut network,
        viewer,
        json!({"type":"enter_room","roomId":warm_room,"inviteKey":invitation}),
    );
    let screen = publish(&mut network, copy, &warm_room, "screen");
    subscribe_screen(&mut network, viewer, screen);
    let edge = pair(&network, viewer, copy_session).id;
    let acknowledgements = [(copy, edge), (viewer, edge)];
    for (index, (endpoint, pair_id)) in acknowledgements.into_iter().enumerate() {
        assert_eq!(
            network.state(viewer).files[0].source_id,
            Some(source_session),
            "uncommitted candidates must not select the offered copy"
        );
        command(
            &mut network,
            endpoint,
            json!({"type":"link_state","pairId":pair_id,"state":"connected"}),
        );
        if index == 0 {
            assert_eq!(
                network.state(viewer).files[0].source_id,
                Some(source_session)
            );
        }
    }
    assert_eq!(
        network.state(viewer).files[0].source_id,
        Some(copy_session),
        "the last ACK's own projection must expose the now-ready offered copy"
    );
    assert_eq!(network.state(viewer).files[0].upstream, Some(copy_session));
    assert!(network.state(copy).files[0]
        .downstream
        .contains(&viewer_session));
    assert_eq!(
        file_activity(&network, host, &room),
        [
            (copy_session, (true, false)),
            (viewer_session, (false, true))
        ]
        .into()
    );
}

#[test]
fn file_delivery_uses_a_ready_uploader_endpoint_when_its_other_endpoint_loses_every_receiver_path() {
    let mut network = RoomNetwork::new();
    let host = Uuid::new_v4();
    let source = Uuid::new_v4();
    let copy = Uuid::new_v4();
    let viewer = Uuid::new_v4();
    let (host_session, _) = join(&mut network, host, None);
    let (source_session, credential) = join(&mut network, source, None);
    let (copy_session, _) = join(&mut network, copy, Some(&credential));
    let (viewer_session, _) = join(&mut network, viewer, None);
    let room = network.create(host, RoomAccess::Public, false);
    for socket in [source, copy, viewer] {
        browse(&mut network, socket, &room, true);
    }
    for (from, to, id) in [
        (source, host, source_session),
        (host, copy, host_session),
        (copy, viewer, copy_session),
    ] {
        warm_pair(&mut network, from, to, id);
    }
    let branch = pair(&network, viewer, copy_session);
    let attachment = json!({"id":Uuid::new_v4(),"name":"reachable-copy.bin","size":3,"mediaType":"application/octet-stream",
        "sha256":piik_core::attachment::sha256_hex(b"abc")});
    let confirmation = network.peer_request(
        source,
        &room,
        ConversationCommand::Chat {
            mentions: vec![],
            reply: None,
            inline_images: Default::default(),
            text: String::new(),
            nonce: "reachable-copy".into(),
            attachments: vec![serde_json::from_value(attachment.clone()).unwrap()],
        },
    );
    assert!(confirmation.result.is_ok());
    command(
        &mut network,
        source,
        json!({"type":"file_offer","roomId":room,"messageSeq":1,"attachmentId":attachment["id"],"sha256":attachment["sha256"],"available":true}),
    );
    for endpoint in [host, viewer] {
        command(
            &mut network,
            endpoint,
            json!({"type":"file_receive","roomId":room,"messageSeq":1,"attachmentId":attachment["id"],"enabled":true}),
        );
    }
    command(
        &mut network,
        copy,
        json!({"type":"file_offer","roomId":room,"messageSeq":1,"attachmentId":attachment["id"],"sha256":attachment["sha256"],"available":true}),
    );
    assert_eq!(
        network.state(host).files[0].source_id,
        Some(source_session),
        "a new readable copy must not displace an active healthy source"
    );
    assert_eq!(network.state(host).files[0].upstream, Some(source_session));
    assert_eq!(
        network.state(viewer).files[0].source_id,
        Some(source_session)
    );
    assert_eq!(network.state(viewer).files[0].upstream, Some(copy_session));
    command(
        &mut network,
        host,
        json!({"type":"file_receive","roomId":room,"messageSeq":1,"attachmentId":attachment["id"],"enabled":false}),
    );
    let source_pair = pair(&network, source, host_session);
    command(
        &mut network,
        source,
        json!({"type":"link_state","pairId":source_pair.id,"state":"failed"}),
    );
    assert!(
        network
            .state(viewer)
            .sessions
            .iter()
            .any(|session| session.id == source_session && session.online),
        "RTC path loss is not holder signaling retirement"
    );
    assert_eq!(
        pair(&network, copy, viewer_session).id,
        branch.id,
        "the existing ready copy-to-receiver branch is retained"
    );
    assert_eq!(
        network.state(viewer).files[0].source_id,
        Some(copy_session),
        "an online but unreachable source must yield to its ready authorized complete copy"
    );
    assert_eq!(network.state(viewer).files[0].upstream, Some(copy_session));
    assert!(network.state(copy).files[0]
        .downstream
        .contains(&viewer_session));
}

#[test]
fn idle_file_copies_hold_no_room_data_grant_and_signaling_recovery_preserves_active_delivery() {
    let mut network = RoomNetwork::new();
    let host = Uuid::new_v4();
    let source = Uuid::new_v4();
    let viewer = Uuid::new_v4();
    let (host_session, _) = join(&mut network, host, None);
    let (source_session, credential) = join(&mut network, source, None);
    let (viewer_session, _) = join(&mut network, viewer, None);
    let room = network.create(host, RoomAccess::Public, false);
    let (seq, attachment) = offer_file(&mut network, source, &room, "retained.bin");
    assert!(
        network
            .state(source)
            .pairs
            .iter()
            .all(|pair| pair.rooms.is_empty()),
        "an idle readable copy adds no data grant"
    );
    assert!(
        network.state(source).files.is_empty(),
        "idle copies are not active delivery plans"
    );
    assert!(file_activity(&network, host, &room).is_empty());
    for socket in [source, viewer] {
        warm_pair(&mut network, host, socket, host_session);
        browse(&mut network, socket, &room, true);
    }
    command(
        &mut network,
        viewer,
        json!({"type":"file_receive", "roomId":room, "messageSeq":seq, "attachmentId":attachment.id, "enabled":true}),
    );
    let active = network.state(viewer).files[0].clone();
    assert_eq!(active.source_id, Some(source_session));
    assert_eq!(active.upstream, Some(host_session));
    let host_plan = &network.state(host).files[0];
    assert_eq!(host_plan.upstream, Some(source_session));
    assert_eq!(host_plan.downstream, [viewer_session]);
    assert!(!host_plan.receiving);
    let active_people = [
        (source_session, (true, false)),
        (viewer_session, (false, true)),
    ]
    .into();
    assert_eq!(
        file_activity(&network, host, &room),
        active_people,
        "only the selected source and requesting viewer participate in the file transfer"
    );
    let (reply_seq, reply) = offer_file(&mut network, viewer, &room, "return.bin");
    command(
        &mut network,
        source,
        json!({"type":"file_receive", "roomId":room, "messageSeq":reply_seq, "attachmentId":reply.id, "enabled":true}),
    );
    assert_eq!(
        file_activity(&network, host, &room),
        [
            (source_session, (true, true)),
            (viewer_session, (true, true))
        ]
        .into(),
        "each requester can receive one attachment while serving the other"
    );
    command(
        &mut network,
        source,
        json!({"type":"file_receive", "roomId":room, "messageSeq":reply_seq, "attachmentId":reply.id, "enabled":false}),
    );
    assert_eq!(
        file_activity(&network, host, &room),
        active_people,
        "retaining the completed copy ends only that transfer's activity"
    );
    let lease = pair(&network, viewer, host_session).id;
    browse(&mut network, source, &room, false);
    browse(&mut network, viewer, &room, false);
    assert!(
        network
            .state(viewer)
            .channel
            .rooms
            .iter()
            .find(|r| r.id == room)
            .unwrap()
            .participant_session_ids
            .is_empty(),
        "active file delivery does not create seats"
    );
    assert_eq!(pair(&network, viewer, host_session).id, lease);
    let effects = network.authority.disconnect(source, 100);
    network.deliver(effects);
    assert_eq!(
        network.state(viewer).files[0].source_id,
        Some(source_session)
    );
    assert_eq!(network.state(viewer).files[0].upstream, active.upstream);
    assert_eq!(
        file_activity(&network, viewer, &room),
        active_people,
        "signaling loss alone does not cancel an established file operation"
    );
    assert_eq!(pair(&network, viewer, host_session).id, lease);
    command(
        &mut network,
        source,
        json!({"type":"join", "name":"Recovered", "credential":credential, "sessionId":source_session}),
    );
    assert!(network
        .state(source)
        .sessions
        .iter()
        .any(|session| session.id == source_session && session.online));
    assert_eq!(
        network.state(viewer).files[0].source_id,
        Some(source_session)
    );
    let effects = network.authority.disconnect(source, 200);
    network.deliver(effects);
    let effects = network
        .authority
        .expire(200 + piik_core::RECOVERY_MS - 1);
    network.deliver(effects);
    assert_eq!(
        network.state(viewer).files[0].source_id,
        Some(source_session)
    );
    for witness in [viewer, host] {
        if let Some(pair) = physical_pair(&network, witness, source_session) {
            network.command_at(witness, json!({"type":"link_state","pairId":pair,"state":"disconnected"}), 201);
        }
    }
    let effects = network
        .authority
        .expire(200 + piik_core::RECOVERY_MS);
    network.deliver(effects);
    assert_eq!(
        network.state(viewer).files[0].source_id,
        None,
        "retired session withdraws its copy"
    );
    assert_eq!(
        file_activity(&network, viewer, &room),
        [(viewer_session, (false, true))].into(),
        "a waiting receiver remains active after the serving session retires"
    );
    command(
        &mut network,
        viewer,
        json!({"type":"file_receive", "roomId":room, "messageSeq":seq, "attachmentId":attachment.id, "enabled":false}),
    );
    assert!(network.state(viewer).files.is_empty());
    assert!(network
        .state(viewer)
        .pairs
        .iter()
        .all(|pair| pair.rooms.is_empty()));
    assert!(file_activity(&network, viewer, &room).is_empty());
}

#[test]
fn file_activity_follows_room_grants_and_disappears_with_its_host() {
    let mut network = RoomNetwork::new();
    let host = Uuid::new_v4();
    let viewer = Uuid::new_v4();
    let outsider = Uuid::new_v4();
    let (host_session, _) = join(&mut network, host, None);
    let (viewer_session, _) = join(&mut network, viewer, None);
    join(&mut network, outsider, None);
    let room = network.create(host, RoomAccess::Private, false);
    command(
        &mut network,
        host,
        json!({"type":"update_room","roomId":room,"name":"Private","icon":"couch","access":"private","hidden":false,"password":"secret"}),
    );
    let (seq, attachment) = offer_file(&mut network, host, &room, "private.bin");
    assert!(file_activity(&network, host, &room).is_empty());
    let receive = json!({"type":"file_receive","roomId":room,"messageSeq":seq,"attachmentId":attachment.id,"enabled":true});
    let denied = network.command(viewer, receive.clone());
    assert!(denied.events.iter().any(|(_, event)| matches!(event,
        Event::Error { room_id: Some(_), code } if code == "room_access_required")));
    assert!(file_activity(&network, host, &room).is_empty());

    command(
        &mut network,
        viewer,
        json!({"type":"enter_room","roomId":room,"password":"secret"}),
    );
    command(&mut network, viewer, receive.clone());
    let active_people = [
        (host_session, (true, false)),
        (viewer_session, (false, true)),
    ]
    .into();
    assert_eq!(file_activity(&network, host, &room), active_people);
    assert_eq!(file_activity(&network, viewer, &room), active_people);
    assert!(
        file_activity(&network, outsider, &room).is_empty(),
        "visible room metadata does not disclose private activity"
    );
    let wire = serde_json::to_value(network.state(viewer)).unwrap();
    let expected: Vec<_> = active_people
        .iter()
        .map(|(id, (sending, receiving))| json!({"sessionId":id, "sending":sending, "receiving":receiving}))
        .collect();
    assert_eq!(
        wire["channel"]["rooms"][0]["fileActivity"],
        json!(expected),
        "the room exposes just the session and its file roles"
    );

    let user = network
        .state(host)
        .sessions
        .iter()
        .find(|value| value.id == viewer_session)
        .unwrap()
        .user_id;
    command(
        &mut network,
        host,
        json!({"type":"revoke_room_access","roomId":room,"userId":user}),
    );
    assert!(file_activity(&network, viewer, &room).is_empty());
    assert!(
        file_activity(&network, host, &room).is_empty(),
        "revocation removes the receiver and its source demand"
    );
    command(
        &mut network,
        viewer,
        json!({"type":"enter_room","roomId":room,"password":"secret"}),
    );
    command(&mut network, viewer, receive);
    assert_eq!(file_activity(&network, viewer, &room), active_people);
    let effects = network.authority.disconnect(host, 200);
    network.deliver(effects);
    let unavailable = network
        .state(viewer)
        .channel
        .rooms
        .iter()
        .find(|value| value.id == room)
        .unwrap();
    assert!(!unavailable.available);
    assert!(
        unavailable.file_activity.is_empty(),
        "unavailable authority never projects a stale live activity"
    );
}

#[test]
fn retired_picture_report_cannot_fail_recreated_flow_on_shared_pair() {
    let mut network = RoomNetwork::new();
    let source = Uuid::new_v4();
    let viewer = Uuid::new_v4();
    let (source_session, _) = join(&mut network, source, None);
    join(&mut network, viewer, None);
    let room = network.create(source, RoomAccess::Public, false);
    join_room_interests(&mut network, viewer, &room);
    let lease = pair(&network, viewer, source_session);
    for endpoint in [source, viewer] {
        command(
            &mut network,
            endpoint,
            json!({"type":"link_state","pairId":lease.id,"state":"connected"}),
        );
    }
    let picture = publish(&mut network, source, &room, "screen");
    command(
        &mut network,
        viewer,
        json!({"type":"subscribe", "publicationId":picture, "enabled":true}),
    );
    let old_flow = pair(&network, viewer, source_session)
        .incoming
        .iter()
        .find(|flow| flow.publication_id == picture)
        .unwrap()
        .id;
    voice(&mut network, source, &room, true);
    voice(&mut network, viewer, &room, true);
    let microphone = publish(&mut network, source, &room, "voice");
    let voice_flow = pair(&network, viewer, source_session)
        .incoming
        .iter()
        .find(|flow| flow.publication_id == microphone)
        .unwrap()
        .id;
    assert!(pair(&network, viewer, source_session)
        .incoming
        .iter()
        .any(|flow| flow.publication_id == picture));
    command(
        &mut network,
        viewer,
        json!({"type":"subscribe", "publicationId":picture, "enabled":false}),
    );
    let retired = pair(&network, viewer, source_session);
    assert_eq!(retired.id, lease.id);
    assert!(!retired
        .incoming
        .iter()
        .any(|flow| flow.publication_id == picture));
    assert!(retired.rooms.is_empty());
    command(
        &mut network,
        viewer,
        json!({"type":"subscribe", "publicationId":picture, "enabled":true}),
    );
    assert!(pair(&network, viewer, source_session)
        .incoming
        .iter()
        .any(|flow| flow.publication_id == picture));

    // This callback belongs to the retired media reader, while its physical
    // pair and publication now serve a newly requested picture flow.
    let recreated = pair(&network, viewer, source_session)
        .incoming
        .iter()
        .find(|flow| flow.publication_id == picture)
        .unwrap()
        .id;
    assert_ne!(recreated, old_flow);
    let signaling = network.command(source, json!({"type":"signal","pairId":lease.id,"payload":{
        "exchangeId":Uuid::new_v4(),"description":{"type":"offer","sdp":"pending-shared-pair"},
        "tracks":[{"flowId":old_flow,"streamId":"retired"},{"flowId":voice_flow,"streamId":"voice"}]
    }}));
    assert!(signaling.events.iter().any(|(recipient, event)| *recipient == viewer && matches!(event,
        Event::Signal { payload, .. } if payload.tracks.as_ref().is_some_and(|tracks| tracks.len() == 1 && tracks[0].flow_id == voice_flow))));
    for ready in [true, false] {
        let ignored = network.command(
            viewer,
            json!({"type":"flow_state", "flowId":old_flow, "pairId":lease.id, "state":if ready { "forwardable" } else { "failed" }}),
        );
        assert!(
            ignored.events.is_empty(),
            "retired reports are rejected before reaching the current route"
        );
    }
    let current = pair(&network, viewer, source_session);
    assert_eq!(current.id, lease.id);
    assert!(current.rooms.is_empty());
    assert!(
        current
            .incoming
            .iter()
            .any(|flow| flow.publication_id == picture),
        "a retired failure must not remove the replacement picture flow"
    );
    assert_eq!(
        current
            .incoming
            .iter()
            .find(|flow| flow.publication_id == picture)
            .unwrap()
            .id,
        recreated
    );
}

#[test]
fn offline_room_host_consumes_pair_failure_before_resuming_a_prepared_branch() {
    use piik_core::wire::Request;
    let mut network = RoomNetwork::new();
    let connections: Vec<_> = (0..4).map(|_| Uuid::new_v4()).collect();
    let admitted: Vec<_> = connections
        .iter()
        .map(|c| join(&mut network, *c, None))
        .collect();
    let sessions: Vec<_> = admitted.iter().map(|(s, _)| *s).collect();
    let room = network.create(connections[0], RoomAccess::Public, false);
    for connection in &connections {
        join_room_interests(&mut network, *connection, &room);
    }
    for (from, to) in [(2, 0), (0, 1), (1, 3)] {
        warm_pair(
            &mut network,
            connections[from],
            connections[to],
            sessions[from],
        );
    }
    let relay = 1;
    let source = 2;
    let picture = publish(&mut network, connections[source], &room, "screen");
    for index in [0, relay, 3] {
        command(
            &mut network,
            connections[index],
            json!({"type":"subscribe","publicationId":picture,"enabled":true}),
        );
    }
    let selected: Vec<_> = connections
        .iter()
        .flat_map(|c| {
            network
                .state(*c)
                .pairs
                .iter()
                .flat_map(|p| {
                    p.incoming
                        .iter()
                        .filter(|f| f.publication_id == picture && f.selected)
                        .map(|f| (*c, p.id, f.id))
                })
                .collect::<Vec<_>>()
        })
        .collect();
    for (endpoint, pair, flow) in &selected {
        command(
            &mut network,
            *endpoint,
            json!({"type":"flow_state","pairId":pair,"flowId":flow,"state":"decoded"}),
        );
    }
    // The second room has independent delivery on a shared pair.
    let other_room = network.create(connections[source], RoomAccess::Public, false);
    warm_pair(
        &mut network,
        connections[source],
        connections[relay],
        sessions[source],
    );
    command(
        &mut network,
        connections[0],
        json!({"type":"relay_capacity","roomId":other_room,"capacity":0}),
    );
    let other_picture = publish(&mut network, connections[source], &other_room, "screen");
    command(
        &mut network,
        connections[0],
        json!({"type":"subscribe","publicationId":other_picture,"enabled":true}),
    );
    let sibling_pair = pair(&network, connections[0], sessions[source]);
    let sibling_flow = sibling_pair
        .incoming
        .iter()
        .find(|f| f.publication_id == other_picture)
        .unwrap()
        .id;
    command(
        &mut network,
        connections[0],
        json!({"type":"flow_state","pairId":sibling_pair.id,"flowId":sibling_flow,"state":"decoded"}),
    );

    let candidate = |network: &RoomNetwork, index| {
        network
            .state(connections[index])
            .pairs
            .iter()
            .find_map(|p| {
                p.incoming
                    .iter()
                    .find(|f| f.publication_id == picture && !f.selected)
                    .map(|f| (p.id, f.id))
            })
            .unwrap()
    };
    let relay_candidate = candidate(&network, relay);
    let leaf_candidate = candidate(&network, 3);
    command(
        &mut network,
        connections[relay],
        json!({"type":"flow_state","pairId":relay_candidate.0,"flowId":relay_candidate.1,"state":"switch_ready"}),
    );
    let before = topology(&mut network, connections[0], &room, Some(picture));
    let installation = network.installation(&room);
    let room_summary = serde_json::to_value(
        network
            .state(connections[0])
            .channel
            .rooms
            .iter()
            .find(|r| r.id == room)
            .unwrap(),
    )
    .unwrap();

    assert_eq!(
        pair(&network, connections[relay], sessions[source]).id,
        relay_candidate.0
    );
    let offline = network.authority.disconnect(connections[0], 100);
    network.deliver(offline);
    let other_topology = topology(&mut network, connections[source], &other_room, None);
    assert!(other_topology.session_ids.contains(&sessions[0]));
    let sibling_endpoints = (
        sessions[0].min(sessions[source]),
        sessions[0].max(sessions[source]),
    );
    assert!(other_topology
        .pairs
        .iter()
        .any(|pair| pair.confirmed && (pair.first, pair.second) == sibling_endpoints));
    command(
        &mut network,
        connections[relay],
        json!({"type":"link_state","pairId":relay_candidate.0,"state":"failed"}),
    );
    assert!(!network
        .state(connections[relay])
        .pairs
        .iter()
        .any(|p| p.id == relay_candidate.0));

    let resumed = Uuid::new_v4();
    network.command_at(resumed, json!({"type":"join","name":"Returning host","credential":admitted[0].1,"sessionId":sessions[0]}), 100);
    network.host_connection(&room, resumed);
    let effects = network.authority.handle(
        resumed,
        Request::parse(
            &json!({"type":"host_register","room":room_summary,"installation":installation,"resumeBinding":before.binding_id})
                .to_string(),
        )
        .unwrap(),
        100,
    );
    let input = effects
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::HostInput { input, .. } => Some(input),
            _ => None,
        })
        .unwrap();
    assert_eq!(input.failed_pairs.len(), 1);
    assert_eq!(
        (input.failed_pairs[0].first, input.failed_pairs[0].second),
        (
            sessions[relay].min(sessions[source]),
            sessions[relay].max(sessions[source])
        )
    );
    let output = network.host_turn(&room, input);
    assert!(output
        .projection
        .flows
        .iter()
        .all(|f| f.id != relay_candidate.1 && f.id != leaf_candidate.1));
    // Until that output is acknowledged, another ordinary input covers the
    // same failure fact; it must not depend on HostRegister being the caller.
    let repeated = network.authority.handle(
        connections[relay],
        Request::parse(&json!({"type":"browse","roomId":room,"active":true}).to_string()).unwrap(),
        100,
    );
    let repeated_input = repeated
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::HostInput { input, .. } => Some(input),
            _ => None,
        })
        .unwrap();
    assert_eq!(repeated_input.failed_pairs.len(), 1);
    let repeated_output = network.host_turn(&room, repeated_input);
    command(
        &mut network,
        resumed,
        json!({"type":"host_output","roomId":room,"output":repeated_output}),
    );
    command(
        &mut network,
        resumed,
        json!({"type":"host_output","roomId":room,"output":output}),
    );
    let after = topology(&mut network, resumed, &room, Some(picture));
    assert_eq!(after.binding_id, before.binding_id);
    for (endpoint, pair, flow) in &selected {
        let endpoint = if *endpoint == connections[0] {
            resumed
        } else {
            *endpoint
        };
        assert!(network
            .state(endpoint)
            .pairs
            .iter()
            .any(|p| p.id == *pair && p.incoming.iter().any(|f| f.id == *flow && f.selected)));
    }
    let late = network.command(connections[3], json!({"type":"flow_state","pairId":leaf_candidate.0,"flowId":leaf_candidate.1,"state":"switch_ready"}));
    assert!(
        late.events.is_empty(),
        "retired downstream proof cannot commit a broken candidate"
    );
    assert!(network
        .state(resumed)
        .pairs
        .iter()
        .any(|p| p.id == sibling_pair.id && p.incoming.iter().any(|f| f.id == sibling_flow)));

    let current = topology(&mut network, resumed, &room, Some(picture));
    assert!(current
        .screen
        .unwrap()
        .edges
        .iter()
        .filter(|e| e.selected)
        .all(|edge| before
            .screen
            .as_ref()
            .unwrap()
            .edges
            .iter()
            .any(|old| old.selected
                && old.sender == edge.sender
                && old.receiver == edge.receiver)));

    command(
        &mut network,
        connections[source],
        json!({"type":"link_state","pairId":sibling_pair.id,"state":"failed"}),
    );
    let retired = topology(&mut network, connections[source], &other_room, None);
    assert!(retired
        .pairs
        .iter()
        .all(|pair| !pair.confirmed || (pair.first, pair.second) != sibling_endpoints));
}

#[test]
fn unacknowledged_pair_failure_does_not_revoke_its_later_required_retry() {
    use piik_core::wire::Request;
    let mut network = RoomNetwork::new();
    let host = Uuid::new_v4();
    let viewer = Uuid::new_v4();
    let (host_session, _) = join(&mut network, host, None);
    join(&mut network, viewer, None);
    let room = network.create(host, RoomAccess::Public, false);
    join_room_interests(&mut network, viewer, &room);
    let screen = publish(&mut network, host, &room, "screen");
    subscribe_screen(&mut network, viewer, screen);
    let pending = pair(&network, viewer, host_session).id;
    connect(&mut network, [host, viewer], pending);
    let original = pair(&network, viewer, host_session);
    let before = topology(&mut network, host, &room, None);
    let input = |network: &mut RoomNetwork, command: Value, now| {
        network
            .authority
            .handle(viewer, Request::parse(&command.to_string()).unwrap(), now)
            .events
            .into_iter()
            .find_map(|(_, event)| match event {
                Event::HostInput { input, .. } => Some(input),
                _ => None,
            })
            .unwrap()
    };
    let failed = input(
        &mut network,
        json!({"type":"link_state","pairId":original.id,"state":"failed"}),
        100,
    );
    assert_eq!(failed.failed_pairs.len(), 1);
    let failed_output = network.host_turn(&room, failed);
    assert!(failed_output.projection.flows.is_empty());
    // These inputs were issued while the domain had not received a covering
    // host output. The host has nevertheless already consumed the failure.
    let mut repaired = None;
    for now in [5_100, 5_101] {
        let repeated = input(
            &mut network,
            json!({"type":"browse","roomId":room,"active":true}),
            now,
        );
        assert_eq!(repeated.failed_pairs.len(), 1);
        let output = network.host_turn(&room, repeated);
        assert!(output.projection.flows.is_empty());
        repaired = Some(output);
    }
    network.command_at(
        host,
        json!({"type":"host_output","roomId":room,"output":repaired.unwrap()}),
        5_102,
    );
    let after_ack = input(
        &mut network,
        json!({"type":"browse","roomId":room,"active":true}),
        5_103,
    );
    assert!(
        after_ack.failed_pairs.is_empty(),
        "a covering output retires the failure fact"
    );
    let output = network.host_turn(&room, after_ack);
    network.command_at(
        host,
        json!({"type":"host_output","roomId":room,"output":output}),
        5_103,
    );
    network.command_at(
        host,
        json!({"type":"host_output","roomId":room,"output":failed_output}),
        5_104,
    );
    let due = network.authority.expire(5_104);
    network.deliver(due);
    let retry = pair(&network, viewer, host_session);
    assert_ne!(retry.id, original.id);
    for endpoint in [host, viewer] {
        network.command_at(
            endpoint,
            json!({"type":"link_state","pairId":retry.id,"state":"connected"}),
            5_105,
        );
    }
    let recovered = topology(&mut network, host, &room, None);
    assert_eq!(recovered.binding_id, before.binding_id);
    assert_eq!(recovered.pairs.len(), 1);
    assert!(recovered.pairs[0].confirmed);
}

#[test]
fn sender_picture_preparation_failure_repairs_only_its_assigned_flow() {
    let mut network = RoomNetwork::new();
    let source = Uuid::new_v4();
    let relay = Uuid::new_v4();
    let viewer = Uuid::new_v4();
    let stranger = Uuid::new_v4();
    let (source_session, _) = join(&mut network, source, None);
    let (relay_session, _) = join(&mut network, relay, None);
    let (viewer_session, _) = join(&mut network, viewer, None);
    join(&mut network, stranger, None);
    let room = network.create(source, RoomAccess::Public, false);
    for connection in [relay, viewer] {
        join_room_interests(&mut network, connection, &room);
        warm_pair(&mut network, source, connection, source_session);
    }
    for connection in [source, viewer] {
        voice(&mut network, connection, &room, true);
        publish(&mut network, connection, &room, "voice");
    }
    let attachment = json!({"id":Uuid::new_v4(),"name":"live.bin","size":3,"mediaType":"application/octet-stream",
        "sha256":piik_core::attachment::sha256_hex(b"abc")});
    let confirmation = network.peer_request(
        source,
        &room,
        ConversationCommand::Chat {
            mentions: vec![],
            reply: None,
            inline_images: Default::default(),
            text: String::new(),
            nonce: "retained".into(),
            attachments: vec![serde_json::from_value(attachment.clone()).unwrap()],
        },
    );
    assert!(matches!(
        confirmation.result,
        Ok(
            piik_core::conversation::ConversationResult::History(
                piik_core::history::HistoryResult::Sent(_)
            )
        )
    ));
    command(
        &mut network,
        source,
        json!({"type":"file_offer","roomId":room,"messageSeq":1,"attachmentId":attachment["id"],"sha256":attachment["sha256"],"available":true}),
    );
    command(
        &mut network,
        viewer,
        json!({"type":"file_receive","roomId":room,"messageSeq":1,"attachmentId":attachment["id"],"enabled":true}),
    );
    let picture = publish(&mut network, source, &room, "screen");
    for connection in [relay, viewer] {
        command(
            &mut network,
            connection,
            json!({"type":"subscribe","publicationId":picture,"enabled":true}),
        );
    }
    let root_relay = pair(&network, relay, source_session);
    let root_viewer = pair(&network, viewer, source_session);
    command(
        &mut network,
        relay,
        json!({"type":"flow_state","flowId":root_relay.incoming.iter().find(|flow| flow.publication_id == picture).unwrap().id,"pairId":root_relay.id,"state":"forwardable"}),
    );
    let companion = publish(&mut network, viewer, &room, "screen");
    command(
        &mut network,
        source,
        json!({"type":"subscribe","publicationId":companion,"enabled":true}),
    );
    let before = network.state(viewer).clone();
    // A sender cannot claim receiver readiness, nor can an unrelated endpoint
    // report failure for somebody else's otherwise-current pair.
    let ignored = network.command(
        source,
        json!({"type":"flow_state","flowId":root_viewer.incoming.iter().find(|flow| flow.publication_id == picture).unwrap().id,"pairId":root_viewer.id,"state":"forwardable"}),
    );
    assert!(ignored.events.is_empty());
    let ignored = network.command(
        stranger,
        json!({"type":"flow_state","flowId":root_viewer.incoming.iter().find(|flow| flow.publication_id == picture).unwrap().id,"pairId":root_viewer.id,"state":"failed"}),
    );
    assert!(ignored.events.is_empty());
    // This receiver has never supplied ready=true. A real add-track/codec failure
    // at its sender must immediately admit the already-ready relay alternative.
    command(
        &mut network,
        source,
        json!({"type":"flow_state","flowId":root_viewer.incoming.iter().find(|flow| flow.publication_id == picture).unwrap().id,"pairId":root_viewer.id,"state":"failed"}),
    );
    let repair = network
        .state(viewer)
        .pairs
        .iter()
        .find(|edge| edge.peer_id == relay_session)
        .unwrap()
        .id;
    connect(&mut network, [relay, viewer], repair);
    let repaired = network.state(viewer);
    assert!(repaired
        .pairs
        .iter()
        .any(|pair| pair.peer_id == relay_session
            && pair
                .incoming
                .iter()
                .any(|flow| flow.publication_id == picture)));
    let retained = repaired
        .pairs
        .iter()
        .find(|pair| pair.id == root_viewer.id)
        .unwrap();
    assert!(retained.rooms.contains(&room));
    assert!(retained
        .outgoing
        .iter()
        .any(|flow| flow.publication_id == companion));
    assert!(!retained
        .incoming
        .iter()
        .any(|flow| flow.publication_id == picture));
    assert_eq!(
        serde_json::to_value(&repaired.files).unwrap(),
        serde_json::to_value(&before.files).unwrap()
    );
    assert_eq!(repaired.voice.len(), before.voice.len());
    let voice_ids: Vec<_> = repaired
        .publications
        .iter()
        .filter(|publication| publication.kind == piik_core::wire::Kind::Voice)
        .map(|publication| publication.id)
        .collect();
    for publication in voice_ids {
        let old = before
            .pairs
            .iter()
            .find(|pair| {
                pair.incoming
                    .iter()
                    .any(|flow| flow.publication_id == publication)
                    || pair
                        .outgoing
                        .iter()
                        .any(|flow| flow.publication_id == publication)
            })
            .unwrap();
        let current = repaired
            .pairs
            .iter()
            .find(|pair| {
                pair.incoming
                    .iter()
                    .any(|flow| flow.publication_id == publication)
                    || pair
                        .outgoing
                        .iter()
                        .any(|flow| flow.publication_id == publication)
            })
            .unwrap();
        assert_eq!(current.id, old.id);
    }
    // The physical pair still serves other work, but its old picture lease no
    // longer authorizes either endpoint to damage the replacement route.
    for endpoint in [source, viewer] {
        let ignored = network.command(endpoint, json!({"type":"flow_state","flowId":root_viewer.incoming.iter().find(|flow| flow.publication_id == picture).unwrap().id,"pairId":root_viewer.id,"state":"failed"}));
        assert!(ignored.events.is_empty());
    }
    assert!(network
        .state(viewer)
        .pairs
        .iter()
        .any(|pair| pair.peer_id == relay_session
            && pair
                .incoming
                .iter()
                .any(|flow| flow.publication_id == picture)));
    assert!(network
        .state(source)
        .pairs
        .iter()
        .any(|pair| pair.peer_id == viewer_session
            && pair
                .incoming
                .iter()
                .any(|flow| flow.publication_id == companion)));
}

#[test]
fn internal_screen_source_uses_three_confirmed_connections_and_shared_nonviewer_transit() {
    let mut network = RoomNetwork::new();
    let connections: Vec<_> = (0..7).map(|_| Uuid::new_v4()).collect();
    let sessions: Vec<_> = connections
        .iter()
        .map(|connection| join(&mut network, *connection, None).0)
        .collect();
    let room = network.create(connections[0], RoomAccess::Public, false);
    for connection in &connections[1..] {
        join_room_interests(&mut network, *connection, &room);
    }
    for (from, to) in [(1, 0), (1, 3), (1, 4), (0, 2), (2, 5), (2, 6)] {
        warm_pair(
            &mut network,
            connections[from],
            connections[to],
            sessions[from],
        );
    }
    let source = connections[1];
    let transit = connections[2];
    let picture = publish(&mut network, source, &room, "screen");
    command(
        &mut network,
        source,
        json!({"type":"set_screen_direct_limit","publicationId":picture,"limit":3}),
    );
    let viewers: Vec<_> = connections
        .iter()
        .copied()
        .filter(|connection| *connection != source && *connection != transit)
        .collect();
    for connection in &viewers {
        command(
            &mut network,
            *connection,
            json!({"type":"subscribe","publicationId":picture,"enabled":true}),
        );
    }
    let source_outputs: Vec<_> = network
        .state(source)
        .pairs
        .iter()
        .filter(|pair| {
            pair.outgoing
                .iter()
                .any(|flow| flow.publication_id == picture)
        })
        .collect();
    assert_eq!(
        source_outputs.len(),
        3,
        "the source uses its three confirmed connections within its direct limit"
    );
    let transit_view = network.state(transit);
    assert!(!transit_view.subscriptions.contains(&picture));
    assert_eq!(
        transit_view
            .pairs
            .iter()
            .filter(|pair| pair
                .incoming
                .iter()
                .any(|flow| flow.publication_id == picture))
            .count(),
        1
    );
    assert_eq!(
        transit_view
            .pairs
            .iter()
            .filter(|pair| pair
                .outgoing
                .iter()
                .any(|flow| flow.publication_id == picture))
            .count(),
        2
    );
    let copies: usize = connections
        .iter()
        .map(|connection| {
            network
                .state(*connection)
                .pairs
                .iter()
                .filter(|pair| {
                    pair.outgoing
                        .iter()
                        .any(|flow| flow.publication_id == picture)
                })
                .count()
        })
        .sum();
    assert_eq!(
        copies, 6,
        "two downstream viewers share each common suffix edge exactly once"
    );
    let forwarding_before: Vec<_> = network
        .state(connections[0])
        .pairs
        .iter()
        .flat_map(|pair| pair.incoming.iter().chain(&pair.outgoing))
        .filter(|flow| flow.publication_id == picture)
        .map(|flow| flow.id)
        .collect();
    // Local unwatch does not retire the root's necessary forwarding duty.
    command(
        &mut network,
        connections[0],
        json!({"type":"subscribe","publicationId":picture,"enabled":false}),
    );
    assert!(!network
        .state(connections[0])
        .subscriptions
        .contains(&picture));
    assert!(network.state(connections[0]).pairs.iter().any(|pair| pair
        .incoming
        .iter()
        .any(|flow| flow.publication_id == picture)));
    assert!(network.state(connections[0]).pairs.iter().any(|pair| pair
        .outgoing
        .iter()
        .any(|flow| flow.publication_id == picture)));
    let forwarding_after: Vec<_> = network
        .state(connections[0])
        .pairs
        .iter()
        .flat_map(|pair| pair.incoming.iter().chain(&pair.outgoing))
        .filter(|flow| flow.publication_id == picture)
        .map(|flow| flow.id)
        .collect();
    assert_eq!(
        forwarding_after, forwarding_before,
        "unwatch preserves necessary transit leases"
    );
}

#[test]
fn publication_completion_waits_for_installed_projection_and_keeps_request_ownership() {
    use piik_core::{wire::Request, RoomState};
    for outcome in [
        "pending",
        "already-applied",
        "disconnected",
        "new-binding",
        "error",
    ] {
        let mut network = RoomNetwork::new();
        let host = Uuid::new_v4();
        let publisher = Uuid::new_v4();
        network.command(
            host,
            json!({"type":"join","name":"Host","ownerKey":"owner"}),
        );
        let (_publisher_session, _) = join(&mut network, publisher, None);
        let room = network.create(host, RoomAccess::Public, false);
        join_room_interests(&mut network, publisher, &room);
        let existing = publish(&mut network, host, &room, "screen");
        subscribe_screen(&mut network, publisher, existing);
        let existing_edge = pair(&network, host, _publisher_session).id;
        connect(&mut network, [host, publisher], existing_edge);
        let pair_id = network.state(publisher).pairs.iter().next().unwrap().id;
        let publication = Uuid::new_v4();
        let effects = network.authority.handle(publisher, Request::parse(&json!({
            "type":"publish","requestId":"publication-order",
            "publication":{"id":publication,"roomId":room,"kind":if outcome == "error" { "voice" } else { "screen" },"source":{"kind":"screen","name":null},"videoSettings":{"ceiling":{"resolution":{"width":1280,"height":720},"maxFramerate":29.97,"maxBitrate":2500000},"degradationPreference":"balanced"}}
        }).to_string()).unwrap(), 100);
        let input = effects
            .events
            .into_iter()
            .find_map(|(_, event)| match event {
                Event::HostInput { input, .. } => Some(input),
                _ => None,
            })
            .unwrap();
        let output = network.host_turn(&room, input);
        if outcome == "pending" {
            use piik_core::wire::FileAvailability;

            for (authorized, reading) in [(true, false), (false, true)] {
                let mut invalid = output.clone();
                let view = invalid
                    .projection
                    .views
                    .get_mut(&_publisher_session)
                    .unwrap();
                if !authorized {
                    view.can.clear();
                }
                view.reading = reading;
                view.file_availability = Some(FileAvailability {
                    observation_id: Uuid::new_v4(),
                    available: vec![true],
                });
                let rejected = network.command(
                    host,
                    json!({"type":"host_output","roomId":room,"output":invalid}),
                );
                assert!(
                    rejected.events.iter().any(|(_, event)| matches!(
                        event, Event::Error { code, .. } | Event::Reply { result: ReplyResult::Error { code }, .. } if code == "invalid_room_projection"
                    )),
                    "accepted invalid observation ({authorized}, {reading})"
                );
            }
        }
        let mut invalid = output.clone();
        invalid.projection.summary.id = "wrong-room".into();
        let rejected = network.command(
            host,
            json!({"type":"host_output","roomId":room,"output":invalid}),
        );
        assert!(rejected.events.iter().any(|(_, event)| matches!(event, Event::Error { code, .. } | Event::Reply { result: ReplyResult::Error { code }, .. } if code == "invalid_room_projection")));
        // Rejecting a bad projection must not consume its valid request owner.
        // Another endpoint's real failure arrives while the committed result is in flight.
        let failure = network.authority.handle(
            publisher,
            Request::parse(
                &json!({
                    "type":"link_state","pairId":pair_id,"state":"failed"
                })
                .to_string(),
            )
            .unwrap(),
            101,
        );
        let repair_input = failure
            .events
            .into_iter()
            .find_map(|(_, event)| match event {
                Event::HostInput { input, .. } => Some(input),
                _ => None,
            })
            .unwrap();
        let repair = network.host_turn(&room, repair_input);
        if outcome == "already-applied" {
            network.command(
                host,
                json!({"type":"host_output","roomId":room,"output":repair.clone()}),
            );
        }
        let completed = network.command(
            host,
            json!({"type":"host_output","roomId":room,"output":output}),
        );
        let completion = |effects: &piik_core::Effects| {
            effects
                .events
                .iter()
                .find_map(|(recipient, event)| match event {
                    Event::Reply { room_id: Some(_), request_id: id, result } if *recipient == publisher && id == "publication-order" => {
                        Some(result.clone())
                    }
                    _ => None,
                })
        };
        if outcome == "already-applied" {
            assert!(
                matches!(completion(&completed), Some(ReplyResult::Done)),
                "an installed newer projection covers a late result"
            );
            continue;
        }
        if outcome == "error" {
            assert!(
                matches!(completion(&completed), Some(ReplyResult::Error { .. })),
                "an explicit failure does not wait for projection"
            );
            continue;
        }
        assert!(
            completion(&completed).is_none(),
            "{outcome}: success cannot precede installed authority"
        );
        let unrelated = network.command(
            host,
            json!({"type":"set_profile","avatar":null,"name":"Renamed"}),
        );
        assert!(completion(&unrelated).is_none());
        assert!(!network
            .state(publisher)
            .publications
            .iter()
            .any(|entry| entry.id == publication));
        match outcome {
            "pending" => {
                let delivered = network.command(
                    host,
                    json!({"type":"host_output","roomId":room,"output":repair}),
                );
                let state = delivered.events.iter().position(|(recipient, event)| *recipient == publisher && matches!(event, Event::State { state } if state.publications.iter().any(|entry| entry.id == publication))).unwrap();
                let reply = delivered.events.iter().position(|(recipient, event)| *recipient == publisher && matches!(event, Event::Reply { room_id: Some(_), request_id: id, result: ReplyResult::Done } if id == "publication-order")).unwrap();
                assert!(
                    state < reply,
                    "installed State must precede successful completion"
                );
                let again = network.command(
                    host,
                    json!({"type":"set_profile","avatar":null,"name":"Still here"}),
                );
                assert!(completion(&again).is_none(), "completion is consumed once");
            }
            "disconnected" => {
                let effects = network.authority.disconnect(publisher, 102);
                let delivered = network.deliver(effects);
                assert!(
                    completion(&delivered).is_none(),
                    "a disconnected physical requester cannot receive a result"
                );
                let late = network.command(
                    host,
                    json!({"type":"host_output","roomId":room,"output":repair}),
                );
                assert!(completion(&late).is_none());
            }
            "new-binding" => {
                network.command(
                    host,
                    json!({"type":"host_stop","roomId":room,"bindingId":repair.binding_id}),
                );
                let creator = repair.projection.summary.creator_id;
                network.restore_room(
                    host,
                    RoomState::new(
                        room.clone(),
                        "Restored".into(),
                        Default::default(),
                        creator,
                        RoomAccess::Public,
                        false,
                        None,
                    )
                    .unwrap(),
                );
                let late = network.command(
                    host,
                    json!({"type":"host_output","roomId":room,"output":repair}),
                );
                assert!(
                    completion(&late).is_none(),
                    "a replacement binding cannot replay old completion"
                );
                assert!(late.events.iter().any(|(_, event)| matches!(event, Event::Error { code, .. } | Event::Reply { result: ReplyResult::Error { code }, .. } if code == "stale_room_host")));
            }
            _ => unreachable!(),
        }
    }
}

#[test]
fn room_default_reduction_applies_on_the_next_host_plan() {
    let mut network = RoomNetwork::new();
    let [source, a, b] = [(); 3].map(|_| Uuid::new_v4());
    let (session, _) = join(&mut network, source, None);
    for viewer in [a, b] {
        join(&mut network, viewer, None);
    }
    let room = network.create(source, RoomAccess::Public, false);
    for viewer in [a, b] {
        browse(&mut network, viewer, &room, true);
        warm_pair(&mut network, source, viewer, session);
    }
    let picture = publish(&mut network, source, &room, "screen");
    for viewer in [a, b] {
        subscribe_screen(&mut network, viewer, picture);
        let (edge, flow) = screen_input(&network, viewer, session, picture).unwrap();
        command(
            &mut network,
            viewer,
            json!({"type":"flow_state","pairId":edge,"flowId":flow.id,"state":"decoded"}),
        );
    }
    let outputs = |network: &RoomNetwork| {
        network
            .state(source)
            .pairs
            .iter()
            .flat_map(|pair| &pair.outgoing)
            .filter(|flow| flow.selected && flow.publication_id == picture)
            .count()
    };
    assert_eq!(outputs(&network), 2);
    command(
        &mut network,
        source,
        json!({"type":"update_room","roomId":room,"name":"Friends","icon":"couch","access":"public","hidden":false,"relayCapacity":1}),
    );
    assert_eq!(outputs(&network), 1);
}

#[test]
fn hosted_media_deadline_wakes_room_without_fencing_an_earlier_request() {
    use piik_core::{
        host::HostAction,
        wire::Request,
    };
    let mut network = RoomNetwork::new();
    let source = Uuid::new_v4();
    let a = Uuid::new_v4();
    let b = Uuid::new_v4();
    let (source_session, _) = join(&mut network, source, None);
    let (a_session, _) = join(&mut network, a, None);
    join(&mut network, b, None);
    let room = network.create(source, RoomAccess::Public, false);
    for viewer in [a, b] {
        join_room_interests(&mut network, viewer, &room);
    }
    for viewer in [a, b] {
        warm_pair(&mut network, source, viewer, source_session);
    }
    for endpoint in [source, a] {
        voice(&mut network, endpoint, &room, true);
    }
    publish(&mut network, source, &room, "voice");
    let picture = publish(&mut network, source, &room, "screen");
    command(
        &mut network,
        a,
        json!({"type":"subscribe","publicationId":picture,"enabled":true}),
    );
    let proven = pair(&network, a, source_session);
    let proven_flow = proven
        .incoming
        .iter()
        .find(|flow| flow.publication_id == picture)
        .unwrap()
        .id;
    command(
        &mut network,
        a,
        json!({"type":"flow_state","flowId":proven_flow,"pairId":proven.id,"state":"forwardable"}),
    );
    let warmed = publish(&mut network, a, &room, "screen");
    subscribe_screen(&mut network, b, warmed);
    let relay_pair = physical_pair(&network, b, a_session).unwrap();
    connect(&mut network, [a, b], relay_pair);
    let starting_effects = network.authority.handle(
        b,
        Request::parse(
            &json!({"type":"subscribe","publicationId":picture,"enabled":true}).to_string(),
        )
        .unwrap(),
        100,
    );
    let starting_input = starting_effects
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::HostInput { input, .. } => Some(input),
            _ => None,
        })
        .unwrap();
    let starting = network.host_turn(&room, starting_input);
    // Execute an ordinary turn, but keep its valid domain reply in flight.
    let effects = network.authority.handle(
        a,
        Request::parse(
            &json!({"type":"browse","roomId":room,"active":true,"requestId":"earlier"}).to_string(),
        )
        .unwrap(),
        100,
    );
    let input = effects
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::HostInput { input, .. } => Some(input),
            _ => None,
        })
        .unwrap();
    let earlier = network.host_turn(&room, input);
    // A newer input is already issued; the completed earlier projection must
    // still install its first media deadline without waiting for the input queue.
    command(
        &mut network,
        source,
        json!({"type":"host_output","roomId":room,"output":starting}),
    );
    let before = network.state(b).clone();
    let applied_screen = topology(&mut network, b, &room, Some(picture)).screen.unwrap();
    assert!(!applied_screen.edges.is_empty());
    let deadline = earlier.projection.next_route_deadline.unwrap();
    assert_eq!(deadline, 20_100);
    let effects = network.authority.expire(deadline);
    assert!(
        !effects
            .events
            .iter()
            .any(|(_, event)| matches!(event, Event::State { .. })),
        "domain does not project a route replacement itself"
    );
    let wake = effects
        .events
        .iter()
        .find_map(|(recipient, event)| match event {
            Event::HostInput { input, .. } => {
                assert_eq!(
                    *recipient, source,
                    "wake addresses the physical host connection"
                );
                Some(input.clone())
            }
            _ => None,
        })
        .unwrap();
    assert!(matches!(wake.action, HostAction::RouteWake));
    assert_eq!(wake.now, deadline);
    let pending = topology(&mut network, b, &room, Some(picture));
    assert_eq!(serde_json::to_value(pending.screen.unwrap()).unwrap(), serde_json::to_value(applied_screen).unwrap());
    assert!(pending.pairs.is_empty() && pending.session_ids.is_empty());
    let whole_room = network.command(b, json!({"type":"room_topology","roomId":room,"requestId":"whole"}));
    assert!(whole_room.events.iter().any(|(_, event)| matches!(event, Event::Reply {
        request_id, result: ReplyResult::Error { code }, ..
    } if request_id == "whole" && code == "room_unavailable")));
    assert_eq!(
        serde_json::to_value(&network.state(b).pairs).unwrap(),
        serde_json::to_value(&before.pairs).unwrap(),
        "domain wake does not choose or mutate room paths"
    );
    let mut stale_projection = earlier.clone();
    stale_projection.reply = None;
    let late = network.command(
        source,
        json!({"type":"host_output","roomId":room,"output":earlier}),
    );
    assert!(
        !late.events.iter().any(|(target, event)| *target == a
            && matches!(event,Event::Reply { room_id: Some(_), request_id: id, .. }if id=="earlier")),
        "success waits until the wake's covering projection is installed"
    );
    assert!(!network.authority.expire(deadline+1).events.iter().any(|(_,event)|matches!(event,Event::HostInput{input,..}if matches!(input.action,HostAction::RouteWake))),"old projection cannot reinsert a consumed wake deadline");
    let completed = network.deliver(effects);
    assert!(completed.events.iter().any(|(target, event)| *target == a
        && matches!(event, Event::Reply { room_id: Some(_), request_id: id, result: ReplyResult::Done } if id == "earlier")),
        "wake preserves and completes the earlier request after applying its projection");
    let repair = network
        .state(b)
        .pairs
        .iter()
        .find(|edge| edge.peer_id == a_session)
        .unwrap()
        .id;
    connect(&mut network, [a, b], repair);
    let repaired_pairs = serde_json::to_value(&network.state(b).pairs).unwrap();
    assert!(network
        .state(b)
        .pairs
        .iter()
        .any(|pair| pair.peer_id == a_session
            && pair
                .incoming
                .iter()
                .any(|flow| flow.publication_id == picture)));
    stale_projection.projection.summary.name = "Earlier name".into();
    let replay = network.authority.handle(
        source,
        piik_core::wire::Request::parse(&json!({"type":"host_output","roomId":room,"output":stale_projection}).to_string()).unwrap(),
        deadline + 1,
    );
    assert!(replay.checkpoint.is_none(), "an unapplied summary has nothing to save");
    let replay = network.deliver(replay);
    assert!(
        !replay
            .events
            .iter()
            .any(|(_, event)| matches!(event, Event::State { .. })),
        "old projection is not re-applied"
    );
    assert_eq!(
        serde_json::to_value(&network.state(b).pairs).unwrap(),
        repaired_pairs
    );
    let retained = pair(&network, a, source_session);
    assert_eq!(retained.id, proven.id);
    assert_eq!(retained.rooms, proven.rooms);
    assert_eq!(
        serde_json::to_value(retained.incoming).unwrap(),
        serde_json::to_value(proven.incoming).unwrap(),
        "proven picture and voice bindings remain"
    );
}

#[test]
fn failed_pair_does_not_invalidate_an_earlier_browse_reply_or_revive_old_projection() {
    use piik_core::{wire::Request};
    let mut network = RoomNetwork::new();
    let host = Uuid::new_v4();
    let viewer = Uuid::new_v4();
    let (host_session, _) = join(&mut network, host, None);
    join(&mut network, viewer, None);
    let room = network.create(host, RoomAccess::Public, false);
    join_room_interests(&mut network, viewer, &room);
    let picture = publish(&mut network, host, &room, "screen");
    subscribe_screen(&mut network, viewer, picture);
    let original = pair(&network, viewer, host_session);
    connect(&mut network, [host, viewer], original.id);
    let effects = network.authority.handle(
        viewer,
        Request::parse(
            &json!({"type":"browse","roomId":room,"active":true,"requestId":"before-failure"})
                .to_string(),
        )
        .unwrap(),
        100,
    );
    let input = effects
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::HostInput { input, .. } => Some(input),
            _ => None,
        })
        .unwrap();
    let earlier = network.host_turn(&room, input);
    let effects = network.authority.handle(
        viewer,
        Request::parse(
            &json!({"type":"link_state","pairId":original.id,"state":"failed"}).to_string(),
        )
        .unwrap(),
        101,
    );
    assert!(effects.events.iter().any(|(recipient, event)| {
        *recipient == host
            && matches!(event, Event::HostInput { input, .. }
                if !input.failed_pairs.is_empty())
    }));
    network.deliver(effects);
    assert!(!network
        .state(viewer)
        .pairs
        .iter()
        .any(|pair| pair.id == original.id));
    let late = network.command(
        host,
        json!({"type":"host_output","roomId":room,"output":earlier}),
    );
    assert!(
        late.events.iter().any(|(recipient, event)| {
            *recipient == viewer
                && matches!(event, Event::Reply { room_id: Some(_), request_id: id, result: ReplyResult::Done } if id == "before-failure")
        }),
        "physical pair failure does not revoke a completed Browse request"
    );
    assert!(
        !network
            .state(viewer)
            .pairs
            .iter()
            .any(|pair| pair.id == original.id),
        "old Browse projection must not restore the retired physical pair"
    );
}

#[test]
fn unrelated_leave_does_not_invalidate_an_earlier_browse_reply_or_revive_retired_activity() {
    use piik_core::{wire::Request};
    let mut network = RoomNetwork::new();
    let host = Uuid::new_v4();
    let b = Uuid::new_v4();
    let c = Uuid::new_v4();
    let (host_session, _) = join(&mut network, host, None);
    let (b_session, _) = join(&mut network, b, None);
    let (c_session, _) = join(&mut network, c, None);
    let room = network.create(host, RoomAccess::Public, false);
    for viewer in [b, c] {
        join_room_interests(&mut network, viewer, &room);
    }
    let c_picture = publish(&mut network, c, &room, "screen");
    subscribe_screen(&mut network, host, c_picture);
    let c_pair = pair(&network, c, host_session).id;
    let b_identity = network
        .state(b)
        .sessions
        .iter()
        .find(|session| session.id == b_session)
        .unwrap()
        .clone();
    let effects = network.authority.handle(
        b,
        Request::parse(
            &json!({"type":"browse","roomId":room,"active":true,"requestId":"before-c-leaves"})
                .to_string(),
        )
        .unwrap(),
        100,
    );
    let input = effects
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::HostInput { input, .. } => Some(input),
            _ => None,
        })
        .unwrap();
    let earlier = network.host_turn(&room, input);
    command(&mut network, c, json!({"type":"leave"}));
    let current = network.state(b);
    assert_eq!(
        serde_json::to_value(
            current
                .sessions
                .iter()
                .find(|session| session.id == b_session)
                .unwrap()
        )
        .unwrap(),
        serde_json::to_value(b_identity).unwrap(),
        "B's admitted session is unchanged"
    );
    assert!(current
        .channel
        .rooms
        .iter()
        .any(|view| view.id == room && view.reads() && view.available && view.reading));
    assert!(!current
        .sessions
        .iter()
        .any(|session| session.id == c_session));
    assert!(!current
        .publications
        .iter()
        .any(|publication| publication.id == c_picture));
    let late = network.command(
        host,
        json!({"type":"host_output","roomId":room,"output":earlier}),
    );
    let reply = late
        .events
        .iter()
        .find_map(|(recipient, event)| match event {
            Event::Reply { room_id: Some(_), request_id: id, result } if *recipient == b && id == "before-c-leaves" => Some(result),
            _ => None,
        })
        .expect("B receives its original request result");
    assert!(
        matches!(reply, ReplyResult::Done),
        "unrelated C leaving does not revoke B's completed Browse request"
    );
    for connection in [host, b] {
        let state = network.state(connection);
        assert!(!state
            .publications
            .iter()
            .any(|publication| publication.id == c_picture));
        assert!(
            !state
                .pairs
                .iter()
                .any(|pair| pair.id == c_pair || pair.peer_id == c_session),
            "old projection must not revive C's pair"
        );
    }
}

// Uses the real domain -> SQLite RoomHost projection fixture above.
fn preparation_network(ice: Vec<Value>) -> RoomNetwork {
    let mut network = RoomNetwork::new();
    network.authority = piik_core::Authority::new("owner".into(), ice).unwrap();
    network
}
fn preparation_ice() -> Vec<Value> {
    vec![json!({"urls":["stun:one.example", "stun:two.example", "stun:three.example"]})]
}
fn prepare_capable_join(network: &mut RoomNetwork, connection: Uuid) -> (Uuid, String) {
    network
        .command(
            connection,
            json!({"type":"join","name":"Native participant","canPrepareUdp":true,"canReceiveVideoLayers":true}),
        )
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::Welcome {
                session_id,
                credential,
                ..
            } => Some((session_id, credential)),
            _ => None,
        })
        .unwrap()
}
#[test]
fn coordinated_udp_preparation_preserves_the_pair_and_room_expiry() {
    use piik_core::{host::HostAction, wire::Request};
    let mut network = preparation_network(preparation_ice());
    let host = Uuid::new_v4();
    let viewer = Uuid::new_v4();
    let (host_session, _) = prepare_capable_join(&mut network, host);
    prepare_capable_join(&mut network, viewer);
    let healthy = Uuid::new_v4();
    join(&mut network, healthy, None);
    let room = network.create(host, RoomAccess::Public, false);
    join_room_interests(&mut network, viewer, &room);
    let picture = publish(&mut network, host, &room, "screen");
    subscribe_screen(&mut network, healthy, picture);
    let healthy_pair = warm_pair(&mut network, host, healthy, host_session);
    assert_eq!(
        screen_input(&network, healthy, host_session, picture)
            .unwrap()
            .0,
        healthy_pair
    );
    network.command_at(
        viewer,
        json!({"type":"subscribe","publicationId":picture,"enabled":true}),
        101,
    );
    let original = pair(&network, viewer, host_session);
    assert!(original.can_receive_video_layers);
    let grant = original.udp_preparation.unwrap().0;
    assert!(original.incoming.is_empty());
    // Retain an actual RoomHost deadline before changing a physical attempt.
    let input = network
        .authority
        .handle(
            viewer,
            Request::parse(&json!({"type":"browse","roomId":room,"active":true}).to_string())
                .unwrap(),
            100,
        )
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::HostInput { input, .. } => Some(input),
            _ => None,
        })
        .unwrap();
    let projection = network.host_turn(&room, input);
    let deadline = projection.projection.next_route_deadline.unwrap();
    command(
        &mut network,
        host,
        json!({"type":"host_output","roomId":room,"output":projection}),
    );
    let effects = network.command_at(viewer, json!({"type":"signal","pairId":original.id,"payload":{"udp":{"type":"ready"},"exchangeId":grant}}),101);
    assert!(effects.events.iter().any(|(_, e)| matches!(e, Event::Signal { pair_id, .. } if *pair_id == original.id)));
    assert_eq!(pair(&network, viewer, host_session).id, original.id);
    assert!(
        serde_json::to_value(&network.state(viewer).sessions)
            .unwrap()
            .as_array()
            .unwrap()
            .iter()
            .all(|s| s.get("canPrepareUdp").is_none() && s.get("canReceiveVideoLayers").is_none()),
        "runtime capability is not public roster data"
    );
    let input = network
        .authority
        .handle(
            viewer,
            Request::parse(&json!({"type":"browse","roomId":room,"active":true}).to_string())
                .unwrap(),
            102,
        )
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::HostInput { input, .. } => Some(input),
            _ => None,
        })
        .unwrap();
    let projection = network.host_turn(&room, input);
    assert_eq!(
        projection.projection.next_route_deadline,
        Some(deadline),
        "physical preparation cannot extend a logical route operation"
    );
    network.command_at(
        host,
        json!({"type":"host_output","roomId":room,"output":projection}),
        102,
    );
    let effects = network.authority.handle(
        viewer,
        Request::parse(
            &json!({"type":"link_state","pairId":original.id,"state":"failed"}).to_string(),
        )
        .unwrap(),
        103,
    );

    network.deliver(effects);
    assert!(!network
        .state(viewer)
        .pairs
        .iter()
        .any(|p| p.id == original.id));

    // The unchanged expiry remains authoritative for the unrelated room flow.
    let expired = network.authority.expire(deadline);
    assert!(expired.events.iter().any(|(_,event)|matches!(event,Event::HostInput{input,..}if matches!(input.action,HostAction::RouteWake))));
    network.deliver(expired);
    assert!(screen_input(&network, healthy, host_session, picture).is_none());
    assert!(network.failed_screens(healthy).contains(&picture));
}

#[test]
fn failed_link_input_keeps_confirmed_links_between_room_readers() {
    use piik_core::wire::Request;
    let mut network = RoomNetwork::new();
    let (b, c, d) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
    let (bs, _) = join(&mut network, b, None);
    let (cs, _) = join(&mut network, c, None);
    let (ds, _) = join(&mut network, d, None);
    let room = network.create(b, RoomAccess::Public, false);
    join_room_interests(&mut network, c, &room);
    browse(&mut network, d, &room, true);
    let screen = publish(&mut network, b, &room, "screen");
    subscribe_screen(&mut network, c, screen);
    let direct = pair(&network, c, bs);
    connect(&mut network, [b, c], direct.id);
    for peer in [b, c] {
        warm_pair(&mut network, d, peer, ds);
    }
    let failure = json!({"type":"link_state","pairId":direct.id,"state":"failed"});
    let effects = network
        .authority
        .handle(c, Request::parse(&failure.to_string()).unwrap(), 100);
    let input = effects
        .events
        .iter()
        .find_map(|(_, e)| match e {
            Event::HostInput { room_id, input }
                if room_id == &room && !input.failed_pairs.is_empty() =>
            {
                Some(input)
            }
            _ => None,
        })
        .unwrap();
    assert_eq!(
        input.confirmed_pairs,
        [(bs.min(ds), bs.max(ds)), (cs.min(ds), cs.max(ds))]
            .into_iter()
            .collect()
    );
}

#[test]
fn pending_file_uses_a_recovered_reader_hop_when_direct_never_connected() {
    use piik_core::host::{TransitMode, TransitPolicy};
    for first_hop in [true, false] {
        let mut net = RoomNetwork::new();
        net.authority.set_transit_policy(TransitPolicy::uniform(TransitMode::Auto));
        let [source, relay, viewer] = [(); 3].map(|_| Uuid::new_v4());
        let (sender, _) = join(&mut net, source, None);
        let (reader, _) = join(&mut net, relay, None);
        let (receiver, _) = join(&mut net, viewer, None);
        let up = warm_pair(&mut net, source, relay, sender);
        let down = warm_pair(&mut net, relay, viewer, reader);
        let room = net.create(source, RoomAccess::Public, false);
        for socket in [source, relay, viewer] {
            browse(&mut net, socket, &room, true);
        }
        let (seq, file) = offer_file(&mut net, source, &room, "waiting.bin");
        let hop = if first_hop { up } else { down };
        let report = |state: &str| json!({"type":"link_state","pairId":hop,"state":state});
        command(&mut net, relay, report("disconnected"));
        command(&mut net, viewer, json!({"type":"file_receive","roomId":room,
            "messageSeq":seq,"attachmentId":file.id,"enabled":true}));
        let waiting = &net.state(viewer).files[0];
        assert!(waiting.receiving && waiting.upstream.is_none());
        assert_eq!(pair(&net, relay, sender).id, up);
        assert_eq!(pair(&net, relay, receiver).id, down);
        assert!(net.state(relay).files.iter().all(|p| p.downstream.is_empty()));

        // Neither a fresh pair nor a second file request should be needed.
        command(&mut net, relay, report("connected"));
        assert_eq!(net.state(viewer).files[0].upstream, Some(reader), "first_hop={first_hop}");
        assert!(net.state(relay).files.iter().any(|p| p.upstream == Some(sender)
            && p.downstream == [receiver] && !p.receiving));
    }
}

#[test]
fn recovered_direct_pair_serves_new_bytes_without_moving_a_healthy_watch() {
    let mut net = RoomNetwork::new();
    let [source, relay, viewer] = [(); 3].map(|_| Uuid::new_v4());
    let [sender, reader, receiver] = [source, relay, viewer].map(|socket| join(&mut net, socket, None).0);
    warm_pair(&mut net, source, relay, sender);
    warm_pair(&mut net, relay, viewer, reader);
    let direct = warm_pair(&mut net, source, viewer, sender);
    let room = net.create(source, RoomAccess::Public, false);
    for socket in [source, relay, viewer] {
        browse(&mut net, socket, &room, true);
    }
    let report = |state: &str| json!({"type":"link_state","pairId":direct,"state":state});
    command(&mut net, viewer, report("disconnected"));
    let watch = Uuid::new_v4();
    command(&mut net, source, json!({"type":"start_watch","roomId":room,"id":watch,
        "source":{"kind":"website"},
        "playback":{"timeline":"media","position":0,"paused":false,"rate":1,"anchorTime":0},
        "byteSource":{"sessionId":sender,"resourceId":Uuid::new_v4(),"format":"file"}}));
    command(&mut net, viewer, json!({"type":"join_watch","roomId":room,"id":watch,"mode":"peer"}));
    let assert_relay = |net: &RoomNetwork| {
        assert!(net.state(viewer).watch_bytes.iter().any(|p| p.activity_id == watch && p.upstream == Some(reader)));
        assert!(net.state(relay).watch_bytes.iter().any(|p| p.activity_id == watch
            && p.upstream == Some(sender) && p.downstream == [receiver] && !p.receiving));
    };
    assert_relay(&net);
    command(&mut net, viewer, report("connected"));
    assert_relay(&net);

    // A fresh demand makes the writer plan again and proves that the shortcut is usable.
    let (seq, file) = offer_file(&mut net, source, &room, "fresh.bin");
    command(&mut net, viewer, json!({"type":"file_receive","roomId":room,
        "messageSeq":seq,"attachmentId":file.id,"enabled":true}));
    assert_eq!(pair(&net, viewer, sender).id, direct);
    assert!(net.state(viewer).files.iter().any(|p| p.attachment.id == file.id && p.upstream == Some(sender)));
    assert_relay(&net);
}

#[test]
fn recovering_file_pair_wakes_only_the_waiting_authorized_room() {
    let mut net = RoomNetwork::new();
    let [source, viewer, other] = [(); 3].map(|_| Uuid::new_v4());
    let (sender, _) = join(&mut net, source, None);
    join(&mut net, viewer, None);
    join(&mut net, other, None);
    let edge = warm_pair(&mut net, source, viewer, sender);
    let active = net.create(source, RoomAccess::Public, false);
    let cancelled = net.create(source, RoomAccess::Public, false);
    let hidden = net.create(source, RoomAccess::Private, true);
    let key = net.command(source, json!({"type":"room_invite","roomId":hidden,"requestId":"invite"}))
        .events.into_iter().find_map(|(_, e)| match e {
            Event::Reply { result: ReplyResult::Invite { key }, .. } => Some(key),
            _ => None,
        }).unwrap();
    command(&mut net, other, json!({"type":"enter_room","roomId":hidden,"inviteKey":key}));

    let down = json!({"type":"link_state","pairId":edge,"state":"disconnected"});
    command(&mut net, viewer, down.clone());
    for (room, socket) in [(&active, viewer), (&cancelled, viewer), (&hidden, other)] {
        browse(&mut net, socket, room, true);
        let (seq, file) = offer_file(&mut net, source, room, "held.bin");
        let receive = |enabled: bool| json!({"type":"file_receive","roomId":room,
            "messageSeq":seq,"attachmentId":file.id,"enabled":enabled});
        command(&mut net, socket, receive(true));
        assert!(net.state(socket).files.iter().any(|p| p.room_id == *room && p.receiving && p.upstream.is_none()));
        if room == &cancelled {
            command(&mut net, socket, receive(false));
        }
    }
    assert_eq!(pair(&net, viewer, sender).id, edge);
    assert!(!net.state(viewer).channel.rooms.iter().any(|r| r.id == hidden));
    // The file will wake this writer. Leaving a peer watch in the same room must withdraw only its bytes.
    let watch = Uuid::new_v4();
    command(&mut net, source, json!({"type":"start_watch","roomId":active,"id":watch,
        "source":{"kind":"website"},
        "playback":{"timeline":"media","position":0,"paused":false,"rate":1,"anchorTime":0},
        "byteSource":{"sessionId":sender,"resourceId":Uuid::new_v4(),"format":"file"}}));
    command(&mut net, viewer, json!({"type":"join_watch","roomId":active,"id":watch,"mode":"peer"}));
    assert!(net.state(viewer).watch_bytes.iter().any(|p| p.activity_id == watch && p.receiving && p.upstream.is_none()));
    command(&mut net, viewer, json!({"type":"join_watch","roomId":active,"id":watch,"mode":null}));
    let left = |net: &RoomNetwork| {
        assert!(!net.state(viewer).watch_subscriptions.iter().any(|entry| entry.id == watch));
        assert!(!net.state(viewer).watch_bytes.iter().any(|p| p.activity_id == watch));
        assert!(!net.state(source).watch_bytes.iter().any(|p| p.activity_id == watch && !p.downstream.is_empty()));
    };
    left(&net);
    recover_idle_spare(&mut net, viewer, edge, &[active.as_str()]);
    left(&net);
    assert!(net.state(viewer).files.iter().any(|p| p.room_id == active && p.upstream == Some(sender)));
    assert!(!net.state(viewer).files.iter().any(|p| p.room_id == cancelled && p.receiving));
    assert!(net.state(other).files.iter().any(|p| p.room_id == hidden && p.receiving && p.upstream.is_none()));

    // An assigned file does not need a writer turn when the same link returns.
    let served = |net: &RoomNetwork| serde_json::to_value(&net.state(viewer).files).unwrap();
    let before = served(&net);
    command(&mut net, viewer, down);
    recover_idle_spare(&mut net, viewer, edge, &[]);
    left(&net);
    assert_eq!(served(&net), before);
}

#[test]
fn hosted_file_repair_reuses_three_confirmed_pairs() {
    check_file_repair(true);
}

#[test]
fn browser_host_file_repair_reuses_three_confirmed_pairs() {
    check_file_repair(false);
}

fn check_file_repair(hosted: bool) {
    use piik_core::{
        host::{RoomSummary, ServiceEndpoint},
        wire::{HostingMode, Request},
        RoomState,
    };

    let mut network = RoomNetwork::new();
    if hosted {
        network.authority.set_hosting_mode(HostingMode::Hosted);
    }
    let [writer, b, c, first_reader, second_reader, e] = std::array::from_fn(|_| Uuid::new_v4());
    let (writer_session, _) = join(&mut network, writer, None);
    let (bs, _) = join(&mut network, b, None);
    let (cs, _) = join(&mut network, c, None);
    let (b, bs, c, cs) = if bs > cs {
        (b, bs, c, cs)
    } else {
        (c, cs, b, bs)
    };
    let (first_session, _) = join(&mut network, first_reader, None);
    let (second_session, _) = join(&mut network, second_reader, None);
    let (es, _) = join(&mut network, e, None);
    let (a, d, ds) = if first_session < second_session {
        (first_reader, second_reader, second_session)
    } else {
        (second_reader, first_reader, first_session)
    };
    if hosted {
        network
            .authority
            .set_room_writer(ServiceEndpoint {
                session_id: writer_session,
                connection_id: writer,
            })
            .unwrap();
    }
    let mut create = |actor, session, name: &str| {
        if !hosted {
            return network.create(actor, RoomAccess::Public, false);
        }
        let owner = network
            .state(actor)
            .sessions
            .iter()
            .find(|s| s.id == session)
            .unwrap()
            .user_id;
        let mut policy = RoomState::new(
            name.into(),
            name.into(),
            Default::default(),
            owner,
            RoomAccess::Public,
            false,
            None,
        )
        .unwrap();
        let creation = network
            .authority
            .prepare_hosted_creation(session, actor, RoomSummary::from_policy(&policy).creation_settings(), false)
            .unwrap();
        network
            .authority
            .reserve_hosted_creation(&creation)
            .unwrap();
        policy.id = creation.summary().id.clone();
        network.open_room(writer, policy)
    };
    let room = create(b, bs, "File room");
    let mut chain = [(c, cs), (e, es), (d, ds), (b, bs)];
    if !hosted {
        chain.reverse();
    }
    let leases: Vec<_> = chain
        .windows(2)
        .enumerate()
        .map(|(i, nodes)| {
            (
                create(nodes[0].0, nodes[0].1, &format!("Voice room {i}")),
                nodes,
            )
        })
        .collect();
    let mut confirmed = Vec::new();
    for (other, nodes) in leases {
        let [(parent, parent_session), (peer, peer_session)] = [nodes[0], nodes[1]];
        voice(&mut network, parent, &other, true);
        voice(&mut network, peer, &other, true);
        publish(&mut network, parent, &other, "voice");
        let edge = pair(&network, peer, parent_session);
        for socket in [peer, parent] {
            command(
                &mut network,
                socket,
                json!({"type":"link_state","pairId":edge.id,"state":"connected"}),
            );
        }
        confirmed.push((parent, parent_session, peer, peer_session, edge.id));
    }
    for peer in [a, b, c, d, e] {
        browse(&mut network, peer, &room, true);
    }
    let (seq, attachment) = offer_file(&mut network, b, &room, "held.bin");
    command(
        &mut network,
        c,
        json!({"type":"file_receive","roomId":room,
        "messageSeq":seq,"attachmentId":attachment.id,"enabled":true}),
    );
    let direct = pair(&network, c, bs);
    for socket in [b, c] {
        for report in [json!({"type":"link_state","pairId":direct.id,"state":"failed"})] {
            let effects =
                network
                    .authority
                    .handle(socket, Request::parse(&report.to_string()).unwrap(), 100);
            if let Some(input) = effects.events.iter().find_map(|(_, event)| match event {
                Event::HostInput { room_id, input } if room_id == &room => Some(input),
                _ => None,
            }) {
                for &(_, from, _, to, _) in &confirmed {
                    assert!(
                        input
                            .confirmed_pairs
                            .contains(&(from.min(to), from.max(to))),
                        "{report}"
                    );
                }
            }
            network.deliver(effects);
        }
    }
    for (parent, from, _, to, id) in confirmed {
        let graph = topology(&mut network, c, &room, None).pairs;
        assert!(
            network
                .state(parent)
                .pairs
                .iter()
                .any(|pair| pair.id == id && pair.rooms.contains(&room)),
            "confirmed edge {from}–{to} has no file-room lease: {}",
            serde_json::to_string(&graph).unwrap()
        );
    }
    if !hosted {
        chain.reverse();
    }
    for nodes in chain.windows(2) {
        let (receiver, receiver_session) = nodes[0];
        let (sender, sender_session) = nodes[1];
        assert!(network
            .state(receiver)
            .files
            .iter()
            .any(|file| file.room_id == room && file.upstream == Some(sender_session)));
        assert!(network
            .state(sender)
            .files
            .iter()
            .any(|file| file.room_id == room && file.downstream.contains(&receiver_session)));
    }
}

#[test]
fn confirmed_business_pairs_follow_room_scope_sockets_and_flow_leases() {
    use piik_core::wire::Request;
    use std::collections::BTreeSet;

    let mut network = RoomNetwork::new();
    let source = Uuid::new_v4();
    let viewer = Uuid::new_v4();
    let (a, _) = join(&mut network, source, None);
    let (b, credential) = join(&mut network, viewer, None);
    let edge = (a.min(b), a.max(b));
    let first = network.create(source, RoomAccess::Public, false);
    let second = network.create(source, RoomAccess::Public, false);
    let unrelated = network.create(source, RoomAccess::Private, true);
    let idle = network.create(source, RoomAccess::Public, false);
    browse(&mut network, viewer, &second, true);
    let screen = publish(&mut network, source, &first, "screen");
    command(
        &mut network,
        viewer,
        json!({"type":"subscribe", "publicationId":screen, "enabled":true}),
    );
    let pair = network
        .state(viewer)
        .pairs
        .iter()
        .find(|pair| pair.peer_id == a)
        .unwrap()
        .id;
    let report = |pair| {
        Request::parse(&json!({"type":"link_state","pairId":pair,"state":"connected"}).to_string())
            .unwrap()
    };
    let report_rooms = |network: &mut RoomNetwork, socket, pair| {
        let effects = network.authority.handle(socket, report(pair), 100);
        let rooms: BTreeSet<_> = effects
            .events
            .iter()
            .filter_map(|(_, event)| match event {
                Event::HostInput { room_id, input } if input.confirmed_pairs.contains(&edge) => {
                    Some(room_id.clone())
                }
                _ => None,
            })
            .collect();
        network.deliver(effects);
        rooms
    };
    assert!(report_rooms(&mut network, source, pair).is_empty());
    assert!(report_rooms(&mut network, source, pair).is_empty());
    assert_eq!(
        report_rooms(&mut network, viewer, pair),
        BTreeSet::from([first.clone(), second.clone()])
    );
    let resumed = Uuid::new_v4();
    let effects = network.authority.handle(resumed, Request::parse(&json!({
        "type":"join", "canUsePeerTransport":true,"major":piik_core::PRODUCT_VERSION.major,"minor":piik_core::PRODUCT_VERSION.minor,
        "name":"Returning viewer","credential":credential,"sessionId":b,
        }).to_string()).unwrap(), 101);
    let mut synced = BTreeSet::new();
    for (_, event) in &effects.events {
        if let Event::HostInput { room_id, input } = event {
            assert!(!input.confirmed_pairs.contains(&edge));
            synced.insert(room_id.clone());
        }
    }
    assert_eq!(
        synced,
        BTreeSet::from([first.clone(), second.clone(), unrelated, idle])
    );
    network.deliver(effects);
    assert!(report_rooms(&mut network, viewer, pair).is_empty());
    let late_disconnect = network.authority.disconnect(viewer, 102);
    network.deliver(late_disconnect);
    assert_eq!(physical_pair(&network, resumed, a), Some(pair));
    assert!(report_rooms(&mut network, source, pair).is_empty());
    assert_eq!(
        report_rooms(&mut network, resumed, pair),
        BTreeSet::from([first, second.clone()])
    );

    let other = publish(&mut network, source, &second, "screen");
    command(
        &mut network,
        resumed,
        json!({"type":"subscribe","publicationId":other,"enabled":true}),
    );
    command(
        &mut network,
        source,
        json!({"type":"unpublish","publicationId":screen}),
    );
    let lease = network
        .state(resumed)
        .pairs
        .iter()
        .find(|p| p.id == pair)
        .unwrap();
    assert!(lease
        .incoming
        .iter()
        .any(|flow| flow.publication_id == other));
    assert!(lease
        .incoming
        .iter()
        .all(|flow| flow.publication_id != screen));
    command(
        &mut network,
        source,
        json!({"type":"unpublish","publicationId":other}),
    );
    let standby = network
        .state(resumed)
        .pairs
        .iter()
        .find(|p| p.id == pair)
        .unwrap();
    assert!(standby.rooms.is_empty() && standby.incoming.is_empty() && standby.outgoing.is_empty());
    let next = publish(&mut network, source, &second, "screen");
    command(
        &mut network,
        resumed,
        json!({"type":"subscribe","publicationId":next,"enabled":true}),
    );
    assert!(network
        .state(resumed)
        .pairs
        .iter()
        .any(|p| p.id == pair && p.incoming.iter().any(|f| f.publication_id == next)));
    command(
        &mut network,
        source,
        json!({"type":"unpublish","publicationId":next}),
    );
    assert!(network.state(resumed).pairs.iter().any(|p| p.id == pair));
    browse(&mut network, resumed, &second, false);
    assert!(network
        .state(resumed)
        .pairs
        .iter()
        .filter(|p| p.id == pair)
        .all(|p| p.rooms.is_empty() && p.incoming.is_empty() && p.outgoing.is_empty()));
    command(&mut network, resumed, json!({"type":"leave"}));
    assert!(network.state(source).pairs.iter().all(|p| p.id != pair));
    let stale = network.authority.handle(source, report(pair), 102);
    assert!(
        stale.events.is_empty(),
        "a retired pair report cannot wake a room"
    );
}

#[test]
fn refused_file_branch_recovers_on_the_shared_pair_without_retiring_voice() {
    let mut network = RoomNetwork::new();
    let source = Uuid::new_v4();
    let relay = Uuid::new_v4();
    let viewer = Uuid::new_v4();
    let (a, _) = join(&mut network, source, None);
    let (b, _) = join(&mut network, relay, None);
    let (c, _) = join(&mut network, viewer, None);
    let room = network.create(source, RoomAccess::Public, false);
    command(
        &mut network,
        source,
        json!({"type":"update_room","roomId":room,"name":"Friends","icon":"couch","access":"public","hidden":false,"relayCapacity":1}),
    );
    for (child, parent, parent_session) in [(relay, source, a), (viewer, relay, b)] {
        join_room_interests(&mut network, child, &room);
        warm_pair(&mut network, parent, child, parent_session);
    }
    let shortcut = |network: &RoomNetwork| {
        network
            .state(viewer)
            .pairs
            .iter()
            .find(|p| p.peer_id == a)
            .map(|p| p.id)
    };
    let (seq, attachment) = offer_file(&mut network, source, &room, "shared.bin");
    let receive = |network: &mut RoomNetwork, enabled: bool| {
        command(
            network,
            viewer,
            json!({"type":"file_receive","roomId":room,"messageSeq":seq,"attachmentId":attachment.id,"enabled":enabled}),
        )
    };
    receive(&mut network, true);
    let trial = shortcut(&network).expect("receiver requests direct connection");
    let incumbent = pair(&network, viewer, b).id;
    voice(&mut network, source, &room, true);
    voice(&mut network, viewer, &room, true);
    let mic = publish(&mut network, source, &room, "voice");
    let voice_flow = |network: &RoomNetwork| {
        pair(network, viewer, b)
            .incoming
            .iter()
            .find(|flow| flow.publication_id == mic)
            .unwrap()
            .id
    };
    let active_voice = voice_flow(&network);
    assert_eq!(network.state(viewer).files[0].upstream, Some(b));
    command(
        &mut network,
        relay,
        json!({"type":"byte_branch_refused","roomId":room,"target":{"kind":"file","messageSeq":seq,"attachmentId":attachment.id,"sourceId":a},"downstreamId":c}),
    );
    let waiting = &network.state(viewer).files[0];
    assert!(waiting.receiving);
    assert_eq!(waiting.source_id, Some(a));
    assert_eq!(waiting.upstream, None);
    assert_eq!(voice_flow(&network), active_voice);
    assert_eq!(pair(&network, viewer, b).id, incumbent);
    command(
        &mut network,
        relay,
        json!({"type":"forwarding_available","roomId":room,"kind":"file"}),
    );
    assert_eq!(network.state(viewer).files[0].upstream, Some(b));
    assert_eq!(voice_flow(&network), active_voice);
    receive(&mut network, false);
    assert_eq!(shortcut(&network), Some(trial));
    assert_eq!(pair(&network, viewer, b).id, incumbent);
    assert_eq!(voice_flow(&network), active_voice);
    command(
        &mut network,
        source,
        json!({"type":"unpublish","publicationId":mic}),
    );
    assert!(network
        .state(viewer)
        .pairs
        .iter()
        .filter(|edge| edge.peer_id == a)
        .all(|edge| edge.rooms.is_empty()));
}

#[test]
fn hosted_file_shortcut_does_not_interrupt_voice() {
    check_hosted_file_shortcut(true);
}

#[test]
fn hosted_file_shortcut_failure_preserves_voice_and_allows_recovery_on_the_old_pair() {
    check_hosted_file_shortcut(false);
}

fn check_hosted_file_shortcut(warmed: bool) {
    use piik_core::{
        host::{RoomSummary, ServiceEndpoint},
        wire::HostingMode,
        RoomState,
    };

    let mut network = RoomNetwork::new();
    network.authority.set_hosting_mode(HostingMode::Hosted);
    let [writer, relay, source, viewer] = std::array::from_fn(|_| Uuid::new_v4());
    let (writer_session, _) = join(&mut network, writer, None);
    let (b, _) = join(&mut network, relay, None);
    let (a, _) = join(&mut network, source, None);
    let (c, _) = join(&mut network, viewer, None);
    network
        .authority
        .set_room_writer(ServiceEndpoint {
            session_id: writer_session,
            connection_id: writer,
        })
        .unwrap();
    let owner = network
        .state(relay)
        .sessions
        .iter()
        .find(|s| s.id == b)
        .unwrap()
        .user_id;
    let mut policy = RoomState::new(
        "hosted-file".into(),
        "Hosted file".into(),
        Default::default(),
        owner,
        RoomAccess::Public,
        false,
        None,
    )
    .unwrap();
    let creation = network
        .authority
        .prepare_hosted_creation(b, relay, RoomSummary::from_policy(&policy).creation_settings(), false)
        .unwrap();
    network
        .authority
        .reserve_hosted_creation(&creation)
        .unwrap();
    policy.id = creation.summary().id.clone();
    let room = network.open_room(writer, policy);
    join_room_interests(&mut network, relay, &room);
    for child in [source, viewer] {
        join_room_interests(&mut network, child, &room);
        let trial = publish(&mut network, relay, &room, "screen");
        subscribe_screen(&mut network, child, trial);
        let edge = pair(&network, child, b).id;
        connect(&mut network, [relay, child], edge);
        command(
            &mut network,
            relay,
            json!({"type":"unpublish","publicationId":trial}),
        );
    }
    voice(&mut network, source, &room, true);
    voice(&mut network, viewer, &room, true);
    let mic = publish(&mut network, source, &room, "voice");
    command(
        &mut network,
        source,
        json!({"type":"relay_capacity","roomId":room,"capacity":0}),
    );
    let voice_flow = |network: &RoomNetwork| {
        network
            .state(viewer)
            .pairs
            .iter()
            .flat_map(|p| &p.incoming)
            .find(|flow| flow.publication_id == mic && flow.selected)
            .map(|flow| flow.id)
    };
    let active_voice = voice_flow(&network).unwrap();
    for (socket, peer) in [(relay, a), (viewer, b)] {
        let edge = pair(&network, socket, peer);
        let flow = edge
            .incoming
            .iter()
            .find(|flow| flow.publication_id == mic)
            .unwrap();
        command(
            &mut network,
            socket,
            json!({"type":"flow_state","pairId":edge.id,"flowId":flow.id,"state":"forwardable"}),
        );
    }
    let (seq, attachment) = offer_file(&mut network, source, &room, "shortcut.bin");
    command(
        &mut network,
        viewer,
        json!({"type":"file_receive","roomId":room,"messageSeq":seq,"attachmentId":attachment.id,"enabled":true}),
    );
    let shortcut = network
        .state(viewer)
        .pairs
        .iter()
        .find(|edge| edge.peer_id == a)
        .unwrap()
        .id;
    assert_eq!(network.state(viewer).files[0].upstream, Some(b));
    command(
        &mut network,
        relay,
        json!({"type":"byte_branch_refused","roomId":room,"target":{"kind":"file","messageSeq":seq,"attachmentId":attachment.id,"sourceId":a},"downstreamId":c}),
    );
    assert_eq!(network.state(viewer).files[0].upstream, None);
    assert_eq!(voice_flow(&network), Some(active_voice));
    if warmed {
        connect(&mut network, [source, viewer], shortcut);
        assert_eq!(network.state(viewer).files[0].upstream, Some(a));
        assert_eq!(pair(&network, viewer, a).id, shortcut);
        assert_eq!(voice_flow(&network), Some(active_voice));
        command(
            &mut network,
            viewer,
            json!({"type":"set_profile","name":"Still receiving","avatar":null}),
        );
        assert_eq!(network.state(viewer).files[0].upstream, Some(a));
    } else {
        command(
            &mut network,
            viewer,
            json!({"type":"link_state","pairId":shortcut,"state":"failed"}),
        );
        assert_eq!(network.state(viewer).files[0].upstream, None);
        assert_eq!(voice_flow(&network), Some(active_voice));
        command(
            &mut network,
            relay,
            json!({"type":"forwarding_available","roomId":room,"kind":"file"}),
        );
        assert_eq!(network.state(viewer).files[0].upstream, Some(b));
    }
    assert_eq!(voice_flow(&network), Some(active_voice));
}

#[test]
fn auto_room_serves_new_viewers_over_their_confirmed_source_pairs() {
    let mut net = RoomNetwork::new();
    let publisher = Uuid::new_v4();
    let (source, _) = join(&mut net, publisher, None);
    let room = net.create(publisher, RoomAccess::Public, false);
    let screen = publish(&mut net, publisher, &room, "screen");
    let mut incumbents = Vec::new();

    for _ in 0..4 {
        let viewer = Uuid::new_v4();
        join(&mut net, viewer, None);
        browse(&mut net, viewer, &room, true);
        command(&mut net, viewer, json!({"type":"relay_capacity","roomId":room,"capacity":0}));
        let ready = warm_pair(&mut net, publisher, viewer, source);
        subscribe_screen(&mut net, viewer, screen);

        let (edge, input) = screen_input(&net, viewer, source, screen)
            .expect("a ready source can directly serve the new viewer in an Auto room");
        assert_eq!(edge, ready);
        assert!(input.selected && input.input_flow_id.is_none());
        command(&mut net, viewer, json!({"type":"flow_state","pairId":edge,"flowId":input.id,"state":"decoded"}));
        incumbents.push((viewer, edge, input.id));

        for &(recipient, expected_edge, expected_flow) in &incumbents {
            let (edge, flow) = screen_input(&net, recipient, source, screen).unwrap();
            assert_eq!((edge, flow.id, flow.selected), (expected_edge, expected_flow, true));
        }
    }
}

#[test]
fn demand_probes_one_shortcut_over_a_working_relay() {
    use piik_core::wire::Request;

    for outcome in ["confirmed", "pending", "failed"] {
        let mut network = RoomNetwork::new();
        let source = Uuid::new_v4();
        let relay = Uuid::new_v4();
        let viewer = Uuid::new_v4();
        let (a, _) = join(&mut network, source, None);
        let (b, _) = join(&mut network, relay, None);
        let (c, _) = join(&mut network, viewer, None);
        let room = network.create(source, RoomAccess::Public, false);
        command(
            &mut network,
            source,
            json!({"type":"update_room","roomId":room,"name":"Friends","icon":"couch","access":"public","hidden":false,"relayCapacity":1}),
        );
        for (child, parent, parent_session) in [(relay, source, a), (viewer, relay, b)] {
            join_room_interests(&mut network, child, &room);
            warm_pair(&mut network, parent, child, parent_session);
        }
        let screen = publish(&mut network, source, &room, "screen");
        command(
            &mut network,
            viewer,
            json!({"type":"subscribe","publicationId":screen,"enabled":true}),
        );
        let upstream = pair(&network, relay, a);
        let forwarded = upstream
            .incoming
            .iter()
            .find(|f| f.publication_id == screen)
            .unwrap()
            .id;
        command(
            &mut network,
            relay,
            json!({"type":"flow_state","pairId":upstream.id,"flowId":forwarded,"state":"decoded"}),
        );
        let incumbent = pair(&network, viewer, b);
        let flow = incumbent
            .incoming
            .iter()
            .find(|f| f.publication_id == screen)
            .unwrap()
            .id;
        command(
            &mut network,
            viewer,
            json!({"type":"flow_state","pairId":incumbent.id,"flowId":flow,"state":"decoded"}),
        );

        let trial = network
            .state(viewer)
            .pairs
            .iter()
            .find(|p| p.peer_id == a)
            .unwrap()
            .clone();
        assert!(trial.rooms.is_empty() && trial.incoming.is_empty() && trial.outgoing.is_empty());
        let edge = (a.min(c), a.max(c));
        let report = || {
            Request::parse(
                &json!({"type":"link_state","pairId":trial.id,"state":"connected"}).to_string(),
            )
            .unwrap()
        };
        let effects = network.authority.handle(source, report(), 101);
        assert!(effects.events.iter().all(|(_, e)| !matches!(e, Event::HostInput { input, .. } if input.confirmed_pairs.contains(&edge))));
        network.deliver(effects);
        match outcome {
            "confirmed" => {
                let effects = network.authority.handle(viewer, report(), 102);
                assert!(effects.events.iter().any(|(_, e)| matches!(e, Event::HostInput { input, .. } if input.confirmed_pairs.contains(&edge))));
                network.deliver(effects);
                assert!(network.state(viewer).pairs.iter().any(|p| p.id == trial.id));
            }
            "pending" => {
                let effects = network.authority.expire(60_101);
                network.deliver(effects);
                assert!(network.state(viewer).pairs.iter().any(|p| p.id == trial.id));
            }
            _ => command(
                &mut network,
                viewer,
                json!({"type":"link_state","pairId":trial.id,"state":"failed"}),
            ),
        }
        if outcome == "failed" {
            command(
                &mut network,
                viewer,
                json!({"type":"set_profile","name":"Still watching","avatar":null}),
            );
            assert!(
                network.state(viewer).pairs.iter().all(|p| p.peer_id != a),
                "{outcome}: {:?}",
                serde_json::to_value(&network.state(viewer).pairs).unwrap()
            );
        }
        assert!(
            network
                .state(viewer)
                .pairs
                .iter()
                .any(|p| p.id == incumbent.id
                    && p.incoming.iter().any(|f| f.id == flow && f.selected))
        );
        if outcome == "confirmed" {
            let disconnect = network.authority.disconnect(relay, 103);
            for (_, event) in &disconnect.events {
                if let Event::State { state } = event {
                    if state
                        .sessions
                        .iter()
                        .any(|session| session.id == b && !session.online)
                    {
                        assert!(state.pairs.iter().any(|p| p.id == trial.id),
                            "channel discarded the confirmed pair before the room repaired delivery");
                    }
                }
            }
            network.deliver(disconnect);
            assert!(
                network.state(viewer).pairs.iter().any(|p| p.id == trial.id),
                "after host disconnect projection"
            );
            command(
                &mut network,
                source,
                json!({"type":"link_state","pairId":upstream.id,"state":"failed"}),
            );
            command(
                &mut network,
                viewer,
                json!({"type":"link_state","pairId":incumbent.id,"state":"failed"}),
            );
            assert!(
                network.state(viewer).pairs.iter().any(|p| p.id == trial.id),
                "after incumbent failure"
            );
            let repair = network.authority.expire(5_104);
            network.deliver(repair);
            assert!(network.state(viewer).pairs.iter().any(|p| p.id == trial.id
                && p.incoming
                    .iter()
                    .any(|f| f.publication_id == screen && f.selected)));
            command(&mut network, viewer, json!({"type":"leave"}));
            assert!(network.state(source).pairs.iter().all(|p| p.id != trial.id));
        }
    }
}

#[test]
fn standby_carries_no_business_and_retires_on_leave_or_recovery_expiry() {
    for withdrawal in ["other demand", "disconnect", "leave"] {
        let mut network = RoomNetwork::new();
        let source = Uuid::new_v4();
        let viewer = Uuid::new_v4();
        let other = Uuid::new_v4();
        let (a, _) = join(&mut network, source, None);
        join(&mut network, viewer, None);
        let (c, _) = join(&mut network, other, None);
        let room = network.create(source, RoomAccess::Public, false);
        browse(&mut network, viewer, &room, true);
        let screen = publish(&mut network, source, &room, "screen");
        command(
            &mut network,
            viewer,
            json!({"type":"subscribe","publicationId":screen,"enabled":true}),
        );
        let pair = network
            .state(viewer)
            .pairs
            .iter()
            .find(|p| p.peer_id == a)
            .unwrap()
            .id;
        for endpoint in [source, viewer] {
            command(
                &mut network,
                endpoint,
                json!({"type":"link_state","pairId":pair,"state":"connected"}),
            );
        }
        command(
            &mut network,
            source,
            json!({"type":"unpublish","publicationId":screen}),
        );
        let idle =
            |p: &PairInfo| p.incoming.is_empty() && p.outgoing.is_empty() && p.rooms.is_empty();
        let standby = |network: &RoomNetwork| {
            network
                .state(source)
                .pairs
                .iter()
                .any(|p| p.id == pair && idle(p))
        };
        assert!(standby(&network));
        match withdrawal {
            "other demand" => {
                let next = publish(&mut network, source, &room, "screen");
                command(
                    &mut network,
                    other,
                    json!({"type":"subscribe","publicationId":next,"enabled":true}),
                );
                let edge = network
                    .state(other)
                    .pairs
                    .iter()
                    .find(|edge| edge.peer_id == a)
                    .unwrap()
                    .id;
                connect(&mut network, [source, other], edge);
                assert!(network
                    .state(source)
                    .pairs
                    .iter()
                    .any(|p| p.peer_id == c && !p.outgoing.is_empty()));
                assert!(network
                    .state(source)
                    .pairs
                    .iter()
                    .filter(|p| p.id == pair)
                    .all(idle));
            }
            "disconnect" => {
                voice(&mut network, viewer, &room, true);
                let disconnected_at = 100;
                let effects = network.authority.disconnect(viewer, disconnected_at);
                network.deliver(effects);
                assert!(standby(&network));

                voice(&mut network, source, &room, true);
                publish(&mut network, source, &room, "voice");
                assert!(standby(&network));

                let expires_at = disconnected_at + piik_core::RECOVERY_MS;
                let before_expiry = network.authority.expire(expires_at - 1);
                network.deliver(before_expiry);
                assert!(standby(&network));
                network.command_at(source, json!({"type":"link_state","pairId":pair,"state":"disconnected"}), expires_at);
                let expired = network.authority.expire(expires_at);
                network.deliver(expired);
                assert!(network.state(source).pairs.iter().all(|p| p.id != pair));
            }
            _ => {
                command(&mut network, viewer, json!({"type":"leave"}));
                assert!(network.state(source).pairs.iter().all(|p| p.id != pair));
            }
        }
    }
}

#[test]
fn coordinated_udp_preparation_uses_current_capability_and_never_restarts_a_connected_pair() {
    use piik_core::wire::Request;
    for connected in [false, true] {
        let mut network = preparation_network(preparation_ice());
        let host = Uuid::new_v4();
        let viewer = Uuid::new_v4();
        let (host_session, _) = prepare_capable_join(&mut network, host);
        let (viewer_session, credential) = prepare_capable_join(&mut network, viewer);
        let room = network.create(host, RoomAccess::Public, false);
        join_room_interests(&mut network, viewer, &room);
        let screen = publish(&mut network, host, &room, "screen");
        subscribe_screen(&mut network, viewer, screen);
        let original = pair(&network, viewer, host_session);
        if connected {
            command(
                &mut network,
                host,
                json!({"type":"link_state","pairId":original.id,"state":"connected"}),
            );
            // Grant follows capability even when a TURN connection is established.
            command(
                &mut network,
                host,
                json!({"type":"set_profile","avatar":null,"name":"Connected Native"}),
            );
            assert_eq!(pair(&network, host, viewer_session).udp_preparation, original.udp_preparation);
        } else {
            let mut previous = viewer;
            for (offered, udp, layers, large_h264) in [
                ("canReceiveVideoLayers", false, true, false),
                ("canReceiveLargeH264", false, false, true),
                ("canPrepareUdp", true, false, false),
            ] {
                let resumed = Uuid::new_v4();
                let mut offer = json!({
                    "type":"join", "name":"Participant",
                    "credential":credential, "sessionId":viewer_session
                });
                offer[offered] = json!(true);
                let effects = network.command(resumed, offer);
                assert_eq!(effects.close, vec![previous]);
                assert!(effects.events.iter().any(|(_, event)| matches!(
                    event, Event::Welcome { session_id, .. } if *session_id == viewer_session
                )));
                let current = pair(&network, host, viewer_session);
                assert_eq!(current.udp_preparation.is_some(), udp);
                assert_eq!(current.can_receive_video_layers, layers);
                assert_eq!(current.can_receive_large_h264, large_h264);
                if !udp {
                    let responder = if host_session > viewer_session { host } else { resumed };
                    let effects = network.command(responder, json!({"type":"signal","pairId":current.id,
                        "payload":{"udp":{"type":"answer","observation":{"kind":"observed","address":"203.0.113.5","port":1024}}}}));
                    assert!(!effects.events.iter().any(|(_, event)| matches!(event, Event::Signal { .. })));
                    assert!(effects.events.iter().any(|(_, event)| matches!(event,
                        Event::Error { code, .. } | Event::Reply { result: ReplyResult::Error { code }, .. } if code == "invalid_signal")));
                }
                previous = resumed;
            }
        }
        let failed_id = pair(&network, host, viewer_session).id;
        let effects = network.authority.handle(
            host,
            Request::parse(
                &json!({"type":"link_state","pairId":failed_id,"state":"failed"}).to_string(),
            )
            .unwrap(),
            101,
        );
        network.deliver(effects);
        assert!(!network.state(host).pairs.iter().any(|p| p.id == failed_id));
    }
}

#[test]
fn coordinated_udp_preparation_regrants_the_same_pair_for_either_returning_endpoint() {
    for host_returns in [false, true] {
        let mut network = preparation_network(preparation_ice());
        let host = Uuid::new_v4();
        let viewer = Uuid::new_v4();
        let (host_session, host_token) = prepare_capable_join(&mut network, host);
        let (viewer_session, viewer_token) = prepare_capable_join(&mut network, viewer);
        let room = network.create(host, RoomAccess::Public, false);
        join_room_interests(&mut network, viewer, &room);
        let screen = publish(&mut network, host, &room, "screen");
        subscribe_screen(&mut network, viewer, screen);
        let original = pair(&network, viewer, host_session);
        let old_grant = original.udp_preparation.unwrap().0;
        connect(&mut network, [host, viewer], original.id);
        assert_eq!(pair(&network, host, viewer_session).udp_preparation, original.udp_preparation);
        let (pair_id, delivered) = screen_input(&network, viewer, host_session, screen).unwrap();
        assert_eq!(pair_id, original.id);
        assert!(delivered.selected);
        command(&mut network, viewer, json!({
            "type":"flow_state","pairId":pair_id,"flowId":delivered.id,"state":"decoded"
        }));
        let (previous, session, token, counterpart, counterpart_session) = if host_returns {
            (host, host_session, host_token, viewer, viewer_session)
        } else {
            (viewer, viewer_session, viewer_token, host, host_session)
        };
        let offline = network.authority.disconnect(previous, 101);
        network.deliver(offline);
        let withdrawn = pair(&network, counterpart, session);
        assert_eq!(withdrawn.id, original.id);
        assert!(withdrawn.udp_preparation.is_none());

        let resumed = Uuid::new_v4();
        network.command_at(resumed, json!({
            "type":"join","name":"Returning native","credential":token,"sessionId":session,"canPrepareUdp":true
        }), 102);
        let current = pair(&network, counterpart, session);
        assert_eq!(current.id, original.id);
        assert_eq!(pair(&network, resumed, counterpart_session).udp_preparation, current.udp_preparation);
        let grant = current.udp_preparation.unwrap().0;
        assert_eq!(grant.get_version_num(), 8);
        assert_eq!(grant.get_variant(), uuid::Variant::RFC4122);
        assert_ne!(grant, old_grant);

        for (from, to) in [(resumed, counterpart), (counterpart, resumed)] {
            let begin = network.command_at(from, json!({
                "type":"signal","pairId":current.id,"payload":{"udp":{"type":"begin"},"exchangeId":grant}
            }), 103);
            assert!(begin.events.iter().any(|(target, event)| *target == to && matches!(event,
                Event::Signal { pair_id, payload } if *pair_id == current.id && payload.exchange_id == Some(grant))));
            let stale = network.command_at(from, json!({
                "type":"signal","pairId":current.id,"payload":{"udp":{"type":"unavailable"},"exchangeId":old_grant}
            }), 104);
            assert!(!stale.events.iter().any(|(_, event)| matches!(event, Event::Signal { .. })));
        }

        // The same viewer or publisher returns through a client without UDP preparation.
        // The previous grant is now invalid even though media and ordinary signaling survive.
        let mut previous = resumed;
        for (now, capable) in [(105, false), (110, true)] {
            let next = Uuid::new_v4();
            let joined = network.command_at(next, json!({
                "type":"join","name":"Returning client","credential":token,"sessionId":session,"canPrepareUdp":capable,
            }), now);
            assert!(joined.events.iter().any(|(to, event)| *to == next && matches!(event,
                Event::Welcome { session_id, .. } if *session_id == session)));
            assert_eq!(joined.close, vec![previous]);
            previous = next;
            let plan = pair(&network, next, counterpart_session);
            assert_eq!(plan.id, original.id);
            assert_eq!(plan.udp_preparation, pair(&network, counterpart, session).udp_preparation);
            assert_eq!(plan.udp_preparation.is_some(), capable);
            let rejected = network.command_at(counterpart, json!({
                "type":"signal","pairId":plan.id,"payload":{"udp":{"type":"begin"},"exchangeId":grant}
            }), now + 1);
            assert!(rejected.events.iter().any(|(to, event)| *to == counterpart && matches!(event,
                Event::Error { code, .. } | Event::Reply { result: ReplyResult::Error { code }, .. }
                    if code == "invalid_signal")));
            assert!(!rejected.events.iter().any(|(_, event)| matches!(event, Event::Signal { .. })));
            let ordinary = network.command_at(counterpart, json!({
                "type":"signal","pairId":plan.id,"payload":{"resync":true}
            }), now + 2);
            assert!(ordinary.events.iter().any(|(to, event)| *to == next && matches!(event,
                Event::Signal { pair_id, payload } if *pair_id == plan.id && payload.resync == Some(true))));
            let watching = if host_returns { counterpart } else { next };
            let (current_pair, current) = screen_input(&network, watching, host_session, screen).unwrap();
            assert_eq!((current_pair, current.id, current.selected), (pair_id, delivered.id, true));
            if let Some(fresh) = plan.udp_preparation {
                assert!(fresh.0 != grant && fresh.0 != old_grant);
                let accepted = network.command_at(counterpart, json!({
                    "type":"signal","pairId":plan.id,"payload":{"udp":{"type":"begin"},"exchangeId":fresh.0}
                }), now + 3);
                assert!(accepted.events.iter().any(|(to, event)| *to == next && matches!(event,
                    Event::Signal { pair_id, payload } if *pair_id == plan.id && payload.exchange_id == Some(fresh.0))));
            }
        }
    }
}

#[test]
fn retained_shared_pair_regrants_twice_while_one_room_stops() {
    let mut network = preparation_network(preparation_ice());
    let (source, viewer) = (Uuid::new_v4(), Uuid::new_v4());
    let (a, _) = prepare_capable_join(&mut network, source);
    let (b, credential) = prepare_capable_join(&mut network, viewer);
    let first = network.create(source, RoomAccess::Public, false);
    let second = network.create(source, RoomAccess::Public, false);
    let leaving = publish(&mut network, source, &first, "screen");
    let staying = publish(&mut network, source, &second, "screen");
    for screen in [leaving, staying] {
        subscribe_screen(&mut network, viewer, screen);
    }
    let original = pair(&network, viewer, a);
    connect(&mut network, [source, viewer], original.id);
    let (shared, delivered) = screen_input(&network, viewer, a, staying).unwrap();
    assert_eq!(shared, original.id);
    assert_eq!(screen_input(&network, viewer, a, leaving).unwrap().0, shared);
    command(&mut network, viewer, json!({
        "type":"flow_state","pairId":shared,"flowId":delivered.id,"state":"decoded"
    }));

    // Two signaling sockets succeed each other before either reports a new RTC link.
    let mut socket = viewer;
    let mut grant = original.udp_preparation.unwrap().0;
    let mut retired = Vec::new();
    for now in [101, 110] {
        let next = Uuid::new_v4();
        let joined = network.command_at(next, json!({
            "type":"join","name":"Returning Native","sessionId":b,"credential":credential,
            "canPrepareUdp":true,"canReceiveVideoLayers":true
        }), now);
        assert_eq!(joined.close, vec![socket]);
        let late = network.authority.disconnect(socket, now + 1);
        network.deliver(late);
        socket = next;
        retired.push(grant);
        let current = pair(&network, socket, a);
        assert_eq!(current.id, shared);
        assert_eq!(current.udp_preparation, pair(&network, source, b).udp_preparation);
        grant = current.udp_preparation.unwrap().0;
        assert!(!retired.contains(&grant));
        if retired.len() == 1 {
            network.command_at(source, json!({"type":"unpublish","publicationId":leaving}), now + 2);
        }
        assert!(screen_input(&network, socket, a, leaving).is_none());
        let (id, live) = screen_input(&network, socket, a, staying).unwrap();
        assert_eq!((id, live.id, live.selected), (shared, delivered.id, true));
        assert_eq!(pair(&network, source, b).udp_preparation, current.udp_preparation);

        for &old in &retired {
            let stale = network.command_at(source, json!({
                "type":"signal","pairId":shared,"payload":{"udp":{"type":"unavailable"},"exchangeId":old}
            }), now + 3);
            assert!(!stale.events.iter().any(|(_, e)| matches!(e, Event::Signal { .. })));
        }
        let fresh = network.command_at(source, json!({
            "type":"signal","pairId":shared,"payload":{"udp":{"type":"begin"},"exchangeId":grant}
        }), now + 4);
        assert!(fresh.events.iter().any(|(to, e)| *to == socket && matches!(e,
            Event::Signal { pair_id, payload } if *pair_id == shared && payload.exchange_id == Some(grant))));
    }
}

#[test]
fn coordinated_udp_preparation_requires_distinct_configured_stun_authorities() {
    use piik_core::udp::stun_servers;
    for (ice, expected_count) in [
        vec![],
        vec![json!({"urls":"stun:192.168.1.2:3478"})],
        vec![
            json!({"urls":["stun:ONE.example", "stun:one.example.:3478", "turn:three.example", "stuns:four.example", "stun:five.example?transport=tcp", "stun:[::1]"]}),
        ],
        vec![
            json!({"urls":"STUN:ONE.example."}),
            json!({"urls":"stun:two.example:3479"}),
        ],
        vec![
            json!({"urls":["STUN:ONE.example.", "stun:two.example:3479", "stun:203.0.113.5:3480"]}),
        ],
        vec![
            json!({"urls":["STUN:ONE.example.", "stun:two.example:3479", "stun:203.0.113.5:3480", "stun:four.example", "stun:FOUR.example.:3478"]}),
        ],
    ]
    .into_iter()
    .zip([0, 0, 0, 2, 3, 4])
    {
        let urls = ice.iter().flat_map(|server| match &server["urls"] {
            Value::Array(urls) => urls.as_slice(),
            url => std::slice::from_ref(url),
        });
        let servers = stun_servers(urls.filter_map(Value::as_str));
        assert_eq!(servers.as_ref().map_or(0, Vec::len), expected_count);
        let configured = servers.is_some();
        if let Some(servers) = servers {
            assert_eq!(servers[0].host, "one.example");
            assert_eq!(servers[0].port, 3478);
            assert_eq!(servers[1].port, 3479);
            if let Some(third) = servers.get(2) {
                assert_eq!(third.host, "203.0.113.5");
            }
        }
        let mut network = preparation_network(ice);
        let host = Uuid::new_v4();
        let viewer = Uuid::new_v4();
        let (host_session, _) = prepare_capable_join(&mut network, host);
        prepare_capable_join(&mut network, viewer);
        let room = network.create(host, RoomAccess::Public, false);
        join_room_interests(&mut network, viewer, &room);
        let original = pair(&network, viewer, host_session);
        assert_eq!(original.udp_preparation.is_some(), configured);
        command(
            &mut network,
            viewer,
            json!({"type":"link_state","pairId":original.id,"state":"failed"}),
        );
        assert!(!network.state(viewer).pairs.iter().any(|pair| pair.id == original.id));
    }
}

#[test]
fn admitted_pair_carries_rtc_description_and_candidate_strings() {
    let mut network = preparation_network(preparation_ice());
    let host = Uuid::new_v4();
    let viewer = Uuid::new_v4();
    let (host_session, _) = prepare_capable_join(&mut network, host);
    prepare_capable_join(&mut network, viewer);
    let room = network.create(host, RoomAccess::Public, false);
    join_room_interests(&mut network, viewer, &room);
    let pair_id = pair(&network, viewer, host_session).id;
    for payload in [
        json!({"exchangeId":Uuid::new_v4(),"description":{"type":"offer","sdp":"a".repeat(150_001)}}),
        json!({"candidate":{"candidate":"b".repeat(4097),"sdpMid":"m".repeat(129),"usernameFragment":"u".repeat(257)}}),
    ] {
        let effects = network.command(host, json!({"type":"signal","pairId":pair_id,"payload":payload}));
        assert!(effects.events.iter().any(|(to, event)| *to == viewer && matches!(event,
            Event::Signal { pair_id: id, payload: delivered, .. } if *id == pair_id
                && serde_json::to_value(delivered).unwrap() == payload)));
    }
}


#[test]
fn av1_picture_signals_require_matching_exchange_and_selected_flow_direction() {
    use piik_core::wire::Signal;

    let mut network = preparation_network(preparation_ice());
    let host = Uuid::new_v4();
    let viewer = Uuid::new_v4();
    let (host_session, _) = prepare_capable_join(&mut network, host);
    prepare_capable_join(&mut network, viewer);
    let room = network.create(host, RoomAccess::Public, false);
    join_room_interests(&mut network, viewer, &room);
    let lease = pair(&network, viewer, host_session);
    for endpoint in [host, viewer] {
        command(&mut network, endpoint, json!({"type":"link_state","pairId":lease.id,"state":"connected"}));
    }
    let publication = publish(&mut network, host, &room, "screen");
    command(&mut network, viewer, json!({"type":"subscribe","publicationId":publication,"enabled":true}));
    let pair = pair(&network, viewer, host_session);
    let flow = pair.incoming.iter().find(|flow| flow.publication_id == publication && flow.selected).unwrap();
    let picture = |state| json!({"flowId":flow.id,"streamId":"picture","exchangeId":Uuid::nil(),"state":state});
    let offer = json!({"exchangeId":Uuid::nil(),"description":{"type":"offer","sdp":"fixture"}});
    let answer = json!({"exchangeId":Uuid::nil(),"description":{"type":"answer","sdp":"fixture"}});
    let with_picture = |mut payload: Value, state| { payload["picture"] = picture(state); payload };

    for (payload, valid) in [
        (with_picture(offer.clone(), "offered"), true),
        (with_picture(answer.clone(), "accepted"), true),
        (json!({"picture":picture("presented")}), true),
        (json!({"picture":picture("failed")}), true),
        (with_picture(offer.clone(), "accepted"), false),
        (with_picture(answer.clone(), "presented"), false),
        (json!({"picture":picture("offered"),"exchangeId":Uuid::new_v4(),"description":offer["description"]}), false),
        (json!({"picture":picture("failed"),"candidate":{"candidate":"fixture"}}), false),
    ] {
        assert_eq!(serde_json::from_value::<Signal>(payload.clone()).unwrap().valid(), valid, "{payload}");
    }

    let relay = |network: &mut RoomNetwork, from, to, payload: Value, expected: Option<Value>| {
        let effects = network.command(from, json!({"type":"signal","pairId":pair.id,"payload":payload}));
        let delivered: Vec<_> = effects.events.iter().filter_map(|(target, event)| match event {
            Event::Signal { pair_id, payload } if *target == to && *pair_id == pair.id =>
                Some(serde_json::to_value(payload).unwrap()),
            _ => None,
        }).collect();
        assert_eq!(delivered, expected.into_iter().collect::<Vec<_>>());
    };
    for (from, to, payload, expected) in [
        (host, viewer, with_picture(offer.clone(), "offered"), Some(with_picture(offer.clone(), "offered"))),
        (viewer, host, with_picture(answer.clone(), "accepted"), Some(with_picture(answer.clone(), "accepted"))),
        (viewer, host, with_picture(offer.clone(), "offered"), Some(offer.clone())),
        (host, viewer, with_picture(answer.clone(), "accepted"), Some(answer)),
        (viewer, host, json!({"picture":picture("presented")}), Some(json!({"picture":picture("presented")}))),
        (host, viewer, json!({"picture":picture("failed")}), None),
        (
            host,
            viewer,
            json!({"tracks":[
                {"flowId":flow.id,"streamId":"floor"},
                {"flowId":flow.id,"streamId":"supply-vp9","family":"vp9"}
            ]}),
            Some(json!({"tracks":[
                {"flowId":flow.id,"streamId":"floor"},
                {"flowId":flow.id,"streamId":"supply-vp9","family":"vp9"}
            ]})),
        ),
    ] {
        relay(&mut network, from, to, payload, expected);
    }
    command(&mut network, viewer, json!({"type":"subscribe","publicationId":publication,"enabled":false}));
    relay(&mut network, host, viewer, with_picture(offer.clone(), "offered"), Some(offer));
    relay(&mut network, viewer, host, json!({"picture":picture("presented")}), None);
}

#[test]
fn coordinated_udp_signals_use_the_current_pair_and_fixed_endpoint_roles() {
    let mut network = preparation_network(preparation_ice());
    let host = Uuid::new_v4();
    let viewer = Uuid::new_v4();
    let (host_session, _) = prepare_capable_join(&mut network, host);
    let (viewer_session, _) = prepare_capable_join(&mut network, viewer);
    let (initiator, responder) = if host_session < viewer_session {
        (host, viewer)
    } else {
        (viewer, host)
    };
    let room = network.create(host, RoomAccess::Public, false);
    join_room_interests(&mut network, viewer, &room);
    let original = pair(&network, viewer, host_session);
    let grant = original.udp_preparation.unwrap().0;
    let observation = json!({"kind":"named","observed_ports":[41000],"address":"203.0.113.5","windows":[{"first":42000,"step":2,"count":8}],"meet":42004});
    for udp in [
        json!({"type":"future_step","detail":42}),
        json!({"type":"offer","secret":vec![7u8;32],"observation":{"kind":"future_mapping","detail":42}}),
    ] {
        let effects = network.command(initiator, json!({"type":"signal","pairId":original.id,"payload":{"udp":udp,"exchangeId":grant}}));
        assert!(effects.events.iter().any(|(to, event)| *to == responder && matches!(event,
            Event::Signal { pair_id, payload } if *pair_id == original.id
                && matches!(payload.udp, Some(piik_core::wire::UdpSignal::Unavailable {})))));
    }
    assert!(piik_core::wire::Request::parse(&json!({"type":"signal","pairId":original.id,
        "payload":{"udp":{"type":"answer","observation":{"kind":"stable","port":42000}}}}).to_string()).is_err());
    let offer = json!({"udp":{"type":"offer","secret":vec![7u8;32],"observation":observation}});
    let answer = json!({"udp":{"type":"answer","observation":observation}});
    for (from, mut payload, accepted) in [
        (initiator, json!({"udp":{"type":"begin"}}), true),
        (responder, json!({"udp":{"type":"begin"}}), true),
        (initiator, json!({"udp":{"type":"begin"},"resync":true}), false),
        (initiator, json!({"udp":{"type":"offer","secret":vec![7u8;32],"observation":{"kind":"observed","address":"203.0.113.5","port":1024}}}), true),
        (responder, json!({"udp":{"type":"answer","observation":{"kind":"observed","address":"203.0.113.5","port":65535}}}), true),
        (responder, json!({"udp":{"type":"answer","observation":{"kind":"observed","address":"203.0.113.5","port":1023}}}), false),
        (responder, json!({"udp":{"type":"offer","secret":vec![7u8;32],"observation":{"kind":"future_mapping"}}}), false),
        (initiator, json!({"udp":{"type":"future_step"},"exchangeId":Uuid::new_v4(),"description":{"type":"offer","sdp":"ordinary"}}), false),
        (initiator, offer.clone(), true),
        (responder, offer, false),
        (responder, answer.clone(), true),
        (initiator, answer, false),
        (
            responder,
            json!({"udp":{"type":"answer","observation":{"kind":"named","observed_ports":[41000],"address":"203.0.113.5","windows":[{"first":42000,"step":-2,"count":8}],"meet":41990}}}),
            true,
        ),
        (
            responder,
            json!({"udp":{"type":"answer","observation":{"kind":"named","observed_ports":[41000],"address":"203.0.113.5","windows":[{"first":1024,"step":-1,"count":2}],"meet":42004}}}),
            false,
        ),
        (
            responder,
            json!({"udp":{"type":"answer","observation":{"kind":"named","observed_ports":[41000],"address":"203.0.113.5","windows":[{"first":42000,"step":-17,"count":8}],"meet":42004}}}),
            false,
        ),
        (
            responder,
            json!({"udp":{"type":"answer","observation":{"kind":"stable","address":"203.0.113.5","port":42000}}}),
            true,
        ),
        (
            responder,
            json!({"udp":{"type":"answer","observation":{"kind":"irregular","observed_ports":[41000],"address":"203.0.113.5"}}}),
            true,
        ),
        (
            responder,
            json!({"udp":{"type":"answer","observation":{"kind":"named","observed_ports":[41000],"address":"203.0.113.5","windows":[{"first":42000,"step":0,"count":8}],"meet":42004}}}),
            false,
        ),
        (initiator, json!({"udp":{"type":"ready"}}), true),
        (responder, json!({"udp":{"type":"ready"}}), true),
        (initiator, json!({"udp":{"type":"unavailable"}}), true),
        (responder, json!({"udp":{"type":"unavailable"}}), true),
        (initiator, json!({"udp":{"type":"complete"}}), true),
        (responder, json!({"udp":{"type":"complete"}}), true),
        (
            initiator,
            json!({"udp":{"type":"complete"},"resync":true}),
            false,
        ),
        (
            responder,
            json!({"udp":{"type":"answer","observation":{"kind":"named","observed_ports":[41000],"address":"127.0.0.1","windows":[{"first":42000,"step":2,"count":8}],"meet":42004}}}),
            false,
        ),
        (
            responder,
            json!({"udp":{"type":"answer","observation":{"kind":"named","observed_ports":[41000],"address":"203.0.113.5","windows":[{"first":65530,"step":2,"count":4}],"meet":42004}}}),
            false,
        ),
    ] {
        if payload.get("exchangeId").is_none() {
            payload["exchangeId"] = json!(grant);
        }
        let result = network.command(
            from,
            json!({"type":"signal","pairId":original.id,"payload":payload}),
        );
        assert_eq!(
            result.events.iter().any(|(to, event)| *to != from
                && matches!(event, Event::Signal { pair_id, payload: delivered, .. }
                    if *pair_id == original.id && serde_json::to_value(delivered).unwrap() == payload)),
            accepted
        );
        assert_eq!(
            result
                .events
                .iter()
                .any(|(_, event)| matches!(event,Event::Error { code, .. } | Event::Reply { result: ReplyResult::Error { code }, .. } if code=="invalid_signal")),
            !accepted
        );
    }
}

#[test]
fn linear_ice_candidate_provenance_requires_its_generation() {
    use piik_core::wire::Signal;
    let candidate = "candidate:real 1 udp 123 203.0.113.1 41000 typ srflx";
    for (value, valid) in [
        (json!({"candidate":{"candidate":candidate}}), true),
        (
            json!({"candidate":{"candidate":candidate,"origin":"linear","usernameFragment":"current"}}),
            true,
        ),
        (
            json!({"candidate":{"candidate":candidate,"origin":"linear"}}),
            false,
        ),
        (
            json!({"candidate":{"candidate":candidate,"origin":"linear","usernameFragment":" "}}),
            false,
        ),
        (
            json!({"candidate":{"candidate":"","origin":"linear","usernameFragment":"current"}}),
            false,
        ),
    ] {
        assert_eq!(
            serde_json::from_value::<Signal>(value).unwrap().valid(),
            valid
        );
    }
    for origin in [json!(""), json!("future hint"), json!("x".repeat(65)), json!(3)] {
        assert!(serde_json::from_value::<Signal>(json!({"candidate":{
            "candidate":candidate,"origin":origin,"usernameFragment":"current"
        }})).is_err());
    }

    let mut network = preparation_network(preparation_ice());
    let host = Uuid::new_v4();
    let viewer = Uuid::new_v4();
    let (host_session, _) = prepare_capable_join(&mut network, host);
    prepare_capable_join(&mut network, viewer);
    let room = network.create(host, RoomAccess::Public, false);
    join_room_interests(&mut network, viewer, &room);
    let original = pair(&network, viewer, host_session);
    let payload = json!({"candidate":{"candidate":candidate,"origin":"future-Hint","usernameFragment":"current"}});
    let send = |id| json!({"type":"signal","pairId":id,"payload":payload});
    let effects = network.command(viewer, send(original.id));
    assert!(effects.events.iter().any(|(to, event)| *to == host && matches!(event,
        Event::Signal { pair_id, payload: delivered } if *pair_id == original.id
            && serde_json::to_value(delivered).unwrap() == payload)));
    let rejected = network.command(viewer, send(Uuid::new_v4()));
    assert!(rejected.events.is_empty());
    assert!(rejected.close.is_empty());
}

#[test]
#[ignore = "capacity acceptance: run explicitly in release mode with 81 endpoints"]
fn two_twenty_person_rooms_share_site_capacity_with_browser_app_and_bounded_profiles() {
    use base64ct::{Base64, Encoding};
    use piik_core::wire::{CHANNEL_MESSAGE_BYTES, IDENTITY_IMAGE_URL_BYTES};
    let mut network = RoomNetwork::new();
    let operator = Uuid::new_v4();
    command(
        &mut network,
        operator,
        json!({"type":"join","ownerKey":"owner","name":"Server"}),
    );
    let mut bytes = Base64::decode_vec("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==").unwrap();
    bytes.resize(
        (IDENTITY_IMAGE_URL_BYTES - "data:image/png;base64,".len()) / 4 * 3,
        0,
    );
    let image = format!("data:image/png;base64,{}", Base64::encode_string(&bytes));
    let mut people = Vec::new();
    for _ in 0..40 {
        let browser = Uuid::new_v4();
        let app = Uuid::new_v4();
        let (browser_session, credential) = join(&mut network, browser, None);
        let (app_session, _) = join(&mut network, app, Some(&credential));
        command(
            &mut network,
            browser,
            json!({"type":"set_profile","name":"Participant","avatar":image}),
        );
        people.push((browser, app, browser_session, app_session));
    }
    assert_eq!(network.state(operator).sessions.len(), 81);
    assert_eq!(network.state(operator).channel.user_count, 41);
    let mut rooms = Vec::new();
    for group in people.chunks(20) {
        let room = network.create(group[0].1, RoomAccess::Public, false);
        let mut screens = Vec::new();
        for &(browser, app, _, _) in group {
            browse(&mut network, browser, &room, true);
            voice(&mut network, browser, &room, true);
            publish(&mut network, browser, &room, "voice");
            screens.push(publish(&mut network, app, &room, "screen"));
        }
        for &(browser, _, _, helper) in group {
            for screen in &screens {
                command(&mut network, browser, json!({"type":"set_helper","helperSessionId":helper}));
    command(&mut network, browser, json!({"type":"subscribe","publicationId":screen,"enabled":true}));
            }
        }
        let attachment = json!({"id":Uuid::new_v4(),"name":"file.bin","mediaType":"application/octet-stream","size":3,"sha256":piik_core::attachment::sha256_hex(b"abc")});
        assert!(network
            .peer_request(
                group[1].1,
                &room,
                ConversationCommand::Chat {
                    mentions: vec![],
                    reply: None,
                    inline_images: Default::default(),
                    text: String::new(),
                    nonce: "capacity-file".into(),
                    attachments: vec![serde_json::from_value(attachment.clone()).unwrap()]
                }
            )
            .result
            .is_ok());
        command(
            &mut network,
            group[1].1,
            json!({"type":"file_offer","roomId":room,"messageSeq":1,"attachmentId":attachment["id"],"sha256":attachment["sha256"],"available":true}),
        );
        command(
            &mut network,
            group[19].0,
            json!({"type":"file_receive","roomId":room,"messageSeq":1,"attachmentId":attachment["id"],"enabled":true}),
        );
        rooms.push(room);
    }
    // Report assigned transport/flow facts through the same public authority path.
    // These are deterministic Core proofs, not a claim about real media bandwidth.
    for _ in 0..2 {
        for &(browser, app, _, _) in &people {
            for connection in [browser, app] {
                let pairs = network.state(connection).pairs.clone();
                for pair in pairs {
                    command(
                        &mut network,
                        connection,
                        json!({"type":"link_state","pairId":pair.id,"state":"connected"}),
                    );
                    for flow in pair.incoming {
                        command(
                            &mut network,
                            connection,
                            json!({"type":"flow_state","pairId":pair.id,"flowId":flow.id,"state":"decoded"}),
                        );
                    }
                }
            }
        }
    }
    for (index, room) in rooms.iter().enumerate() {
        let group = &people[index * 20..index * 20 + 20];
        let state = network.state(group[0].0);
        let visible = state
            .channel
            .rooms
            .iter()
            .find(|value| &value.id == room)
            .unwrap();
        let users: std::collections::BTreeSet<_> = visible
            .participant_session_ids
            .iter()
            .map(|id| {
                state
                    .sessions
                    .iter()
                    .find(|session| session.id == *id)
                    .unwrap()
                    .user_id
            })
            .collect();
        assert_eq!(users.len(), 20);
        assert_eq!(
            state
                .publications
                .iter()
                .filter(|source| &source.room_id == room)
                .count(),
            40
        );
        assert_eq!(
            state
                .voice
                .iter()
                .filter(|voice| &voice.room_id == room)
                .count(),
            20
        );
        assert!(network
            .state(group[19].0)
            .files
            .iter()
            .any(|plan| &plan.room_id == room && plan.receiving));
        command(
            &mut network,
            group[0].1,
            json!({"type":"update_room","roomId":room,"name":"Full room","icon":"couch","picture":image,"access":"public","hidden":false}),
        );
    }
    // Every room hosts a maximum-size picture. Only its active readers receive it.
    for _ in 2..32 {
        let room = network.create(people[0].1, RoomAccess::Public, false);
        command(
            &mut network,
            people[0].1,
            json!({"type":"update_room","roomId":room,"name":"Idle room","icon":"couch","picture":image,"access":"public","hidden":false}),
        );
    }
    command(
        &mut network,
        operator,
        json!({"type":"update_domain","name":"Large friends site","icon":image}),
    );
    let directory = &network.state(operator).channel.rooms;
    assert_eq!(directory.len(), 32);
    assert!(directory.iter().all(|room| room.picture.is_none()));
    for (group, id) in people.chunks(20).zip(&rooms) {
        let reading = network
            .state(group[0].0)
            .channel
            .rooms
            .iter()
            .find(|room| &room.id == id)
            .unwrap();
        assert_eq!(reading.picture.as_deref(), Some(image.as_str()));
    }
    let mut max_state_bytes = 0;
    for &(browser, app, _, _) in &people {
        for connection in [browser, app] {
            let event = Event::State {
                state: network.state(connection).clone(),
            };
            let bytes = serde_json::to_vec(&event).unwrap().len();
            max_state_bytes = max_state_bytes.max(bytes);
            assert!(bytes < CHANNEL_MESSAGE_BYTES);
            let mut encoder = piik_core::wire_images::StateImageEncoder::default();
            let mut decoder = piik_core::wire_images::StateImageDecoder::default();
            decoder.decode(&encoder.encode(&event).unwrap()).unwrap();
            decoder.decode(&encoder.encode(&event).unwrap()).unwrap();
        }
    }
    let profile_reply = network.command(
        operator,
        json!({"type":"profiles","requestId":"page","query":"Participant"}),
    );
    let profile_event = profile_reply
        .events
        .iter()
        .find(|(_, event)| matches!(event, Event::Reply { result: ReplyResult::Profiles { .. }, .. }))
        .unwrap();
    let profile_bytes = serde_json::to_vec(&profile_event.1).unwrap().len();
    assert!(profile_bytes < 1024 * 1024);
    assert!(network.max_host_output_bytes < CHANNEL_MESSAGE_BYTES);
    eprintln!("capacity target: endpoints=81 users=41 rooms=32 activeRooms=2 screens=40 voices=40 maxStateBytes={max_state_bytes} maxHostOutputBytes={} profilePageBytes={profile_bytes}",network.max_host_output_bytes);
    // Leaving retires this user's Browser activities without retiring the other room.
    compare_encodings(&mut network, operator, &rooms[0], &people);
    assert_eq!(
        network
            .state(people[20].0)
            .voice
            .iter()
            .filter(|voice| voice.room_id == rooms[1])
            .count(),
        20
    );
}

// Reuse this production-sized fixture to compare the two negotiated encodings on
// the exact same recipient snapshots. Time the encoder only, excluding event clones.
fn compare_encodings(network: &mut RoomNetwork, operator: Uuid, room: &str, people: &[(Uuid,Uuid,Uuid,Uuid)]) {
    use piik_core::{wire::Request, wire_images::SocketEncoder, PRODUCT_VERSION};
    use std::time::{Duration, Instant};

    let socket = |patch| {
        let join = json!({"type":"join", "major":PRODUCT_VERSION.major, "minor":PRODUCT_VERSION.minor,
            "name":"Reader", "canPatchState":patch});
        SocketEncoder::for_join(&Request::parse(&join.to_string()).unwrap().command)
    };
    let mut encoders = std::collections::BTreeMap::new();
    let (reader, sender, _, session) = people[19];
    let publication = network.state(sender).publications.iter()
        .find(|p| p.session_id == session && p.kind == piik_core::wire::Kind::Screen)
        .unwrap().id;
    for id in std::iter::once(operator).chain(people.iter().flat_map(|&(a,b,_,_)| [a,b])) {
        let mut pair = [socket(false), socket(true)];
        for encoder in &mut pair {
            encoder.encode(Event::State { state: network.state(id).clone() }).unwrap();
        }
        encoders.insert(id, pair);
    }
    for (action, connection, input) in [
        ("rename", operator, json!({"type":"update_domain","name":"Changed"})),
        ("mute", reader, json!({"type":"voice","roomId":room,"joined":true,"muted":true,"deafened":false})),
        ("pause", sender, json!({"type":"set_paused","publicationId":publication,"paused":true})),
        ("profile", reader, json!({"type":"set_profile","name":"Changed"})),
        ("leave", reader, json!({"type":"leave"})),
    ] {
        let mut bytes = [Vec::new(), Vec::new()];
        let mut elapsed = [Duration::ZERO; 2];
        let effects = network.command(connection, input);
        for (to, event) in effects.events {
            assert!(!matches!(event, Event::Error { .. } | Event::Reply { result: ReplyResult::Error { .. }, .. }));
            if !matches!(event, Event::State { .. }) { continue; }
            let pair = encoders.get_mut(&to).unwrap();
            for (i, encoder) in pair.iter_mut().enumerate() {
                let next = event.clone();
                let start = Instant::now();
                let frame = encoder.encode(next).unwrap();
                elapsed[i] += start.elapsed();
                let size = frame.as_ref().map_or(0, String::len);
                assert!(size <= piik_core::wire::CHANNEL_MESSAGE_BYTES);
                bytes[i].push(size);
            }
        }
        assert!(!bytes[0].is_empty());
        for (i, mut sizes) in bytes.into_iter().enumerate() {
            sizes.sort_unstable();
            eprintln!("state encoding {action} patch={} n={} min={} median={} max={} bytes={} us={}",
                i == 1, sizes.len(), sizes[0], sizes[sizes.len()/2], sizes.last().unwrap(),
                sizes.iter().sum::<usize>(), elapsed[i].as_micros());
        }
    }
}

#[test]
fn udp_observation_preserves_port_bounds_in_both_directions() {
    use piik_core::wire::{UdpObservation, UdpWindow};
    let address = "203.0.113.5".parse().unwrap();
    let named = |windows: &[(u16, i16, u16)], meet| UdpObservation::Named {
        observed_ports: vec![41000], address,
        windows: windows.iter().map(|&(first, step, count)| UdpWindow { first, step, count }).collect(),
        meet,
    };
    for (first, step, count, valid) in [
        (1088, -16, 5, true),
        (1087, -16, 5, false),
        (65471, 16, 5, true),
        (65472, 16, 5, false),
        (42000, 17, 2, false),
        (42000, -17, 2, false),
        (42000, 0, 2, false),
        (42000, 1, 0, false),
        (42000, 1, 256, true),
        (42000, 1, 257, false),
    ] {
        let observation = named(&[(first, step, count)], 42000);
        assert_eq!(observation.target().map(|address| address.port()), valid.then_some(42000), "{first} {step} {count}");
    }
    assert!(named(&[(42000, 1, 8); UdpObservation::NAMED_WINDOWS], 1024).valid());
    assert!(!named(&[(42000, 1, 8); UdpObservation::NAMED_WINDOWS + 1], 1024).valid());
    assert!(!named(&[], 1024).valid());
    assert!(!named(&[(42000, 1, 8)], 1023).valid());
    assert_eq!(
        UdpObservation::Stable {
            address,
            port: 1024
        }
        .target()
        .unwrap()
        .port(),
        1024
    );
    assert!(!UdpObservation::Stable {
        address,
        port: 1023
    }
    .valid());
    assert!(serde_json::from_value::<UdpObservation>(
        json!({"kind":"observed","address":"203.0.113.5"})).is_err());
    for (low, observed_low, observed_high, high) in [
        (1023, 1100, 1200, 1300), (2001, 2000, 2100, 2200), (2000, 2100, 2050, 2200),
        (2000, 2100, 2200, 2199),
    ] {
        let block = piik_core::wire::UdpPortBlock { low, observed_low, observed_high, high };
        assert!(!UdpObservation::Irregular { block: Some(block), observed_ports: vec![2100], address }.valid());
    }
    assert!(UdpObservation::Irregular { block: None, observed_ports: vec![41000], address }.valid());
    assert!(UdpObservation::Irregular { block: None, observed_ports: vec![41000], address }.target().is_none());
    for address in [
        "0.0.0.0",
        "10.0.0.1",
        "127.0.0.1",
        "169.254.1.1",
        "172.16.0.1",
        "192.168.1.1",
        "224.0.0.1",
        "255.255.255.255",
    ] {
        assert!(!UdpObservation::Irregular {
            block: None, observed_ports: vec![41000], address: address.parse().unwrap()
        }
        .valid());
    }
    assert!(serde_json::from_value::<UdpObservation>(
        json!({"address":"203.0.113.5","port":42000,"step":2})
    ).is_err());
    assert!(serde_json::from_value::<UdpObservation>(
        json!({"kind":"irregular","address":"203.0.113.5"})
    ).is_err());
    assert!(!UdpObservation::Irregular { block: None, address, observed_ports: vec![] }.valid());
    let observed = |endpoints: &[&str]| serde_json::from_value::<UdpObservation>(
        json!({"kind":"multiple_addresses","endpoints":endpoints})
    ).unwrap();
    assert!(observed(&["203.0.113.5:42000", "203.0.113.6:42004"]).valid());
    assert!(!observed(&["203.0.113.5:42000", "203.0.113.5:42000"]).valid());
    assert!(!observed(&["203.0.113.5:42000", "10.0.0.1:42004"]).valid());
    assert!(!observed(&["203.0.113.5:42000"; UdpObservation::SURVEY_DESTINATIONS + 1]).valid());
    for (wire, discarded) in [
        (json!({"kind":"irregular","observed_ports":[41000],"address":"203.0.113.5","port":42000}), "port"),
        (json!({"kind":"stable","address":"203.0.113.5","port":42000,"step":0}), "step"),
    ] {
        let mut baseline = wire.clone();
        baseline.as_object_mut().unwrap().remove(discarded);
        let parsed: UdpObservation = serde_json::from_value(wire).unwrap();
        assert_eq!(serde_json::to_value(parsed).unwrap(), baseline);
    }
    for (signal, kind) in [
        (json!({"type":"unavailable","reason":"private source details"}), "unavailable"),
        (json!({"type":"ready","strategy":"birthday"}), "ready"),
    ] {
        let parsed: piik_core::wire::UdpSignal = serde_json::from_value(signal).unwrap();
        assert_eq!(serde_json::to_value(parsed).unwrap(), json!({"type":kind}));
    }
    assert!(serde_json::from_value::<piik_core::wire::UdpSignal>(
        json!({"type":"answer","prediction":{"address":"203.0.113.5","port":42000,"step":2}})
    ).is_err());
}

fn screen_input(
    network: &RoomNetwork,
    receiver: Uuid,
    sender: Uuid,
    screen: Uuid,
) -> Option<(Uuid, piik_core::wire::FlowBinding)> {
    network
        .state(receiver)
        .pairs
        .iter()
        .filter(|pair| pair.peer_id == sender)
        .find_map(|pair| {
            pair.incoming
                .iter()
                .find(|flow| flow.publication_id == screen)
                .map(|flow| (pair.id, *flow))
        })
}

fn subscribe_screen(network: &mut RoomNetwork, connection: Uuid, screen: Uuid) {
    command(
        network,
        connection,
        json!({"type":"subscribe","publicationId":screen,"enabled":true}),
    );
}

#[test]
fn unfamiliar_screen_readiness_preserves_the_native_snapshot() {
    use piik_core::{
        wire::Request,
        wire_images::{StateImageDecoder, StateImageEncoder},
    };

    let mut network = RoomNetwork::new();
    let [publisher, viewer] = [(); 2].map(|_| Uuid::new_v4());
    let (source, _) = join(&mut network, publisher, None);
    let (viewer_session, _) = join(&mut network, viewer, None);
    let room = network.create(publisher, RoomAccess::Public, false);
    browse(&mut network, viewer, &room, true);
    let screen = publish(&mut network, publisher, &room, "screen");
    subscribe_screen(&mut network, viewer, screen);
    let edge = pair(&network, viewer, source).id;
    connect(&mut network, [publisher, viewer], edge);
    let (_, flow) = screen_input(&network, viewer, source, screen).unwrap();
    command(
        &mut network,
        viewer,
        json!({"type":"flow_state","pairId":edge,"flowId":flow.id,"state":"decoded"}),
    );
    let before = serde_json::to_value(network.state(viewer)).unwrap();
    assert_eq!(before["publications"][0]["audience"][0]["state"], "active");
    assert!(
        screen_input(&network, viewer, source, screen)
            .unwrap()
            .1
            .selected
    );

    // Exercise the real HostOutput reader and Domain authority before the Native decoder.
    let title = json!({"type":"set_title","publicationId":screen,"title":"Current screen"});
    let input = network
        .authority
        .handle(publisher, Request::parse(&title.to_string()).unwrap(), 100)
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::HostInput { input, .. } => Some(input),
            _ => None,
        })
        .unwrap();
    let output = network.host_turn(&room, input);
    let mut host_output = json!({"type":"host_output","roomId":room,"output":output});
    let audience = &mut host_output["output"]["projection"]["publications"][0]["audience"][0];
    assert_eq!(audience["sessionId"], json!(viewer_session));
    assert_eq!(audience["state"], "active");
    audience["state"] = json!("future_readiness");
    audience["waitingReason"] = json!("future_reason");

    let effects = network.command(publisher, host_output);
    let event = effects
        .events
        .into_iter()
        .rev()
        .find_map(|(recipient, event)| {
            (recipient == viewer && matches!(event, Event::State { .. })).then_some(event)
        })
        .expect("Domain accepted and broadcast the host projection");
    let frame = StateImageEncoder::default().encode(&event).unwrap();
    let mut decoder = StateImageDecoder::default();
    let decoded = decoder.decode(&frame).unwrap();
    let Event::State { state } = &decoded else {
        panic!("expected a Native state event")
    };
    let publication = &state.publications[0];
    assert_eq!(publication.id, screen);
    assert_eq!(
        publication.screen.as_ref().unwrap().title.as_deref(),
        Some("Current screen")
    );
    assert_eq!(publication.audience[0].session_id, viewer_session);
    assert_eq!(
        publication.audience[0].state,
        AudienceState::Other("future_readiness".into())
    );
    assert_eq!(
        publication.audience[0].waiting_reason,
        Some(piik_core::wire::WaitingReason::Other("future_reason".into()))
    );
    let round_trip = serde_json::to_value(decoded).unwrap();
    assert_eq!(round_trip, serde_json::from_str::<Value>(&frame).unwrap());
    assert_eq!(round_trip["state"]["channel"], before["channel"]);
    assert_eq!(round_trip["state"]["pairs"], before["pairs"]);
    assert_eq!(
        round_trip["state"]["subscriptions"],
        before["subscriptions"]
    );

    for invalid in [
        Some(json!(1)),
        Some(json!("bad key")),
        Some(json!("x".repeat(65))),
        None,
    ] {
        let mut malformed = round_trip.clone();
        let audience = &mut malformed["state"]["publications"][0]["audience"][0];
        if let Some(invalid) = invalid {
            audience["state"] = invalid;
        } else {
            audience.as_object_mut().unwrap().remove("state");
        }
        assert_eq!(
            decoder.decode(&malformed.to_string()).err(),
            Some("invalid_channel_event")
        );
    }

    for invalid in [json!(1), json!(""), json!("bad reason"), json!("x".repeat(65))] {
        let mut malformed = round_trip.clone();
        malformed["state"]["publications"][0]["audience"][0]["waitingReason"] = invalid;
        assert_eq!(
            decoder.decode(&malformed.to_string()).err(),
            Some("invalid_channel_event")
        );
    }
}

#[test]
fn reader_relay_follows_room_scope_and_releases_proved_flows_at_zero() {
    let mut network = RoomNetwork::new();
    let [reader, publisher, viewer] = [(); 3].map(|_| Uuid::new_v4());
    let (relay, _) = join(&mut network, reader, None);
    let (source, _) = join(&mut network, publisher, None);
    let (audience, _) = join(&mut network, viewer, None);
    let room = network.create(publisher, RoomAccess::Public, false);
    let other = network.create(reader, RoomAccess::Public, false);
    browse(&mut network, reader, &other, true);
    let screen = publish(&mut network, publisher, &room, "screen");
    subscribe_screen(&mut network, viewer, screen);
    let direct = physical_pair(&network, viewer, source).unwrap();
    assert!(screen_input(&network, reader, source, screen).is_none());
    command(
        &mut network,
        viewer,
        json!({"type":"link_state","pairId":direct,"state":"failed"}),
    );
    assert!(screen_input(&network, viewer, relay, screen).is_none());
    assert!(network.state(viewer).subscriptions.contains(&screen));
    assert!(network
        .state(viewer)
        .pairs
        .iter()
        .filter(|pair| pair.peer_id == relay)
        .all(|pair| !pair.rooms.contains(&room)));

    browse(&mut network, reader, &room, true);
    let relay_path = [(reader, source, publisher), (reader, audience, viewer)];
    let mut confirmed = None;
    for _ in 0..2 {
        let (from, to, pair) = relay_path
            .iter()
            .find_map(|&(from, peer, to)| {
                let pair = physical_pair(&network, from, peer)?;
                (Some(pair) != confirmed).then_some((from, to, pair))
            })
            .expect("repair must propose both reader legs");
        connect(&mut network, [from, to], pair);
        confirmed = Some(pair);
    }
    let (upstream_pair, upstream) = screen_input(&network, reader, source, screen).unwrap();
    let (downstream_pair, downstream) = screen_input(&network, viewer, relay, screen).unwrap();
    assert_eq!(downstream.input_flow_id, Some(upstream.id));
    let publication = network
        .state(publisher)
        .publications
        .iter()
        .find(|p| p.id == screen)
        .unwrap();
    assert_eq!(
        publication
            .audience
            .iter()
            .map(|entry| entry.session_id)
            .collect::<Vec<_>>(),
        vec![audience]
    );
    command(
        &mut network,
        reader,
        json!({"type":"flow_state","pairId":upstream_pair,"flowId":upstream.id,"state":"forwardable"}),
    );
    command(
        &mut network,
        viewer,
        json!({"type":"flow_state","pairId":downstream_pair,"flowId":downstream.id,"state":"decoded"}),
    );
    assert!(network.failed_screens(viewer).is_empty());

    voice(&mut network, reader, &room, true);
    assert_eq!(
        screen_input(&network, viewer, relay, screen),
        Some((downstream_pair, downstream))
    );
    subscribe_screen(&mut network, reader, screen);
    assert_eq!(
        screen_input(&network, viewer, relay, screen),
        Some((downstream_pair, downstream))
    );
    assert!(network.failed_screens(viewer).is_empty());

    let personal = screen_input(&network, reader, source, screen).unwrap();
    command(
        &mut network,
        reader,
        json!({"type":"relay_capacity","roomId":room,"capacity":0}),
    );
    assert!(screen_input(&network, viewer, relay, screen).is_none());
    assert_eq!(
        screen_input(&network, reader, source, screen),
        Some(personal)
    );
    assert!(network.state(reader).subscriptions.contains(&screen));
}

#[test]
fn reader_relay_reserves_capacity_across_publications_before_proof() {
    let mut network = RoomNetwork::new();
    let [reader, publisher, viewer, second_publisher, second_viewer] =
        [(); 5].map(|_| Uuid::new_v4());
    let (relay, _) = join(&mut network, reader, None);
    let (source, _) = join(&mut network, publisher, None);
    let (second_source, _) = join(&mut network, second_publisher, None);
    let [viewer_session, second_viewer_session] =
        [viewer, second_viewer].map(|endpoint| join(&mut network, endpoint, None).0);
    let room = network.create(publisher, RoomAccess::Public, false);
    browse(&mut network, reader, &room, true);
    command(
        &mut network,
        reader,
        json!({"type":"relay_capacity","roomId":room,"capacity":1}),
    );
    for endpoint in [publisher, viewer, second_publisher, second_viewer] {
        command(
            &mut network,
            endpoint,
            json!({"type":"relay_capacity","roomId":room,"capacity":0}),
        );
        warm_pair(&mut network, reader, endpoint, relay);
    }
    let first = publish(&mut network, publisher, &room, "screen");
    let second = publish(&mut network, second_publisher, &room, "screen");
    let first_direct = warm_pair(&mut network, publisher, viewer, source);
    let second_direct = warm_pair(&mut network, second_publisher, second_viewer, second_source);

    subscribe_screen(&mut network, viewer, first);
    assert_eq!(
        screen_input(&network, viewer, source, first).unwrap().0,
        first_direct
    );
    command(
        &mut network,
        viewer,
        json!({"type":"link_state","pairId":first_direct,"state":"failed"}),
    );
    let first_branch = screen_input(&network, viewer, relay, first)
        .expect("the first picture reserves the reader before any flow proof");
    assert_eq!(
        first_branch.1.input_flow_id,
        Some(screen_input(&network, reader, source, first).unwrap().1.id)
    );

    subscribe_screen(&mut network, second_viewer, second);
    assert_eq!(
        screen_input(&network, second_viewer, second_source, second)
            .unwrap()
            .0,
        second_direct
    );
    command(
        &mut network,
        second_viewer,
        json!({"type":"link_state","pairId":second_direct,"state":"failed"}),
    );
    assert!(network.state(second_viewer).subscriptions.contains(&second));
    assert!(network
        .state(second_viewer)
        .pairs
        .iter()
        .flat_map(|pair| &pair.incoming)
        .all(|flow| flow.publication_id != second));
    assert_eq!(
        screen_input(&network, viewer, relay, first),
        Some(first_branch)
    );
    let output_peers = |network: &RoomNetwork| {
        network
            .state(reader)
            .pairs
            .iter()
            .filter(|pair| !pair.outgoing.is_empty())
            .map(|pair| pair.peer_id)
            .collect::<Vec<_>>()
    };
    assert_eq!(output_peers(&network), [viewer_session]);

    command(
        &mut network,
        viewer,
        json!({"type":"subscribe","publicationId":first,"enabled":false}),
    );
    let second_branch = screen_input(&network, second_viewer, relay, second)
        .expect("the waiting second picture uses the released slot");
    assert_eq!(
        second_branch.1.input_flow_id,
        Some(
            screen_input(&network, reader, second_source, second)
                .unwrap()
                .1
                .id
        )
    );
    assert_eq!(output_peers(&network), [second_viewer_session]);

    subscribe_screen(&mut network, viewer, first);
    assert!(screen_input(&network, viewer, relay, first).is_none());
    let mut budget = piik_core::forwarding::ForwardingBudget::default();
    for update in budget.capacity_updates(relay, Some(2), network.state(reader)) {
        command(&mut network, reader, serde_json::to_value(update).unwrap());
    }
    assert!(screen_input(&network, viewer, relay, first).is_some());
    assert_eq!(screen_input(&network, second_viewer, relay, second), Some(second_branch));

    browse(&mut network, reader, &room, false);
    assert!(screen_input(&network, viewer, relay, first).is_none());
    assert!(screen_input(&network, second_viewer, relay, second).is_none());
    assert!(network
        .state(reader)
        .pairs
        .iter()
        .all(|pair| pair.incoming.is_empty() && pair.outgoing.is_empty()));
}

#[test]
fn strict_forwarding_join_reaches_the_room_writer_without_requiring_layers() {
    let mut network = RoomNetwork::new();
    let [writer, first, second] = [(); 3].map(|_| Uuid::new_v4());
    join(&mut network, writer, None);
    let room = network.create(writer, RoomAccess::Public, false);
    for (peer, strict) in [(first, false), (second, true)] {
        let mut join = json!({"type":"join", "name":"Reader", "canReceiveVideoLayers": !strict});
        if strict { join["canForwardStrictVideo"] = json!(true); }
        let session = network.command(peer, join).events.into_iter().find_map(|(_, e)| match e {
            Event::Welcome { session_id, .. } => Some(session_id),
            _ => None,
        }).unwrap();
        let browse = json!({"type":"browse","roomId":room,"active":true});
        let request = piik_core::wire::Request::parse(&browse.to_string()).unwrap();
        let effects = network.authority.handle(peer, request, 101);
        assert!(effects.events.iter().any(|(to, e)| *to == writer && matches!(e,
            Event::HostInput { input, .. } if input.endpoints[&session].can_forward_strict_video == strict)));
        network.deliver(effects);
    }
}

#[test]
fn screen_reaches_its_only_viewer_through_two_room_readers() {
    use std::collections::BTreeSet;

    for warm in [false, true] {
        let mut network = RoomNetwork::new();
        let mut peers = [(); 4].map(|_| {
            let connection = Uuid::new_v4();
            (join(&mut network, connection, None).0, connection)
        });
        peers.sort(); // Keep the planner's session ordering reproducible.
        let sessions = peers.map(|(session, _)| session);
        let connections = peers.map(|(_, connection)| connection);
        let [publisher, first, second, viewer] = connections;
        let room = network.create(publisher, RoomAccess::Public, false);
        browse(&mut network, first, &room, true);
        browse(&mut network, second, &room, true);
        let mut handled = BTreeSet::new();
        if warm {
            let middle = warm_pair(&mut network, first, second, sessions[1]);
            handled.insert(middle);
        }
        let pair_ids = |network: &RoomNetwork| {
            connections
                .iter()
                .flat_map(|peer| network.state(*peer).pairs.iter().map(|pair| pair.id))
                .collect::<BTreeSet<_>>()
        };
        let screen = publish(&mut network, publisher, &room, "screen");
        assert!(network
            .state(viewer)
            .pairs
            .iter()
            .all(|pair| pair.incoming.is_empty()));
        subscribe_screen(&mut network, viewer, screen);

        // Answer each assigned transport once. Only adjacent endpoints can connect.
        while let Some((from, to, id)) = peers.iter().enumerate().find_map(|(from, &(_, peer))| {
            network.state(peer).pairs.iter().find_map(|pair| {
                let to = sessions.iter().position(|id| *id == pair.peer_id)?;
                (from < to && !handled.contains(&pair.id)).then_some((from, to, pair.id))
            })
        }) {
            assert!(
                handled.len() < 12,
                "discovery repeatedly allocated the same route"
            );
            handled.insert(id);
            if to == from + 1 {
                for connection in [connections[from], connections[to]] {
                    command(
                        &mut network,
                        connection,
                        json!({"type":"link_state","pairId":id,"state":"connected"}),
                    );
                }
            } else {
                command(
                    &mut network,
                    connections[from],
                    json!({"type":"link_state","pairId":id,"state":"failed"}),
                );
            }
        }
        let chain = |network: &RoomNetwork| {
            [0, 1, 2].map(|i| {
                screen_input(network, connections[i + 1], sessions[i], screen)
                    .expect("the viewer needs all three legs")
            })
        };
        let proved = chain(&network);
        let mut upstream = None;
        for (i, (pair, flow)) in proved.iter().enumerate() {
            assert!(flow.selected);
            assert_eq!(flow.input_flow_id, upstream);
            upstream = Some(flow.id);
            let proof = if i == 2 { "decoded" } else { "forwardable" };
            command(
                &mut network,
                connections[i + 1],
                json!({"type":"flow_state","pairId":pair,"flowId":flow.id,"state":proof}),
            );
        }
        // The intermediate copy affects this viewer without refusing the transport.
        let report = |state: &str| json!({"type":"flow_state","pairId":proved[1].0,
            "flowId":proved[1].1.id,"state":state});
        let reason = |network: &RoomNetwork| {
            let row = network.state(viewer).publications.iter().find(|p| p.id == screen).unwrap()
                .audience.iter().find(|a| a.session_id == sessions[3]).unwrap();
            (row.state.clone(), row.waiting_reason.clone())
        };
        // An older room writer declines the new command. Only requested replies are errors.
        for tracked in [false, true] {
            let mut authority = network.authority.clone();
            let mut command = report("codec_unsupported_vp8");
            if tracked { command["requestId"] = json!("explicit"); }
            let parse = |wire: Value| piik_core::wire::Request::parse(&wire.to_string()).unwrap();
            let input = authority.handle(first, parse(command), 101).events.into_iter()
                .find_map(|(_, event)| match event {
                    Event::HostInput { input, .. } => Some(input),
                    _ => None,
                }).unwrap();
            let reply = authority.handle(publisher, parse(json!({
                "type":"host_unsupported", "roomId":room, "bindingId":input.binding_id, "revision":input.revision
            })), 102);
            assert!(!reply.events.iter().any(|(_, event)| matches!(event, Event::Error { .. })));
            assert_eq!(reply.events.iter().any(|(target, event)| *target == first && matches!(event,
                Event::Reply { request_id, result:ReplyResult::Error { code }, .. }
                    if request_id == "explicit" && code == "unsupported")), tracked);
        }
        command(&mut network, publisher, report("codec_unsupported_vp8"));
        assert_eq!(reason(&network), (AudienceState::Active, None));
        for endpoint in [first, second] {
            command(&mut network, endpoint, report("codec_unsupported_vp8"));
            assert_eq!(reason(&network), (AudienceState::Failed,
                Some(piik_core::wire::WaitingReason::Other("video_unavailable".into()))));
            assert_eq!(chain(&network), proved);
            command(&mut network, second, report("forwardable"));
            command(&mut network, viewer, json!({"type":"flow_state","pairId":proved[2].0,
                "flowId":proved[2].1.id,"state":"decoded"}));
            assert_eq!(reason(&network), (AudienceState::Active, None));
        }

        let stable = pair_ids(&network);
        for now in [5_100, 20_100, 40_100] {
            let effects = network.authority.expire(now);
            network.deliver(effects);
            assert_eq!(pair_ids(&network), stable);
            assert_eq!(chain(&network), proved);
        }
        for reader in [first, second] {
            assert!(!network.state(reader).subscriptions.contains(&screen));
        }
        assert!(network.failed_screens(viewer).is_empty());
        network.command_at(
            viewer,
            json!({"type":"subscribe","publicationId":screen,"enabled":false}),
            40_101,
        );
        for peer in connections {
            assert!(network.state(peer).pairs.iter().all(|pair| pair
                .incoming
                .iter()
                .chain(&pair.outgoing)
                .all(|flow| flow.publication_id != screen)));
        }
    }
}

#[path = "base_routes/coexisting_demand.rs"]
mod coexisting_demand;

#[test]
fn in_flight_room_updates_merge_at_the_room_host() {
    use piik_core::wire::Request;

    let mut network = RoomNetwork::new();
    let owner = Uuid::new_v4();
    let outsider = Uuid::new_v4();
    join(&mut network, owner, None);
    join(&mut network, outsider, None);
    let room = network.create(owner, RoomAccess::Public, false);
    let patch = |fields: Value| {
        let mut command = json!({"type":"update_room","roomId":room});
        command
            .as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        Request::parse(&command.to_string()).unwrap()
    };
    let image = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==";
    let privacy = network.authority.handle(
        owner,
        patch(json!({"access":"private","hidden":true,"picture":image,"password":"fixture"})),
        100,
    );
    let audio = network
        .authority
        .handle(owner, patch(json!({"voiceBitrate":96000})), 100);
    network.deliver(privacy);
    network.deliver(audio);
    let policy = network.policy(&room);
    assert!(policy.access == RoomAccess::Private);
    assert!(
        policy.hidden && piik_core::host::RoomSummary::from_policy(&policy).has_password
    );
    assert_eq!(policy.appearance.picture.as_deref(), Some(image));
    assert_eq!(policy.voice_bitrate, 96000);
    assert!(!network
        .state(outsider)
        .channel
        .rooms
        .iter()
        .any(|r| r.id == room));

    let unauthorized = network
        .authority
        .handle(outsider, patch(json!({"access":"public"})), 101);
    network.deliver(unauthorized);
    assert!(network.policy(&room).access == RoomAccess::Private);
    let clear =
        network
            .authority
            .handle(owner, patch(json!({"picture":null,"password":null})), 102);
    network.deliver(clear);
    let policy = network.policy(&room);
    assert!(
        !piik_core::host::RoomSummary::from_policy(&policy).has_password
            && policy.appearance.picture.is_none()
    );
    assert!(policy.hidden);
    assert_eq!(policy.voice_bitrate, 96000);
}

#[test]
fn confirmed_attachment_batch_completes_after_writer_delay() {
    use piik_core::wire::Request;

    let mut network = RoomNetwork::new();
    let writer = Uuid::new_v4();
    let sender = Uuid::new_v4();
    join(&mut network, writer, None);
    join(&mut network, sender, None);
    let room = network.create(writer, RoomAccess::Public, false);
    let attachments: Vec<_> = (0..65)
        .map(|i| AttachmentDescriptor {
            id: Uuid::new_v4(),
            name: format!("file-{i}.bin"),
            size: 1,
            media_type: "application/octet-stream".into(),
            sha256: piik_core::attachment::sha256_hex(&[i]),
        })
        .collect();
    let Ok(ConversationResult::History(HistoryResult::Sent(sent))) = network.peer_request(
        sender, &room, ConversationCommand::Chat {
            mentions: vec![], reply: None, inline_images: Default::default(),
            text: String::new(), nonce: "small-attachment-batch".into(), attachments: attachments.clone(),
        },
    ).result else { panic!("authorized attachment batch was not confirmed"); };
    let seq = sent.message.message.seq;
    let offer = |i: usize| {
        let file = &attachments[i];
        Request::parse(&json!({"type":"file_offer","roomId":room,"messageSeq":seq,"attachmentId":file.id,
            "sha256":file.sha256,"available":true,"requestId":format!("offer-{i}")}).to_string()).unwrap()
    };
    let mut delayed = Vec::new();
    for i in 0..attachments.len() {
        let effects = network.authority.handle(sender, offer(i), 100);
        assert!(effects.events.iter().any(|(_, event)| matches!(event, Event::HostInput { .. })));
        delayed.push(effects);
    }
    for (i, effect) in delayed.into_iter().enumerate() {
        assert!(network.deliver(effect).events.iter().any(|(target, event)| *target == sender && matches!(event,
            Event::Reply { request_id, result: ReplyResult::Done, .. } if request_id == &format!("offer-{i}"))));
    }
}

#[test]
fn retired_reader_releases_waiters_without_completing_a_new_sessions_request() {
    use piik_core::wire::{Command, Request};

    let mut network = RoomNetwork::new();
    let writer = Uuid::new_v4();
    let reader = Uuid::new_v4();
    join(&mut network, writer, None);
    let (retired, credential) = join(&mut network, reader, None);
    let room = network.create(writer, RoomAccess::Public, false);
    let browse = || Request {
        request_id: Some("browse".into()),
        command: Command::Browse { room_id: room.clone(), active: true },
    };
    let mut delayed = None;
    for _ in 0..64 {
        let events = network.authority.handle(reader, browse(), 100).events;
        let input = events.into_iter().find_map(|(_, event)| match event {
            Event::HostInput { input, .. } => Some(input),
            _ => None,
        }).unwrap();
        let output = network.host_turn(&room, input);
        delayed.get_or_insert(output);
    }
    command(&mut network, reader, json!({"type":"leave"}));
    let (current, _) = join(&mut network, reader, Some(&credential));
    assert_ne!(current, retired);
    let pending = network.authority.handle(reader, browse(), 100);
    assert!(pending.events.iter().any(|(_, event)| matches!(event, Event::HostInput { .. })));
    let stale = network.authority.handle(writer, Request { request_id: None,
        command: Command::HostOutput { room_id: room.clone(), output: delayed.unwrap() },
    }, 100);
    assert!(stale.events.iter().all(|(target, _)| *target != reader));
    let accepted = network.deliver(pending);
    assert!(accepted.events.iter().any(|(target, event)| *target == reader && matches!(event,
        Event::Reply { request_id, result: ReplyResult::Done, .. } if request_id == "browse")));
}

#[test]
fn retired_requesters_committed_delete_still_removes_the_directory_entry() {
    use piik_core::wire::{Command, Request};

    let mut network = RoomNetwork::new();
    let writer = Uuid::new_v4();
    let other_device = Uuid::new_v4();
    let (_, credential) = join(&mut network, writer, None);
    let room = network.create(writer, RoomAccess::Public, false);
    join(&mut network, other_device, Some(&credential));
    let deletion = network.authority.handle(other_device, Request {
        request_id: Some("delete".into()),
        command: Command::DeleteRoom { room_id: room.clone(), delete_data: true },
    }, 100);
    let input = deletion.events.into_iter().find_map(|(_, event)| match event {
        Event::HostInput { input, .. } => Some(input),
        _ => None,
    }).unwrap();
    let committed = network.host_turn(&room, input);
    command(&mut network, other_device, json!({"type":"leave"}));
    let applied = network.authority.handle(writer, Request { request_id: None,
        command: Command::HostOutput { room_id: room.clone(), output: committed },
    }, 100);
    assert!(applied.checkpoint.is_some());
    let delivered = network.deliver(applied);
    assert!(!delivered.events.iter().any(|(target, event)| *target == other_device && matches!(event, Event::Reply { .. })));
    assert!(network.state(writer).channel.rooms.iter().all(|row| row.id != room));
}

#[test]
fn personal_limit_applies_after_delayed_writer_updates() {
    use piik_core::{forwarding::ForwardingBudget, wire::Request};
    let mut network = RoomNetwork::new();
    let socket = Uuid::new_v4();
    let (session, _) = join(&mut network, socket, None);
    let room = network.create(socket, RoomAccess::Public, false);
    let mut pending = Vec::new();
    for _ in 0..64 {
        let request = Request::parse(&json!({"type":"browse","roomId":room,"active":true}).to_string()).unwrap();
        let effect = network.authority.handle(socket, request, 100);
        assert!(effect.events.iter().any(|(_, event)| matches!(event, Event::HostInput { .. })));
        pending.push(effect);
    }
    let mut budget = ForwardingBudget::default();
    let update = budget.capacity_updates(session, Some(1), network.state(socket)).into_iter()
        .find(|u| matches!(&u.command, piik_core::wire::Command::RelayCapacity { room_id, .. } if room_id == &room)).unwrap();
    let effect = network.authority.handle(socket, Request::parse(&serde_json::to_string(&update).unwrap()).unwrap(), 100);
    assert!(effect.events.iter().any(|(_, event)| matches!(event, Event::HostInput { .. })));
    for effect in pending { network.deliver(effect); }
    network.deliver(effect);
    assert_eq!(network.state(socket).channel.rooms.iter().find(|r| r.id == room).unwrap().relay_override, Some(1));
}

#[test]
fn linked_runtimes_share_file_recipients_across_rooms_and_retry_after_release() {
    use piik_core::forwarding::{ForwardingBudget, ForwardingKind};
    let mut net = RoomNetwork::new();
    let [author, other_author, app, page, second_page, x, y] = [(); 7].map(|_| Uuid::new_v4());
    let (source, _) = join(&mut net, author, None);
    let (other_source, _) = join(&mut net, other_author, None);
    let (browser, credential) = join(&mut net, page, None);
    let (second, _) = join(&mut net, second_page, Some(&credential));
    let (recipient_y, recipient_credential) = join(&mut net, y, None);
    let recipient_x = net.command(x, json!({"type":"join","name":"Recipient App","credential":recipient_credential,"appForwardingLimit":1}))
        .events.into_iter().find_map(|(_, event)| match event {
            Event::Welcome { session_id, .. } => Some(session_id), _ => None,
        }).unwrap();
    let native = net.command(app, json!({"type":"join", "name":"App", "credential":credential, "appForwardingLimit":1}))
        .events.into_iter().find_map(|(_, event)| match event {
            Event::Welcome { session_id, .. } => Some(session_id),
            _ => None,
        }).unwrap();
    for browser_socket in [page, second_page] {
        command(&mut net, browser_socket, json!({"type":"set_helper","helperSessionId":native}));
    }
    for (left, right, left_id) in [(author, app, source), (app, x, native), (author, page, source),
        (page, y, browser), (other_author, second_page, other_source), (second_page, x, second)]
    {
        warm_pair(&mut net, left, right, left_id);
    }
    let one = net.create(author, RoomAccess::Public, false);
    let two = net.create(author, RoomAccess::Public, false);
    let three = net.create(other_author, RoomAccess::Public, false);
    for (relay, room) in [(app, &one), (page, &two), (second_page, &three)] {
        browse(&mut net, relay, room, true);
        if relay != app {
            command(&mut net, relay, json!({"type":"relay_capacity","roomId":room,"capacity":0}));
        }
    }
    let (seq1, file1) = offer_file(&mut net, author, &one, "native-holder.bin");
    let (seq2, file2) = offer_file(&mut net, author, &two, "linked-page-holder.bin");
    let (seq3, file3) = offer_file(&mut net, other_author, &three, "second-linked-page.bin");
    let receive = |room: &str, seq, file: &AttachmentDescriptor, enabled| {
        json!({"type":"file_receive","roomId":room,"messageSeq":seq,"attachmentId":file.id,"enabled":enabled})
    };
    let upstream = |net: &RoomNetwork, socket, attachment| net.state(socket).files.iter()
        .find(|p| p.attachment.id == attachment).and_then(|p| p.upstream);
    command(&mut net, x, receive(&one, seq1, &file1, true));
    command(&mut net, x, receive(&three, seq3, &file3, true));
    assert_eq!(upstream(&net, x, file1.id), Some(native));
    assert_eq!(upstream(&net, x, file3.id), Some(second));
    for socket in [app, second_page] {
        let mut state = net.state(socket).clone();
        let shared = state.linked_forwarding.as_ref().unwrap();
        assert_eq!(shared.app_session_id, native);
        assert_eq!(shared.admitted, [(ForwardingKind::File, recipient_x)].into());
        assert!(ForwardingBudget::default().apply(Some(0), &mut state).is_empty());
    }
    let mut budget = ForwardingBudget::default();
    command(&mut net, y, receive(&two, seq2, &file2, true));
    assert_eq!(upstream(&net, y, file2.id), Some(browser), "the linked page is the only viable forwarder");
    let retained = |snap: &piik_core::wire::Snapshot| snap.files.iter()
        .find(|plan| plan.attachment.id == file2.id).is_some_and(|p| p.downstream.contains(&recipient_y));
    let mut state = net.state(page).clone();
    let commands = budget.apply(Some(0), &mut state);
    assert!(!retained(&state));
    assert!(state.linked_forwarding.as_ref().unwrap().admitted.is_empty());
    assert_eq!(commands.len(), 1);
    command(&mut net, page, serde_json::to_value(&commands[0]).unwrap());
    assert_eq!(upstream(&net, y, file2.id), None);

    // Same-account sessions were separate until this explicit receiver binding.
    command(&mut net, y, json!({"type":"set_helper","helperSessionId":recipient_x}));
    let wake = budget.apply(Some(0), &mut net.state(page).clone());
    assert_eq!(wake.len(), 1, "binding wakes the already-refused room without a new download request");
    command(&mut net, page, serde_json::to_value(&wake[0]).unwrap());
    assert_eq!(upstream(&net, y, file2.id), Some(browser));
    assert_eq!(upstream(&net, x, file1.id), Some(native));
    let mut state = net.state(page).clone();
    assert!(budget.apply(Some(0), &mut state).is_empty());
    assert!(retained(&state), "manual one covers both physical outputs to the linked receiver");
    assert_eq!(state.recipient_owners.get(&recipient_y), Some(&recipient_x));
    command(&mut net, app, json!({"type":"set_app_forwarding_limit","limit":null}));
    let auto = net.state(page);
    let shared = auto.linked_forwarding.as_ref().unwrap();
    assert_eq!(shared.limit, None);
    assert_eq!(auto.recipient_owners.get(&recipient_y), Some(&recipient_x));
    command(&mut net, app, json!({"type":"set_app_forwarding_limit","limit":1}));
    command(&mut net, y, json!({"type":"set_helper","helperSessionId":null}));
    let granted = |net: &RoomNetwork, socket, peer| net.state(socket).linked_forwarding.as_ref()
        .is_some_and(|decision| decision.admitted.contains(&(ForwardingKind::File, peer)));
    assert_ne!(granted(&net, app, recipient_x), granted(&net, page, recipient_y));
    let winner_is_app = granted(&net, app, recipient_x);
    let loser = if winner_is_app { page } else { app };
    let mut split_budget = ForwardingBudget::default();
    for refusal in split_budget.apply(Some(1), &mut net.state(loser).clone()) {
        command(&mut net, loser, serde_json::to_value(refusal).unwrap());
    }
    assert_eq!(upstream(&net, y, file2.id).is_some(), !winner_is_app);
    assert_eq!(upstream(&net, x, file1.id).is_some(), winner_is_app);
    command(&mut net, y, json!({"type":"set_helper","helperSessionId":recipient_x}));
    let wake = split_budget.apply(Some(1), &mut net.state(loser).clone());
    assert_eq!(wake.len(), 1);
    command(&mut net, loser, serde_json::to_value(&wake[0]).unwrap());
    assert_eq!(upstream(&net, y, file2.id), Some(browser));
    assert_eq!(upstream(&net, x, file1.id), Some(native));
    command(&mut net, y, json!({"type":"set_helper","helperSessionId":null}));
    // Continue the release control with X holding the slot, independent of UUID ordering at split.
    command(&mut net, y, receive(&two, seq2, &file2, false));
    command(&mut net, y, receive(&two, seq2, &file2, true));
    let refused = budget.apply(Some(0), &mut net.state(page).clone());
    assert_eq!(refused.len(), 1);
    command(&mut net, page, serde_json::to_value(&refused[0]).unwrap());

    command(&mut net, x, receive(&one, seq1, &file1, false));
    assert!(budget.apply(Some(0), &mut net.state(page).clone()).is_empty(),
        "removing one of two copies to X does not free its slot");
    command(&mut net, x, receive(&three, seq3, &file3, false));
    let wakes = budget.apply(Some(0), &mut net.state(page).clone());
    assert_eq!(wakes.len(), 1);
    assert_eq!(serde_json::to_value(&wakes[0]).unwrap(), json!({"type":"forwarding_available","roomId":two,"kind":"file"}));
    command(&mut net, page, serde_json::to_value(&wakes[0]).unwrap());
    assert_eq!(upstream(&net, y, file2.id), Some(browser));
    let mut state = net.state(page).clone();
    assert!(budget.apply(Some(0), &mut state).is_empty());
    assert!(retained(&state));

    command(&mut net, app, json!({"type":"set_app_forwarding_limit","limit":0}));
    assert_eq!(net.state(page).linked_forwarding.as_ref().unwrap().limit, Some(0));
    assert_eq!(upstream(&net, y, file2.id), None);
    command(&mut net, app, json!({"type":"set_app_forwarding_limit","limit":null}));
    let mut state = net.state(page).clone();
    assert!(state.linked_forwarding.as_ref().unwrap().limit.is_none());
    budget.apply(Some(0), &mut state);
    assert!(retained(&state));
    command(&mut net, page, json!({"type":"set_helper","helperSessionId":null}));
    assert!(net.state(page).linked_forwarding.is_none());
    assert_eq!(upstream(&net, y, file2.id), None, "standalone room preference returns on unlink");
    assert!(net.state(second_page).linked_forwarding.is_some());
}

#[test]
fn watch_uses_an_alternate_while_a_file_keeps_the_relays_only_slot() {
    use piik_core::forwarding::ForwardingBudget;
    let mut net = RoomNetwork::new();
    let [source, relay, alternate, viewer, reader] = [(); 5].map(|_| Uuid::new_v4());
    let [s, r, a, v, x] = [source, relay, alternate, viewer, reader].map(|socket| join(&mut net, socket, None).0);
    let room = net.create(source, RoomAccess::Public, false);
    let file_room = net.create(source, RoomAccess::Public, false);
    browse(&mut net, relay, &room, true);
    browse(&mut net, relay, &file_room, true);
    for (from, to, id) in [(source, relay, s), (relay, reader, r), (relay, viewer, r)] {
        warm_pair(&mut net, from, to, id);
    }
    let (seq,file) = offer_file(&mut net,source,&file_room,"watch-quota.bin");
    let receive = |enabled| json!({"type":"file_receive","roomId":file_room,"messageSeq":seq,"attachmentId":file.id,"enabled":enabled});
    command(&mut net,reader,receive(true));
    let initial = net.state(relay).clone();
    assert_eq!(initial.files.iter().find(|p|p.room_id==file_room).unwrap().downstream, [x]);
    let watch = Uuid::new_v4();
    let resource = Uuid::new_v4();
    let byte_source=json!({"sessionId":s,"resourceId":resource,"format":"file"});
    command(&mut net,source,json!({"type":"start_watch","roomId":room,"id":watch,
        "source":{"kind":"media","url":"https://example.com/movie.mp4"},
        "playback":{"timeline":"media","position":0,"paused":false,"rate":1,"anchorTime":0},
        "byteSource":byte_source}));
    command(&mut net,viewer,json!({"type":"join_watch","roomId":room,"id":watch,"mode":"peer"}));
    let upstream = |net:&RoomNetwork| net.state(viewer).watch_bytes.iter().find(|p|p.activity_id==watch).unwrap().upstream;
    assert_eq!(upstream(&net),Some(r));
    browse(&mut net,alternate,&room,true);
    warm_pair(&mut net,source,alternate,s);
    warm_pair(&mut net,alternate,viewer,a);
    assert_eq!(upstream(&net),Some(r));
    let mut budget=ForwardingBudget::default();
    assert!(budget.apply(Some(1),&mut initial.clone()).is_empty());
    let before=net.state(relay).clone();
    let commands=budget.apply(Some(1),&mut before.clone());
    assert_eq!(commands.len(),1);
    let refuse=serde_json::to_value(&commands[0]).unwrap();
    assert_eq!(refuse,json!({"type":"byte_branch_refused","roomId":room,"downstreamId":v,
        "target":{"kind":"watch","activityId":watch,"source":byte_source}}));
    let mut later = refuse.clone();
    later["requestId"] = json!("future-branch");
    later["target"]["kind"] = json!("future");
    assert_eq!(piik_core::wire::Request::parse(&later.to_string()).err(),
        Some((Some("future-branch".into()), "unsupported")));
    later["target"]["kind"] = json!(0);
    assert_eq!(piik_core::wire::Request::parse(&later.to_string()).err(),
        Some((Some("future-branch".into()), "invalid_request")));
    command(&mut net,relay,refuse.clone());
    assert_eq!(upstream(&net),Some(a));
    assert_eq!(net.state(relay).files.iter().find(|p|p.room_id==file_room).unwrap().downstream, [x]);
    command(&mut net,reader,receive(false));
    let freed=net.state(relay).clone();
    let wakes=budget.apply(Some(1),&mut freed.clone());
    assert_eq!(wakes.len(),1);
    let wake=serde_json::to_value(&wakes[0]).unwrap();
    assert_eq!(wake,json!({"type":"forwarding_available","roomId":room,"kind":"file"}));
    command(&mut net,relay,wake);
    assert_eq!(upstream(&net),Some(a));
    let replacement=json!({"sessionId":s,"resourceId":Uuid::new_v4(),"format":"file"});
    command(&mut net,source,json!({"type":"set_watch_byte_source","roomId":room,"id":watch,"byteSource":replacement}));
    let late=net.command(relay,refuse);
    assert!(late.events.iter().any(|(_,event)| matches!(event, Event::Error { room_id: Some(_), code } if code=="unassigned_watch_branch")));
    let members = [(source, s), (relay, r), (alternate, a), (viewer, v)];
    use std::collections::{BTreeMap, BTreeSet, VecDeque};
    let mut links = vec![(s, r), (s, a), (r, v), (a, v)];
    let mut peer_receivers = BTreeSet::from([v]);
    let check_tree = |net: &RoomNetwork, live: &[(Uuid, Uuid)], links: &[(Uuid, Uuid)],
                      peer_receivers: &BTreeSet<Uuid>| {
        let mut parents = BTreeMap::new();
        let mut children = BTreeMap::new();
        let mut spare = BTreeMap::new();
        for &(socket, member) in live {
            let state = net.state(socket);
            let room = state.channel.rooms.iter().find(|entry| entry.id == room).unwrap();
            let limit = room.relay_override.or(room.relay_capacity).map_or(live.len(), |n| n as usize);
            let mut used = 0;
            for plan in state.watch_bytes.iter().filter(|p| p.activity_id == watch) {
                if let Some(parent) = plan.upstream {
                    assert!(parents.insert(member, parent).is_none());
                }
                assert_eq!(plan.receiving, peer_receivers.contains(&member));
                used += plan.downstream.len();
                for &child in &plan.downstream {
                    assert!(children.insert(child, member).is_none());
                }
            }
            assert!(used <= limit);
            spare.insert(member, limit - used);
        }
        assert_eq!(parents, children);
        for &child in parents.keys() {
            let mut seen = BTreeSet::new();
            let mut current = child;
            while let Some(&parent) = parents.get(&current) {
                assert!(seen.insert(current), "watch delivery cycle");
                assert!(links.contains(&(current, parent)) || links.contains(&(parent, current)));
                current = parent;
            }
            assert_eq!(current, s);
        }
        // Extend existing assignments only where the fixture has a free forwarding slot.
        let mut reachable = BTreeSet::from([s]);
        let mut queue = VecDeque::from([s]);
        while let Some(sender) = queue.pop_front() {
            if ![s, r, a].contains(&sender) {
                continue;
            }
            for &(left, right) in links {
                let receiver = if left == sender { right } else if right == sender { left } else {
                    continue;
                };
                let can_forward = match parents.get(&receiver) {
                    Some(parent) => *parent == sender,
                    None => spare[&sender] > 0,
                };
                if can_forward && reachable.insert(receiver) {
                    queue.push_back(receiver);
                }
            }
        }
        for receiver in peer_receivers.intersection(&reachable) {
            assert!(parents.contains_key(receiver), "reachable watch receiver {receiver} has no parent");
        }
    };
    check_tree(&net, &members, &links, &peer_receivers);
    let mut seed = 41_u32;
    for _ in 0..16 {
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        let (subscriber, receiver) = members[1 + ((seed >> 16) as usize & 0x7fff) % 3];
        let mode = if seed >> 31 == 0 {
            peer_receivers.insert(receiver);
            "peer"
        } else {
            peer_receivers.remove(&receiver);
            "direct"
        };
        command(&mut net, subscriber, json!({"type":"join_watch","roomId":room,"id":watch,"mode":mode}));
        check_tree(&net, &members, &links, &peer_receivers);
    }
    command(&mut net, viewer, json!({"type":"join_watch","roomId":room,"id":watch,"mode":"peer"}));
    peer_receivers.insert(v);
    check_tree(&net, &members, &links, &peer_receivers);
    let edge = pair(&net, viewer, a).id;
    command(&mut net, viewer, json!({"type":"link_state","pairId":edge,"state":"failed"}));
    links.retain(|&link| link != (a, v));
    check_tree(&net, &members, &links, &peer_receivers);
    let effects = net.authority.disconnect(viewer, 200);
    net.deliver(effects);
    for witness in [source, relay, alternate] {
        if let Some(pair) = physical_pair(&net, witness, v) {
            net.command_at(witness, json!({"type":"link_state","pairId":pair,"state":"disconnected"}), 201);
        }
    }
    let effects = net.authority.expire(200 + piik_core::RECOVERY_MS);
    net.deliver(effects);
    links.retain(|&(_, receiver)| receiver != v);
    peer_receivers.remove(&v);
    check_tree(&net, &members[..3], &links, &peer_receivers);
}

#[test]
fn resuming_without_peer_transport_retires_media_and_file_routes_but_keeps_room_reading() {
    let mut net = RoomNetwork::new();
    let [owner, old, resumed] = [(); 3].map(|_| Uuid::new_v4());
    let (owner_id, _) = join(&mut net, owner, None);
    let (participant, credential) = join(&mut net, old, None);
    let room = net.create(owner, RoomAccess::Public, false);
    for socket in [owner, old] {
        browse(&mut net, socket, &room, true);
    }
    let link = pair(&net, old, owner_id).id;
    connect(&mut net, [owner, old], link);
    let picture = publish(&mut net, old, &room, "screen");
    subscribe_screen(&mut net, owner, picture);
    voice(&mut net, old, &room, true);
    let (seq, file) = offer_file(&mut net, old, &room, "sample.bin");
    command(&mut net, owner, json!({"type":"file_receive","roomId":room,
        "messageSeq":seq,"attachmentId":file.id,"enabled":true}));
    assert!(pair(&net, owner, participant).rooms.contains(&room));
    assert!(net.state(owner).files.iter().any(|plan| plan.upstream == Some(participant)));
    // The writer has already performed this operation against the previous endpoints.
    let request = |value: Value| piik_core::wire::Request::parse(&value.to_string()).unwrap();
    let browse_turn = net.authority.handle(owner, request(json!({"type":"browse","roomId":room,
        "active":true,"requestId":"pending-browse"})), 100);
    let input = browse_turn.events.into_iter().find_map(|(_, event)| match event {
        Event::HostInput { input, .. } => Some(input),
        _ => None,
    }).unwrap();
    let old_output = net.host_turn(&room, input);
    assert!(old_output.projection.relay_session_ids.contains(&participant));
    let sync = net.authority.handle(resumed, request(json!({"type":"join","name":"Same reader",
        "credential":credential,"major":piik_core::PRODUCT_VERSION.major,"minor":piik_core::PRODUCT_VERSION.minor,"sessionId":participant,
        })), 101);
    let pending = net.authority.handle(owner, request(json!({"type":"host_output","roomId":room,"output":old_output})), 101);
    assert!(!pending.events.iter().any(|(_, event)| matches!(event, Event::Error { .. } | Event::Reply { result: ReplyResult::Error { .. }, .. } | Event::Reply { room_id: Some(_), .. })));
    net.deliver(pending);
    let effects = net.deliver(sync);
    assert_eq!(effects.events.iter().filter(|(socket, event)| *socket == owner && matches!(event,
        Event::Reply { room_id: Some(_), request_id: id, result: ReplyResult::Done } if id == "pending-browse")).count(), 1);
    assert!(effects.events.iter().any(|(socket, event)| *socket == resumed
        && matches!(event, Event::Welcome {session_id, state, ..} if *session_id == participant && state.pairs.is_empty())));
    for socket in [resumed, owner] {
        let state = net.state(socket);
        assert!(state.pairs.is_empty());
        assert!(state.publications.iter().all(|p| p.session_id != participant));
        assert!(state.voice.iter().all(|v| v.session_id != participant));
        assert!(state.files.iter().all(|f| f.upstream.is_none() && f.downstream.is_empty() && f.source_id.is_none()));
        assert!(state.channel.rooms.iter().any(|r| r.id == room && r.reads() && r.reading));
    }
    assert!(net.peer_request(resumed, &room, ConversationCommand::History { before: None, parts: vec!["inlineImages".into()] }).result.is_ok());
}
#[test]
fn prepared_branch_survives_host_turns_and_ancestor_retirement() {
    for ordering in 0..6 {
        let mut network = RoomNetwork::new();
        let connections: Vec<_> = (0..4).map(|_| Uuid::new_v4()).collect();
        let admitted: Vec<_> = connections
            .iter()
            .map(|c| join(&mut network, *c, None))
            .collect();
        let sessions: Vec<_> = admitted.iter().map(|(s, _)| *s).collect();
        let room = network.create(connections[0], RoomAccess::Public, false);
        for connection in &connections {
            join_room_interests(&mut network, *connection, &room);
        }
        for (from, to) in [(2, 0), (0, 1), (1, 3)] {
            warm_pair(
                &mut network,
                connections[from],
                connections[to],
                sessions[from],
            );
        }
        let relay = 1;
        let source = 2;
        let picture = publish(&mut network, connections[source], &room, "screen");
        for index in [0, relay, 3] {
            command(
                &mut network,
                connections[index],
                json!({"type":"subscribe","publicationId":picture,"enabled":true}),
            );
        }
        let selected: Vec<_> = connections
            .iter()
            .flat_map(|c| {
                network
                    .state(*c)
                    .pairs
                    .iter()
                    .flat_map(|p| {
                        p.incoming
                            .iter()
                            .filter(|f| f.publication_id == picture && f.selected)
                            .map(|f| (*c, p.id, f.id))
                    })
                    .collect::<Vec<_>>()
            })
            .collect();
        for (endpoint, pair, flow) in &selected {
            command(
                &mut network,
                *endpoint,
                json!({"type":"flow_state","pairId":pair,"flowId":flow,"state":"decoded"}),
            );
        }
        // The second room has independent delivery on a shared pair.
        let other_room = network.create(connections[source], RoomAccess::Public, false);
        warm_pair(
            &mut network,
            connections[source],
            connections[relay],
            sessions[source],
        );
        command(
            &mut network,
            connections[0],
            json!({"type":"relay_capacity","roomId":other_room,"capacity":0}),
        );
        let other_picture = publish(&mut network, connections[source], &other_room, "screen");
        command(
            &mut network,
            connections[0],
            json!({"type":"subscribe","publicationId":other_picture,"enabled":true}),
        );
        let sibling_pair = pair(&network, connections[0], sessions[source]);
        let sibling_flow = sibling_pair
            .incoming
            .iter()
            .find(|f| f.publication_id == other_picture)
            .unwrap()
            .id;
        command(
            &mut network,
            connections[0],
            json!({"type":"flow_state","pairId":sibling_pair.id,"flowId":sibling_flow,"state":"decoded"}),
        );

        let candidate = |network: &RoomNetwork, index| {
            network
                .state(connections[index])
                .pairs
                .iter()
                .find_map(|p| {
                    p.incoming
                        .iter()
                        .find(|f| f.publication_id == picture && !f.selected)
                        .map(|f| (p.id, f.id))
                })
                .unwrap()
        };
        let relay_candidate = candidate(&network, relay);
        let leaf_candidate = candidate(&network, 3);
        let incumbent = selected
            .iter()
            .find(|(conn, _, _)| *conn == connections[relay])
            .unwrap()
            .1;
        let link = |net: &mut RoomNetwork, state: &str| {
            command(
                net,
                connections[relay],
                json!({"type":"link_state","pairId":incumbent,"state":state}),
            )
        };
        let proof = |net: &mut RoomNetwork, i: usize, (pair, flow): (Uuid, Uuid), state: &str| {
            command(
                net,
                connections[i],
                json!({"type":"flow_state","pairId":pair,"flowId":flow,"state":state}),
            )
        };
        let adopted = |net: &RoomNetwork| {
            net.state(connections[3]).pairs.iter().any(|p| {
                p.incoming
                    .iter()
                    .any(|f| f.selected && f.id == leaf_candidate.1)
            })
        };
        if ordering == 3 {
            proof(&mut network, relay, relay_candidate, "decoded");
            proof(&mut network, 3, leaf_candidate, "decoded");
            assert!(!adopted(&network));
        }
        link(&mut network, "disconnected");
        if ordering == 3 {
            assert!(adopted(&network));
            continue;
        }
        if ordering == 5 {
            command(
                &mut network,
                connections[relay],
                json!({"type":"relay_capacity","roomId":room,"capacity":0}),
            );
            let candidate_assigned = network
                .state(connections[3])
                .pairs
                .iter()
                .any(|p| p.incoming.iter().any(|f| f.id == leaf_candidate.1));
            assert!(!candidate_assigned);
            assert!(network.state(connections[0]).pairs.iter().any(|p| p
                .incoming
                .iter()
                .any(|f| f.id == sibling_flow && f.selected)));
            continue;
        }
        if ordering == 4 {
            let replacement = Uuid::new_v4();
            let resumed=network.command(replacement,json!({"type":"join","name":"relay","sessionId":sessions[relay],"credential":admitted[relay].1}));
            assert!(resumed.close.contains(&connections[relay]));
            let stale = network.command(
                connections[relay],
                json!({"type":"link_state","pairId":incumbent,"state":"disconnected"}),
            );
            assert!(stale.close.contains(&connections[relay]));
            proof(&mut network, 3, leaf_candidate, "decoded");
            command(
                &mut network,
                replacement,
                json!({"type":"flow_state","pairId":relay_candidate.0,"flowId":relay_candidate.1,"state":"decoded"}),
            );
            assert!(!adopted(&network));
            continue;
        }
        if ordering == 0 {
            link(&mut network, "connected");
        }
        if ordering == 2 {
            link(&mut network, "failed");
        }
        proof(&mut network, relay, relay_candidate, "decoded");
        proof(&mut network, 3, leaf_candidate, "decoded");
        assert_eq!(adopted(&network), ordering != 0, "ordering {ordering}");
        if ordering == 1 {
            link(&mut network, "connected");
            assert!(adopted(&network));
        }
        assert!(network.state(connections[0]).pairs.iter().any(|p| p
            .incoming
            .iter()
            .any(|f| f.id == sibling_flow && f.selected)));
    }
}
#[test]
fn selected_input_disconnection_prepares_alternate_branch() {
    for ordering in 0..12 {
        let mut network = RoomNetwork::new();
        let connections: Vec<_> = (0..5).map(|_| Uuid::new_v4()).collect();
        let admitted: Vec<_> = connections
            .iter()
            .map(|c| join(&mut network, *c, None))
            .collect();
        let sessions: Vec<_> = admitted.iter().map(|(s, _)| *s).collect();
        let room = network.create(connections[0], RoomAccess::Public, false);
        for connection in &connections {
            join_room_interests(&mut network, *connection, &room);
        }
        for (from, to) in [(2, 0), (0, 1), (1, 3), (2, 4)] {
            warm_pair(
                &mut network,
                connections[from],
                connections[to],
                sessions[from],
            );
        }
        let relay = 1;
        let source = 2;
        let picture = publish(&mut network, connections[source], &room, "screen");
        for index in [0, relay, 3, 4] {
            command(
                &mut network,
                connections[index],
                json!({"type":"subscribe","publicationId":picture,"enabled":true}),
            );
        }
        let selected: Vec<_> = connections
            .iter()
            .flat_map(|c| {
                network
                    .state(*c)
                    .pairs
                    .iter()
                    .flat_map(|p| {
                        p.incoming
                            .iter()
                            .filter(|f| f.publication_id == picture && f.selected)
                            .map(|f| (*c, p.id, f.id))
                    })
                    .collect::<Vec<_>>()
            })
            .collect();
        for (endpoint, pair, flow) in &selected {
            command(
                &mut network,
                *endpoint,
                json!({"type":"flow_state","pairId":pair,"flowId":flow,"state":"decoded"}),
            );
        }
        let who = if ordering == 6 {
            connections[relay]
        } else {
            connections[3]
        };
        let healthy = selected
            .iter()
            .find(|(c, _, _)| *c == connections[relay])
            .unwrap();
        let (old_pair, old_id) = selected
            .iter()
            .find(|(c, _, _)| *c == who)
            .map(|(_, p, f)| (*p, *f))
            .unwrap();
        let incoming = |n: &RoomNetwork| {
            n.state(who)
                .pairs
                .iter()
                .flat_map(|p| {
                    p.incoming
                        .iter()
                        .filter(|f| f.publication_id == picture)
                        .map(move |f| (p.id, f.id, f.selected))
                })
                .collect::<Vec<_>>()
        };
        let link = |n: &mut RoomNetwork, state: &str| {
            command(
                n,
                who,
                json!({"type":"link_state","pairId":old_pair,"state":state}),
            )
        };
        if ordering == 3 {
            link(&mut network, "disconnected");
            assert_eq!(incoming(&network), [(old_pair, old_id, true)]);
            continue;
        }
        if ordering == 2 {
            link(&mut network, "disconnected");
        }
        if ordering == 6 {
            command(
                &mut network,
                connections[4],
                json!({"type":"relay_capacity","roomId":room,"capacity":1}),
            );
        }
        let spare = warm_pair(&mut network, connections[4], who, sessions[4]);
        if ordering != 2 && ordering != 6 {
            // The spare's sender is nearer the source than this leaf's parent, so the
            // leaf is compared with it once. Ending that comparison keeps the pair for repair.
            let trial = incoming(&network)
                .into_iter()
                .find(|(pair, _, selected)| *pair == spare && !selected)
                .expect("nearer parent compared")
                .1;
            if matches!(ordering, 7 | 8 | 10 | 11) {
                let upstream = selected.iter().find(|(c, _, _)| *c == connections[4]).unwrap().1;
                let (reporter, first) = if matches!(ordering, 7 | 10) {
                    (connections[source], connections[4])
                } else {
                    (connections[4], connections[source])
                };
                if ordering >= 10 {
                    command(&mut network, first, json!({"type":"link_state","pairId":upstream,"state":"disconnected"}));
                }
                command(&mut network, reporter, json!({"type":"link_state","pairId":upstream,"state":"disconnected"}));
                command(&mut network, who, json!({"type":"flow_state","pairId":spare,"flowId":trial,"state":"switch_ready"}));
                assert!(incoming(&network).contains(&(old_pair, old_id, true)));
                assert!(incoming(&network).contains(&(spare, trial, false)));
                if ordering >= 10 {
                    command(&mut network, first, json!({"type":"link_state","pairId":upstream,"state":"connected"}));
                    assert!(incoming(&network).contains(&(old_pair, old_id, true)));
                    assert!(incoming(&network).contains(&(spare, trial, false)));
                }
                command(&mut network, reporter, json!({"type":"link_state","pairId":upstream,"state":"connected"}));
                assert_eq!(incoming(&network), [(spare, trial, true)]);
                continue;
            }
            command(
                &mut network,
                who,
                json!({"type":"flow_state","pairId":spare,"flowId":trial,"state":"failed"}),
            );
        }
        if ordering == 9 {
            let spare_state = |n: &mut RoomNetwork, state: &str| {
                command(n, who, json!({"type":"link_state","pairId":spare,"state":state}));
            };
            spare_state(&mut network, "disconnected");
            link(&mut network, "disconnected");
            assert_eq!(incoming(&network), [(old_pair, old_id, true)]);
            spare_state(&mut network, "connected");
            assert!(incoming(&network).contains(&(old_pair, old_id, true)));
        }
        if ordering == 4 {
            command(
                &mut network,
                connections[4],
                json!({"type":"relay_capacity","roomId":room,"capacity":0}),
            );
        }
        if ordering != 2 && ordering != 9 {
            assert_eq!(incoming(&network), [(old_pair, old_id, true)]);
            link(&mut network, "disconnected");
        }
        if ordering == 4 {
            assert_eq!(incoming(&network), [(old_pair, old_id, true)]);
            continue;
        }
        let (_, candidate, _) = incoming(&network)
            .into_iter()
            .find(|(p, _, selected)| *p == spare && !selected)
            .expect("observation started replacement");
        if ordering == 6 {
            let downstream = |net: &RoomNetwork| {
                net.state(connections[3])
                    .pairs
                    .iter()
                    .flat_map(|p| {
                        p.incoming
                            .iter()
                            .filter(|f| f.publication_id == picture)
                            .map(move |f| (p.id, *f))
                    })
                    .collect::<Vec<_>>()
            };
            let (pair, child) = downstream(&network)
                .into_iter()
                .find(|(_, f)| !f.selected)
                .unwrap();
            assert_eq!(child.input_flow_id, Some(candidate));
            let ancestor = selected
                .iter()
                .find(|(c, _, _)| *c == connections[0])
                .unwrap()
                .1;
            command(
                &mut network,
                connections[0],
                json!({"type":"link_state","pairId":ancestor,"state":"failed"}),
            );
            assert!(incoming(&network).contains(&(spare, candidate, false)));
            assert!(downstream(&network)
                .iter()
                .any(|(_, f)| f.id == child.id && f.input_flow_id == Some(candidate)));
            command(
                &mut network,
                who,
                json!({"type":"flow_state","pairId":spare,"flowId":candidate,"state":"decoded"}),
            );
            assert!(!incoming(&network).contains(&(spare, candidate, true)));
            command(
                &mut network,
                connections[3],
                json!({"type":"flow_state","pairId":pair,"flowId":child.id,"state":"decoded"}),
            );
            assert!(incoming(&network).contains(&(spare, candidate, true)));
            assert!(downstream(&network).iter().any(|(_, f)| f.selected
                && f.id == child.id
                && f.input_flow_id == Some(candidate)));
            continue;
        }
        if ordering == 0 {
            link(&mut network, "connected");
            assert_eq!(incoming(&network), [(old_pair, old_id, true)]);
        } else if ordering == 5 {
            command(
                &mut network,
                who,
                json!({"type":"flow_state","pairId":spare,"flowId":candidate,"state":"failed"}),
            );
            assert_eq!(incoming(&network), [(old_pair, old_id, true)]);
        } else {
            command(
                &mut network,
                who,
                json!({"type":"flow_state","pairId":spare,"flowId":candidate,"state":"decoded"}),
            );
            assert_eq!(incoming(&network), [(spare, candidate, true)]);
        }
        assert!(network
            .state(healthy.0)
            .pairs
            .iter()
            .any(|p| p.incoming.iter().any(|f| f.id == healthy.2 && f.selected)));
    }
}
#[test]
fn prepared_branch_waits_for_downstream_transport() {
    for ordering in 0..2 {
        let mut network = RoomNetwork::new();
        let connections: Vec<_> = (0..4).map(|_| Uuid::new_v4()).collect();
        let admitted: Vec<_> = connections
            .iter()
            .map(|c| join(&mut network, *c, None))
            .collect();
        let sessions: Vec<_> = admitted.iter().map(|(s, _)| *s).collect();
        let room = network.create(connections[0], RoomAccess::Public, false);
        for connection in &connections {
            join_room_interests(&mut network, *connection, &room);
        }
        for (from, to) in [(2, 0), (0, 1), (1, 3)] {
            warm_pair(
                &mut network,
                connections[from],
                connections[to],
                sessions[from],
            );
        }
        let relay = 1;
        let source = 2;
        let picture = publish(&mut network, connections[source], &room, "screen");
        for index in [0, relay, 3] {
            command(
                &mut network,
                connections[index],
                json!({"type":"subscribe","publicationId":picture,"enabled":true}),
            );
        }
        let selected: Vec<_> = connections
            .iter()
            .flat_map(|c| {
                network
                    .state(*c)
                    .pairs
                    .iter()
                    .flat_map(|p| {
                        p.incoming
                            .iter()
                            .filter(|f| f.publication_id == picture && f.selected)
                            .map(|f| (*c, p.id, f.id))
                    })
                    .collect::<Vec<_>>()
            })
            .collect();
        for (endpoint, pair, flow) in &selected {
            command(
                &mut network,
                *endpoint,
                json!({"type":"flow_state","pairId":pair,"flowId":flow,"state":"decoded"}),
            );
        }
        // The second room has independent delivery on a shared pair.
        let other_room = network.create(connections[source], RoomAccess::Public, false);
        warm_pair(
            &mut network,
            connections[source],
            connections[relay],
            sessions[source],
        );
        command(
            &mut network,
            connections[0],
            json!({"type":"relay_capacity","roomId":other_room,"capacity":0}),
        );
        let other_picture = publish(&mut network, connections[source], &other_room, "screen");
        command(
            &mut network,
            connections[0],
            json!({"type":"subscribe","publicationId":other_picture,"enabled":true}),
        );
        let sibling_pair = pair(&network, connections[0], sessions[source]);
        let sibling_flow = sibling_pair
            .incoming
            .iter()
            .find(|f| f.publication_id == other_picture)
            .unwrap()
            .id;
        command(
            &mut network,
            connections[0],
            json!({"type":"flow_state","pairId":sibling_pair.id,"flowId":sibling_flow,"state":"decoded"}),
        );

        let candidate = |network: &RoomNetwork, index| {
            network
                .state(connections[index])
                .pairs
                .iter()
                .find_map(|p| {
                    p.incoming
                        .iter()
                        .find(|f| f.publication_id == picture && !f.selected)
                        .map(|f| (p.id, f.id))
                })
                .unwrap()
        };
        let relay_candidate = candidate(&network, relay);
        let leaf_candidate = candidate(&network, 3);
        let incumbent = selected
            .iter()
            .find(|(conn, _, _)| *conn == connections[relay])
            .unwrap()
            .1;
        let link = |net: &mut RoomNetwork, state: &str| {
            command(
                net,
                connections[relay],
                json!({"type":"link_state","pairId":incumbent,"state":state}),
            )
        };
        let proof = |net: &mut RoomNetwork, i: usize, (pair, flow): (Uuid, Uuid), state: &str| {
            command(
                net,
                connections[i],
                json!({"type":"flow_state","pairId":pair,"flowId":flow,"state":state}),
            )
        };
        let adopted = |net: &RoomNetwork| {
            net.state(connections[3]).pairs.iter().any(|p| {
                p.incoming
                    .iter()
                    .any(|f| f.selected && f.id == leaf_candidate.1)
            })
        };
        let downstream_link = |n: &mut RoomNetwork, state: &str| {
            command(
                n,
                connections[3],
                json!({"type":"link_state","pairId":leaf_candidate.0,"state":state}),
            )
        };
        proof(&mut network, 3, leaf_candidate, "decoded");
        if ordering == 1 {
            proof(&mut network, relay, relay_candidate, "decoded");
        }
        downstream_link(&mut network, "disconnected");
        link(&mut network, "disconnected");
        if ordering == 0 {
            proof(&mut network, relay, relay_candidate, "decoded");
        }
        assert!(
            !adopted(&network),
            "unavailable downstream candidate committed via ordering {ordering}"
        );
        downstream_link(&mut network, "connected");
        assert!(adopted(&network));
    }
}

#[test]
fn only_the_current_online_peer_witness_retains_a_disconnected_session() {
    for witness_leaves in [false, true] {
        let mut net = RoomNetwork::new();
        let [source, viewer, current, returning] = [(); 4].map(|_| Uuid::new_v4());
        let (a, source_credential) = join(&mut net, source, None);
        let (b, credential) = join(&mut net, viewer, None);
        let host = Uuid::new_v4();
        join(&mut net, host, None);
        let room = net.create(host, RoomAccess::Public, false);
        let screen = publish(&mut net, source, &room, "screen");
        command(
            &mut net,
            viewer,
            json!({"type":"subscribe","publicationId":screen,"enabled":true}),
        );
        let pair = physical_pair(&net, source, b).unwrap();
        connect(&mut net, [source, viewer], pair);
        let effects = net.authority.disconnect(viewer, 200);
        net.deliver(effects);
        let late = 201 + piik_core::RECOVERY_MS;
        let effects = net.authority.expire(late);
        net.deliver(effects);
        assert_eq!(
            physical_pair(&net, source, b),
            Some(pair),
            "online peer retains pair"
        );
        let resume = json!({"type":"join","name":"return","credential":credential,"sessionId":b});
        let effects = net.command_at(returning, resume, late);
        assert!(effects
            .events
            .iter()
            .any(|(_, e)| matches!(e,Event::Welcome{session_id,..} if *session_id==b)));
        connect(&mut net, [source, returning], pair);

        net.command_at(
            current,
            json!({"type":"join","name":"host","credential":source_credential,"sessionId":a}),
            late + 1,
        );
        let disconnected = net.authority.disconnect(returning, late + 2);
        net.deliver(disconnected);
        let report = |state| json!({"type":"link_state","pairId":pair,"state":state});
        net.command_at(current, report("connected"), late + 3);
        if witness_leaves {
            net.command_at(current, json!({"type":"leave"}), late + 4);
        } else {
            net.command_at(current, report("disconnected"), late + 4);
        }
        net.command_at(source, report("connected"), late + 5);
        let expired = net
            .authority
            .expire(late + 3 + piik_core::RECOVERY_MS);
        net.deliver(expired);
        assert!(net.state(host).sessions.iter().all(|s| s.id != b));
    }
}

#[test]
fn offline_viewer_loses_revoked_private_screen_even_while_its_peer_witnesses_it() {
    let mut net = RoomNetwork::new();
    let [host, viewer] = [(); 2].map(|_| Uuid::new_v4());
    let (host_id, _) = join(&mut net, host, None);
    let (viewer_id, credential) = join(&mut net, viewer, None);
    let room = net.create(host, RoomAccess::Private, true);
    let invite = net
        .command(
            host,
            json!({"type":"room_invite","roomId":room,"requestId":"invite"}),
        )
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::Reply {
                result: ReplyResult::Invite { key },
                ..
            } => Some(key),
            _ => None,
        })
        .unwrap();
    command(
        &mut net,
        viewer,
        json!({"type":"enter_room","roomId":room,"inviteKey":invite}),
    );
    let screen = publish(&mut net, host, &room, "screen");
    command(
        &mut net,
        viewer,
        json!({"type":"subscribe","publicationId":screen,"enabled":true}),
    );
    let pair = physical_pair(&net, viewer, host_id).unwrap();
    connect(&mut net, [host, viewer], pair);
    let (_, flow) = screen_input(&net, viewer, host_id, screen).unwrap();
    command(
        &mut net,
        viewer,
        json!({"type":"flow_state","pairId":pair,"flowId":flow.id,"state":"decoded"}),
    );
    let user = net
        .state(host)
        .sessions
        .iter()
        .find(|s| s.id == viewer_id)
        .unwrap()
        .user_id;
    let sends_screen = |net: &RoomNetwork| {
        net.state(host)
            .pairs
            .iter()
            .any(|p| p.id == pair && p.outgoing.iter().any(|flow| flow.publication_id == screen))
    };
    assert!(sends_screen(&net));
    let disconnected = net.authority.disconnect(viewer, 200);
    net.deliver(disconnected);
    let late = 201 + piik_core::RECOVERY_MS;
    let expired = net.authority.expire(late);
    net.deliver(expired);
    assert!(sends_screen(&net));
    net.command_at(
        host,
        json!({"type":"revoke_room_access","roomId":room,"userId":user}),
        late + 1,
    );
    assert!(!sends_screen(&net));
    let returning = Uuid::new_v4();
    net.command_at(
        returning,
        json!({"type":"join","name":"return","credential":credential,"sessionId":viewer_id}),
        late + 2,
    );
    assert!(net
        .state(returning)
        .publications
        .iter()
        .all(|p| p.id != screen));
}

#[test]
fn standalone_forwarding_counts_and_retries_linked_recipients_across_rooms() {
    use piik_core::forwarding::ForwardingBudget;
    let mut net = RoomNetwork::new();
    let [author, relay, app, page] = [(); 4].map(|_| Uuid::new_v4());
    let (source, _) = join(&mut net, author, None);
    let (sender, _) = join(&mut net, relay, None);
    let (web, credential) = join(&mut net, page, None);
    let native = net.command(app, json!({"type":"join","name":"App","credential":credential,"appForwardingLimit":1}))
        .events.into_iter().find_map(|(_, event)| match event {
            Event::Welcome { session_id, .. } => Some(session_id), _ => None,
        }).unwrap();
    for (left, right, left_id) in [(author,relay,source), (relay,app,sender), (relay,page,sender)] {
        warm_pair(&mut net, left, right, left_id);
    }
    let mut budget = ForwardingBudget::default();
    let mut branches = Vec::new();
    for (socket, peer) in [(app, native), (page, web)] {
        let room = net.create(author, RoomAccess::Public, false);
        browse(&mut net, relay, &room, true);
        let (seq, file) = offer_file(&mut net, author, &room, "file");
        command(&mut net, socket, json!({"type":"file_receive","roomId":room,"messageSeq":seq,"attachmentId":file.id,"enabled":true}));
        assert_eq!(net.state(socket).files.iter().find(|p| p.attachment.id == file.id).unwrap().upstream, Some(sender));
        branches.push((room, file.id, peer));
        if socket == app {
            assert!(budget.apply(Some(1), &mut net.state(relay).clone()).is_empty());
        }
    }
    let mut raw = net.state(relay).clone();
    assert!(raw.linked_forwarding.is_none());
    let offered = |s: &piik_core::wire::Snapshot| branches.iter().filter(|(_, id, peer)|
        s.files.iter().any(|p| p.attachment.id == *id && p.downstream.contains(peer))).count();
    assert_eq!(offered(&raw), 2);
    let f = budget.apply(Some(1), &mut raw);
    assert_eq!(offered(&raw), 1, "same account alone grants no quota sharing");
    assert_eq!(f.len(), 1);
    command(&mut net, relay, serde_json::to_value(&f[0]).unwrap());
    assert_eq!(offered(&net.state(relay)), 1);
    command(&mut net, page, json!({"type":"set_helper","helperSessionId":native}));
    let wake = budget.apply(Some(1), &mut net.state(relay).clone());
    assert_eq!(wake.len(), 1);
    assert_eq!(serde_json::to_value(&wake[0]).unwrap(), json!({"type":"forwarding_available","roomId":branches[1].0,"kind":"file"}));
    assert!(budget.apply(Some(1), &mut net.state(relay).clone()).is_empty());
    command(&mut net, relay, serde_json::to_value(&wake[0]).unwrap());
    let mut linked = net.state(relay).clone();
    assert_eq!(linked.recipient_owners.get(&web), Some(&native));
    assert_eq!(offered(&linked), 2);
    assert!(budget.apply(Some(1), &mut linked).is_empty());
    assert_eq!(offered(&linked), 2, "both physical grants to one approved recipient survive");
    command(&mut net, page, json!({"type":"set_helper","helperSessionId":null}));
    let mut split = net.state(relay).clone();
    assert_eq!(budget.apply(Some(1), &mut split).len(), 1);
    assert_eq!(offered(&split), 1);
}

#[test]
fn binding_a_page_to_its_source_app_retries_a_refused_external_copy() {
    for refuse in [false, true] {
        let mut net = RoomNetwork::new();
        let [app, page, left, right] = [(); 4].map(|_| Uuid::new_v4());
        let (_, credential) = join(&mut net, page, None);
        let source = net.command(app, json!({
            "type":"join","name":"App","credential":credential,"appForwardingLimit":null
        })).events.into_iter().find_map(|(_, event)| match event {
            Event::Welcome { session_id, .. } => Some(session_id),
            _ => None,
        }).unwrap();
        join(&mut net, left, None);
        join(&mut net, right, None);
        for viewer in [left, right, page] {
            warm_pair(&mut net, app, viewer, source);
        }
        let room = net.create(app, RoomAccess::Public, false);
        for socket in [app, left, right, page] {
            browse(&mut net, socket, &room, true);
        }
        let screen = publish(&mut net, app, &room, "screen");
        let mut budget = piik_core::forwarding::ForwardingBudget::default();
        let mut playing = Vec::new();
        for viewer in [left, right, page] {
            subscribe_screen(&mut net, viewer, screen);
            let (edge, flow) = screen_input(&net, viewer, source, screen).unwrap();
            assert!(flow.selected && flow.input_flow_id.is_none());
            assert!(budget.apply(None, &mut net.state(app).clone()).is_empty());
            if viewer != page {
                command(&mut net, viewer, json!({"type":"flow_state","pairId":edge,"flowId":flow.id,"state":"decoded"}));
                playing.push((viewer, edge, flow.id));
            }
        }
        let (edge, old) = screen_input(&net, page, source, screen).unwrap();
        let pending = budget.pending_screen_copy().unwrap();
        assert_eq!((pending.pair_id, pending.flow_id), (edge, old.id));
        assert!(budget.resolve_screen_copy(pending, !refuse));
        let reports = budget.apply(None, &mut net.state(app).clone());
        if refuse {
            assert_eq!(reports.len(), 1);
            let report = serde_json::to_value(&reports[0]).unwrap();
            assert_eq!(report["state"], "capacity_unavailable");
            command(&mut net, app, report);
            assert!(screen_input(&net, page, source, screen).is_none());
            assert_eq!(physical_pair(&net, page, source), Some(edge));
        } else {
            assert!(reports.is_empty());
        }

        command(&mut net, page, json!({"type":"set_helper","helperSessionId":source}));
        let group = net.state(page).linked_forwarding.as_ref().unwrap();
        assert_eq!(group.app_session_id, source);
        assert_eq!(group.limit, None);
        let (link, local) = screen_input(&net, page, source, screen)
            .expect("the same subscription now needs no external copy");
        assert_eq!(link, edge);
        assert!(local.selected && net.state(app).linked_outputs.local_media.contains(&local.id));
        for (viewer, link, id) in playing {
            let (current, flow) = screen_input(&net, viewer, source, screen).unwrap();
            assert_eq!((current, flow.id, flow.selected), (link, id, true));
        }
    }
}

#[test]
fn activity_scope_does_not_rebuild_unused_app_bridges_while_a_link_is_pending() {
    for screen_first in [false, true] {
        let mut net = RoomNetwork::new();
        net.authority.set_standby_scope(piik_core::StandbyScope::Activity);
        let [host, viewer, source_app, viewer_app] = [(); 4].map(|_| Uuid::new_v4());
        let (source, host_credential) = join(&mut net, host, None);
        let (_, viewer_credential) = join(&mut net, viewer, None);
        let (helper, _) = join(&mut net, viewer_app, Some(&viewer_credential));
        command(&mut net, viewer, json!({"type":"set_helper","helperSessionId":helper}));
        let room = net.create(host, RoomAccess::Public, false);
        for socket in [host, viewer] {
            browse(&mut net, socket, &room, true);
        }

        if screen_first {
            let (app, _) = join(&mut net, source_app, Some(&host_credential));
            command(&mut net, host, json!({"type":"set_helper","helperSessionId":app}));
            let screen = publish(&mut net, source_app, &room, "screen");
            subscribe_screen(&mut net, viewer, screen);
            let local = pair(&net, host, app).id;
            connect(&mut net, [host, source_app], local);
            assert!(physical_pair(&net, source_app, helper).is_some());
        } else {
            for socket in [host, viewer] {
                voice(&mut net, socket, &room, true);
                publish(&mut net, socket, &room, "voice");
            }
            let direct = pair(&net, viewer, source).id;
            connect(&mut net, [host, viewer], direct);
            assert!(physical_pair(&net, viewer, helper).is_some());
        }
        // Confirming this speculative link used to discard it and request it again.
        assert!(physical_pair(&net, host, helper).is_none());
    }
}

#[test]
fn a_relay_that_starts_watching_must_keep_a_path_to_its_viewer() {
    helper_transition(None, false, false);
    for proof in ["forwardable", "decoded"] {
        for live in [false, true] {
            helper_transition(Some(proof), live, false);
        }
    }
}

#[test]
fn an_existing_external_input_stays_live_when_the_relay_starts_watching() {
    helper_transition(Some("decoded"), true, true);
}

fn helper_transition(proof: Option<&str>, live: bool, external: bool) {
    let mut net = RoomNetwork::new();
    let [host, page, app, viewer, left, right] = [(); 6].map(|_| Uuid::new_v4());
    let (origin, _) = join(&mut net, host, None);
    let (display, credential) = join(&mut net, page, None);
    let (helper, _) = join(&mut net, app, Some(&credential));
    let (destination, _) = join(&mut net, viewer, None);
    let (a, _) = join(&mut net, left, None);
    let (b, _) = join(&mut net, right, None);
    // A short route through the linked App can only present to its own page.
    // The longer path into that page has already proved connectivity.
    for (from, to, sender) in [
        (host, app, origin), (app, page, helper), (page, viewer, display),
        (host, left, origin), (left, right, a), (right, page, b),
    ] {
        if external && from == app { continue; }
        warm_pair(&mut net, from, to, sender);
    }
    let room = net.create(host, RoomAccess::Public, false);
    command(&mut net, page, json!({"type":"set_helper","helperSessionId":helper}));
    for reader in [page, left, right, viewer] {
        browse(&mut net, reader, &room, true);
    }
    let screen = publish(&mut net, host, &room, "screen");
    subscribe_screen(&mut net, viewer, screen);
    let graph = |net: &mut RoomNetwork| topology(net, host, &room, Some(screen));
    let before = graph(&mut net);
    assert!(before.screen.unwrap().edges.iter().any(|e| e.selected && e.receiver == destination),
        "downstream never assigned");
    let mut old = None;
    if let Some(proof) = proof {
        let via_app = [(app, origin, "forwardable"), (page, helper, proof)];
        let via_readers = [(left, origin, "decoded"), (right, a, "decoded"), (page, b, proof)];
        let upstream = if external { &via_readers[..] } else { &via_app[..] };
        for (socket, sender, state) in upstream.iter().copied().chain(live.then_some((viewer, display, "decoded"))) {
            let (pair, flow) = screen_input(&net, socket, sender, screen).unwrap();
            if external && socket == viewer { old = Some(flow.id); }
            command(&mut net, socket, json!({"type":"flow_state","pairId":pair,"flowId":flow.id,"state":state}));
        }
    }
    subscribe_screen(&mut net, page, screen);
    let after = graph(&mut net);
    for (u, v) in [(origin, a), (a, b), (b, display), (display, destination)] {
        assert!(after.pairs.iter().any(|p| p.confirmed &&
            ((p.first, p.second) == (u, v) || (p.first, p.second) == (v, u))), "missing alternate hop");
    }
    let edges = after.screen.unwrap().edges;
    assert!(edges.iter().any(|e| e.receiver == display && e.selected));
    assert!(net.state(viewer).subscriptions.contains(&screen));
    assert!(edges.iter().any(|e| e.receiver == destination && e.selected),
        "the downstream subscription lost its route despite a confirmed non-presentation path");
    if let Some(old) = old {
        assert_eq!(screen_input(&net, viewer, display, screen).unwrap().1.id, old);
    }
    assert!(!edges.iter().any(|e| e.receiver == display && e.presentation && e.selected));
}

#[test]
fn a_subscription_requested_during_an_interruption_starts_after_both_ends_recover() {
    for (kind, first) in [("screen", "viewer"), ("screen", "source"), ("voice", "viewer"), ("voice", "source")] {
        let mut net = RoomNetwork::new();
        let [source, viewer] = std::array::from_fn(|_| Uuid::new_v4());
        let [s, _] = [source, viewer].map(|id| join(&mut net, id, None).0);
        let room = net.create(source, RoomAccess::Public, false);
        for id in [source, viewer] {
            join_room_interests(&mut net, id, &room);
        }
        if kind == "voice" { voice(&mut net, viewer, &room, false); }
        let link = warm_pair(&mut net, source, viewer, s);
        let publication = publish(&mut net, source, &room, kind);
        for who in [viewer, source] {
            command(&mut net, who, json!({"type":"link_state","pairId":link,"state":"disconnected"}));
        }
        if kind == "voice" { voice(&mut net, viewer, &room, true); } else { subscribe_screen(&mut net, viewer, publication); }
        let ends = if first == "viewer" { [viewer, source] } else { [source, viewer] };
        let received = |net: &RoomNetwork| pair(net, viewer, s).incoming.iter()
            .any(|f| f.publication_id == publication && f.selected);
        assert!(!received(&net));
        command(&mut net, ends[0], json!({"type":"link_state","pairId":link,"state":"connected"}));
        assert!(!received(&net), "{kind}, only {first} restored");
        command(&mut net, ends[1], json!({"type":"link_state","pairId":link,"state":"connected"}));
        assert!(received(&net), "{kind}, {first} reports first");
    }
}
