use super::*;

fn endpoint(net: &mut RoomNetwork, socket: Uuid, credential: Option<&str>) -> (Uuid, String) {
    net.command(
        socket,
        json!({"type":"join","name":"Viewer","credential":credential}),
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
fn first_assisted_subscription_connects_both_legs_and_returns_to_ordinary_viewing() {
    let mut net = RoomNetwork::new();
    let [owner, browser, native] = [(); 3].map(|_| Uuid::new_v4());
    let source = join(&mut net, owner, "Source");
    let (viewer, credential) = endpoint(&mut net, browser, None);
    let (helper, _) = endpoint(&mut net, native, Some(&credential));
    let room = net.create(owner, RoomAccess::Public, false);
    let screen = publish_screen(&mut net, owner, &room);
    for socket in [owner, browser, native] {
        no_payload_grants(&net, socket);
    }
    command(&mut net, browser, json!({"type":"set_helper","helperSessionId":helper}));
    command(&mut net, browser, json!({"type":"subscribe","publicationId":screen,"enabled":true}));
    let assert_publisher_audience = |net: &RoomNetwork, expected_helper: Option<Uuid>| {
        let publication = net
            .state(owner)
            .publications
            .iter()
            .find(|p| p.id == screen)
            .unwrap();
        let [entry] = publication.audience.as_slice() else {
            panic!("publisher must see exactly one viewer");
        };
        assert_eq!(entry.session_id, viewer);
        assert_eq!(entry.helper_session_id, expected_helper);
    };
    assert_publisher_audience(&net, Some(helper));
    let mut confirmed = std::collections::BTreeSet::new();
    for _ in 0..2 {
        let trial = net
            .state(native)
            .pairs
            .iter()
            .find(|p| !confirmed.contains(&p.id))
            .expect("a requested leg has been admitted");
        let id = trial.id;
        let peer = match trial.peer_id {
            p if p == source => owner,
            p if p == viewer => browser,
            _ => panic!("unexpected assisted peer"),
        };
        confirmed.insert(id);
        link_connected(&mut net, native, id);
        link_connected(&mut net, peer, id);
    }
    let receive = pair(&net, native, source);
    let upstream = input(receive, screen).expect("helper receives the screen");
    let receive_id = receive.id;
    let display = pair(&net, browser, helper);
    let local = input(display, screen).expect("browser receives through its helper");
    assert_eq!(local.input_flow_id, Some(upstream.id));
    let display_id = display.id;
    command(
        &mut net,
        native,
        json!({"type":"flow_state","pairId":receive_id,"flowId":upstream.id,"state":"forwardable"}),
    );
    command(
        &mut net,
        browser,
        json!({"type":"flow_state","pairId":display_id,"flowId":local.id,"state":"decoded"}),
    );
    assert!(net.state(native).subscriptions.is_empty());
    assert!(net.state(browser).subscriptions.contains(&screen));

    command(&mut net, browser, json!({"type":"set_helper","helperSessionId":null}));
    command(&mut net, browser, subscribe(screen, true));
    assert_publisher_audience(&net, None);
    let direct = pair(&net, browser, source).id;
    link_connected(&mut net, owner, direct);
    link_connected(&mut net, browser, direct);
    let ordinary = input(pair(&net, browser, source), screen).expect("ordinary viewing resumes");
    command(
        &mut net,
        browser,
        json!({"type":"flow_state","pairId":direct,"flowId":ordinary.id,"state":"decoded"}),
    );
    command(
        &mut net,
        browser,
        json!({"type":"flow_state","pairId":direct,"flowId":ordinary.id,"state":"switch_ready"}),
    );
    assert!(input(pair(&net, browser, source), screen).unwrap().selected);
    assert!(net.failed_screens(browser).is_empty());

    command(&mut net, browser, json!({"type":"set_helper","helperSessionId":helper}));
    command(&mut net, browser, json!({"type":"subscribe","publicationId":screen,"enabled":true}));
    assert_publisher_audience(&net, Some(helper));
    let effects = net.authority.disconnect(native, 200);
    net.deliver(effects);
    for witness in [owner, browser] {
        if let Some(id) = net.state(witness).pairs.iter().find(|pair| pair.peer_id == helper).map(|pair| pair.id) {
            net.command_at(witness, json!({"type":"link_state","pairId":id,"state":"disconnected"}),
                200 + piik_channel_core::RECOVERY_MS - 1);
        }
    }
    let effects = net.authority.expire(200 + piik_channel_core::RECOVERY_MS);
    net.deliver(effects);
    assert_publisher_audience(&net, None);
}

#[test]
fn a_failed_standby_display_retries_when_an_assisted_viewer_needs_picture() {
    let mut net = RoomNetwork::new();
    let [owner, browser, native] = [(); 3].map(|_| Uuid::new_v4());
    let source = join(&mut net, owner, "Source");
    let (viewer, credential) = endpoint(&mut net, browser, None);
    let (helper, _) = endpoint(&mut net, native, Some(&credential));
    let upstream = pair(&net, native, source).id;
    link_connected(&mut net, native, upstream);
    link_connected(&mut net, owner, upstream);
    let standby = pair(&net, browser, helper).id;
    no_payload_grants(&net, browser);
    command(&mut net, browser, json!({"type":"link_state","pairId":standby,"state":"failed"}));
    let room = net.create(owner, RoomAccess::Public, false);
    let screen = publish_screen(&mut net, owner, &room);
    let display = |net: &RoomNetwork| net.state(browser).pairs.iter()
        .find(|p| p.peer_id == helper).map(|p| p.id);

    let idle = net.authority.expire(5_100);
    net.deliver(idle);
    assert_eq!(display(&net), None);
    net.command_at(browser, json!({"type":"set_helper","helperSessionId":helper}), 5_101);
    net.command_at(browser, subscribe(screen, true), 5_101);
    let retry = display(&net).expect("the waiting display needs its exact helper pair");
    assert_ne!(retry, standby);
    for endpoint in [browser, native] {
        net.command_at(endpoint, json!({"type":"link_state","pairId":retry,"state":"connected"}), 5_102);
    }
    let receive = input(pair(&net, native, source), screen).expect("source to helper");
    let present = input(pair(&net, browser, helper), screen).expect("helper to display");
    assert_eq!(present.input_flow_id, Some(receive.id));
    net.command_at(native, json!({"type":"flow_state","pairId":upstream,"flowId":receive.id,
        "state":"forwardable"}), 5_103);
    net.command_at(browser, json!({"type":"flow_state","pairId":retry,"flowId":present.id,
        "state":"decoded"}), 5_104);
    let publication = net.state(owner).publications.iter().find(|p| p.id == screen).unwrap();
    assert!(publication.audience.iter().any(|entry| entry.session_id == viewer
        && entry.state == piik_channel_core::wire::AudienceState::Active));
}
