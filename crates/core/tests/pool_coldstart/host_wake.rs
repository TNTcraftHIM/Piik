use piik_core::wire::ReplyResult;
use super::*;
use piik_core::wire::Request;

#[test]
fn changing_the_screen_helper_updates_visibility_of_its_existing_pair() {
    let mut net = RoomNetwork::new();
    let [source, helper, viewer] = [(); 3].map(|_| Uuid::new_v4());
    let publisher = join(&mut net, source, "Source");
    net.command(
        viewer,
        json!({"type":"join","name":"Viewer","ownerKey":"owner"}),
    );
    let app = net
        .command(
            helper,
            json!({"type":"join","name":"App","ownerKey":"owner"}),
        )
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::Welcome { session_id, .. } => Some(session_id),
            _ => None,
        })
        .unwrap();

    let shared = net.create(source, RoomAccess::Public, false);
    let other_screen = publish_screen(&mut net, source, &shared);
    command(&mut net, helper, subscribe(other_screen, true));
    let established = pair(&net, helper, publisher).id;
    link_connected(&mut net, source, established);
    link_connected(&mut net, helper, established);

    let room = net.create(source, RoomAccess::Public, false);
    let screen = publish_screen(&mut net, source, &room);
    let edge = (publisher.min(app), publisher.max(app));
    for using_helper in [true, false] {
        command(&mut net, viewer, json!({"type":"set_helper","helperSessionId":using_helper.then_some(app)}));
        let request = subscribe(screen, true);
        command(&mut net, viewer, request);
        assert!(!net.state(helper).subscriptions.contains(&screen));
        assert!(!net
            .state(source)
            .channel
            .rooms
            .iter()
            .find(|r| r.id == room)
            .unwrap()
            .participant_session_ids
            .contains(&app));
        let browse = json!({"type":"browse","roomId":room,"active":true});
        let effects =
            net.authority
                .handle(source, Request::parse(&browse.to_string()).unwrap(), 102);
        let input = effects
            .events
            .iter()
            .find_map(|(_, event)| match event {
                Event::HostInput { input, room_id } if room_id == &room => Some(input),
                _ => None,
            })
            .unwrap();
        assert_eq!(input.confirmed_pairs.contains(&edge), using_helper);
        net.deliver(effects);
        assert_eq!(pair(&net, helper, publisher).id, established);
    }
}

#[test]
fn adding_a_watch_provider_reuses_its_confirmed_pair_in_another_room() {
    let mut net = RoomNetwork::new();
    let [page, provider, viewer] = [(); 3].map(|_| Uuid::new_v4());
    net.command(
        page,
        json!({"type":"join","name":"Page","ownerKey":"owner"}),
    );
    let app = net
        .command(
            provider,
            json!({"type":"join","name":"App","ownerKey":"owner"}),
        )
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::Welcome { session_id, .. } => Some(session_id),
            _ => None,
        })
        .unwrap();
    join(&mut net, viewer, "Viewer");
    let shared = net.create(provider, RoomAccess::Public, false);
    let screen = publish_screen(&mut net, provider, &shared);
    command(&mut net, viewer, subscribe(screen, true));
    let established = pair(&net, viewer, app).id;
    link_connected(&mut net, provider, established);
    link_connected(&mut net, viewer, established);

    let room = net.create(page, RoomAccess::Public, false);
    let watch = Uuid::new_v4();
    command(
        &mut net,
        page,
        json!({"type":"start_watch","roomId":room,"id":watch,
        "source":{"kind":"media","url":"https://example.com/movie.mp4"},
        "playback":{"timeline":"media","position":0,"paused":false,"rate":1,"anchorTime":0}}),
    );
    command(
        &mut net,
        viewer,
        json!({"type":"join_watch","roomId":room,"id":watch,"mode":"peer"}),
    );
    command(
        &mut net,
        page,
        json!({"type":"set_watch_byte_source","roomId":room,"id":watch,
        "byteSource":{"sessionId":app,"resourceId":Uuid::new_v4(),"format":"file"}}),
    );
    assert_eq!(pair(&net, viewer, app).id, established);
    assert!(pair(&net, viewer, app).rooms.contains(&room));
    assert_eq!(net.state(viewer).watch_bytes[0].upstream, Some(app));

    // The other room continues using the pair while this room repairs its data channel.
    let report =
        |ready| json!({"type":"room_data_state","roomId":room,"pairId":established,"ready":ready});
    command(&mut net, viewer, report(false));
    assert_eq!(net.state(viewer).watch_bytes[0].upstream, None);
    assert!(!pair(&net, viewer, app).rooms.contains(&room));
    let due = net.authority.expire(5_101);
    net.deliver(due);
    let repaired = pair(&net, viewer, app);
    assert_eq!(repaired.id, established);
    assert!(repaired.rooms.contains(&room));
    assert!(input(repaired, screen).is_some());
    command(&mut net, viewer, report(true));
    assert_eq!(net.state(viewer).watch_bytes[0].upstream, Some(app));
}

#[test]
fn losing_the_only_file_pair_withdraws_the_grant_before_host_ack() {
    let mut net = RoomNetwork::new();
    let [source, receiver] = [(); 2].map(|_| Uuid::new_v4());
    let a = join(&mut net, source, "Holder");
    let b = join(&mut net, receiver, "Receiver");
    let room = net.create(source, RoomAccess::Public, false);
    let file = offer_file(&mut net, source, &room);
    command(&mut net, receiver, file_receive(&room, file, true));
    let pair_id = pair(&net, receiver, a).id;
    link_connected(&mut net, source, pair_id);
    link_connected(&mut net, receiver, pair_id);
    assert_eq!(net.state(receiver).files[0].upstream, Some(a));

    let failure = json!({"type":"link_state","pairId":pair_id,"state":"failed"});
    let effects =
        net.authority
            .handle(receiver, Request::parse(&failure.to_string()).unwrap(), 101);
    assert!(effects.events.iter().any(|(_, event)| matches!(event, Event::HostInput { room_id, input }
        if room_id == &room && input.failed_pairs.iter().any(|pair| (pair.first, pair.second) == (a.min(b), a.max(b))))));
    for target in [source, receiver] {
        let state = effects
            .events
            .iter()
            .find_map(|(connection, event)| match event {
                Event::State { state } if *connection == target => Some(state),
                _ => None,
            })
            .unwrap();
        assert!(state
            .files
            .iter()
            .all(|plan| plan.upstream.is_none() && plan.downstream.is_empty()));
        assert!(state.pairs.iter().all(|pair| pair.id != pair_id));
    }
    net.deliver(effects);
    let waiting = &net.state(receiver).files[0];
    assert!(waiting.receiving);
    assert_eq!(waiting.source_id, Some(a));
    assert_eq!(waiting.upstream, None);
}

#[test]
fn confirmation_during_departure_reaches_the_host_before_ack() {
    each_standby_scope(check_scope_change);
}

fn check_scope_change(mut net: RoomNetwork) {
    let [source, viewer, other] = [0; 3].map(|_| Uuid::new_v4());
    let a = join(&mut net, source, "Source");
    let b = join(&mut net, viewer, "Viewer");
    join(&mut net, other, "Other");
    let room = net.create(source, RoomAccess::Public, false);
    let screen = publish_screen(&mut net, source, &room);
    command(&mut net, viewer, subscribe(screen, true));
    let pair_id = pair(&net, viewer, a).id;
    let edge = (a.min(b), a.max(b));
    link_connected(&mut net, source, pair_id);

    let effects = net
        .authority
        .handle(other, Request::parse(r#"{"type":"leave"}"#).unwrap(), 101);
    let input = effects
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::HostInput { room_id, input } if room_id == room => Some(input),
            _ => None,
        })
        .unwrap();
    assert!(!input.confirmed_pairs.contains(&edge));
    let report = json!({"type":"link_state","pairId":pair_id,"state":"connected"});
    let effects = net
        .authority
        .handle(viewer, Request::parse(&report.to_string()).unwrap(), 102);
    let mut updates = effects.events.into_iter().filter_map(|(_, event)| match event {
        Event::HostInput { room_id, input } if room_id == room => Some(input),
        _ => None,
    });
    let update = updates.next().expect("an existing attempt completed");
    assert!(update.confirmed_pairs.contains(&edge));
    assert!(updates.next().is_none());

    let acknowledge = |net: &mut RoomNetwork, input| {
        let output = net.host_turn(&room, input);
        net.authority.handle(
            source,
            Request {
                request_id: None,
                command: piik_core::wire::Command::HostOutput {
                    room_id: room.clone(),
                    output,
                },
            },
            103,
        )
    };
    let effects = acknowledge(&mut net, input);
    assert!(!effects.events.iter().any(|(_, event)| matches!(event,
        Event::HostInput { .. } | Event::Error { .. } | Event::Reply { result: ReplyResult::Error { .. }, .. })));
    let effects = acknowledge(&mut net, update);
    assert!(!effects
        .events
        .iter()
        .any(|(_, event)| matches!(event, Event::HostInput { .. } | Event::Error { .. } | Event::Reply { result: ReplyResult::Error { .. }, .. })));
}

#[test]
fn a_departure_keeps_unproved_inputs_and_disconnection_reports_in_the_same_turn() {
    each_standby_scope(|mut net| {
        let [host, viewer, observer] = [(); 3].map(|_| Uuid::new_v4());
        let source = join(&mut net, host, "Host");
        let receiver = join(&mut net, viewer, "Viewer");
        let retired = join(&mut net, observer, "Observer");
        let room = net.create(host, RoomAccess::Public, false);
        let screen = publish_screen(&mut net, host, &room);
        command(&mut net, viewer, subscribe(screen, true));
        let link = pair(&net, viewer, source).id;
        link_connected(&mut net, host, link);
        link_connected(&mut net, viewer, link);
        let lease = input(pair(&net, viewer, source), screen).unwrap().id;
        command(&mut net, viewer, json!({"type":"link_state","pairId":link,"state":"disconnected"}));
        let effects = net.authority.handle(observer, Request::parse(r#"{"type":"leave"}"#).unwrap(), 101);
        let turn = effects.events.iter().find_map(|(_, event)| match event {
            Event::HostInput { room_id, input } if room_id == &room => Some(input),
            _ => None,
        }).expect("cover the retirement");
        assert!(!turn.endpoints.contains_key(&retired));
        assert!(turn.confirmed_pairs.contains(&(source.min(receiver), source.max(receiver))));
        assert!(turn.disconnected_pairs.contains(&(receiver, source)));
        net.deliver(effects);
        assert_eq!(pair(&net, viewer, source).id, link);
        assert_eq!(input(pair(&net, viewer, source), screen).unwrap().id, lease);
    });
}

#[test]
fn an_unrelated_departure_preserves_all_pending_direct_attempts() {
    each_standby_scope(|mut net| {
        let host = Uuid::new_v4();
        let source = join(&mut net, host, "Host");
        let observer = Uuid::new_v4();
        join(&mut net, observer, "Observer");
        let room = net.create(host, RoomAccess::Public, false);
        let screen = publish_screen(&mut net, host, &room);
        let viewers = [(); 4].map(|_| {
            let socket = Uuid::new_v4();
            join(&mut net, socket, "Viewer");
            command(&mut net, socket, subscribe(screen, true));
            socket
        });
        let attempts = viewers.map(|viewer| pair(&net, viewer, source).id);
        command(&mut net, observer, json!({"type":"leave"}));
        for (viewer, attempt) in viewers.into_iter().zip(attempts) {
            assert_eq!(pair(&net, viewer, source).id, attempt);
            link_connected(&mut net, host, attempt);
            link_connected(&mut net, viewer, attempt);
            assert!(input(pair(&net, viewer, source), screen).unwrap().selected);
        }
    });
}

#[test]
fn busy_departure_preserves_pending_pairs_and_a_playing_viewer() {
    each_standby_scope(|mut net| {
        let [host, active] = [(); 2].map(|_| Uuid::new_v4());
        let source = join(&mut net, host, "Host");
        let healthy = join(&mut net, active, "Active");
        let room = net.create(host, RoomAccess::Public, false);
        let pic = publish_screen(&mut net, host, &room);
        command(&mut net, active, subscribe(pic, true));
        let live = pair(&net, active, source).id;
        link_connected(&mut net, host, live);
        link_connected(&mut net, active, live);
        let watching = input(pair(&net, active, source), pic).unwrap().id;
        command(&mut net, active, json!({"type":"flow_state","state":"decoded","pairId":live,"flowId":watching}));
        let pending = [(); 8].map(|_| {
            let socket = Uuid::new_v4();
            join(&mut net, socket, "Claimant");
            command(&mut net, socket, subscribe(pic, true));
            (socket, pair(&net, socket, source).id)
        });
        for &(socket, link) in &pending[..4] { link_connected(&mut net, socket, link); }
        for _ in 0..3 {
            let newcomer = Uuid::new_v4();
            let who = join(&mut net, newcomer, "Visitor");
            command(&mut net, newcomer, json!({"type":"browse","roomId":room,"active":true}));
            let effects = net.authority.handle(newcomer, Request::parse(r#"{"type":"leave"}"#).unwrap(), 100);
            let turns: Vec<_> = effects.events.iter().filter_map(|(_, e)| match e {
                Event::HostInput { room_id, input } if room_id == &room => Some(input),
                _ => None,
            }).collect();
            assert_eq!(turns.len(), 1);
            assert!(!turns[0].endpoints.contains_key(&who));
            assert!(turns[0].confirmed_pairs.contains(&(source.min(healthy), source.max(healthy))));
            let delivered = net.deliver(effects);
            assert!(!delivered.events.iter().any(|(_, e)| matches!(e, Event::Error { .. })));
            for (socket, link) in pending {
                assert_eq!(pair(&net, socket, source).id, link);
                assert!(input(pair(&net, socket, source), pic).is_none());
            }
            assert_eq!(pair(&net, active, source).id, live);
            assert_eq!(input(pair(&net, active, source), pic).unwrap().id, watching);
        }
        for (i, &(socket, link)) in pending.iter().enumerate().rev() {
            link_connected(&mut net, host, link);
            if i >= 4 { link_connected(&mut net, socket, link); }
            assert!(input(pair(&net, socket, source), pic).unwrap().selected);
        }
    });
}

#[test]
fn relay_confirmation_survives_a_browsers_departure() {
    let mut net = RoomNetwork::new();
    net.authority.set_standby_scope(StandbyScope::Activity);
    let [host, playing, viewer, visitor] = [(); 4].map(|_| Uuid::new_v4());
    let source = join(&mut net, host, "Host");
    let relay = join(&mut net, playing, "Relay");
    join(&mut net, viewer, "Viewer");
    let room = net.create(host, RoomAccess::Public, false);
    let pic = publish_screen(&mut net, host, &room);
    for socket in [playing, viewer] {
        command(&mut net, socket, subscribe(pic, true));
        let id = pair(&net, socket, source).id;
        link_connected(&mut net, host, id);
        link_connected(&mut net, socket, id);
        let flow = input(pair(&net, socket, source), pic).unwrap().id;
        if socket == playing {
            command(&mut net, socket, json!({"type":"flow_state","state":"decoded","pairId":id,"flowId":flow}));
        } else {
            command(&mut net, host, json!({"type":"flow_state","state":"capacity_unavailable","pairId":id,"flowId":flow}));
        }
    }
    let stable = input(pair(&net, playing, source), pic).unwrap().id;
    let trial = pair(&net, viewer, relay).id;
    link_connected(&mut net, playing, trial);
    join(&mut net, visitor, "Visitor");
    command(&mut net, visitor, json!({"type":"browse","roomId":room,"active":true}));
    command(&mut net, visitor, json!({"type":"leave"}));
    assert_eq!(pair(&net, viewer, relay).id, trial);
    link_connected(&mut net, viewer, trial);
    assert!(input(pair(&net, viewer, relay), pic).unwrap().selected);
    assert_eq!(input(pair(&net, playing, source), pic).unwrap().id, stable);
}

#[test]
fn pending_private_revocation_blocks_old_graph_and_cannot_revive_a_retired_grant() {
    for proved in [true, false] {
        check_private_retirement(proved);
    }
}

fn check_private_retirement(proved: bool) {
    let mut net = RoomNetwork::new();
    net.authority.set_standby_scope(StandbyScope::Activity);
    let [owner, viewer, survivor, outsider] = [(); 4].map(|_| Uuid::new_v4());
    let source = join(&mut net, owner, "Owner");
    let target = join(&mut net, viewer, "Former member");
    let other = join(&mut net, survivor, "Other member");
    join(&mut net, outsider, "Outsider");
    let room = net.create(owner, RoomAccess::Private, false);
    let pic = publish_screen(&mut net, owner, &room);
    for socket in [survivor, viewer] {
        let key = net.command(owner, json!({"type":"room_invite","roomId":room,"requestId":"invite"}))
            .events.into_iter().find_map(|(_, event)| match event {
                Event::Reply { result: ReplyResult::Invite { key }, .. } => Some(key),
                _ => None,
            }).unwrap();
        command(&mut net, socket, json!({"type":"enter_room","roomId":room,"inviteKey":key}));
        command(&mut net, socket, subscribe(pic, true));
        let link = pair(&net, socket, source).id;
        link_connected(&mut net, owner, link);
        link_connected(&mut net, socket, link);
        let flow = input(pair(&net, socket, source), pic).unwrap().id;
        if socket == viewer || proved {
            command(&mut net, socket, json!({"type":"flow_state","state":"decoded","pairId":link,"flowId":flow}));
        }
    }
    let stable = input(pair(&net, survivor, source), pic).unwrap().id;
    let user = net.state(viewer).sessions.iter().find(|s| s.id == target).unwrap().user_id;
    let request = Request::parse(&json!({"type":"revoke_room_access","roomId":room,"userId":user}).to_string()).unwrap();
    let turn = net.authority.handle(owner, request, 101).events.into_iter().find_map(|(_, event)| match event {
        Event::HostInput { input, .. } => Some(input), _ => None,
    }).unwrap();
    let output = net.host_turn(&room, turn);
    assert!(!output.projection.views[&target].reads());
    let cover = net.authority.handle(outsider, Request::parse(r#"{"type":"leave"}"#).unwrap(), 102);
    let update = cover.events.iter().find_map(|(_, event)| match event {
        Event::HostInput { input, .. } => Some(input), _ => None,
    }).unwrap();
    assert!(update.confirmed_pairs.contains(&(source.min(other), source.max(other))));
    for (socket, event) in &cover.events {
        if let Event::State { state } = event {
            if *socket == viewer {
                assert!(!state.subscriptions.contains(&pic));
                assert!(state.channel.rooms.iter().all(|r| r.id != room || !r.reads()));
                assert!(state.pairs.iter().all(|p| input(p, pic).is_none()));
            }
        }
    }
    for &(a, b) in update.confirmed_pairs.iter().chain(&update.disconnected_pairs) {
        assert_ne!(a, target);
        assert_ne!(b, target);
    }
    let topo = net.authority.handle(viewer, Request::parse(&json!({"type":"room_topology","roomId":room,"requestId":"probe"}).to_string()).unwrap(), 103);
    assert!(!topo.events.iter().any(|(_, e)| matches!(e, Event::Reply { result: ReplyResult::Topology { .. }, .. })));
    let stale = net.authority.handle(owner, Request {
        request_id: None,
        command: piik_core::wire::Command::HostOutput { room_id: room.clone(), output },
    }, 104);
    assert!(!stale.events.iter().any(|(_, e)| matches!(e, Event::Error { .. })));
    net.deliver(cover);
    assert!(!net.state(viewer).subscriptions.contains(&pic));
    assert!(net.state(viewer).pairs.iter().all(|p| input(p, pic).is_none()));
    assert_eq!(input(pair(&net, survivor, source), pic).unwrap().id, stable);
}
