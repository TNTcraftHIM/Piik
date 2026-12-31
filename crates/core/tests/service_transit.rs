#![cfg(feature = "sqlite")]

mod support;
use piik_core::wire::ReplyResult;
use piik_core::{
    conversation::ConversationCommand,
    host::{ServiceEndpoint, TransitMode, TransitPolicy},
    wire::{AudienceState, Event, PairInfo, RoomAccess},
    Effects,
};
use serde_json::{json, Value};
use support::RoomNetwork;
use uuid::Uuid;

fn accepted(effects: Effects) {
    assert!(
        !effects.events.iter().any(|(_, event)| matches!(
            event,
            Event::Error { .. } | Event::Reply { result: ReplyResult::Error { .. }, .. }
        )),
        "{}",
        serde_json::to_string(&effects.events).unwrap()
    );
}

fn command(net: &mut RoomNetwork, connection: Uuid, value: Value) {
    accepted(net.command(connection, value));
}

fn join(net: &mut RoomNetwork, connection: Uuid, operator: bool) -> Uuid {
    net.command(
        connection,
        json!({"type":"join","name":"Fixture endpoint",
        "ownerKey":operator.then_some("owner")}),
    )
    .events
    .into_iter()
    .find_map(|(_, event)| match event {
        Event::Welcome { session_id, .. } => Some(session_id),
        _ => None,
    })
    .unwrap()
}

const ALL_KINDS: TransitPolicy = TransitPolicy::uniform(TransitMode::Auto);

fn register_service(net: &mut RoomNetwork, session: Option<Uuid>) -> Result<Effects, &'static str> {
    register_service_kinds(net, session, ALL_KINDS)
}

fn register_service_kinds(
    net: &mut RoomNetwork,
    session: Option<Uuid>,
    kinds: TransitPolicy,
) -> Result<Effects, &'static str> {
    let endpoint = session
        .map(|session_id| {
            net.authority
                .current_connection(session_id)
                .map(|connection_id| ServiceEndpoint { session_id, connection_id })
                .ok_or("service_unavailable")
        })
        .transpose()?;
    net.authority.set_transit_policy(kinds);
    // The turn time RoomNetwork::command uses.
    Ok(net.authority.set_service_endpoint(endpoint, 100))
}

fn private_room(net: &mut RoomNetwork, host: Uuid, viewer: Uuid) -> String {
    let room = net.create(host, RoomAccess::Private, true);
    let invite = net
        .command(host, json!({"type":"room_invite","roomId":room,"requestId":"invite"}))
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::Reply { room_id: Some(_), result: ReplyResult::Invite { key }, .. } => Some(key),
            _ => None,
        })
        .unwrap();
    command(
        net,
        viewer,
        json!({"type":"enter_room","roomId":room,"inviteKey":invite}),
    );
    room
}

fn preference(net: &RoomNetwork, room: &str, enabled: bool) -> Value {
    let policy = net.policy(room);
    json!({"type":"update_room","roomId":room,"name":policy.name,"icon":policy.appearance.icon,
        "access":policy.access,"hidden":policy.hidden,"allowServiceRelay":enabled})
}

fn set_preference(net: &mut RoomNetwork, host: Uuid, room: &str, enabled: bool) {
    let request = preference(net, room, enabled);
    command(net, host, request);
}

fn pair(net: &RoomNetwork, connection: Uuid, peer: Uuid) -> PairInfo {
    net.state(connection)
        .pairs
        .iter()
        .find(|pair| pair.peer_id == peer)
        .unwrap()
        .clone()
}

fn assert_no_payload(net: &RoomNetwork, socket: Uuid) {
    assert!(net
        .state(socket)
        .pairs
        .iter()
        .all(|p| p.rooms.is_empty() && p.incoming.is_empty() && p.outgoing.is_empty()));
}

fn confirm_hop(net: &mut RoomNetwork, endpoints: [Uuid; 2], pair_id: Uuid) {
    for socket in endpoints {
        assert!(net
            .state(socket)
            .pairs
            .iter()
            .any(|pair| pair.id == pair_id));
        command(
            net,
            socket,
            json!({"type":"link_state","pairId":pair_id,"state":"connected"}),
        );
    }
}

fn acknowledge_hop(net: &mut RoomNetwork, endpoints: [Uuid; 2], pair_id: Uuid, room: &str) {
    for socket in endpoints {
        assert!(net
            .state(socket)
            .pairs
            .iter()
            .any(|p| p.id == pair_id && p.rooms.iter().any(|r| r == room)));
        command(
            net,
            socket,
            json!({"type":"room_data_state","roomId":room,"pairId":pair_id,"ready":true}),
        );
    }
}

fn confirm_service_path(net: &mut RoomNetwork, service: Uuid, host: Uuid, viewer: Uuid) {
    let mut pending = vec![host, viewer];
    while !pending.is_empty() {
        let (index, pair_id) = pending
            .iter()
            .enumerate()
            .find_map(|(index, socket)| {
                net.state(*socket).pairs.iter().find_map(|pair| {
                    net.state(service)
                        .pairs
                        .iter()
                        .any(|other| other.id == pair.id)
                        .then_some((index, pair.id))
                })
            })
            .expect("channel assigned the next service hop to both endpoints");
        let peer = pending.swap_remove(index);
        confirm_hop(net, [service, peer], pair_id);
    }
}

fn screen(net: &mut RoomNetwork, host: Uuid, viewer: Uuid, room: &str) -> Uuid {
    let id = Uuid::new_v4();
    command(
        net,
        host,
        json!({"type":"publish","publication":{"id":id,"roomId":room,
        "kind":"screen","source":{"kind":"screen","name":"Private source title"},
        "videoSettings":{"ceiling":{"resolution":{"width":1280,"height":720},
        "maxFramerate":29.97,"maxBitrate":2500000},"degradationPreference":"balanced"}}}),
    );
    command(
        net,
        viewer,
        json!({"type":"subscribe","publicationId":id,"enabled":true}),
    );
    id
}

fn request_attachment(net: &mut RoomNetwork, host: Uuid, viewer: Uuid, room: &str) -> piik_core::AttachmentDescriptor {
    let attachment = piik_core::AttachmentDescriptor {
        id: Uuid::new_v4(),
        name: "shared.bin".into(),
        size: 3,
        media_type: "application/octet-stream".into(),
        sha256: piik_core::attachment::sha256_hex(b"abc"),
    };
    assert!(net
        .peer_request(
            host,
            room,
            ConversationCommand::Chat {
                mentions: vec![],
                reply: None,
                inline_images: Default::default(),
                text: "Private history".into(),
                nonce: "attachment".into(),
                attachments: vec![attachment.clone()],
            }
        )
        .result
        .is_ok());
    command(
        net,
        host,
        json!({"type":"file_offer","roomId":room,"messageSeq":1,
        "attachmentId":attachment.id,"sha256":attachment.sha256,"available":true}),
    );
    command(
        net,
        viewer,
        json!({"type":"file_receive","roomId":room,"messageSeq":1,
        "attachmentId":attachment.id,"enabled":true}),
    );
    attachment
}

fn start_peer_watch(
    net: &mut RoomNetwork,
    host: Uuid,
    viewer: Uuid,
    room: &str,
    source: Uuid,
) -> Uuid {
    let activity = Uuid::new_v4();
    command(
        net,
        host,
        json!({"type":"start_watch","roomId":room,"id":activity,
        "source":{"kind":"media","url":"https://example.com/private.mp4"},
        "playback":{"timeline":"media","position":0,"paused":false,"rate":1,"anchorTime":100},
        "byteSource":{"sessionId":source,"resourceId":Uuid::new_v4(),"format":"file"}}),
    );
    command(
        net,
        viewer,
        json!({"type":"join_watch","roomId":room,"id":activity,"mode":"peer"}),
    );
    activity
}

fn topology(
    net: &mut RoomNetwork,
    host: Uuid,
    room: &str,
) -> piik_core::topology::RoomTopology {
    net.command(host, json!({"type":"room_topology","roomId":room}))
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::Reply { room_id: Some(_), result: ReplyResult::Topology { topology }, .. } | Event::Deferred { result: ReplyResult::Topology { topology }, .. } => Some(topology),
            _ => None,
        })
        .unwrap()
}

fn bridge(
    net: &mut RoomNetwork,
    host: Uuid,
    viewer: Uuid,
    service: Uuid,
    source: Uuid,
    relay: Uuid,
    room: &str,
    expect_direct_attempt: bool,
) -> Uuid {
    set_preference(net, host, room, true);
    let picture = screen(net, host, viewer, room);
    if expect_direct_attempt {
        let direct = pair(net, viewer, source);
        assert!(direct.incoming.is_empty());
        command(
            net,
            viewer,
            json!({"type":"link_state","pairId":direct.id,"state":"failed"}),
        );
        confirm_service_path(net, service, host, viewer);
    } else {
        assert!(net
            .state(viewer)
            .pairs
            .iter()
            .all(|pair| pair.peer_id != source));
    }
    prove_service_screen(net, viewer, service, source, relay, picture);
    assert_eq!(topology(net, host, room).transit_session, Some(relay));
    picture
}

fn prove_service_screen(
    net: &mut RoomNetwork,
    viewer: Uuid,
    service: Uuid,
    source: Uuid,
    relay: Uuid,
    picture: Uuid,
) {
    let input = pair(net, service, source);
    let input_flow = input
        .incoming
        .iter()
        .find(|flow| flow.publication_id == picture)
        .expect("confirmed service upstream has the screen input")
        .id;
    command(
        net,
        service,
        json!({"type":"flow_state","pairId":input.id,"flowId":input_flow,"state":"forwardable"}),
    );
    let output = pair(net, viewer, relay);
    let incoming = output
        .incoming
        .iter()
        .find(|flow| flow.publication_id == picture)
        .expect("forwardable screen has a service output to the viewer");
    assert_eq!(incoming.input_flow_id, Some(input_flow));
    command(
        net,
        viewer,
        json!({"type":"flow_state","pairId":output.id,"flowId":incoming.id,"state":"decoded"}),
    );
    assert!(pair(net, viewer, relay)
        .incoming
        .iter()
        .any(|flow| flow.id == incoming.id && flow.selected));
    assert!(net.state(viewer).publications.iter().any(|publication| {
        publication.id == picture
            && publication
                .audience
                .iter()
                .any(|viewer| viewer.state == AudienceState::Active)
    }));
}

#[test]
fn required_watch_started_during_either_service_hop_interruption_recovers() {
    for source_side in [true, false] {
        let mut net = RoomNetwork::new();
        let policy = TransitPolicy { files: TransitMode::Required, ..ALL_KINDS };
        net.authority.set_transit_policy(policy);
        let [host, viewer, service] = std::array::from_fn(|_| Uuid::new_v4());
        let source = join(&mut net, host, false);
        let receiver = join(&mut net, viewer, false);
        let relay = join(&mut net, service, true);
        let room = private_room(&mut net, host, viewer);
        let direct = pair(&net, viewer, source).id;
        confirm_hop(&mut net, [host, viewer], direct);
        request_attachment(&mut net, host, viewer, &room);
        let effects = register_service_kinds(&mut net, Some(relay), policy).unwrap();
        accepted(net.deliver(effects));
        confirm_service_path(&mut net, service, host, viewer);
        assert_eq!(net.state(viewer).files[0].upstream, Some(relay));

        let socket = if source_side { host } else { viewer };
        let link = pair(&net, socket, relay).id;
        let report = |state: &str| json!({"type":"link_state","pairId":link,"state":state});
        command(&mut net, socket, report("disconnected"));
        let watch = start_peer_watch(&mut net, host, viewer, &room, source);
        let upstream = |net: &RoomNetwork| net.state(viewer).watch_bytes.iter()
            .find(|p| p.activity_id == watch && p.receiving).unwrap().upstream;
        assert_eq!(upstream(&net), None);
        assert!(pair(&net, viewer, source).rooms.is_empty());
        assert_eq!(pair(&net, socket, relay).id, link);

        command(&mut net, socket, report("connected"));
        assert_eq!(upstream(&net), Some(relay), "source_side={source_side}");
        assert!(net.state(service).watch_bytes.iter().any(|p| p.activity_id == watch
            && p.upstream == Some(source) && p.downstream == [receiver]));
        assert!(pair(&net, viewer, source).rooms.is_empty());
    }
}

#[test]
fn required_bytes_use_the_service_while_the_same_viewers_screen_stays_direct() {
    check_required_bytes(false);
}

#[test]
fn required_bytes_do_not_fall_back_when_the_registered_service_link_fails() {
    check_required_bytes(true);
}

fn check_required_bytes(fail_link: bool) {
    let mut net = RoomNetwork::new();
    let policy = TransitPolicy { screen: TransitMode::Off, voice: TransitMode::Auto, files: TransitMode::Required };
    net.authority.set_transit_policy(policy);
    let [host, viewer, service] = std::array::from_fn(|_| Uuid::new_v4());
    let source = join(&mut net, host, false);
    let receiver = join(&mut net, viewer, false);
    assert!(net.state(viewer).pairs.iter().any(|p| p.peer_id == source), "permitted screen and voice retain ordinary standby");
    let relay = join(&mut net, service, true);
    let room = private_room(&mut net, host, viewer);
    let picture = screen(&mut net, host, viewer, &room);
    let direct = pair(&net, viewer, source).id;
    confirm_hop(&mut net, [host, viewer], direct);
    let _file = request_attachment(&mut net, host, viewer, &room);
    let watch = start_peer_watch(&mut net, host, viewer, &room, source);
    let upstreams = |net: &RoomNetwork| {
        let state = net.state(viewer);
        (state.files[0].upstream, state.watch_bytes.iter().find(|p| p.activity_id == watch).unwrap().upstream)
    };
    assert_eq!(upstreams(&net), (None, None));
    let effects = register_service_kinds(&mut net, Some(relay), policy).unwrap();
    accepted(net.deliver(effects));
    confirm_service_path(&mut net, service, host, viewer);
    for (socket, id) in [(host, source), (viewer, receiver)] {
        let link = pair(&net, service, id).id;
        acknowledge_hop(&mut net, [service, socket], link, &room);
    }
    assert_eq!(upstreams(&net), (Some(relay), Some(relay)));
    assert!(pair(&net, viewer, source).incoming.iter().any(|f| f.publication_id == picture));
    assert!(pair(&net, viewer, source).rooms.is_empty(), "the direct screen pair carries no file or watch grants");
    if fail_link {
        let downstream = pair(&net, viewer, relay).id;
        command(&mut net, viewer, json!({"type":"link_state","pairId":downstream,"state":"failed"}));
        let status = net.state(viewer).channel.rooms.iter().find(|r| r.id == room).unwrap().service_relay.as_ref().unwrap();
        assert!(status.enabled && status.available);
        assert_eq!(status.required, ["files"]);
    } else {
        set_preference(&mut net, host, &room, false);
    }
    assert!(pair(&net, viewer, source).rooms.is_empty());
    assert_eq!(upstreams(&net), (None, None));
    assert!(pair(&net, viewer, source).incoming.iter().any(|f| f.publication_id == picture));
}

#[test]
fn required_service_media_waits_for_room_consent_and_the_current_service() {
    let mut net = RoomNetwork::new();
    let required = TransitPolicy::uniform(TransitMode::Required);
    net.authority.set_transit_policy(required);
    let [host, viewer, service, operator_page] = std::array::from_fn(|_| Uuid::new_v4());
    let source = join(&mut net, host, false);
    join(&mut net, viewer, false);
    assert!(net.state(host).pairs.is_empty(), "participants need no idle peer pair");
    let room = private_room(&mut net, host, viewer);
    let picture = screen(&mut net, host, viewer, &room);
    let no_screen = |net: &RoomNetwork| assert!(net.state(viewer).pairs.iter().all(|pair|
        pair.incoming.iter().all(|flow| flow.publication_id != picture)));
    no_screen(&net);
    let relay_status = |net: &RoomNetwork| net.state(viewer).channel.rooms.iter()
        .find(|r| r.id == room).unwrap().service_relay.clone().unwrap();
    assert_eq!(relay_status(&net).required, ["screen", "voice", "files"]);
    assert!(!relay_status(&net).available);
    let relay = join(&mut net, service, true);
    join(&mut net, operator_page, true);
    set_preference(&mut net, host, &room, false);
    let effects = register_service_kinds(&mut net, Some(relay), required).unwrap();
    accepted(net.deliver(effects));
    assert!(relay_status(&net).available && !relay_status(&net).enabled);
    no_screen(&net);
    set_preference(&mut net, host, &room, true);
    confirm_service_path(&mut net, service, host, viewer);
    prove_service_screen(&mut net, viewer, service, source, relay, picture);
    assert!(net.state(operator_page).channel.rooms.iter().all(|r| r.id != room));
    assert_no_payload(&net, operator_page);
    set_preference(&mut net, host, &room, false);
    no_screen(&net);
    set_preference(&mut net, host, &room, true);
    let effects = register_service_kinds(&mut net, None, required).unwrap();
    accepted(net.deliver(effects));
    assert!(!relay_status(&net).available);
    no_screen(&net);
    assert!(net.state(service).pairs.is_empty(), "all-required releases the former service's confirmed idle pairs");
}

#[test]
fn exact_service_lease_carries_assigned_media_and_bytes_without_room_read() {
    let mut net = RoomNetwork::new();
    let [host, viewer, service, operator_page] = std::array::from_fn(|_| Uuid::new_v4());
    let source = join(&mut net, host, false);
    let destination = join(&mut net, viewer, false);
    let relay = join(&mut net, service, true);
    join(&mut net, operator_page, true);
    let room = private_room(&mut net, host, viewer);
    let mut policy = serde_json::to_value(net.policy(&room)).unwrap();
    policy["allowServiceRelay"] = json!(true);
    let effects = register_service(&mut net, Some(relay)).unwrap();
    accepted(net.deliver(effects));
    for outsider in [viewer, operator_page] {
        let request = preference(&net, &room, true);
        let denied = net.command(outsider, request);
        let expected = if outsider == viewer {
            "forbidden"
        } else {
            "room_unavailable"
        };
        assert!(
            denied.events.iter().any(|(_, event)| matches!(event,
            Event::Error { code, .. } | Event::Reply { result: ReplyResult::Error { code }, .. } if code == expected)
                || matches!(event,
            Event::Reply { room_id: Some(_), result: ReplyResult::Error { code }, .. } if code == expected)),
            "{}",
            serde_json::to_string(&denied.events).unwrap()
        );
    }
    set_preference(&mut net, host, &room, true);
    assert_no_payload(&net, service);
    assert_eq!(
        topology(&mut net, host, &room).transit_session,
        None,
        "permission alone must not be projected as a live forwarding lease"
    );
    let picture = bridge(&mut net, host, viewer, service, source, relay, &room, true);
    let room_view = net
        .state(host)
        .channel
        .rooms
        .iter()
        .find(|value| value.id == room)
        .unwrap();
    assert!(!room_view.participant_session_ids.contains(&relay));

    for connection in [host, viewer] {
        command(
            &mut net,
            connection,
            json!({"type":"voice","roomId":room,"joined":true,
            "muted":true,"deafened":false}),
        );
    }
    let voice = Uuid::new_v4();
    command(
        &mut net,
        host,
        json!({"type":"publish","publication":{"id":voice,"roomId":room,"kind":"voice"}}),
    );
    assert!(pair(&net, service, source)
        .incoming
        .iter()
        .any(|flow| flow.publication_id == voice));
    assert!(pair(&net, service, destination)
        .outgoing
        .iter()
        .any(|flow| flow.publication_id == voice));
    assert!(net.state(service).voice.is_empty());

    let attachment = request_attachment(&mut net, host, viewer, &room);
    let up = pair(&net, service, source).id;
    let down = pair(&net, service, destination).id;
    acknowledge_hop(&mut net, [host, service], up, &room);
    acknowledge_hop(&mut net, [service, viewer], down, &room);
    let file = &net.state(service).files[0];
    assert_eq!(file.upstream, Some(source));
    assert_eq!(file.downstream, vec![destination]);
    assert!(!file.receiving);
    let activity = &net
        .state(host)
        .channel
        .rooms
        .iter()
        .find(|value| value.id == room)
        .unwrap()
        .file_activity;
    assert_eq!(activity.len(), 2);
    assert!(activity
        .iter()
        .any(|value| value.session_id == source && value.sending && !value.receiving));
    assert!(activity
        .iter()
        .any(|value| value.session_id == destination && value.receiving && !value.sending));
    assert!(
        !activity.iter().any(|value| value.session_id == relay),
        "forwarding is not a personal file operation"
    );

    command(&mut net, service, json!({"type":"byte_branch_refused","roomId":room,"downstreamId":destination,
        "target":{"kind":"file","messageSeq":1,"attachmentId":attachment.id,"sourceId":source}}));
    assert!(net.state(service).files.is_empty());
    command(&mut net, service, json!({"type":"forwarding_available","roomId":room,"kind":"file"}));
    assert_eq!(net.state(service).files[0].downstream, [destination]);

    let activity = start_peer_watch(&mut net, host, viewer, &room, source);
    let bytes = &net.state(service).watch_bytes[0];
    assert_eq!(bytes.upstream, Some(source));
    assert_eq!(bytes.downstream, vec![destination]);
    assert!(!bytes.receiving);
    assert!(net.state(service).watch_activities.is_empty());
    assert!(net.state(service).watch_subscriptions.is_empty());

    // Inspect the first broadcast, before the writer can answer its Sync.
    for policy in [
        TransitPolicy { screen: TransitMode::Off, ..ALL_KINDS },
        TransitPolicy { voice: TransitMode::Off, ..ALL_KINDS },
        TransitPolicy { files: TransitMode::Off, ..ALL_KINDS },
    ] {
        let mut authority = net.authority.clone();
        authority.set_transit_policy(policy);
        let changed = authority.set_service_endpoint(Some(ServiceEndpoint {
            connection_id: service, session_id: relay,
        }), 101);
        let state = changed.events.iter().find_map(|(to, event)| match event {
            Event::State { state } if *to == service => Some(state),
            _ => None,
        }).unwrap();
        assert!(state.channel.rooms.iter().all(|row| row.id != room));
        assert!(state.watch_activities.is_empty() && state.voice.is_empty());
        for (id, mode) in [(picture, policy.screen), (voice, policy.voice)] {
            assert_eq!(state.publications.iter().any(|p| p.id == id), mode != TransitMode::Off);
            for pair_id in [up, down] {
                let pair = state.pairs.iter().find(|pair| pair.id == pair_id).unwrap();
                assert_eq!(pair.incoming.iter().chain(&pair.outgoing).any(|flow| flow.publication_id == id),
                    mode != TransitMode::Off);
            }
        }
        let bytes = policy.files != TransitMode::Off;
        assert_eq!(!state.files.is_empty(), bytes);
        assert_eq!(!state.watch_bytes.is_empty(), bytes);
        assert_eq!(state.pairs.iter().filter(|p| p.rooms.contains(&room)).count(), if bytes { 2 } else { 0 });
    }

    let supplied = net
        .state(service)
        .publications
        .iter()
        .find(|p| p.id == picture)
        .unwrap();
    assert!(supplied.audience.is_empty());
    assert!(supplied.screen.as_ref().unwrap().source.name.is_none());
    for connection in [service, operator_page] {
        assert!(net.only_removable(connection, &room));
        assert!(net
            .peer_request(
                connection,
                &room,
                ConversationCommand::History { before: None, parts: vec!["inlineImages".into()] }
            )
            .result
            .is_err());
        assert!(net
            .peer_request(
                connection,
                &room,
                ConversationCommand::Chat {
                    mentions: vec![],
                    reply: None,
                    inline_images: Default::default(),
                    text: "Denied".into(),
                    nonce: "denied".into(),
                    attachments: vec![],
                }
            )
            .result
            .is_err());
    }
    assert!(net.state(operator_page).publications.is_empty());
    assert!(net.state(operator_page).files.is_empty());
    assert!(net.state(operator_page).watch_bytes.is_empty());
    assert_no_payload(&net, operator_page);
    for denied in [
        json!({"type":"browse","roomId":room,"active":true}),
        json!({"type":"publish","publication":{"id":Uuid::new_v4(),"roomId":room,"kind":"voice"}}),
        json!({"type":"subscribe","publicationId":picture,"enabled":true}),
        json!({"type":"file_receive","roomId":room,"messageSeq":1,"attachmentId":attachment.id,"enabled":true}),
        json!({"type":"join_watch","roomId":room,"id":activity,"mode":"peer"}),
    ] {
        assert!(net.command(service, denied).events.iter().any(|(_, event)| matches!(event,
            Event::Error { room_id: Some(_), code } if code == "room_unavailable"
        )));
    }
    assert_eq!(
        serde_json::to_value(net.policy(&room)).unwrap(),
        policy,
        "temporary service work never grants its user lasting room membership"
    );

    command(
        &mut net,
        viewer,
        json!({"type":"subscribe","publicationId":picture,"enabled":false}),
    );
    assert!(!net
        .state(service)
        .publications
        .iter()
        .any(|p| p.id == picture));
    assert_eq!(net.state(service).files.len(), 1);
    command(
        &mut net,
        viewer,
        json!({"type":"file_receive","roomId":room,"messageSeq":1,
        "attachmentId":attachment.id,"enabled":false}),
    );
    command(
        &mut net,
        viewer,
        json!({"type":"join_watch","roomId":room,"id":activity,"mode":null}),
    );
    for connection in [host, viewer] {
        command(
            &mut net,
            connection,
            json!({"type":"voice","roomId":room,"joined":false,
            "muted":true,"deafened":true}),
        );
    }
    assert!(net.state(service).files.is_empty());
    assert!(net.state(service).watch_bytes.is_empty());
    assert_eq!(topology(&mut net, host, &room).transit_session, None);
    assert_no_payload(&net, service);
    let idle = pair(&net, service, source);
    let idle_id = idle.id;
    let idle_socket = host;
    let ordinary_room = private_room(&mut net, service, idle_socket);
    let ordinary_screen = screen(&mut net, service, idle_socket, &ordinary_room);
    let reused = pair(&net, idle_socket, relay);
    assert_eq!(reused.id, idle_id);
    let flow = reused
        .incoming
        .iter()
        .find(|flow| flow.publication_id == ordinary_screen)
        .expect("the authorized screen immediately uses the confirmed pair");
    command(
        &mut net,
        idle_socket,
        json!({"type":"flow_state","pairId":idle_id,"flowId":flow.id,"state":"decoded"}),
    );
    command(
        &mut net,
        idle_socket,
        json!({"type":"subscribe","publicationId":ordinary_screen,"enabled":false}),
    );

    set_preference(&mut net, host, &room, false);
    assert_no_payload(&net, service);
    assert_eq!(topology(&mut net, host, &room).transit_session, None);
}

#[test]
fn service_disconnect_settles_an_in_flight_browse_without_reviving_the_relay() {
    let mut net = RoomNetwork::new();
    let [host, viewer, service] = std::array::from_fn(|_| Uuid::new_v4());
    join(&mut net, host, false);
    join(&mut net, viewer, false);
    let relay = join(&mut net, service, true);
    let room = private_room(&mut net, host, viewer);
    let registered = register_service(&mut net, Some(relay)).unwrap();
    accepted(net.deliver(registered));

    let browse = json!({"type":"browse","roomId":room,"active":true,"requestId":"req-svc"});
    let held = net.authority.handle(viewer, piik_core::wire::Request::parse(&browse.to_string()).unwrap(), 101);
    let input = held.events.into_iter().find_map(|(_, event)| match event {
        Event::HostInput { input, .. } => Some(input),
        _ => None,
    }).unwrap();
    let output = net.host_turn(&room, input);
    assert!(output.projection.relay_session_ids.contains(&relay));

    let sync = net.authority.disconnect(service, 102);
    assert!(sync.events.iter().any(|(_, event)| matches!(event,
        Event::HostInput { input, .. } if matches!(input.action, piik_core::host::HostAction::Sync))));
    let delayed = net.command_at(host, json!({"type":"host_output","roomId":room,"output":output}), 103);
    let settled = net.deliver(sync);
    let mut replies = 0;
    for effects in [delayed, settled] {
        replies += effects.events.iter().filter(|(target, event)| *target == viewer && matches!(event,
            Event::Reply { request_id, result: ReplyResult::Done, .. } if request_id == "req-svc")).count();
        accepted(effects);
    }
    assert_eq!(replies, 1);
    let row = net.state(host).channel.rooms.iter().find(|row| row.id == room).unwrap();
    assert!(!row.service_relay.as_ref().unwrap().available);
    assert!(topology(&mut net, host, &room).transit_session.is_none());
}

#[test]
fn public_owner_opt_in_readback_distinguishes_availability_selection_and_work() {
    let mut net = RoomNetwork::new();
    let [host, viewer, service] = std::array::from_fn(|_| Uuid::new_v4());
    join(&mut net, host, false);
    join(&mut net, viewer, false);
    let relay = join(&mut net, service, true);
    let room = private_room(&mut net, host, viewer);
    let projected = |net: &RoomNetwork, connection| {
        let row = net
            .state(connection)
            .channel
            .rooms
            .iter()
            .find(|row| row.id == room)?;
        row.service_relay.as_ref()
            .map(|relay| (relay.enabled, relay.available))
    };
    // A new room uses the service once the site offers it.
    assert_eq!(projected(&net, host), Some((true, false)));
    assert_eq!(projected(&net, viewer), None);
    let policy = serde_json::to_value(net.policy(&room)).unwrap();
    set_preference(&mut net, host, &room, true);
    let saved = topology(&mut net, host, &room);
    assert!(saved.transit_session.is_none());
    set_preference(&mut net, host, &room, false);
    let effects = register_service(&mut net, Some(relay)).unwrap();
    accepted(net.deliver(effects));
    let state = topology(&mut net, host, &room);
    assert!(state.transit_session.is_none());
    let request = preference(&net, &room, true);
    let denied = net.command(viewer, request);
    assert!(denied.events.iter().any(|(_, event)| matches!(event, Event::Error { room_id: Some(_), code } if code == "forbidden")));
    set_preference(&mut net, host, &room, true);
    let state = topology(&mut net, host, &room);
    assert_eq!(projected(&net, host), Some((true, true)));
    assert_eq!(projected(&net, viewer), None);
    assert!(state.transit_session.is_none());
    assert_no_payload(&net, service);
    assert!(net.policy(&room).allow_service_relay);
    assert_eq!(
        serde_json::to_value(net.policy(&room)).unwrap()["grants"],
        policy["grants"]
    );
    set_preference(&mut net, host, &room, false);
    let effects = register_service(&mut net, None).unwrap();
    accepted(net.deliver(effects));
}

#[test]
fn transit_retirement_keeps_other_room_leases_and_rejects_old_service_outputs() {
    let mut net = RoomNetwork::new();
    let [host, viewer, service, successor] = std::array::from_fn(|_| Uuid::new_v4());
    let source = join(&mut net, host, false);
    let destination = join(&mut net, viewer, false);
    let relay = join(&mut net, service, true);
    let room = private_room(&mut net, host, viewer);
    set_preference(&mut net, host, &room, true);
    let unavailable = topology(&mut net, host, &room);
    assert_eq!(unavailable.transit_session, None);
    let effects = register_service(&mut net, Some(relay)).unwrap();
    accepted(net.deliver(effects));
    let first = bridge(&mut net, host, viewer, service, source, relay, &room, true);
    let shared_upstream = pair(&net, service, source).id;
    let shared_downstream = pair(&net, service, destination).id;
    let second_room = private_room(&mut net, host, viewer);
    let second = bridge(
        &mut net,
        host,
        viewer,
        service,
        source,
        relay,
        &second_room,
        false,
    );
    let sibling_watch = start_peer_watch(&mut net, host, viewer, &second_room, source);
    assert_eq!(pair(&net, service, source).id, shared_upstream);
    assert_eq!(pair(&net, service, destination).id, shared_downstream);
    let old_input = pair(&net, service, source)
        .incoming
        .into_iter()
        .find(|flow| flow.publication_id == first)
        .unwrap();
    let sibling_flow = pair(&net, service, destination)
        .outgoing
        .into_iter()
        .find(|flow| flow.publication_id == second)
        .unwrap();
    // The host commits this earlier On, but its confirmation/projection is delayed.
    let mut allow = preference(&net, &room, true);
    allow["requestId"] = json!("delayed-allow");
    let held = net.authority.handle(
        host,
        piik_core::wire::Request::parse(&allow.to_string()).unwrap(),
        100,
    );
    let input = held
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::HostInput { input, .. } => Some(input),
            _ => None,
        })
        .unwrap();
    let old_allow = net.host_turn(&room, input);
    assert_eq!(
        old_allow.projection.views[&relay]
            .transit_endpoint
            .map(|endpoint| (endpoint.session_id, endpoint.connection_id)),
        Some((relay, service))
    );
    let mut off = preference(&net, &room, false);
    off["requestId"] = json!("committed-off");
    let stopped = net.command(host, off);
    assert!(stopped.events.iter().any(|(_, event)| matches!(event,
        Event::Reply { room_id: Some(_), request_id: id, result: ReplyResult::Done }
            if id == "committed-off"
    )));
    accepted(stopped);
    assert!(!net.policy(&room).allow_service_relay);

    let delayed = net.command(
        host,
        json!({"type":"host_output","roomId":room,"output":old_allow}),
    );
    assert!(delayed.events.iter().any(|(_, event)| matches!(event,
        Event::Reply { room_id: Some(_), request_id: id, result: ReplyResult::Done }
            if id == "delayed-allow"
    )));
    accepted(delayed);
    // A still-live physical pair is not consent to restore a retired room flow.
    command(
        &mut net,
        service,
        json!({"type":"link_state","pairId":shared_upstream,"state":"connected"}),
    );
    command(
        &mut net,
        service,
        json!({"type":"flow_state","pairId":shared_upstream,"flowId":old_input.id,"state":"forwardable"}),
    );
    let stopped = topology(&mut net, host, &room);
    assert_eq!(stopped.transit_session, None);
    assert!(!net.policy(&room).allow_service_relay);
    assert_eq!(pair(&net, service, source).id, shared_upstream);
    let retained = pair(&net, service, destination);
    assert_eq!(retained.id, shared_downstream);
    assert_eq!(
        serde_json::to_value(
            retained
                .outgoing
                .iter()
                .find(|flow| flow.publication_id == second)
                .unwrap()
        )
        .unwrap(),
        serde_json::to_value(sibling_flow).unwrap(),
        "late On confirmation and retired flow proof must preserve the sibling lease",
    );
    assert!(!retained.rooms.contains(&room));
    assert!(retained.rooms.contains(&second_room));
    assert!(net.state(service).watch_bytes.iter().any(|plan| {
        plan.activity_id == sibling_watch
            && plan.upstream == Some(source)
            && plan.downstream == [destination]
    }));
    assert!(!retained
        .outgoing
        .iter()
        .any(|flow| flow.publication_id == first));
    assert!(retained
        .outgoing
        .iter()
        .any(|flow| flow.publication_id == second));
    assert_eq!(topology(&mut net, host, &room).transit_session, None);

    let request =
        piik_core::wire::Request::parse(&preference(&net, &second_room, true).to_string())
            .unwrap();
    let held = net.authority.handle(host, request, 100);
    let input = held
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::HostInput { input, .. } => Some(input),
            _ => None,
        })
        .unwrap();
    let old_output = net.host_turn(&second_room, input);
    let replacement = join(&mut net, successor, true);
    let effects = register_service(&mut net, Some(replacement)).unwrap();
    accepted(net.deliver(effects));
    accepted(net.command(
        host,
        json!({"type":"host_output","roomId":second_room,"output":old_output}),
    ));
    assert_no_payload(&net, service);
    assert!(net.policy(&second_room).allow_service_relay);
    assert!(net.only_removable(service, &second_room));
    assert!(net.only_removable(successor, &second_room));

    // Saved consent selects the current registered endpoint without another write.
    confirm_service_path(&mut net, successor, host, viewer);
    prove_service_screen(&mut net, viewer, successor, source, replacement, second);
    let current = topology(&mut net, host, &second_room);
    assert_eq!(current.transit_session, Some(replacement));
    let delivered = pair(&net, viewer, replacement)
        .incoming
        .into_iter()
        .find(|flow| flow.publication_id == second)
        .unwrap()
        .id;
    command(
        &mut net,
        host,
        json!({"type":"host_stop","roomId":second_room,"bindingId":current.binding_id}),
    );
    assert_no_payload(&net, successor);
    let installation = net.installation(&second_room);
    let summary = piik_core::host::RoomSummary::from_policy(&net.policy(&second_room));
    command(
        &mut net,
        host,
        json!({"type":"host_register","installation":installation,"room":summary}),
    );
    let restarted = topology(&mut net, host, &second_room);
    assert_ne!(restarted.binding_id, current.binding_id);
    assert!(net.state(viewer).subscriptions.contains(&second));
    let current_publication = net
        .state(viewer)
        .publications
        .iter()
        .find(|p| p.id == second)
        .unwrap();
    assert!(current_publication
        .audience
        .iter()
        .all(|watcher| watcher.state != AudienceState::Active));
    assert!(net
        .state(viewer)
        .pairs
        .iter()
        .flat_map(|p| &p.incoming)
        .all(|flow| flow.id != delivered));
    let operator_user = net
        .state(successor)
        .sessions
        .iter()
        .find(|s| s.id == replacement)
        .unwrap()
        .user_id;
    assert!(!net.policy(&room).reads(operator_user));
    assert!(!net.policy(&second_room).reads(operator_user));
}

#[test]
fn channel_rejects_service_work_of_a_kind_its_operator_turned_off() {
    let mut net = RoomNetwork::new();
    let [host, viewer, service] = std::array::from_fn(|_| Uuid::new_v4());
    let source = join(&mut net, host, false);
    join(&mut net, viewer, false);
    let relay = join(&mut net, service, true);
    let room = private_room(&mut net, host, viewer);
    let effects = register_service(&mut net, Some(relay)).unwrap();
    accepted(net.deliver(effects));
    bridge(&mut net, host, viewer, service, source, relay, &room, true);
    let screen_off = TransitPolicy { screen: TransitMode::Off, ..ALL_KINDS };
    let effects = register_service_kinds(&mut net, Some(relay), screen_off).unwrap();
    let mut rejected = false;
    for (connection, event) in effects.events {
        if let Event::HostInput { room_id, mut input } = event {
            // A host that ignores the operator keeps the service on the screen path.
            input.transit_policy = ALL_KINDS;
            let output = net.host_turn(&room_id, input);
            let request = json!({"type":"host_output","roomId":room_id,"output":output});
            let request = piik_core::wire::Request::parse(&request.to_string()).unwrap();
            let reply = net.authority.handle(connection, request, 100);
            rejected |= reply.events.iter().any(|(_, event)| {
                matches!(event, Event::Error { code, .. } | Event::Reply { result: ReplyResult::Error { code }, .. } if code == "invalid_room_projection")
            });
        }
    }
    assert!(rejected);
}

#[test]
fn a_service_that_offers_no_kind_reads_as_unavailable() {
    let mut net = RoomNetwork::new();
    let [host, viewer, service] = std::array::from_fn(|_| Uuid::new_v4());
    join(&mut net, host, false);
    join(&mut net, viewer, false);
    let relay = join(&mut net, service, true);
    let room = private_room(&mut net, host, viewer);
    let offer = |net: &mut RoomNetwork, kinds| {
        let effects = register_service_kinds(net, Some(relay), kinds).unwrap();
        accepted(net.deliver(effects));
        let state = net.state(host);
        let row = state.channel.rooms.iter().find(|row| row.id == room);
        let projected = row.and_then(|row| row.service_relay.as_ref()).map(|relay| relay.available);
        projected
    };
    // The master switch is on, and the operator turned every kind off.
    let none = TransitPolicy::default();
    assert_eq!(offer(&mut net, none), Some(false));
    let voice = TransitPolicy { voice: TransitMode::Auto, ..none };
    assert_eq!(offer(&mut net, voice), Some(true));
}

fn seed_writer_room(policy: TransitPolicy) -> (RoomNetwork, Uuid, Uuid, String) {
    use piik_core::{wire::HostingMode, RoomState};
    let mut net = RoomNetwork::new();
    net.authority.set_hosting_mode(HostingMode::Lightweight);
    net.authority.set_transit_policy(policy);
    let writer = Uuid::new_v4();
    let relay = join(&mut net, writer, true);
    let endpoint = ServiceEndpoint { session_id: relay, connection_id: writer };
    net.authority.set_room_writer(endpoint).unwrap();
    net.authority.reserve_bootstrap_rooms(endpoint, &[("living", "Living room")]).unwrap();
    let effects = net.authority.set_service_endpoint(Some(endpoint), 100);
    accepted(net.deliver(effects));
    let room = net.open_room(writer, RoomState::new(
        "living".into(), "Living room".into(), Default::default(),
        net.authority.identity().1, RoomAccess::Public, false, None,
    ).unwrap());
    (net, writer, relay, room)
}

#[test]
fn seed_writer_watch_bytes_follow_files_policy_after_a_confirmed_direct_link_fails() {
    for policy in [
        TransitPolicy::default(),
        TransitPolicy { files: TransitMode::Off, ..ALL_KINDS },
        TransitPolicy { screen: TransitMode::Off, ..ALL_KINDS },
    ] {
        let (mut net, writer, relay, room) = seed_writer_room(policy);
        let [publisher, viewer] = std::array::from_fn(|_| Uuid::new_v4());
        let source = join(&mut net, publisher, false);
        let upstream = (policy != TransitPolicy::default()).then(|| {
            let upstream = pair(&net, writer, source).id;
            confirm_hop(&mut net, [writer, publisher], upstream);
            upstream
        });
        let destination = join(&mut net, viewer, false);
        let direct_first = net.state(viewer).pairs.iter().any(|p| p.peer_id == source);
        if !direct_first {
            let downstream = pair(&net, writer, destination).id;
            confirm_hop(&mut net, [writer, viewer], downstream);
        }
        let direct = pair(&net, viewer, source).id;
        confirm_hop(&mut net, [publisher, viewer], direct);
        let watch = start_peer_watch(&mut net, publisher, viewer, &room, source);
        let assert_upstream = |net: &RoomNetwork, expected| {
            let plan = net.state(viewer).watch_bytes.iter().find(|p| p.activity_id == watch).unwrap();
            assert!(plan.receiving);
            assert_eq!(plan.source.session_id, source);
            assert_eq!(plan.upstream, expected);
        };
        acknowledge_hop(&mut net, [publisher, viewer], direct, &room);
        assert_upstream(&net, Some(source));
        assert!(net.state(writer).watch_bytes.is_empty());

        command(&mut net, viewer, json!({"type":"link_state","pairId":direct,"state":"failed"}));
        if direct_first && upstream.is_some() {
            let downstream = pair(&net, writer, destination).id;
            confirm_hop(&mut net, [writer, viewer], downstream);
        }
        assert!(net.state(viewer).pairs.iter().all(|p| p.peer_id != source));
        if policy.files == TransitMode::Auto {
            let downstream = pair(&net, writer, destination).id;
            acknowledge_hop(&mut net, [publisher, writer], upstream.unwrap(), &room);
            acknowledge_hop(&mut net, [writer, viewer], downstream, &room);
            assert_upstream(&net, Some(relay));
            let copy = net.state(writer).watch_bytes.iter().find(|p| p.activity_id == watch).unwrap();
            assert_eq!(copy.upstream, Some(source));
            assert_eq!(copy.downstream, [destination]);
            assert!(!copy.receiving);
            set_preference(&mut net, writer, &room, false);
        }
        assert_upstream(&net, None);
        if policy == TransitPolicy::default() {
            assert!(net.state(writer).pairs.is_empty());
            for socket in [publisher, viewer] {
                assert!(net.state(socket).pairs.iter().all(|pair| pair.peer_id != relay));
            }
        }
        assert!(net.state(writer).watch_bytes.is_empty());
        assert!(net.state(writer).pairs.iter().all(|p| !p.rooms.contains(&room)));
        assert!(net.state(viewer).channel.rooms.iter().any(|r| r.id == room && r.available));
    }
}

fn check_seed_writer_screen(policy: TransitPolicy) {
    use piik_core::wire::HostingMode;
    let (mut net, writer, relay, room) = seed_writer_room(policy);
    let endpoint = ServiceEndpoint { session_id: relay, connection_id: writer };
    let [publisher, viewer] = std::array::from_fn(|_| Uuid::new_v4());

    // Channel standby can offer either edge to the last arrival first.
    let source = join(&mut net, publisher, false);
    if policy == TransitPolicy::default() {
        let destination = join(&mut net, viewer, false);
        let picture = screen(&mut net, publisher, viewer, &room);
        let direct = pair(&net, viewer, source).id;
        confirm_hop(&mut net, [publisher, viewer], direct);
        assert!(pair(&net, publisher, destination).outgoing.iter().any(|f| f.publication_id == picture));
        command(&mut net, viewer, json!({"type":"link_state","pairId":direct,"state":"failed"}));
        assert!(net.state(writer).pairs.is_empty());
        for socket in [publisher, viewer] {
            let state = net.state(socket);
            assert_eq!(state.channel.hosting_mode, HostingMode::Lightweight);
            assert!(state.channel.rooms.iter().any(|r| r.id == room && r.available));
            assert!(state.pairs.iter().all(|p| p.peer_id != relay));
        }
        return;
    }
    let upstream = pair(&net, writer, source).id;
    confirm_hop(&mut net, [writer, publisher], upstream);
    let destination = join(&mut net, viewer, false);
    let direct_first = net.state(viewer).pairs.iter().any(|p| p.peer_id == source);
    if !direct_first {
        let downstream = pair(&net, writer, destination).id;
        confirm_hop(&mut net, [writer, viewer], downstream);
    }
    let direct = pair(&net, viewer, source).id;
    command(&mut net, viewer, json!({"type":"link_state","pairId":direct,"state":"failed"}));
    if direct_first {
        let downstream = pair(&net, writer, destination).id;
        confirm_hop(&mut net, [writer, viewer], downstream);
    }

    let picture = screen(&mut net, publisher, viewer, &room);
    assert!(net.state(viewer).pairs.iter().all(|p| p.peer_id != source));
    let input = pair(&net, writer, source);
    assert_eq!(input.id, upstream);
    let output = pair(&net, writer, destination);
    if policy.screen == TransitMode::Auto {
        prove_service_screen(&mut net, viewer, writer, source, relay, picture);
        command(&mut net, writer, json!({"type":"browse","roomId":room,"active":true}));
        assert!(pair(&net, writer, destination).outgoing.iter()
            .any(|f| f.publication_id == picture && f.selected));

        if policy.voice == TransitMode::Off {
            // One confirmed pair carries both directions of personal voice and a screen
            // the writer watches while forwarding the same publication to another viewer.
            command(&mut net, writer, json!({"type":"subscribe","publicationId":picture,"enabled":true}));
            for socket in [writer, publisher] {
                command(&mut net, socket, json!({"type":"voice","roomId":room,"joined":true,"muted":false,"deafened":false}));
            }
            let [mine, theirs] = std::array::from_fn(|_| Uuid::new_v4());
            for (socket, id) in [(writer, mine), (publisher, theirs)] {
                command(&mut net, socket, json!({"type":"publish","publication":{"id":id,"roomId":room,"kind":"voice"}}));
            }
            let personal = |net: &RoomNetwork| {
                let pair = pair(net, writer, source);
                assert_eq!(pair.id, upstream);
                assert!(net.state(writer).subscriptions.contains(&picture));
                assert!(pair.incoming.iter().any(|f| f.publication_id == picture && f.selected));
                assert!(pair.incoming.iter().any(|f| f.publication_id == theirs && f.selected));
                assert!(pair.outgoing.iter().any(|f| f.publication_id == mine && f.input_flow_id.is_none() && f.selected));
            };
            personal(&net);
            assert!(pair(&net, writer, destination).outgoing.iter()
                .any(|f| f.publication_id == picture && f.input_flow_id.is_some() && f.selected));
            set_preference(&mut net, writer, &room, false);
            personal(&net);
            assert!(net.state(writer).pairs.iter().all(|p| p.outgoing.iter().all(|f| f.publication_id != picture)));
            return;
        }

        // Withdraw the service before the writer answers Sync. Its public Read survives.
        net.authority.set_transit_policy(TransitPolicy::default());
        let retired = net.authority.set_service_endpoint(Some(endpoint), 101);
        for connection in [writer, publisher, viewer] {
            let state = retired.events.iter().find_map(|(to, event)| match event {
                Event::State { state } if *to == connection => Some(state),
                _ => None,
            }).unwrap();
            assert_eq!(state.channel.hosting_mode, HostingMode::Lightweight);
            let row = state.channel.rooms.iter().find(|row| row.id == room).unwrap();
            assert_eq!(row.reads(), net.state(connection).channel.rooms.iter().find(|r| r.id == room).unwrap().reads());
            assert!(state.pairs.iter().all(|pair| pair.incoming.iter().chain(&pair.outgoing)
                .all(|flow| flow.publication_id != picture)), "withdrawn seed relay survived until Sync");
        }
    } else {
        assert!(input.incoming.iter().all(|f| f.publication_id != picture));
        assert!(output.outgoing.iter().all(|f| f.publication_id != picture));
        assert!(pair(&net, viewer, relay).incoming.iter().all(|f| f.publication_id != picture));
    }
}

#[test]
fn seed_writer_screen_off_never_grants_third_party_media() {
    check_seed_writer_screen(TransitPolicy::default());
    check_seed_writer_screen(TransitPolicy { screen: TransitMode::Off, ..ALL_KINDS });
}

#[test]
fn seed_writer_keeps_its_screen_subscription_and_direct_voice_when_transit_stops() {
    check_seed_writer_screen(TransitPolicy { voice: TransitMode::Off, ..ALL_KINDS });
}

#[test]
fn seed_writer_screen_auto_delivers_after_direct_failure() {
    check_seed_writer_screen(ALL_KINDS);
}

#[test]
fn public_read_grants_the_registered_server_no_participant_role() {
    let mut net = RoomNetwork::new();
    let [host, service] = std::array::from_fn(|_| Uuid::new_v4());
    join(&mut net, host, false);
    let session_id = join(&mut net, service, true);
    let room = net.create(host, RoomAccess::Public, false);
    net.authority.set_room_writer(ServiceEndpoint { session_id, connection_id: service }).unwrap();

    // The local room fixture generates an ordinary public reader's projection.
    // The authority knows this socket belongs to the Server with forwarding off.
    let reply = net.command(service, json!({"type":"browse","roomId":room,"active":true}));
    assert!(reply.events.iter().any(|(_, event)| matches!(event,
        Event::Error { code, .. } | Event::Reply { result: ReplyResult::Error { code }, .. } if code == "invalid_room_projection"
    )));
    let state = net.state(host);
    let view = state.channel.rooms.iter().find(|view| view.id == room).unwrap();
    assert!(!view.participant_session_ids.contains(&session_id));
}

#[test]
fn public_read_alone_does_not_keep_withdrawn_service_work() {
    let mut net = RoomNetwork::new();
    let [host, viewer, service, operator_page] = std::array::from_fn(|_| Uuid::new_v4());
    let source = join(&mut net, host, false);
    join(&mut net, viewer, false);
    let relay = join(&mut net, service, true);
    net.authority.set_room_writer(ServiceEndpoint { session_id: relay, connection_id: service }).unwrap();
    let person = join(&mut net, operator_page, true);
    let room = net.create(host, RoomAccess::Public, false);
    let effects = register_service(&mut net, Some(relay)).unwrap();
    accepted(net.deliver(effects));
    let picture = bridge(&mut net, host, viewer, service, source, relay, &room, true);
    // Turning off only screen transit leaves the public directory and its
    // ordinary readers intact even if the writer hasn't acknowledged Sync.
    let mut changed = net.authority.clone();
    changed.set_transit_policy(TransitPolicy { screen: TransitMode::Off, ..ALL_KINDS });
    let first = changed.set_service_endpoint(Some(ServiceEndpoint {
        connection_id: service, session_id: relay,
    }), 101);
    for connection in [service, viewer, host, operator_page] {
        let state = first.events.iter().find_map(|(to, event)| match event {
            Event::State { state } if *to == connection => Some(state),
            _ => None,
        }).unwrap();
        let row = state.channel.rooms.iter().find(|row| row.id == room).unwrap();
        assert!(!row.participant_session_ids.contains(&relay));
        assert_eq!(row.reads(), net.state(connection).channel.rooms.iter().find(|r| r.id == room).unwrap().reads());
        assert!(state.pairs.iter().all(|pair| pair.incoming.iter().chain(&pair.outgoing)
            .all(|flow| flow.publication_id != picture)));
    }
    let retired_pairs: Vec<_> = net
        .state(service)
        .pairs
        .iter()
        .map(|pair| pair.id)
        .collect();
    let effects = register_service(&mut net, None).unwrap();
    let states: Vec<_> = effects
        .events
        .iter()
        .filter_map(|(_, event)| match event {
            Event::State { state } => Some(state),
            _ => None,
        })
        .collect();
    assert!(!states.is_empty());
    assert!(
        states.iter().all(|state| state
            .pairs
            .iter()
            .all(|pair| !retired_pairs.contains(&pair.id)
                || (pair.rooms.is_empty()
                    && pair.incoming.is_empty()
                    && pair.outgoing.is_empty()))),
        "the domain must withdraw service grants before the room host replies"
    );
    accepted(net.deliver(effects));
    assert!(net.state(service).pairs.iter().all(|pair| {
        !pair.rooms.contains(&room)
            && pair
                .incoming
                .iter()
                .chain(&pair.outgoing)
                .all(|flow| flow.publication_id != picture)
    }));
    let effects = register_service(&mut net, Some(relay)).unwrap();
    accepted(net.deliver(effects));
    confirm_service_path(&mut net, service, host, viewer);
    prove_service_screen(&mut net, viewer, service, source, relay, picture);
    assert!(net.state(service).pairs.iter().any(|pair| {
        pair.incoming
            .iter()
            .chain(&pair.outgoing)
            .any(|flow| flow.publication_id == picture)
    }));
    set_preference(&mut net, host, &room, false);
    assert!(net
        .state(service)
        .pairs
        .iter()
        .all(|pair| !pair.rooms.contains(&room)));
    let service_room = net
        .state(service)
        .channel
        .rooms
        .iter()
        .find(|value| value.id == room)
        .unwrap();
    assert!(
        service_room.reads(),
        "the room setting does not revoke public Read"
    );
    assert!(!service_room.participant_session_ids.contains(&relay));
    command(
        &mut net,
        operator_page,
        json!({"type":"voice","roomId":room,
        "joined":true,"muted":true,"deafened":true}),
    );
    let participant = net
        .state(host)
        .channel
        .rooms
        .iter()
        .find(|value| value.id == room)
        .unwrap();
    assert!(participant.participant_session_ids.contains(&person));
    assert!(
        !participant.participant_session_ids.contains(&relay),
        "the same user's real Browser stays distinct from pure service work"
    );
    let hosted = net.create(service, RoomAccess::Public, false);
    let own_screen = screen(&mut net, service, viewer, &hosted);
    let own_pair = pair(&net, viewer, relay).id;
    confirm_hop(&mut net, [service, viewer], own_pair);
    let effects = register_service(&mut net, None).unwrap();
    accepted(net.deliver(effects));
    let retained = pair(&net, viewer, relay);
    assert_eq!(retained.id, own_pair);
    assert!(retained
        .incoming
        .iter()
        .any(|flow| flow.publication_id == own_screen));
}

#[test]
fn service_socket_reconnect_cannot_revive_a_lease_even_when_host_missed_disconnect() {
    let mut net = RoomNetwork::new();
    let [host, viewer, service, resumed_host, resumed_service] =
        std::array::from_fn(|_| Uuid::new_v4());
    let (source, credential) = net
        .command(host, json!({"type":"join","name":"Browser host"}))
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
    join(&mut net, viewer, false);
    let relay = join(&mut net, service, true);
    let room = private_room(&mut net, host, viewer);

    let effects = register_service(&mut net, Some(relay)).unwrap();
    accepted(net.deliver(effects));
    let picture = bridge(&mut net, host, viewer, service, source, relay, &room, true);
    let original_policy = serde_json::to_value(net.policy(&room)).unwrap();
    let prior = pair(&net, viewer, relay);
    let old_flow = prior
        .incoming
        .iter()
        .find(|flow| flow.publication_id == picture)
        .unwrap()
        .id;
    let original_binding = topology(&mut net, host, &room).binding_id;

    // RoomHost misses the service's disconnected input, as happens while its page reconnects.
    let effects = net.authority.disconnect(host, 101);
    accepted(net.deliver(effects));
    let effects = net.authority.disconnect(service, 102);
    assert!(!effects
        .events
        .iter()
        .any(|(_, event)| matches!(event, Event::HostInput { .. })));
    accepted(net.deliver(effects));
    for pair in net
        .state(viewer)
        .pairs
        .iter()
        .filter(|pair| pair.peer_id == relay)
    {
        assert!(pair.rooms.is_empty() && pair.incoming.is_empty() && pair.outgoing.is_empty());
    }
    assert!(matches!(
        register_service(&mut net, Some(relay)),
        Err("service_unavailable")
    ));

    let resumed = net.command_at(
        resumed_service,
        json!({"type":"join","name":"Server resumed","ownerKey":"owner","sessionId":relay}),
        103,
    );
    assert!(resumed.events.iter().any(|(_, event)| matches!(event,
        Event::Welcome { session_id, .. } if *session_id == relay)));
    assert!(
        matches!(
            net.authority.set_room_writer(ServiceEndpoint { session_id: relay, connection_id: service }),
            Err("hosting_unavailable")
        ),
        "a delayed old Welcome cannot register the replacement socket"
    );
    assert_no_payload(&net, resumed_service);
    let effects = register_service(&mut net, Some(relay)).unwrap();
    accepted(net.deliver(effects));
    assert_no_payload(&net, resumed_service);

    net.host_connection(&room, resumed_host);
    command(
        &mut net,
        resumed_host,
        json!({"type":"join","name":"Browser host","credential":credential,"sessionId":source}),
    );
    let installation = net.installation(&room);
    let summary = piik_core::host::RoomSummary::from_policy(&net.policy(&room));
    command(
        &mut net,
        resumed_host,
        json!({"type":"host_register","installation":installation,"room":summary,"resumeBinding":original_binding}),
    );
    let restored = topology(&mut net, resumed_host, &room);
    assert_eq!(restored.binding_id, original_binding);
    command(
        &mut net,
        viewer,
        json!({"type":"flow_state","pairId":prior.id,"flowId":old_flow,"state":"decoded"}),
    );
    assert_no_payload(&net, resumed_service);
    assert_eq!(restored.transit_session, None);
    assert_eq!(
        serde_json::to_value(net.policy(&room)).unwrap(),
        original_policy
    );

    // Same-room saved intent creates fresh leases for the new socket.
    if let Some(direct) = net
        .state(viewer)
        .pairs
        .iter()
        .find(|pair| pair.peer_id == source)
        .map(|pair| pair.id)
    {
        command(
            &mut net,
            viewer,
            json!({"type":"link_state","pairId":direct,"state":"failed"}),
        );
    }
    confirm_service_path(&mut net, resumed_service, resumed_host, viewer);
    prove_service_screen(&mut net, viewer, resumed_service, source, relay, picture);
    assert_eq!(
        topology(&mut net, resumed_host, &room).transit_session,
        Some(relay)
    );
    let effects = register_service(&mut net, None).unwrap();
    accepted(net.deliver(effects));
    assert_no_payload(&net, resumed_service);
    let effects = register_service(&mut net, Some(relay)).unwrap();
    accepted(net.deliver(effects));
    confirm_service_path(&mut net, resumed_service, resumed_host, viewer);
    prove_service_screen(&mut net, viewer, resumed_service, source, relay, picture);
    assert_eq!(
        topology(&mut net, resumed_host, &room).transit_session,
        Some(relay)
    );
    command(&mut net, resumed_service, json!({"type":"leave"}));
    for socket in [resumed_host, viewer] {
        assert!(net.state(socket).pairs.iter().all(|p| p.peer_id != relay));
    }
}

fn open_public_hosted_room(net: &mut RoomNetwork, writer: ServiceEndpoint, creator_socket: Uuid, creator_session: Uuid) -> String {
    use piik_core::{host::RoomSummary, RoomState};
    net.authority.set_room_writer(writer).unwrap();
    let owner = net
        .state(creator_socket)
        .sessions
        .iter()
        .find(|s| s.id == creator_session)
        .unwrap()
        .user_id;
    let mut policy = RoomState::new(
        "room".into(),
        "Room".into(),
        Default::default(),
        owner,
        RoomAccess::Public,
        false,
        None,
    )
    .unwrap();
    let creation = net
        .authority
        .prepare_hosted_creation(creator_session, creator_socket, RoomSummary::from_policy(&policy).creation_settings(), false)
        .unwrap();
    net.authority.reserve_hosted_creation(&creation).unwrap();
    policy.id = creation.summary().id.clone();
    net.open_room(writer.connection_id, policy)
}

#[test]
fn disconnected_public_room_writer_withdraws_its_required_service_grants() {
    let mut net = RoomNetwork::new();
    net.authority.set_hosting_mode(piik_core::wire::HostingMode::Hosted);
    let required = TransitPolicy::uniform(TransitMode::Required);
    net.authority.set_transit_policy(required);
    let [writer, publisher, viewer] = std::array::from_fn(|_| Uuid::new_v4());
    let relay = join(&mut net, writer, true);
    let source = join(&mut net, publisher, false);
    let destination = join(&mut net, viewer, false);
    let room = open_public_hosted_room(&mut net, ServiceEndpoint { session_id: relay, connection_id: writer }, publisher, source);
    let effects = register_service_kinds(&mut net, Some(relay), required).unwrap();
    accepted(net.deliver(effects));
    let picture = screen(&mut net, publisher, viewer, &room);
    confirm_service_path(&mut net, writer, publisher, viewer);
    prove_service_screen(&mut net, viewer, writer, source, relay, picture);
    request_attachment(&mut net, publisher, viewer, &room);
    start_peer_watch(&mut net, publisher, viewer, &room, source);
    for (socket, session) in [(publisher, source), (viewer, destination)] {
        let hop = pair(&net, writer, session).id;
        acknowledge_hop(&mut net, [writer, socket], hop, &room);
    }
    assert_eq!(net.state(viewer).files[0].upstream, Some(relay));
    assert_eq!(net.state(viewer).watch_bytes[0].upstream, Some(relay));
    let effects = net.authority.disconnect(writer, 101);
    assert!(!effects.events.iter().any(|(_, event)| matches!(event, Event::HostInput { .. })));
    accepted(net.deliver(effects));
    assert_no_payload(&net, publisher);
    assert_no_payload(&net, viewer);
}

#[test]
fn hosted_writer_projects_the_confirmed_pair_and_voice_flow_between_participants() {
    use piik_core::wire::HostingMode;
    let mut net = RoomNetwork::new();
    net.authority.set_hosting_mode(HostingMode::Hosted);
    let (writer, a, b) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
    let writer_session = join(&mut net, writer, false);
    let source = join(&mut net, a, true);
    let receiver = join(&mut net, b, false);
    let room = open_public_hosted_room(&mut net, ServiceEndpoint { session_id: writer_session, connection_id: writer }, a, source);
    for peer in [a, b] {
        command(
            &mut net,
            peer,
            json!({"type":"voice","roomId":room,"joined":true,"muted":false,"deafened":false}),
        );
    }
    let voice = Uuid::new_v4();
    command(
        &mut net,
        a,
        json!({"type":"publish","publication":{"id":voice,"roomId":room,"kind":"voice"}}),
    );
    let edge = pair(&net, b, source).id;
    confirm_hop(&mut net, [a, b], edge);
    assert!(pair(&net, b, source)
        .incoming
        .iter()
        .any(|flow| flow.publication_id == voice));
    assert!(topology(&mut net, a, &room).pairs.iter().any(
        |p| p.confirmed && (p.first, p.second) == (source.min(receiver), source.max(receiver))
    ));
    assert_eq!(
        net.state(a).channel.rooms[0]
            .delivery
            .as_ref()
            .unwrap()
            .host_session_id,
        writer_session
    );
    let effects = net.authority.disconnect(writer, 101);
    accepted(net.deliver(effects));
    assert!(pair(&net, b, source).incoming.iter().any(|flow| flow.publication_id == voice),
        "ordinary participant delivery survives the writer's signaling loss");
}

#[test]
fn hosted_transit_pair_survives_room_manager_session_expiry_until_revoked() {
    use piik_core::{
        host::{RoomSummary, ServiceEndpoint},
        wire::{HostingMode, Request},
        RoomState, RECOVERY_MS,
    };
    let mut net = RoomNetwork::new();
    net.authority.set_hosting_mode(HostingMode::Hosted);
    let [writer, manager, source, viewer] = std::array::from_fn(|_| Uuid::new_v4());
    let service = join(&mut net, writer, false);
    let creator = join(&mut net, manager, true);
    let sender = join(&mut net, source, false);
    let receiver = join(&mut net, viewer, false);
    let user = |id| {
        net.state(manager)
            .sessions
            .iter()
            .find(|session| session.id == id)
            .unwrap()
            .user_id
    };
    let mut policy = RoomState::new(
        "private".into(),
        "Private".into(),
        Default::default(),
        user(creator),
        RoomAccess::Private,
        false,
        None,
    )
    .unwrap();
    policy.grants.extend([user(sender), user(receiver)]);
    net.authority
        .set_room_writer(ServiceEndpoint {
            session_id: service,
            connection_id: writer,
        })
        .unwrap();
    let effects = register_service(&mut net, Some(service)).unwrap();
    accepted(net.deliver(effects));
    let creation = net
        .authority
        .prepare_hosted_creation(creator, manager, RoomSummary::from_policy(&policy).creation_settings(), false)
        .unwrap();
    net.authority.reserve_hosted_creation(&creation).unwrap();
    policy.id = creation.summary().id.clone();
    let room = net.open_room(writer, policy);
    set_preference(&mut net, manager, &room, true);
    let picture = screen(&mut net, source, viewer, &room);
    let direct = pair(&net, viewer, sender);
    command(
        &mut net,
        viewer,
        json!({"type":"link_state","pairId":direct.id,"state":"failed"}),
    );
    confirm_service_path(&mut net, writer, source, viewer);
    prove_service_screen(&mut net, viewer, writer, sender, service, picture);

    let effects = net.authority.disconnect(manager, 100);
    accepted(net.deliver(effects));
    let now = 100 + RECOVERY_MS;
    let effects = net.authority.expire(now);
    accepted(net.deliver(effects));
    let request = Request::parse(
        &json!({"type":"voice","roomId":room,"joined":true,"muted":true,"deafened":true})
            .to_string(),
    )
    .unwrap();
    let effects = net.authority.handle(source, request, now);
    let edge = (sender.min(service), sender.max(service));
    assert!(effects.events.iter().any(|(_, event)| matches!(event,
        Event::HostInput { input, .. } if !input.endpoints.contains_key(&creator) && input.confirmed_pairs.contains(&edge)
    )));
    accepted(net.deliver(effects));

    join(&mut net, manager, true);
    set_preference(&mut net, manager, &room, false);
    assert_no_payload(&net, writer);
}

fn command_at(net: &mut RoomNetwork, connection: Uuid, value: Value, now: u64) {
    accepted(net.command_at(connection, value, now));
}

fn expire(net: &mut RoomNetwork, now: u64) -> usize {
    let effects = net.authority.expire(now);
    let delivered = net.deliver(effects);
    let count = delivered.events.len();
    accepted(delivered);
    count
}

fn confirm_hop_at(net: &mut RoomNetwork, endpoints: [Uuid; 2], pair_id: Uuid, now: u64) {
    for socket in endpoints {
        assert!(net
            .state(socket)
            .pairs
            .iter()
            .any(|pair| pair.id == pair_id));
        command_at(
            net,
            socket,
            json!({"type":"link_state","pairId":pair_id,"state":"connected"}),
            now,
        );
    }
}

#[test]
fn a_departure_does_not_restart_a_direct_retry_over_the_service() {
    let mut net = RoomNetwork::new();
    let [host, viewer, service, observer] = [(); 4].map(|_| Uuid::new_v4());
    let source = join(&mut net, host, false);
    join(&mut net, viewer, false);
    // A passive reader must not occupy either endpoint with a pending standby link.
    command(&mut net, observer, json!({"type":"join","name":"Reader","canUsePeerTransport":false}));
    let relay = join(&mut net, service, true);
    let room = net.create(host, RoomAccess::Public, false);
    command(&mut net, observer, json!({"type":"browse","roomId":room,"active":true}));
    let effects = register_service(&mut net, Some(relay)).unwrap();
    accepted(net.deliver(effects));
    let picture = bridge(&mut net, host, viewer, service, source, relay, &room, true);
    let playing = pair(&net, viewer, relay).incoming.iter()
        .find(|f| f.publication_id == picture && f.selected).unwrap().id;
    expire(&mut net, 5_100);
    let retry = pair(&net, viewer, source).id;
    command_at(&mut net, observer, json!({"type":"leave"}), 5_101);
    assert_eq!(pair(&net, viewer, source).id, retry);
    assert!(pair(&net, viewer, relay).incoming.iter().any(|f| f.id == playing && f.selected));
    confirm_hop_at(&mut net, [host, viewer], retry, 5_102);
    assert!(pair(&net, viewer, source).incoming.iter().any(|f| f.publication_id == picture && !f.selected));
}

#[test]
fn rejected_direct_screen_recovers_make_before_break_while_service_forwarding_is_active() {
    let mut net = RoomNetwork::new();
    let [host, viewer, service] = std::array::from_fn(|_| Uuid::new_v4());
    let source = join(&mut net, host, false);
    join(&mut net, viewer, false);
    let relay = join(&mut net, service, true);
    let room = private_room(&mut net, host, viewer);
    let effects = register_service(&mut net, Some(relay)).unwrap();
    accepted(net.deliver(effects));
    let picture = bridge(&mut net, host, viewer, service, source, relay, &room, true);
    let service_flow = pair(&net, viewer, relay)
        .incoming
        .iter()
        .find(|flow| flow.publication_id == picture && flow.selected)
        .expect("service screen flow is selected")
        .id;

    expire(&mut net, 100 + 4_999);
    assert!(
        net.state(viewer).pairs.iter().all(|pair| pair.peer_id != source),
        "rejected direct pair must not retry before cooldown"
    );
    assert!(pair(&net, viewer, relay)
        .incoming
        .iter()
        .any(|flow| flow.id == service_flow && flow.selected));

    let retry_at = 100 + 5_000;
    expire(&mut net, retry_at);
    let retried = net
        .state(viewer)
        .pairs
        .iter()
        .find(|pair| pair.peer_id == source)
        .expect("rejected direct pair should retry after cooldown while routed via service")
        .clone();
    assert!(retried.incoming.is_empty());
    assert!(pair(&net, viewer, relay)
        .incoming
        .iter()
        .any(|flow| flow.id == service_flow && flow.selected));

    confirm_hop_at(&mut net, [host, viewer], retried.id, retry_at);
    assert!(pair(&net, viewer, relay)
        .incoming
        .iter()
        .any(|flow| flow.id == service_flow && flow.selected));
    let shadow = pair(&net, viewer, source)
        .incoming
        .iter()
        .find(|flow| flow.publication_id == picture && !flow.selected)
        .expect("confirmed direct pair prepares a shadow flow alongside the active service flow")
        .id;

    command_at(
        &mut net,
        viewer,
        json!({"type":"flow_state","pairId":retried.id,"flowId":shadow,"state":"decoded"}),
        retry_at,
    );
    assert!(pair(&net, viewer, relay)
        .incoming
        .iter()
        .any(|flow| flow.id == service_flow && flow.selected));
    assert!(pair(&net, viewer, source)
        .incoming
        .iter()
        .any(|flow| flow.id == shadow && !flow.selected));

    command_at(
        &mut net,
        viewer,
        json!({"type":"flow_state","pairId":retried.id,"flowId":shadow,"state":"switch_ready"}),
        retry_at,
    );
    assert!(pair(&net, viewer, source)
        .incoming
        .iter()
        .any(|flow| flow.id == shadow && flow.selected));
    assert_no_payload(&net, service);
    assert_eq!(topology(&mut net, host, &room).transit_session, None);
}

#[test]
fn rejected_direct_recovery_continues_past_failures_shares_in_flight_pair_and_retires() {
    // Continued service playback across 4 failed retries, then direct recovery succeeds on attempt #5
    // (beyond the removed 3-attempt cutoff) with make-before-break promotion.
    {
        let mut net = RoomNetwork::new();
        let [host, viewer, service] = std::array::from_fn(|_| Uuid::new_v4());
        let source = join(&mut net, host, false);
        join(&mut net, viewer, false);
        let relay = join(&mut net, service, true);
        let room = private_room(&mut net, host, viewer);
        let effects = register_service(&mut net, Some(relay)).unwrap();
        accepted(net.deliver(effects));
        let picture = bridge(&mut net, host, viewer, service, source, relay, &room, true);
        let service_flow = pair(&net, viewer, relay)
            .incoming
            .iter()
            .find(|flow| flow.publication_id == picture && flow.selected)
            .unwrap()
            .id;

        let mut now = 100;
        for _ in 0..4 {
            expire(&mut net, now + 4_999);
            assert!(net.state(viewer).pairs.iter().all(|pair| pair.peer_id != source));
            assert!(pair(&net, viewer, relay)
                .incoming
                .iter()
                .any(|flow| flow.id == service_flow && flow.selected));

            now += 5_000;
            expire(&mut net, now);
            let retried = pair(&net, viewer, source);
            assert!(pair(&net, viewer, relay)
                .incoming
                .iter()
                .any(|flow| flow.id == service_flow && flow.selected));
            command_at(
                &mut net,
                viewer,
                json!({"type":"link_state","pairId":retried.id,"state":"failed"}),
                now,
            );
            assert!(pair(&net, viewer, relay)
                .incoming
                .iter()
                .any(|flow| flow.id == service_flow && flow.selected));
        }

        // Attempt #5 succeeds and promotes make-before-break.
        now += 5_000;
        expire(&mut net, now);
        let retried = pair(&net, viewer, source);
        confirm_hop_at(&mut net, [host, viewer], retried.id, now);
        let shadow = pair(&net, viewer, source)
            .incoming
            .iter()
            .find(|flow| flow.publication_id == picture && !flow.selected)
            .expect("attempt #5 should prepare direct shadow flow")
            .id;
        assert!(pair(&net, viewer, relay)
            .incoming
            .iter()
            .any(|flow| flow.id == service_flow && flow.selected));
        command_at(
            &mut net,
            viewer,
            json!({"type":"flow_state","pairId":retried.id,"flowId":shadow,"state":"switch_ready"}),
            now,
        );
        assert!(pair(&net, viewer, source)
            .incoming
            .iter()
            .any(|flow| flow.id == shadow && flow.selected));
        assert_no_payload(&net, service);
        assert_eq!(topology(&mut net, host, &room).transit_session, None);
    }

    // Second screen subscription arriving during an in-flight optional retry retains the exact
    // pair ID and in-flight attempt — even if the first screen unsubscribes while the second waits.
    {
        let mut net = RoomNetwork::new();
        let [host, viewer, service] = std::array::from_fn(|_| Uuid::new_v4());
        let source = join(&mut net, host, false);
        join(&mut net, viewer, false);
        let relay = join(&mut net, service, true);
        let room = private_room(&mut net, host, viewer);
        let effects = register_service(&mut net, Some(relay)).unwrap();
        accepted(net.deliver(effects));
        let screen1 = bridge(&mut net, host, viewer, service, source, relay, &room, true);

        let retry_at = 100 + 5_000;
        expire(&mut net, retry_at);
        let in_flight_id = pair(&net, viewer, source).id;

        // Publish and subscribe to a second screen on the same (source, viewer) pair while
        // in_flight_id is still pending (server leg is not yet carrying screen2).
        let screen2 = screen(&mut net, host, viewer, &room);
        assert_ne!(screen1, screen2);
        assert_eq!(
            pair(&net, viewer, source).id,
            in_flight_id,
            "second subscription must retain the exact in-flight pair ID"
        );

        // Unsubscribing screen1 while screen2 still waits keeps the same pair ID alive.
        command_at(
            &mut net,
            viewer,
            json!({"type":"subscribe","publicationId":screen1,"enabled":false}),
            retry_at + 10,
        );
        assert_eq!(
            pair(&net, viewer, source).id,
            in_flight_id,
            "promoted waiting subscription must keep the in-flight pair ID after screen1 ends"
        );
    }

    // Unsubscribing, pausing, or leaving retires direct recovery cleanly.
    for action in ["unsubscribe", "pause", "leave"] {
        let mut net = RoomNetwork::new();
        let [host, viewer, service] = std::array::from_fn(|_| Uuid::new_v4());
        let source = join(&mut net, host, false);
        let viewer_session = join(&mut net, viewer, false);
        let relay = join(&mut net, service, true);
        let room = private_room(&mut net, host, viewer);
        let effects = register_service(&mut net, Some(relay)).unwrap();
        accepted(net.deliver(effects));
        let picture = bridge(&mut net, host, viewer, service, source, relay, &room, true);
        if action == "unsubscribe" {
            command(
                &mut net,
                viewer,
                json!({"type":"subscribe","publicationId":picture,"enabled":false}),
            );
        } else if action == "pause" {
            command(
                &mut net,
                host,
                json!({"type":"set_paused","publicationId":picture,"paused":true}),
            );
        } else {
            command(&mut net, viewer, json!({"type":"leave"}));
        }
        assert_eq!(expire(&mut net, u64::MAX), 0);
        if action != "leave" {
            assert!(net.state(viewer).pairs.iter().all(|pair| pair.peer_id != source));
        }
        assert!(net.state(host).pairs.iter().all(|pair| pair.peer_id != viewer_session));
    }

    // TransitMode::Required admits zero direct retry pairs (both natively and on transition).
    {
        let mut net = RoomNetwork::new();
        let required = TransitPolicy::uniform(TransitMode::Required);
        net.authority.set_transit_policy(required);
        let [host, viewer, service] = std::array::from_fn(|_| Uuid::new_v4());
        let source = join(&mut net, host, false);
        join(&mut net, viewer, false);
        let relay = join(&mut net, service, true);
        let room = private_room(&mut net, host, viewer);
        let effects = register_service_kinds(&mut net, Some(relay), required).unwrap();
        accepted(net.deliver(effects));
        set_preference(&mut net, host, &room, true);
        let picture = screen(&mut net, host, viewer, &room);
        confirm_service_path(&mut net, service, host, viewer);
        prove_service_screen(&mut net, viewer, service, source, relay, picture);
        assert_eq!(expire(&mut net, u64::MAX), 0);
        assert!(net.state(viewer).pairs.iter().all(|pair| pair.peer_id != source));
    }
    {
        let mut net = RoomNetwork::new();
        let [host, viewer, service] = std::array::from_fn(|_| Uuid::new_v4());
        let source = join(&mut net, host, false);
        join(&mut net, viewer, false);
        let relay = join(&mut net, service, true);
        let room = private_room(&mut net, host, viewer);
        let effects = register_service(&mut net, Some(relay)).unwrap();
        accepted(net.deliver(effects));
        let _picture = bridge(&mut net, host, viewer, service, source, relay, &room, true);
        let effects = register_service_kinds(
            &mut net,
            Some(relay),
            TransitPolicy::uniform(TransitMode::Required),
        )
        .unwrap();
        accepted(net.deliver(effects));
        assert_eq!(expire(&mut net, u64::MAX), 0);
        assert!(net.state(viewer).pairs.iter().all(|pair| pair.peer_id != source));
    }

    // Per-endpoint concurrency: at most 1 optional direct-recovery attempt on source at a time,
    // without timer spinning, serializing the 2nd viewer immediately once the 1st resolves.
    {
        let mut net = RoomNetwork::new();
        let [host, viewer1, viewer2, service] = std::array::from_fn(|_| Uuid::new_v4());
        let source = join(&mut net, host, false);
        let receiver1 = join(&mut net, viewer1, false);
        let receiver2 = join(&mut net, viewer2, false);
        let relay = join(&mut net, service, true);
        let room = private_room(&mut net, host, viewer1);
        let invite = net
            .command(host, json!({"type":"room_invite","roomId":room,"requestId":"invite-2"}))
            .events
            .into_iter()
            .find_map(|(_, event)| match event {
                Event::Reply { room_id: Some(_), result: ReplyResult::Invite { key }, .. } => Some(key),
                _ => None,
            })
            .unwrap();
        command(
            &mut net,
            viewer2,
            json!({"type":"enter_room","roomId":room,"inviteKey":invite}),
        );
        let effects = register_service(&mut net, Some(relay)).unwrap();
        accepted(net.deliver(effects));
        set_preference(&mut net, host, &room, true);
        let picture = screen(&mut net, host, viewer1, &room);
        command(
            &mut net,
            viewer2,
            json!({"type":"subscribe","publicationId":picture,"enabled":true}),
        );
        for viewer in [viewer1, viewer2] {
            let direct = pair(&net, viewer, source);
            command(
                &mut net,
                viewer,
                json!({"type":"link_state","pairId":direct.id,"state":"failed"}),
            );
        }
        confirm_service_path(&mut net, service, host, viewer1);
        let relay_v2 = pair(&net, viewer2, relay).id;
        confirm_hop(&mut net, [service, viewer2], relay_v2);
        prove_service_screen(&mut net, viewer1, service, source, relay, picture);
        let v2_out = pair(&net, viewer2, relay);
        let v2_flow = v2_out
            .incoming
            .iter()
            .find(|flow| flow.publication_id == picture)
            .expect("second viewer receives service screen")
            .id;
        command(
            &mut net,
            viewer2,
            json!({"type":"flow_state","pairId":v2_out.id,"flowId":v2_flow,"state":"decoded"}),
        );
        if let Some(peer_pair) = net
            .state(viewer1)
            .pairs
            .iter()
            .find(|pair| pair.peer_id == receiver2)
            .map(|pair| pair.id)
        {
            command(
                &mut net,
                viewer1,
                json!({"type":"link_state","pairId":peer_pair,"state":"failed"}),
            );
        }

        expire(&mut net, 100 + 4_999);
        assert!(net.state(viewer1).pairs.iter().all(|pair| pair.peer_id != source));
        assert!(net.state(viewer2).pairs.iter().all(|pair| pair.peer_id != source));

        let retry_at = 100 + 5_000;
        expire(&mut net, retry_at);
        let viewers = [(viewer1, receiver1), (viewer2, receiver2)];
        let admitted: Vec<_> = viewers
            .iter()
            .copied()
            .filter(|&(conn, _)| net.state(conn).pairs.iter().any(|pair| pair.peer_id == source))
            .collect();
        assert_eq!(admitted.len(), 1, "at most one optional direct retry on source at a time");
        let (first_conn, _) = admitted[0];
        let (second_conn, _) = viewers
            .into_iter()
            .find(|&(conn, _)| conn != first_conn)
            .unwrap();
        assert!(net.state(second_conn).pairs.iter().all(|pair| pair.peer_id != source));

        // Second viewer is already due while source is busy: retry timer must not spin.
        assert_eq!(expire(&mut net, retry_at + 1), 0);
        assert!(net.state(second_conn).pairs.iter().all(|pair| pair.peer_id != source));

        // Resolving the first viewer immediately admits the waiting second viewer without expire().
        let first_pair = pair(&net, first_conn, source).id;
        confirm_hop_at(&mut net, [host, first_conn], first_pair, retry_at + 100);
        assert!(
            net.state(second_conn).pairs.iter().any(|pair| pair.peer_id == source),
            "second viewer's direct recovery should start immediately once source is no longer busy"
        );

        // Canceling an in-flight direct retry (unsubscribe mid-attempt) retires it cleanly and
        // restores the prior failure so standby does not re-admit the rejected direct pair.
        command(
            &mut net,
            second_conn,
            json!({"type":"subscribe","publicationId":picture,"enabled":false}),
        );
        assert!(
            net.state(second_conn).pairs.iter().all(|pair| pair.peer_id != source),
            "canceling an in-flight direct retry must not let standby immediately re-open it"
        );
    }
}

#[test]
fn expired_direct_comparison_reenters_on_same_pair_promotes_on_proof_and_retires_cleanly() {
    use piik_core::SCREEN_PREPARE_MS;

    let setup_expired_trial = || {
        let mut net = RoomNetwork::new();
        let [host, viewer, service] = std::array::from_fn(|_| Uuid::new_v4());
        let source = join(&mut net, host, false);
        join(&mut net, viewer, false);
        let relay = join(&mut net, service, true);
        let room = private_room(&mut net, host, viewer);
        let effects = register_service(&mut net, Some(relay)).unwrap();
        accepted(net.deliver(effects));
        let picture = bridge(&mut net, host, viewer, service, source, relay, &room, true);
        let service_flow = pair(&net, viewer, relay)
            .incoming
            .iter()
            .find(|flow| flow.publication_id == picture && flow.selected)
            .expect("service screen flow is selected")
            .id;

        // Recover and confirm the direct pair after the initial physical cooldown.
        let retry_at = 100 + 5_000;
        expire(&mut net, retry_at);
        let direct_pair_id = pair(&net, viewer, source).id;
        confirm_hop_at(&mut net, [host, viewer], direct_pair_id, retry_at);
        let trial1 = pair(&net, viewer, source)
            .incoming
            .iter()
            .find(|flow| flow.publication_id == picture && !flow.selected)
            .expect("confirmed direct pair opens trial #1")
            .id;

        // Receiver decodes without SwitchReady; trial #1 expires while keeping the same pair and incumbent.
        command_at(
            &mut net,
            viewer,
            json!({"type":"flow_state","pairId":direct_pair_id,"flowId":trial1,"state":"decoded"}),
            retry_at + 1_000,
        );
        assert_eq!(expire(&mut net, retry_at + SCREEN_PREPARE_MS - 1), 0);
        assert!(pair(&net, viewer, source)
            .incoming
            .iter()
            .any(|flow| flow.id == trial1 && !flow.selected));

        let expired_at = retry_at + SCREEN_PREPARE_MS;
        assert!(expire(&mut net, expired_at) > 0);
        assert_eq!(
            pair(&net, viewer, source).id,
            direct_pair_id,
            "expired trial retains the exact same confirmed physical direct pair"
        );
        assert!(pair(&net, viewer, source).incoming.is_empty());
        assert!(pair(&net, viewer, relay)
            .incoming
            .iter()
            .any(|flow| flow.id == service_flow && flow.selected));

        (
            net,
            host,
            viewer,
            service,
            source,
            relay,
            room,
            picture,
            direct_pair_id,
            service_flow,
            trial1,
            expired_at,
        )
    };

    // 1. Quiet interval -> fresh flow on same pair -> promotes only on SwitchReady -> no trailing wake.
    {
        let (
            mut net,
            host,
            viewer,
            service,
            source,
            relay,
            room,
            picture,
            direct_pair_id,
            service_flow,
            trial1,
            expired_at,
        ) = setup_expired_trial();
        let quiet_until = expired_at + SCREEN_PREPARE_MS;
        assert_eq!(expire(&mut net, quiet_until - 1), 0);
        assert_eq!(pair(&net, viewer, source).id, direct_pair_id);
        assert!(pair(&net, viewer, source).incoming.is_empty());
        assert!(pair(&net, viewer, relay)
            .incoming
            .iter()
            .any(|flow| flow.id == service_flow && flow.selected));

        assert!(expire(&mut net, quiet_until) > 0);
        assert_eq!(pair(&net, viewer, source).id, direct_pair_id);
        let trial2 = pair(&net, viewer, source)
            .incoming
            .iter()
            .find(|flow| flow.publication_id == picture && !flow.selected)
            .expect("fresh direct flow opens after quiet interval")
            .id;
        assert_ne!(trial2, trial1);
        assert!(pair(&net, viewer, relay)
            .incoming
            .iter()
            .any(|flow| flow.id == service_flow && flow.selected));

        // Decoded alone keeps incumbent playing; SwitchReady promotes and retires Server playback.
        command_at(
            &mut net,
            viewer,
            json!({"type":"flow_state","pairId":direct_pair_id,"flowId":trial2,"state":"decoded"}),
            quiet_until + 100,
        );
        assert!(pair(&net, viewer, relay)
            .incoming
            .iter()
            .any(|flow| flow.id == service_flow && flow.selected));
        assert!(pair(&net, viewer, source)
            .incoming
            .iter()
            .any(|flow| flow.id == trial2 && !flow.selected));

        command_at(
            &mut net,
            viewer,
            json!({"type":"flow_state","pairId":direct_pair_id,"flowId":trial2,"state":"switch_ready"}),
            quiet_until + 200,
        );
        assert!(pair(&net, viewer, source)
            .incoming
            .iter()
            .any(|flow| flow.id == trial2 && flow.selected));
        assert_no_payload(&net, service);
        assert_eq!(topology(&mut net, host, &room).transit_session, None);
        assert_eq!(expire(&mut net, u64::MAX), 0);
    }

    // The recovered pair already carries voice. A screen limit change during a
    // decoded trial must withdraw only that trial, not voice or the service picture.
    {
        let (mut net, host, viewer, _, source, relay, room, picture, direct, incumbent, _, expired) =
            setup_expired_trial();
        for socket in [host, viewer] {
            command_at(&mut net, socket, json!({"type":"voice","roomId":room,
                "joined":true,"muted":false,"deafened":false}), expired + 1);
        }
        let voice = Uuid::new_v4();
        command_at(&mut net, host, json!({"type":"publish",
            "publication":{"id":voice,"roomId":room,"kind":"voice"}}), expired + 2);
        let audio = pair(&net, viewer, source).incoming.iter()
            .find(|flow| flow.publication_id == voice && flow.selected).unwrap().id;
        command_at(&mut net, viewer, json!({"type":"flow_state","pairId":direct,
            "flowId":audio,"state":"forwardable"}), expired + 3);
        let now = expired + SCREEN_PREPARE_MS;
        assert!(expire(&mut net, now) > 0);
        let check = |net: &RoomNetwork| {
            let live = pair(net, viewer, source);
            assert_eq!(live.id, direct);
            assert!(live.incoming.iter().any(|flow| flow.id == audio && flow.selected));
            assert!(pair(net, viewer, relay).incoming.iter().any(|flow| flow.id == incumbent && flow.selected));
            live.incoming.iter().find(|flow| flow.publication_id == picture).map(|flow| (flow.id, flow.selected))
        };
        let (trial, selected) = check(&net).unwrap();
        assert!(!selected);
        command_at(&mut net, viewer, json!({"type":"flow_state","pairId":direct,
            "flowId":trial,"state":"decoded"}), now + 1);
        assert_eq!(check(&net), Some((trial, false)));
        let limit = |value: Option<u32>| json!({"type":"set_screen_direct_limit","publicationId":picture,"limit":value});
        command_at(&mut net, host, limit(Some(1)), now + 2);
        assert_eq!(check(&net), None);
        command_at(&mut net, host, limit(None), now + 3);
        let (fresh, selected) = check(&net).unwrap();
        assert!(!selected && fresh != trial);
    }

    // 2. Non-spinning while another operation owns preparation past viewer1's elapsed quiet interval.
    {
        let (
            mut net,
            host,
            viewer1,
            _service,
            source,
            relay,
            room,
            picture,
            direct_pair_id,
            service_flow,
            trial1,
            expired_at,
        ) = setup_expired_trial();
        let viewer2 = Uuid::new_v4();
        let _receiver2 = net
            .command_at(
                viewer2,
                json!({"type":"join","name":"Viewer 2","ownerKey":null}),
                expired_at + 100,
            )
            .events
            .into_iter()
            .find_map(|(_, event)| match event {
                Event::Welcome { session_id, .. } => Some(session_id),
                _ => None,
            })
            .unwrap();
        let invite = net
            .command_at(
                host,
                json!({"type":"room_invite","roomId":room,"requestId":"invite-busy"}),
                expired_at + 100,
            )
            .events
            .into_iter()
            .find_map(|(_, event)| match event {
                Event::Reply { room_id: Some(_), result: ReplyResult::Invite { key }, .. } => Some(key),
                _ => None,
            })
            .unwrap();
        command_at(
            &mut net,
            viewer2,
            json!({"type":"enter_room","roomId":room,"inviteKey":invite}),
            expired_at + 100,
        );
        // Connect viewer2 directly so subscribing opens a Prepare operation past quiet_until
        // without introducing an unrelated physical-pair retry timer.
        let busy_at = expired_at + SCREEN_PREPARE_MS - 5_000;
        command_at(
            &mut net,
            viewer2,
            json!({"type":"subscribe","publicationId":picture,"enabled":true}),
            busy_at,
        );
        let v2_direct = pair(&net, viewer2, source).id;
        confirm_hop_at(&mut net, [host, viewer2], v2_direct, busy_at);
        let v2_flow = pair(&net, viewer2, source)
            .incoming
            .iter()
            .find(|flow| flow.publication_id == picture && flow.selected)
            .expect("viewer2 is preparing directly from source")
            .id;

        let quiet_until = expired_at + SCREEN_PREPARE_MS;
        // Elapsed viewer1 retry must not spin while viewer2's Prepare owns preparation.
        assert_eq!(expire(&mut net, quiet_until), 0);
        assert_eq!(expire(&mut net, quiet_until + 1), 0);
        assert_eq!(expire(&mut net, quiet_until + 1_000), 0);
        assert!(pair(&net, viewer1, source).incoming.is_empty());

        // Once viewer2 finishes preparing, viewer1 immediately opens its fresh direct flow on the same pair.
        command_at(
            &mut net,
            viewer2,
            json!({"type":"flow_state","pairId":v2_direct,"flowId":v2_flow,"state":"decoded"}),
            quiet_until + 2_000,
        );
        assert_eq!(pair(&net, viewer1, source).id, direct_pair_id);
        let trial2 = pair(&net, viewer1, source)
            .incoming
            .iter()
            .find(|flow| flow.publication_id == picture && !flow.selected)
            .expect("viewer1's elapsed retry starts immediately when preparation becomes free")
            .id;
        assert_ne!(trial2, trial1);
        assert!(pair(&net, viewer1, relay)
            .incoming
            .iter()
            .any(|flow| flow.id == service_flow && flow.selected));
    }

    // 3. Demand retirement during the quiet interval leaves no wake:
    //    pause, unsubscribe, required-Server policy, and loss of eligibility.
    for retirement in ["pause", "unsubscribe", "required", "direct_limit"] {
        let (
            mut net,
            host,
            viewer,
            _service,
            source,
            relay,
            _room,
            picture,
            _direct_pair_id,
            service_flow,
            _trial1,
            expired_at,
        ) = setup_expired_trial();
        let retire_at = expired_at + 100;
        let quiet_until = expired_at + SCREEN_PREPARE_MS;
        match retirement {
            "pause" => {
                command_at(
                    &mut net,
                    host,
                    json!({"type":"set_paused","publicationId":picture,"paused":true}),
                    retire_at,
                );
            }
            "unsubscribe" => {
                command_at(
                    &mut net,
                    viewer,
                    json!({"type":"subscribe","publicationId":picture,"enabled":false}),
                    retire_at,
                );
            }
            "required" => {
                let endpoint = net
                    .authority
                    .current_connection(relay)
                    .map(|connection_id| ServiceEndpoint { session_id: relay, connection_id });
                net.authority
                    .set_transit_policy(TransitPolicy::uniform(TransitMode::Required));
                let effects = net.authority.set_service_endpoint(endpoint, retire_at);
                accepted(net.deliver(effects));
            }
            "direct_limit" => {
                // Limit source to 1 direct output (occupied by source -> service): direct shadow no longer fits.
                command_at(
                    &mut net,
                    host,
                    json!({"type":"set_screen_direct_limit","publicationId":picture,"limit":1}),
                    retire_at,
                );
            }
            _ => unreachable!(),
        }
        assert_eq!(
            expire(&mut net, quiet_until),
            0,
            "{retirement} must retire the quiet-interval wake"
        );
        assert_eq!(
            expire(&mut net, u64::MAX),
            0,
            "{retirement} must leave no trailing wake"
        );
        if retirement == "required" || retirement == "direct_limit" {
            assert!(pair(&net, viewer, relay)
                .incoming
                .iter()
                .any(|flow| flow.id == service_flow && flow.selected));
        }
        assert!(net
            .state(viewer)
            .pairs
            .iter()
            .filter(|pair| pair.peer_id == source)
            .all(|pair| pair.incoming.is_empty()));
    }
}

#[test]
fn three_equal_viewers_prioritize_untried_direct_comparison_before_due_retries() {
    use piik_core::SCREEN_PREPARE_MS;

    let mut net = RoomNetwork::new();
    let required = TransitPolicy::uniform(TransitMode::Required);
    net.authority.set_transit_policy(required);
    let [host, v1, v2, v3, service] = std::array::from_fn(|_| Uuid::new_v4());
    let source = join(&mut net, host, false);
    let mut viewers = [
        (v1, join(&mut net, v1, false)),
        (v2, join(&mut net, v2, false)),
        (v3, join(&mut net, v3, false)),
    ];
    // Sort by session ID so Plan::branches_first() deterministically orders [va, vb, vc].
    viewers.sort_by_key(|&(_, session)| session);
    let [(va, _), (vb, _), (vc, _)] = viewers;
    let relay = join(&mut net, service, true);

    let room = private_room(&mut net, host, va);
    for (idx, viewer) in [vb, vc].into_iter().enumerate() {
        let invite = net
            .command(
                host,
                json!({"type":"room_invite","roomId":room,"requestId":format!("invite-fair-{idx}")}),
            )
            .events
            .into_iter()
            .find_map(|(_, event)| match event {
                Event::Reply { room_id: Some(_), result: ReplyResult::Invite { key }, .. } => Some(key),
                _ => None,
            })
            .unwrap();
        command(
            &mut net,
            viewer,
            json!({"type":"enter_room","roomId":room,"inviteKey":invite}),
        );
    }

    let effects = register_service_kinds(&mut net, Some(relay), required).unwrap();
    accepted(net.deliver(effects));
    set_preference(&mut net, host, &room, true);
    let picture = screen(&mut net, host, va, &room);
    for viewer in [vb, vc] {
        command(
            &mut net,
            viewer,
            json!({"type":"subscribe","publicationId":picture,"enabled":true}),
        );
    }

    confirm_service_path(&mut net, service, host, va);
    for viewer in [vb, vc] {
        let hop = pair(&net, viewer, relay).id;
        confirm_hop(&mut net, [service, viewer], hop);
    }
    prove_service_screen(&mut net, va, service, source, relay, picture);
    for viewer in [vb, vc] {
        let out = pair(&net, viewer, relay);
        let flow_id = out
            .incoming
            .iter()
            .find(|flow| flow.publication_id == picture)
            .expect("viewer receives service screen")
            .id;
        command(
            &mut net,
            viewer,
            json!({"type":"flow_state","pairId":out.id,"flowId":flow_id,"state":"decoded"}),
        );
    }
    let service_flow = |net: &RoomNetwork, viewer: Uuid| {
        pair(net, viewer, relay)
            .incoming
            .iter()
            .find(|flow| flow.publication_id == picture && flow.selected)
            .expect("service flow is selected")
            .id
    };
    let (a_service, b_service, c_service) = (
        service_flow(&net, va),
        service_flow(&net, vb),
        service_flow(&net, vc),
    );

    // Switch to Auto so all three equal-level viewers get direct pairs to source with full capacity.
    let t0 = 1_000;
    let endpoint = net
        .authority
        .current_connection(relay)
        .map(|connection_id| ServiceEndpoint { session_id: relay, connection_id });
    net.authority.set_transit_policy(ALL_KINDS);
    let effects = net.authority.set_service_endpoint(endpoint, t0);
    accepted(net.deliver(effects));

    let (a_direct, b_direct, c_direct) = (
        pair(&net, va, source).id,
        pair(&net, vb, source).id,
        pair(&net, vc, source).id,
    );
    confirm_hop_at(&mut net, [host, va], a_direct, t0);
    confirm_hop_at(&mut net, [host, vb], b_direct, t0);
    confirm_hop_at(&mut net, [host, vc], c_direct, t0);

    let shadow = |net: &RoomNetwork, viewer: Uuid| {
        pair(net, viewer, source)
            .incoming
            .iter()
            .find(|flow| flow.publication_id == picture && !flow.selected)
            .map(|flow| flow.id)
    };

    // Viewer A runs first (t0 .. t0 + 20s), reaches Decoded only, and expires.
    let a_trial1 = shadow(&net, va).expect("viewer A starts trial #1");
    assert_eq!(shadow(&net, vb), None);
    assert_eq!(shadow(&net, vc), None);
    command_at(
        &mut net,
        va,
        json!({"type":"flow_state","pairId":a_direct,"flowId":a_trial1,"state":"decoded"}),
        t0 + 500,
    );

    // At t1 (t0 + 20s): A expires (retry_after = t2) and B starts (t1 .. t2).
    let t1 = t0 + SCREEN_PREPARE_MS;
    assert!(expire(&mut net, t1) > 0);
    assert_eq!(shadow(&net, va), None);
    assert_eq!(service_flow(&net, va), a_service);
    let b_trial1 = shadow(&net, vb).expect("viewer B starts trial #1");
    assert_eq!(shadow(&net, vc), None);
    command_at(
        &mut net,
        vb,
        json!({"type":"flow_state","pairId":b_direct,"flowId":b_trial1,"state":"decoded"}),
        t1 + 500,
    );

    // At t2 (t0 + 40s): B expires (retry_after = t2 + 20s) right as A's quiet interval becomes due.
    // Untried viewer C must be chosen before due retry A so A/B alternation never starves C.
    let t2 = t1 + SCREEN_PREPARE_MS;
    assert!(expire(&mut net, t2) > 0);
    assert_eq!(shadow(&net, va), None);
    assert_eq!(shadow(&net, vb), None);
    assert_eq!(service_flow(&net, va), a_service);
    assert_eq!(service_flow(&net, vb), b_service);
    assert_eq!(service_flow(&net, vc), c_service);
    let c_trial1 = shadow(&net, vc).expect("untried viewer C must get its fresh direct flow");

    // While C owns the single publication operation, elapsed retry A must not spin route wakes.
    assert_eq!(expire(&mut net, t2 + 1), 0);
    assert_eq!(expire(&mut net, t2 + 100), 0);

    // Decoded keeps C on Server; SwitchReady promotes C to direct and retires its Server flow.
    command_at(
        &mut net,
        vc,
        json!({"type":"flow_state","pairId":c_direct,"flowId":c_trial1,"state":"decoded"}),
        t2 + 100,
    );
    assert_eq!(service_flow(&net, vc), c_service);
    assert_eq!(shadow(&net, vc), Some(c_trial1));

    command_at(
        &mut net,
        vc,
        json!({"type":"flow_state","pairId":c_direct,"flowId":c_trial1,"state":"switch_ready"}),
        t2 + 200,
    );
    assert!(pair(&net, vc, source)
        .incoming
        .iter()
        .any(|flow| flow.id == c_trial1 && flow.selected));
    assert!(pair(&net, vc, relay).incoming.is_empty());

    // Once C completes, earliest due retry A (due at t2) starts a fresh flow before B (due at t2 + 20s).
    let a_trial2 = shadow(&net, va).expect("earliest due retry A starts once C finishes");
    assert_ne!(a_trial2, a_trial1);
    assert_eq!(service_flow(&net, va), a_service);
    assert_eq!(shadow(&net, vb), None);
    assert_eq!(service_flow(&net, vb), b_service);

    // When A's retry expires (new retry_after = t3 + 20s), B (due at t2 + 20s <= t3) goes next.
    let t3 = t2 + 200 + SCREEN_PREPARE_MS;
    assert!(expire(&mut net, t3) > 0);
    assert_eq!(shadow(&net, va), None);
    let b_trial2 = shadow(&net, vb).expect("earliest due retry B starts after A's retry expires");
    assert_ne!(b_trial2, b_trial1);
    assert_eq!(service_flow(&net, vb), b_service);
}
