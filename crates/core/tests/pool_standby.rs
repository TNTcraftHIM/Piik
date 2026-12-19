#![cfg(feature = "sqlite")]

mod support;

use piik_core::wire::ReplyResult;
use piik_core::{

    wire::{AudienceState, Event, FlowBinding, PairInfo, RoomAccess},
    Effects,
};
use serde_json::{json, Value};
use support::RoomNetwork;
use uuid::Uuid;

fn command(net: &mut RoomNetwork, socket: Uuid, request: Value) {
    accepted(net.command(socket, request));
}

fn accepted(effects: Effects) {
    let error = effects.events.iter().find_map(|(_, event)| match event {
        Event::Error { code, .. } | Event::Reply { result: ReplyResult::Error { code }, .. } => Some(code),
        _ => None,
    });
    assert!(error.is_none(), "command rejected: {error:?}");
}

fn join(net: &mut RoomNetwork, socket: Uuid, name: &str) -> Uuid {
    net.command(socket, json!({"type":"join","name":name}))
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::Welcome { session_id, .. } => Some(session_id),
            _ => None,
        })
        .expect("joined channel")
}

fn pair(net: &RoomNetwork, socket: Uuid, peer: Uuid) -> Option<&PairInfo> {
    net.state(socket)
        .pairs
        .iter()
        .find(|pair| pair.peer_id == peer)
}

fn confirm(net: &mut RoomNetwork, endpoints: [(Uuid, Uuid); 2]) -> Uuid {
    let [(a, a_id), (b, b_id)] = endpoints;
    let pending = pair(net, a, b_id)
        .expect("pair assigned to the first endpoint")
        .id;
    assert_eq!(
        pair(net, b, a_id).expect("pair assigned to the peer").id,
        pending
    );
    for socket in [a, b] {
        command(
            net,
            socket,
            json!({"type":"link_state","pairId":pending,"state":"connected"}),
        );
    }
    pending
}

fn idle(net: &RoomNetwork, socket: Uuid) {
    let state = net.state(socket);
    assert!(state.pairs.iter().all(|pair| {
        pair.rooms.is_empty() && pair.incoming.is_empty() && pair.outgoing.is_empty()
    }));
    assert!(state.files.is_empty() && state.watch_bytes.is_empty());
}

fn read_room(net: &mut RoomNetwork, socket: Uuid, room: &str, reading: bool) {
    command(
        net,
        socket,
        json!({"type":"browse","roomId":room,"active":reading}),
    );
    let room = net
        .state(socket)
        .channel
        .rooms
        .iter()
        .find(|entry| entry.id == room)
        .unwrap();
    assert_eq!(room.reading, reading);
}

fn invite(net: &mut RoomNetwork, owner: Uuid, reader: Uuid, room: &str) {
    let key = net
        .command(owner, json!({"type":"room_invite","roomId":room,"requestId":"invite"}))
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::Reply { room_id: Some(_), result: ReplyResult::Invite { key }, .. } => Some(key),
            _ => None,
        })
        .expect("owner invited a room reader");
    command(
        net,
        reader,
        json!({"type":"enter_room","roomId":room,"inviteKey":key}),
    );
}

fn screen(net: &mut RoomNetwork, socket: Uuid, room: &str) -> Uuid {
    let id = Uuid::new_v4();
    command(
        net,
        socket,
        json!({"type":"publish","publication":{"id":id,"roomId":room,"kind":"screen",
        "source":{"kind":"screen","name":null},"videoSettings":{
            "ceiling":{"resolution":{"width":1280,"height":720},
                "maxFramerate":30,"maxBitrate":2500000},
            "degradationPreference":"balanced"
        }}}),
    );
    id
}

fn subscribe(net: &mut RoomNetwork, socket: Uuid, publication: Uuid, enabled: bool) {
    command(
        net,
        socket,
        json!({"type":"subscribe","publicationId":publication,"enabled":enabled}),
    );
}

fn screen_input(
    net: &RoomNetwork,
    socket: Uuid,
    peer: Uuid,
    picture: Uuid,
) -> Option<(Uuid, FlowBinding)> {
    let pair = pair(net, socket, peer)?;
    let flow = pair
        .incoming
        .iter()
        .find(|flow| flow.publication_id == picture)?;
    Some((pair.id, *flow))
}

#[test]
fn proven_lobby_pair_survives_signaling_recovery_until_the_session_exits() {
    let mut net = RoomNetwork::new();
    let [first, second, resumed] = [(); 3].map(|_| Uuid::new_v4());
    let a = join(&mut net, first, "First");
    let (b, credential) = net
        .command(second, json!({"type":"join","name":"Second"}))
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
        .unwrap();
    let kept = confirm(&mut net, [(first, a), (second, b)]);
    let effects = net.authority.disconnect(second, 101);
    net.deliver(effects);
    assert_eq!(pair(&net, first, b).map(|p| p.id), Some(kept));
    idle(&net, first);
    accepted(net.command_at(
        resumed,
        json!({"type":"join","name":"Second","credential":credential,"sessionId":b}),
        102,
    ));
    assert_eq!(pair(&net, resumed, a).map(|p| p.id), Some(kept));
    assert_eq!(confirm(&mut net, [(first, a), (resumed, b)]), kept);
    command(&mut net, resumed, json!({"type":"leave"}));
    assert!(pair(&net, first, b).is_none());
}

#[test]
fn an_unconfirmed_lobby_attempt_is_released_when_signaling_disconnects() {
    let mut net = RoomNetwork::new();
    let [first, second] = [(); 2].map(|_| Uuid::new_v4());
    join(&mut net, first, "First");
    let b = join(&mut net, second, "Second");
    let attempt = pair(&net, first, b).unwrap().id;
    command(
        &mut net,
        first,
        json!({"type":"link_state","pairId":attempt,"state":"connected"}),
    );
    let effects = net.authority.disconnect(second, 101);
    net.deliver(effects);
    assert!(pair(&net, first, b).is_none());
}

#[test]
fn confirming_an_unchanged_lobby_pair_keeps_both_snapshot_forms_quiet() {
    let mut net = RoomNetwork::new();
    let [a, b, observer] = [(); 3].map(|_| Uuid::new_v4());
    join(&mut net, a, "First");
    let peer = join(&mut net, b, "Second");
    accepted(net.command(observer, json!({
        "type": "join", "name": "Conversation", "snapshotForm": "conversation", "canUsePeerTransport": false
    })));
    let id = pair(&net, a, peer).unwrap().id;
    for socket in [a, b] {
        let effects = net.command(socket, json!({"type":"link_state","pairId":id,"state":"connected"}));
        assert!(effects.events.iter().all(|(_, event)|
            !matches!(event, Event::State { .. } | Event::ConversationState { .. })));
        accepted(effects);
    }
    let leave = net.command(b, json!({"type":"leave"}));
    assert!(leave.events.iter().any(|(socket, event)| *socket == observer
        && matches!(event, Event::ConversationState { state } if state.sessions.iter().all(|session| session.id != peer))));
    accepted(leave);
    assert!(pair(&net, a, peer).is_none());
}

#[test]
fn confirmation_preserves_a_pending_pair_for_idle_growth() {
    let mut net = RoomNetwork::new();
    let mut peers = ["A", "B", "C", "D"].map(|name| {
        let socket = Uuid::new_v4();
        (socket, join(&mut net, socket, name))
    });
    peers.sort_by_key(|peer| peer.1);
    let [a, b, c, d] = peers;
    let failed = pair(&net, a.0, b.1).unwrap().id;
    command(&mut net, a.0, json!({"type":"link_state","pairId":failed,"state":"failed"}));
    for ends in [[a, c], [a, d], [b, c]] {
        confirm(&mut net, ends);
    }
    let pending_id = pair(&net, c.0, d.1).unwrap().id;
    let id = pair(&net, b.0, d.1).unwrap().id;
    let connected = json!({"type":"link_state","pairId":id,"state":"connected"});
    command(&mut net, b.0, connected.clone());
    let effects = net.command(d.0, connected);
    let recipients: std::collections::BTreeSet<_> = effects.events.iter()
        .filter_map(|(target, event)| matches!(event, Event::State { .. }).then_some(*target)).collect();
    assert!(recipients.is_empty());
    accepted(effects);
    assert_eq!(pair(&net, c.0, d.1).unwrap().id, pending_id);
    assert_eq!(pair(&net, d.0, c.1).unwrap().id, pending_id);
}

#[test]
fn lobby_probes_each_newcomer_at_once_without_business_grants() {
    let mut net = RoomNetwork::new();
    let [a, b, c] = [(); 3].map(|_| Uuid::new_v4());
    let a_id = join(&mut net, a, "First");
    assert!(net.state(a).pairs.is_empty());
    let b_id = join(&mut net, b, "Second");
    let pending = pair(&net, a, b_id)
        .expect("two lobby peers get an initial probe")
        .id;

    let c_id = join(&mut net, c, "Third");
    assert!(
        pair(&net, c, a_id).is_some() || pair(&net, c, b_id).is_some(),
        "a newcomer is probed while another probe is in flight"
    );
    for socket in [a, b, c] {
        assert!(net.state(socket).channel.rooms.is_empty());
        idle(&net, socket);
    }
    assert_eq!(confirm(&mut net, [(a, a_id), (b, b_id)]), pending);
    assert!(pair(&net, c, a_id).is_some() || pair(&net, c, b_id).is_some());
    assert!(pair(&net, a, c_id).is_some() || pair(&net, b, c_id).is_some());
    for socket in [a, b, c] {
        idle(&net, socket);
    }
}

#[test]
fn unrelated_room_standby_confirms_while_another_attempt_waits_and_a_screen_plays() {
    let mut net = RoomNetwork::new();
    let [owner, viewer, quiet_owner, quiet_reader, new_owner, new_reader] =
        [(); 6].map(|_| Uuid::new_v4());
    let source = join(&mut net, owner, "Source");
    let viewer_id = join(&mut net, viewer, "Viewer");
    let playing = net.create(owner, RoomAccess::Public, false);
    read_room(&mut net, viewer, &playing, true);
    let picture = screen(&mut net, owner, &playing);
    subscribe(&mut net, viewer, picture, true);
    let pair_id = confirm(&mut net, [(owner, source), (viewer, viewer_id)]);
    let (_, flow) = screen_input(&net, viewer, source, picture).unwrap();
    command(
        &mut net,
        viewer,
        json!({"type":"flow_state","pairId":pair_id,"flowId":flow.id,"state":"decoded"}),
    );
    let incumbent = screen_input(&net, viewer, source, picture).unwrap();
    assert!(incumbent.1.selected);

    let quiet_host = join(&mut net, quiet_owner, "Quiet room owner");
    let quiet_guest = join(&mut net, quiet_reader, "Quiet room reader");
    let quiet_room = net.create(quiet_owner, RoomAccess::Public, false);
    read_room(&mut net, quiet_reader, &quiet_room, true);
    let silent = pair(&net, quiet_reader, quiet_host).unwrap().id;

    let new_host = join(&mut net, new_owner, "New room owner");
    let new_guest = join(&mut net, new_reader, "New room reader");
    let new_room = net.create(new_owner, RoomAccess::Public, false);
    read_room(&mut net, new_reader, &new_room, true);
    let admitted = confirm(&mut net, [(new_owner, new_host), (new_reader, new_guest)]);
    assert_eq!(pair(&net, new_reader, new_host).unwrap().id, admitted);
    assert_eq!(pair(&net, quiet_owner, quiet_guest).unwrap().id, silent);
    assert_eq!(pair(&net, quiet_reader, quiet_host).unwrap().id, silent);
    idle(&net, new_owner);
    idle(&net, new_reader);
    assert_eq!(screen_input(&net, viewer, source, picture), Some(incumbent));
    assert!(net.state(owner).publications.iter().any(|item| {
        item.id == picture
            && item.audience.iter().any(|viewer| {
                viewer.session_id == viewer_id && viewer.state == AudienceState::Active
            })
    }));
}

#[test]
fn chat_readers_reuse_a_confirmed_pair_and_room_exit_preserves_other_uses() {
    let mut net = RoomNetwork::new();
    let [owner, reader] = [(); 2].map(|_| Uuid::new_v4());
    let source = join(&mut net, owner, "Owner");
    let recipient = join(&mut net, reader, "Reader");
    let first = net.create(owner, RoomAccess::Public, false);
    let second = net.create(owner, RoomAccess::Public, false);
    for room in [&first, &second] {
        read_room(&mut net, owner, room, true);
        read_room(&mut net, reader, room, true);
    }
    for socket in [owner, reader] {
        idle(&net, socket);
        let state = net.state(socket);
        assert!(state.publications.is_empty() && state.voice.is_empty());
    }
    let standby = confirm(&mut net, [(owner, source), (reader, recipient)]);

    let picture = screen(&mut net, owner, &second);
    subscribe(&mut net, reader, picture, true);
    let reused = pair(&net, reader, source).unwrap();
    assert_eq!(reused.id, standby);
    let flow = reused
        .incoming
        .iter()
        .find(|flow| flow.publication_id == picture)
        .expect("the confirmed standby pair can prepare a screen")
        .id;
    command(
        &mut net,
        reader,
        json!({"type":"flow_state","pairId":standby,"flowId":flow,"state":"decoded"}),
    );

    read_room(&mut net, reader, &first, false);
    let retained = pair(&net, reader, source).unwrap();
    assert_eq!(retained.id, standby);
    assert!(retained
        .incoming
        .iter()
        .any(|binding| binding.id == flow && binding.selected));
    assert!(net.state(owner).publications.iter().any(|item| {
        item.id == picture
            && item.audience.iter().any(|viewer| {
                viewer.session_id == recipient && viewer.state == AudienceState::Active
            })
    }));

    subscribe(&mut net, reader, picture, false);
    read_room(&mut net, reader, &second, false);
    assert_eq!(pair(&net, reader, source).unwrap().id, standby);
    idle(&net, reader);
}

#[test]
fn forwarding_off_can_hold_standby_hops_and_refuses_third_party_delivery() {
    let mut net = RoomNetwork::new();
    let [owner, helper, viewer] = [(); 3].map(|_| Uuid::new_v4());
    let source = join(&mut net, owner, "Source");
    let reader = join(&mut net, helper, "Reader");
    let room = net.create(owner, RoomAccess::Private, true);
    invite(&mut net, owner, helper, &room);
    read_room(&mut net, helper, &room, true);
    command(
        &mut net,
        helper,
        json!({"type":"relay_capacity","roomId":room,"capacity":0}),
    );
    let upstream = confirm(&mut net, [(owner, source), (helper, reader)]);

    let recipient = join(&mut net, viewer, "Viewer");
    invite(&mut net, owner, viewer, &room);
    read_room(&mut net, viewer, &room, true);
    if let Some(direct) = pair(&net, viewer, source).map(|pair| pair.id) {
        command(
            &mut net,
            viewer,
            json!({"type":"link_state","pairId":direct,"state":"failed"}),
        );
    }
    let downstream = confirm(&mut net, [(helper, reader), (viewer, recipient)]);
    idle(&net, helper);

    let picture = screen(&mut net, owner, &room);
    subscribe(&mut net, viewer, picture, true);
    let watch = Uuid::new_v4();
    command(
        &mut net,
        owner,
        json!({"type":"start_watch","roomId":room,"id":watch,
            "source":{"kind":"media","url":"https://example.com/movie.mp4"},
            "playback":{"timeline":"media","position":0,"paused":false,"rate":1,"anchorTime":100},
            "byteSource":{"sessionId":source,"resourceId":Uuid::new_v4(),"format":"file"}}),
    );
    command(
        &mut net,
        viewer,
        json!({"type":"join_watch","roomId":room,"id":watch,"mode":"peer"}),
    );
    assert_eq!(pair(&net, helper, source).unwrap().id, upstream);
    assert_eq!(pair(&net, helper, recipient).unwrap().id, downstream);
    assert!(net.state(viewer).subscriptions.contains(&picture));
    assert!(net
        .state(viewer)
        .pairs
        .iter()
        .all(|pair| pair.incoming.is_empty()));
    let waiting = &net.state(viewer).watch_bytes[0];
    assert!(waiting.receiving && waiting.upstream.is_none());
    idle(&net, helper);

    command(
        &mut net,
        helper,
        json!({"type":"relay_capacity","roomId":room,"capacity":1}),
    );
    let forwarded = &net.state(helper).watch_bytes[0];
    assert_eq!(forwarded.upstream, Some(source));
    assert_eq!(forwarded.downstream, [recipient]);
    assert_eq!(net.state(viewer).watch_bytes[0].upstream, Some(reader));
    assert_eq!(pair(&net, helper, source).unwrap().id, upstream);
    assert_eq!(pair(&net, helper, recipient).unwrap().id, downstream);
}

#[test]
fn another_private_screen_connects_while_existing_room_flows_keep_their_pairs() {
    const EXISTING_VIEWERS: usize = 64;
    const VIEWERS_PER_ROOM: usize = 8;
    let mut net = RoomNetwork::new();
    let owner = Uuid::new_v4();
    let source = join(&mut net, owner, "Source");
    let mut active = Vec::new();
    for first in (0..EXISTING_VIEWERS).step_by(VIEWERS_PER_ROOM) {
        let room = net.create(owner, RoomAccess::Private, true);
        let picture = screen(&mut net, owner, &room);
        command(
            &mut net,
            owner,
            json!({"type":"set_screen_direct_limit","publicationId":picture,"limit":VIEWERS_PER_ROOM}),
        );
        for _ in first..(first + VIEWERS_PER_ROOM).min(EXISTING_VIEWERS) {
            let viewer = Uuid::new_v4();
            let recipient = join(&mut net, viewer, "Viewer");
            invite(&mut net, owner, viewer, &room);
            subscribe(&mut net, viewer, picture, true);
            let pair_id = confirm(&mut net, [(owner, source), (viewer, recipient)]);
            let (_, flow) = screen_input(&net, viewer, source, picture)
                .expect("private screen prepares on the confirmed pair");
            command(
                &mut net,
                viewer,
                json!({"type":"flow_state","pairId":pair_id,"flowId":flow.id,"state":"decoded"}),
            );
            let binding = screen_input(&net, viewer, source, picture).unwrap();
            active.push((viewer, picture, binding));
        }
    }

    let viewer = Uuid::new_v4();
    let recipient = join(&mut net, viewer, "New viewer");
    let room = net.create(owner, RoomAccess::Private, true);
    let picture = screen(&mut net, owner, &room);
    invite(&mut net, owner, viewer, &room);
    subscribe(&mut net, viewer, picture, true);
    let admitted = pair(&net, viewer, source)
        .expect("the new room's authorized screen needs its own pair")
        .id;
    assert!(screen_input(&net, viewer, source, picture).is_none());
    for socket in [owner, viewer] {
        accepted(net.command(
            socket,
            json!({"type":"link_state","pairId":admitted,"state":"connected"}),
        ));
    }
    let (pair_id, flow) =
        screen_input(&net, viewer, source, picture).expect("confirmed pair wakes the room");
    assert_eq!(pair_id, admitted);
    accepted(net.command(
        viewer,
        json!({"type":"flow_state","pairId":admitted,"flowId":flow.id,"state":"decoded"}),
    ));
    assert!(net.state(owner).pairs.len() > EXISTING_VIEWERS);
    accepted(net.command(viewer, json!({"type":"leave"})));
    assert!(pair(&net, owner, recipient).is_none());
    for (socket, publication, binding) in active {
        assert_eq!(
            screen_input(&net, socket, source, publication),
            Some(binding)
        );
    }
}

#[test]
fn text_participant_can_read_without_spending_a_peer_slot() {
    let mut net = RoomNetwork::new();
    let [source, viewer, text] = [(); 3].map(|_| Uuid::new_v4());
    let source_id = join(&mut net, source, "Source");
    let viewer_id = join(&mut net, viewer, "Viewer");
    let room = net.create(source, RoomAccess::Public, false);
    read_room(&mut net, viewer, &room, true);
    let direct = confirm(&mut net, [(source, source_id), (viewer, viewer_id)]);
    // Same join capabilities and browse payload as the shipped Node SDK.
    command(&mut net, text, json!({"type":"join","name":"Reader","canUsePeerTransport":false}));
    let lobby = net.state(text).pairs.len();
    read_room(&mut net, text, &room, true);
    let browsing = net.state(text).pairs.len();
    let picture = screen(&mut net, source, &room);
    subscribe(&mut net, viewer, picture, true);
    let (pair_id, flow) = screen_input(&net, viewer, source_id, picture).unwrap();
    assert_eq!(pair_id, direct);
    command(&mut net, viewer, json!({"type":"flow_state","pairId":direct,"flowId":flow.id,"state":"decoded"}));
    let during_screen = net.state(text).pairs.len();
    command(&mut net, viewer, json!({"type":"link_state","pairId":direct,"state":"failed"}));
    let after_direct_failure = net.state(text).pairs.len();
    assert_eq!([lobby, browsing, during_screen, after_direct_failure], [0; 4]);
}

#[test]
fn confirmed_business_chord_reuses_only_its_transport_after_last_use() {
    use piik_core::host::{TransitMode, TransitPolicy};
    let mut net = RoomNetwork::new();
    net.authority.set_transit_policy(TransitPolicy {
        screen: TransitMode::Off, voice: TransitMode::Auto, files: TransitMode::Required,
    });
    let mut endpoints = ["one", "two", "three", "four"].map(|name| {
        let socket = Uuid::new_v4();
        let session = join(&mut net, socket, name);
        (socket, session)
    });
    endpoints.sort_by_key(|entry| entry.1);
    for i in 0..endpoints.len() {
        confirm(&mut net, [endpoints[i], endpoints[(i + 1) % endpoints.len()]]);
    }
    let [(owner, source), (viewer, recipient)] = [endpoints[1], endpoints[3]];
    let lobby_id = pair(&net, owner, recipient).unwrap().id;
    let room = net.create(owner, RoomAccess::Public, false);
    read_room(&mut net, viewer, &room, true);
    let first = screen(&mut net, owner, &room);
    subscribe(&mut net, viewer, first, true);
    let physical = confirm(&mut net, [(owner, source), (viewer, recipient)]);
    let (first_pair, first_flow) = screen_input(&net, viewer, source, first).unwrap();
    assert_eq!(first_pair, physical);
    assert_eq!(physical, lobby_id);
    command(&mut net, viewer, json!({"type":"flow_state","pairId":physical,"flowId":first_flow.id,"state":"decoded"}));
    command(&mut net, owner, json!({"type":"unpublish","publicationId":first}));
    read_room(&mut net, viewer, &room, false);
    for (socket, peer) in [(owner, recipient), (viewer, source)] {
        let retained = pair(&net, socket, peer).expect("the confirmed redundant chord survives the last business grant");
        assert_eq!(retained.id, physical);
        assert!(retained.rooms.is_empty() && retained.incoming.is_empty() && retained.outgoing.is_empty());
    }
    assert!(pair(&net, endpoints[0].0, endpoints[2].1).is_some());
    read_room(&mut net, viewer, &room, true);
    let second = screen(&mut net, owner, &room);
    subscribe(&mut net, viewer, second, true);
    let (second_pair, second_flow) = screen_input(&net, viewer, source, second).unwrap();
    assert_eq!(second_pair, physical);
    assert_ne!(first_flow.id, second_flow.id);
    command(&mut net, viewer, json!({"type":"flow_state","pairId":physical,"flowId":second_flow.id,"state":"decoded"}));
    command(&mut net, viewer, json!({"type":"leave"}));
    assert!(pair(&net, owner, recipient).is_none());
}

#[test]
fn idle_pool_fills_missing_pairs_once_and_retires_a_departed_endpoint() {
    use std::collections::{BTreeMap, BTreeSet};

    let mut net = RoomNetwork::new();
    let peers = ["A", "B", "C", "D", "E", "F"].map(|name| {
        let socket = Uuid::new_v4();
        (socket, join(&mut net, socket, name))
    });
    let sockets: BTreeMap<_, _> = peers.iter().map(|&(socket, session)| (session, socket)).collect();
    let complete = peers.len() * (peers.len() - 1) / 2;
    let initial = peers.iter().map(|&(socket, _)| net.state(socket).pairs.len()).sum::<usize>() / 2;
    assert!(initial < complete, "joining must not start every missing pair at once");
    let mut confirmed = BTreeMap::new();
    let mut received = BTreeSet::new();
    loop {
        let next = peers.iter().find_map(|&(socket, session)| {
            net.state(socket).pairs.iter().find(|p| session < p.peer_id && !received.contains(&p.id))
                .map(|p| (socket, session, p.peer_id, p.id))
        });
        let Some((socket, session, peer, id)) = next else { break; };
        assert_eq!(confirm(&mut net, [(socket, session), (sockets[&peer], peer)]), id);
        assert!(received.insert(id));
        assert!(confirmed.insert((session, peer), id).is_none(), "a confirmed pair was rebuilt");
        for (&(a, b), &kept) in &confirmed {
            assert_eq!(pair(&net, sockets[&a], b).map(|p| p.id), Some(kept));
            assert_eq!(pair(&net, sockets[&b], a).map(|p| p.id), Some(kept));
        }
        for &(socket, _) in &peers { idle(&net, socket); }
    }
    assert_eq!(confirmed.len(), complete, "normal confirmation must keep filling the pool");
    for &(socket, _) in &peers {
        assert_eq!(net.state(socket).pairs.len(), peers.len() - 1);
    }

    let (leaving_socket, leaving) = peers[0];
    command(&mut net, leaving_socket, json!({"type":"leave"}));
    for &(socket, session) in &peers[1..] {
        idle(&net, socket);
        assert!(pair(&net, socket, leaving).is_none());
        assert_eq!(net.state(socket).pairs.len(), peers.len() - 2);
        for &(other_socket, other) in &peers[1..] {
            if session < other {
                let kept = confirmed[&(session, other)];
                assert_eq!(pair(&net, socket, other).map(|p| p.id), Some(kept));
                assert_eq!(pair(&net, other_socket, session).map(|p| p.id), Some(kept));
            }
        }
    }
}

#[test]
fn demo_scoped_commands_and_retries_never_broadcast_to_unrelated_rooms() {
    use piik_core::wire::{HostingMode, RoomCreationPolicy};
    use piik_core::StandbyScope;
    use std::collections::BTreeSet;

    let mut net = RoomNetwork::new();
    net.authority.set_hosting_mode(HostingMode::Lightweight);
    net.authority.set_room_creation_policy(RoomCreationPolicy::InviteOnly);
    net.authority.set_room_scoped_presence(true);
    net.authority.set_standby_scope(StandbyScope::Room);

    let state_recipients = |effects: &Effects| -> BTreeSet<Uuid> {
        effects
            .events
            .iter()
            .filter_map(|&(conn, ref event)| matches!(event, Event::State { .. }).then_some(conn))
            .collect()
    };

    let [owner, alice, bob, carol, dave, idle_guest] = [(); 6].map(|_| Uuid::new_v4());
    let _owner_id = net
        .command(owner, json!({"type":"join","name":"Owner","ownerKey":"owner"}))
        .events
        .into_iter()
        .find_map(|(_, e)| match e { Event::Welcome { session_id, .. } => Some(session_id), _ => None })
        .unwrap();
    let alice_id = join(&mut net, alice, "Alice");
    let bob_id = join(&mut net, bob, "Bob");
    let _carol_id = join(&mut net, carol, "Carol");
    let _dave_id = join(&mut net, dave, "Dave");
    let _idle_id = join(&mut net, idle_guest, "Idle");

    let bystanders = BTreeSet::from([carol, dave, idle_guest]);
    let assert_bystanders_quiet = |label: &str, effects: &Effects| {
        let got = state_recipients(effects);
        let leaked: Vec<_> = got.intersection(&bystanders).copied().collect();
        assert!(leaked.is_empty(), "{label}: leaked Event::State to bystanders {leaked:?} (all recipients: {got:?})");
    };

    let room_a = net.create(alice, RoomAccess::Private, true);
    invite(&mut net, alice, bob, &room_a);
    read_room(&mut net, alice, &room_a, true);
    read_room(&mut net, bob, &room_a, true);

    let room_b = net.create(carol, RoomAccess::Private, true);
    invite(&mut net, carol, dave, &room_b);
    read_room(&mut net, carol, &room_b, true);
    read_room(&mut net, dave, &room_b, true);

    // 1. Confirm (alice, bob) standby pair and verify disconnected/reconnected signaling stays quiet for bystanders.
    let ab_pair = confirm(&mut net, [(alice, alice_id), (bob, bob_id)]);
    let disc = net.command_at(alice, json!({"type":"link_state","pairId":ab_pair,"state":"disconnected"}), 110);
    assert_bystanders_quiet("link_state disconnected", &disc);
    assert!(state_recipients(&disc).is_empty(), "unchanged pair disconnect should emit zero snapshots");
    accepted(disc);

    let reconn = net.command_at(alice, json!({"type":"link_state","pairId":ab_pair,"state":"connected"}), 120);
    assert_bystanders_quiet("link_state reconnected", &reconn);
    accepted(reconn);

    // 2. LinkState::Failed on standby pair only notifies the two endpoints, never bystanders.
    let failed = net.command_at(alice, json!({"type":"link_state","pairId":ab_pair,"state":"failed"}), 200);
    assert_eq!(state_recipients(&failed), BTreeSet::from([alice, bob]));
    accepted(failed);
    assert!(pair(&net, alice, bob_id).is_none());
    assert!(pair(&net, bob, alice_id).is_none());

    // 3. Active subscription during retry cooldown queues a due retry; expire() notifies only the retried endpoints.
    let pub_id = Uuid::new_v4();
    accepted(net.command_at(
        alice,
        json!({"type":"publish","publication":{"id":pub_id,"roomId":room_a,"kind":"screen",
        "source":{"kind":"screen","name":null},"videoSettings":{
            "ceiling":{"resolution":{"width":1280,"height":720},
                "maxFramerate":30,"maxBitrate":2500000},
            "degradationPreference":"balanced"
        }}}),
        250,
    ));
    accepted(net.command_at(
        bob,
        json!({"type":"subscribe","publicationId":pub_id,"enabled":true}),
        260,
    ));
    assert!(pair(&net, alice, bob_id).is_none(), "pair stays in cooldown until retry deadline");

    let retried_effects = net.authority.expire(5_200);
    let retried = net.deliver(retried_effects);
    assert_bystanders_quiet("retry_due_connections", &retried);
    assert_eq!(state_recipients(&retried), BTreeSet::from([alice, bob]));
    let retried_pair = pair(&net, alice, bob_id).expect("due required pair recreated").id;
    assert_eq!(pair(&net, bob, alice_id).unwrap().id, retried_pair);

    // 4. Confirm the retried pair, verify InputPresence and active-flow LinkState::Failed stay scoped to room_a.
    confirm(&mut net, [(alice, alice_id), (bob, bob_id)]);
    let (active_pair, flow) = screen_input(&net, bob, alice_id, pub_id).unwrap();
    command(&mut net, bob, json!({"type":"flow_state","pairId":active_pair,"flowId":flow.id,"state":"decoded"}));

    // Register remote input and verify InputPresence only notifies room_a readers.
    command(&mut net, bob, json!({
        "type": "input_register",
        "publicationId": pub_id,
        "flowId": flow.id,
        "secret": vec![7u8; 32]
    }));
    let presence = net.command_at(alice, json!({
        "type": "input_presence",
        "publicationId": pub_id,
        "controllers": [{"controllerSessionId": bob_id, "flowId": flow.id}]
    }), 5_300);
    assert_eq!(state_recipients(&presence), BTreeSet::from([alice, bob]));
    accepted(presence);

    let active_fail = net.command_at(bob, json!({"type":"link_state","pairId":active_pair,"state":"failed"}), 5_400);
    assert_bystanders_quiet("active flow link_state failed", &active_fail);
    assert!(state_recipients(&active_fail).is_subset(&BTreeSet::from([alice, bob, owner])));
    accepted(active_fail);

    // 5. DeleteRoom on hidden private room only notifies room_a directory users + owner, never bystanders.
    let deleted = net.command_at(alice, json!({"type":"delete_room","roomId":room_a,"deleteData":false}), 5_500);
    assert_bystanders_quiet("delete hidden private room", &deleted);
    accepted(deleted);
    assert!(!net.state(alice).channel.rooms.iter().any(|r| r.id == room_a));
    assert!(net.state(carol).channel.rooms.iter().any(|r| r.id == room_b));
}
