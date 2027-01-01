#![cfg(feature = "sqlite")]
mod support;
use piik_core::wire::ReplyResult;
use piik_core::wire::{Event, RoomAccess, ViewSource};
use serde_json::{json, Value};
use support::RoomNetwork;
use uuid::Uuid;
fn setup() -> (RoomNetwork, Uuid, Uuid, String) {
    let mut net = RoomNetwork::new();
    let owner = Uuid::new_v4();
    let viewer = Uuid::new_v4();
    net.command(
        owner,
        json!({"type":"join","name":"Owner","ownerKey":"owner"}),
    );
    net.command(viewer, json!({"type":"join","name":"Viewer"}));
    let room = net.create(owner, RoomAccess::Public, false);
    (net, owner, viewer, room)
}
fn playback() -> Value {
    json!({"timeline":"media","position":12.5,"paused":false,"rate":1.5,"anchorTime":1000})
}
fn start(room: &str, id: Uuid) -> Value {
    json!({"type":"start_watch","roomId":room,"id":id,"source":{"kind":"media","url":"https://example.com/movie.mp4"},"playback":playback(),"requestId":"start"})
}
fn ready(effects: piik_core::Effects, time: u64) {
    assert!(effects.events.iter().any(|(_,e)|matches!(e,Event::Reply { room_id: Some(_), result: ReplyResult::WatchReady{server_time}, .. } | Event::Deferred { result: ReplyResult::WatchReady{server_time}, .. } if *server_time==time)));
}
fn error(effects: piik_core::Effects, code: &str) {
    assert!(effects.events.iter().any(|(_,e)|matches!(e,Event::Reply { room_id: Some(_), result: ReplyResult::Error{code:c}, .. }|Event::Error { code:c, .. } | Event::Reply { result: ReplyResult::Error { code:c }, .. } if c==code)));
}
#[deny(unreachable_patterns)]
fn assert_baseline_watch(activity: &piik_core::wire::WatchActivity) {
    use piik_core::wire::{WatchFormat, WatchSource, WatchTimeline};

    let wire = serde_json::to_value(activity).unwrap();
    let kind = match &activity.source {
        WatchSource::Media { .. } => "media",
        WatchSource::Website { .. } => "website",
    };
    let timeline = match activity.playback.timeline {
        WatchTimeline::Media => "media",
        WatchTimeline::Program => "program",
    };
    assert_eq!(wire["source"]["kind"], kind);
    assert_eq!(wire["playback"]["timeline"], timeline);
    if let Some(source) = &activity.byte_source {
        let format = match source.format {
            WatchFormat::File => "file",
            WatchFormat::Hls => "hls",
            WatchFormat::Dash => "dash",
        };
        assert_eq!(wire["byteSource"]["format"], format);
    }
}
#[test]
fn program_timeline_is_required_and_stays_with_the_activity() {
    let (mut net, owner, viewer, room) = setup();
    let id = Uuid::new_v4();
    let mut command = start(&room, id);
    command["playback"]["timeline"] = json!("program");
    command["playback"]["position"] = json!(1794744006.0);
    ready(net.command_at(owner, command.clone(), 2000), 2000);
    assert_baseline_watch(&net.state(viewer).watch_activities[0]);
    net.command(
        viewer,
        json!({"type":"join_watch","roomId":room,"id":id,"mode":"direct"}),
    );
    error(
        net.command(
            owner,
            json!({"type":"update_watch","roomId":room,"id":id,"playback":playback()}),
        ),
        "watch_timeline_changed",
    );
    assert_eq!(
        net.state(viewer).watch_activities[0].playback.position,
        1794744006.0
    );
    error(
        net.command(owner, start(&room, id)),
        "watch_identity_conflict",
    );
    command["playback"]
        .as_object_mut()
        .unwrap()
        .remove("timeline");
    assert!(piik_core::wire::Request::parse(&command.to_string()).is_err());
}
#[test]
fn watch_confirmations_late_join_and_owner_control_do_not_create_media() {
    let (mut net, owner, viewer, room) = setup();
    let id = Uuid::new_v4();
    // The sharer is a reader, not the room manager.
    ready(net.command_at(viewer, start(&room, id), 2000), 2000);
    assert_eq!(
        serde_json::to_value(&net.state(owner).watch_activities[0].source).unwrap(),
        start(&room, id)["source"]
    );
    assert_eq!(
        net.state(owner).watch_activities[0].playback.anchor_time,
        1000
    );
    ready(
        net.command_at(
            owner,
            json!({"type":"join_watch","roomId":room,"id":id,"mode":"direct","requestId":"join"}),
            3000,
        ),
        3000,
    );
    assert_eq!(
        net.state(owner)
            .watch_subscriptions
            .iter()
            .map(|s| s.id)
            .collect::<Vec<_>>(),
        vec![id]
    );
    assert_eq!(net.state(owner).watch_activities[0].playback.position, 12.5);
    for command in [
        json!({"type":"update_watch","roomId":room,"id":id,"playback":playback()}),
        json!({"type":"stop_watch","roomId":room,"id":id}),
    ] {
        error(net.command(owner, command), "not_watch_owner");
    }
    let updated =
        json!({"timeline":"media","position":30,"paused":true,"rate":2,"anchorTime":4000});
    net.command(
        viewer,
        json!({"type":"update_watch","roomId":room,"id":id,"playback":updated}),
    );
    ready(net.command_at(viewer, start(&room, id), 5000), 5000);
    assert_eq!(net.state(owner).watch_activities[0].playback.position, 30.0);
    for c in [owner, viewer] {
        let state = net.state(c);
        assert!(state.pairs.iter().all(|pair| pair.rooms.is_empty()
            && pair.incoming.is_empty()
            && pair.outgoing.is_empty()));
        assert!(state.publications.is_empty());
        assert_eq!(state.watch_activities[0].viewers.len(), 1);
        assert!(!state.watch_activities[0]
            .viewers
            .iter().any(|viewer| viewer.session_id == state.watch_activities[0].session_id));
        assert_eq!(state.channel.rooms[0].participant_session_ids.len(), 2);
    }
    net.command(
        owner,
        json!({"type":"join_watch","roomId":room,"id":id,"mode":null}),
    );
    assert!(net.state(owner).watch_subscriptions.is_empty());
    assert!(net.state(owner).watch_activities[0]
        .viewers
        .is_empty());
    assert_eq!(
        net.state(owner).channel.rooms[0]
            .participant_session_ids
            .len(),
        1
    );
    net.command(viewer, json!({"type":"stop_watch","roomId":room,"id":id}));
    assert!(net.state(owner).watch_activities.is_empty());
}
#[test]
fn watch_validation_and_source_retirement_are_bounded() {
    let (mut net, owner, viewer, room) = setup();
    let id = Uuid::new_v4();
    for url in [
        "javascript:alert(1)",
        "/movie.mp4",
        "https://user:password@example.com/a",
    ] {
        let mut value = start(&room, id);
        value["source"]["url"] = json!(url);
        error(net.command(owner, value), "invalid_watch_url");
    }
    let mut legacy = start(&room, id);
    legacy.as_object_mut().unwrap().remove("source");
    legacy["url"] = json!("https://example.com/movie.mp4");
    assert!(piik_core::wire::Request::parse(&legacy.to_string()).is_err());
    let baseline = start(&room, id);
    let mut extended = baseline.clone();
    extended["source"]["mediaUrl"] = json!("https://example.com/other.mp4");
    extended["playback"]["extension"] = json!(true);
    let parsed = piik_core::wire::Request::parse(&extended.to_string()).unwrap();
    assert_eq!(serde_json::to_value(parsed).unwrap(), baseline);
    let webpage = json!({"kind":"website","url":"https://example.com/watch"});
    let source: piik_core::wire::WatchSource =
        serde_json::from_value(webpage.clone()).unwrap();
    assert_eq!(serde_json::to_value(source).unwrap(), webpage);
    let opaque = json!({"kind":"website"});
    let source: piik_core::wire::WatchSource = serde_json::from_value(opaque.clone()).unwrap();
    assert_eq!(serde_json::to_value(source).unwrap(), opaque);
    let mut value = start(&room, id);
    value["playback"]["rate"] = json!(0);
    error(net.command(owner, value), "invalid_watch_playback");
    net.command(viewer, start(&room, id));

    net.command(
        owner,
        json!({"type":"join_watch","roomId":room,"id":id,"mode":"direct"}),
    );
    net.command(viewer, json!({"type":"leave"}));
    assert!(net.state(owner).watch_activities.is_empty());
    assert!(net.state(owner).watch_subscriptions.is_empty());
    net.command(owner, start(&room, id));
    let binding = net.state(owner).channel.rooms[0]
        .delivery
        .as_ref()
        .unwrap()
        .binding_id;
    net.command(
        owner,
        json!({"type":"host_stop","roomId":room,"bindingId":binding}),
    );
    assert!(net.state(owner).watch_activities.is_empty());
}
#[test]
fn opaque_website_bytes_do_not_require_an_original_page_locator() {
    let (mut net, owner, viewer, room) = setup();
    let provider = Uuid::new_v4();
    let session = net.command(provider, json!({"type":"join","name":"App","ownerKey":"owner"}))
        .events.into_iter().find_map(|(_, event)| match event {
            Event::Welcome { session_id, .. } => Some(session_id), _ => None,
        }).unwrap();
    let id = Uuid::new_v4();
    let source = json!({"sessionId":session,"resourceId":Uuid::new_v4(),"format":"dash"});
    let mut command = start(&room, id);
    command["source"] = json!({"kind":"website"});
    command["byteSource"] = source.clone();
    ready(net.command_at(owner, command, 2000), 2000);
    assert_baseline_watch(&net.state(viewer).watch_activities[0]);
    ready(net.command_at(viewer, json!({"type":"join_watch","roomId":room,"id":id,"mode":"peer"}), 3000), 3000);
    assert_eq!(serde_json::to_value(&net.state(viewer).watch_activities[0].source).unwrap(), json!({"kind":"website"}));
    assert_eq!(serde_json::to_value(&net.state(viewer).watch_activities[0].byte_source).unwrap(), source);
    assert_eq!(net.state(viewer).watch_subscriptions[0].mode, piik_core::wire::WatchMode::Peer);
    let pair = net.state(viewer).pairs.iter().find(|pair| pair.peer_id == session).unwrap().id;
    for peer in [provider, viewer] {
        net.command_at(peer, json!({"type":"link_state","pairId":pair,"state":"connected"}), 3000);
    }
    assert_eq!(net.state(viewer).watch_bytes[0].upstream, Some(session));
    let withdraw = json!({"type":"set_watch_byte_source","roomId":room,"id":id,"byteSource":null});
    error(net.command(viewer, withdraw.clone()), "not_watch_owner");
    net.command(owner, withdraw);
    assert!(net.state(viewer).watch_bytes.is_empty());
    assert!(net.state(viewer).watch_activities[0].byte_source.is_none());
    assert_eq!(net.state(viewer).watch_subscriptions[0].id, id);
    net.command(owner, json!({"type":"set_watch_byte_source","roomId":room,"id":id,"byteSource":source}));
    assert_eq!(net.state(viewer).watch_bytes[0].upstream, Some(session));
}

#[test]
fn watch_room_access_revoke_preserves_other_room_media() {
    let (mut net, owner, viewer, public) = setup();
    let private = net.create(owner, RoomAccess::Private, false);
    let id = Uuid::new_v4();
    error(
        net.command(viewer, start(&private, id)),
        "room_access_required",
    );
    net.command(owner,json!({"type":"update_room","roomId":private,"name":"Private","icon":"couch","access":"private","hidden":false,"password":"secret"}));
    net.command(
        viewer,
        json!({"type":"enter_room","roomId":private,"password":"secret"}),
    );
    net.command(viewer, start(&private, id));
    net.command(
        owner,
        json!({"type":"join_watch","roomId":private,"id":id,"mode":"direct"}),
    );
    for kind in ["voice", "screen"] {
        if kind == "voice" {
            net.command(viewer,json!({"type":"voice","roomId":public,"joined":true,"muted":false,"deafened":false}));
        }
        let source = if kind == "screen" {
            json!({"kind":"screen","name":null})
        } else {
            Value::Null
        };
        net.command(viewer,json!({"type":"publish","publication":{"id":Uuid::new_v4(),"roomId":public,"kind":kind,"source":source,"videoSettings":null}}));
    }
    let before = serde_json::to_value(&net.state(owner).publications).unwrap();
    assert_eq!(before.as_array().unwrap().len(), 2);
    let viewer_user = net.state(viewer).watch_activities[0].user_id;
    net.command(
        owner,
        json!({"type":"revoke_room_access","roomId":private,"userId":viewer_user}),
    );
    for c in [owner, viewer] {
        assert!(net.state(c).watch_activities.is_empty());
        assert!(net.state(c).watch_subscriptions.is_empty());
    }
    assert_eq!(
        serde_json::to_value(&net.state(owner).publications).unwrap(),
        before
    );
    error(
        net.command(
            viewer,
            json!({"type":"update_watch","roomId":private,"id":id,"playback":playback()}),
        ),
        "room_access_required",
    );
}

#[test]
fn watch_disconnect_recovers_until_session_expiry() {
    let (mut net, owner, viewer, room) = setup();
    let id = Uuid::new_v4();
    net.command(viewer, start(&room, id));
    net.command(
        owner,
        json!({"type":"join_watch","roomId":room,"id":id,"mode":"direct"}),
    );
    let effects = net.authority.disconnect(viewer, 1000);
    net.deliver(effects);
    assert_eq!(net.state(owner).watch_activities.len(), 1);
    let effects = net.authority.expire(1000 + piik_core::RECOVERY_MS);
    net.deliver(effects);
    assert!(net.state(owner).watch_activities.is_empty());
    assert!(net.state(owner).watch_subscriptions.is_empty());
}

#[test]
fn replacing_watch_validates_before_retiring_source_and_viewers() {
    let (mut net, owner, viewer, room) = setup();
    let sibling = Uuid::from_u128(1);
    let old = Uuid::from_u128(2);
    let next = Uuid::new_v4();
    for id in [sibling, old] {
        net.command(owner, start(&room, id));
        net.command(
            viewer,
            json!({"type":"join_watch","roomId":room,"id":id,"mode":"direct"}),
        );
    }
    let before = net.state(viewer);
    assert_eq!(before.watch_activities.len(), 2);
    assert_eq!(before.watch_subscriptions.len(), 2);
    let activities = json!(before.watch_activities);
    let subscriptions = before.watch_subscriptions.clone();
    let mut replacement = start(&room, next);
    replacement["replaceId"] = json!(old);
    replacement["source"] =
        json!({"kind":"website","url":"https://example.com/watch","mediaUrl":"javascript:bad"});
    error(net.command(owner, replacement.clone()), "invalid_watch_url");
    replacement["source"]["mediaUrl"] = json!("https://example.com/next.mp4");
    error(net.command(viewer, replacement.clone()), "watch_identity_conflict");
    let mut conflict = replacement.clone();
    conflict["id"] = json!(old);
    error(net.command(owner, conflict), "watch_identity_conflict");
    let after_rejections = net.state(viewer);
    assert_eq!(json!(after_rejections.watch_activities), activities);
    assert_eq!(after_rejections.watch_subscriptions, subscriptions);
    ready(net.command_at(owner, replacement.clone(), 6000), 6000);
    let mut stale = replacement.clone();
    stale["id"] = json!(Uuid::new_v4());
    error(net.command_at(owner, stale, 6200), "watch_identity_conflict");
    net.command_at(owner, json!({"type":"stop_watch","roomId":room,"id":old}), 6300);
    net.command_at(owner, json!({"type":"update_watch","roomId":room,"id":next,
        "playback":{"timeline":"media","position":30,"paused":true,"rate":1,"anchorTime":6500}}), 6500);
    ready(net.command_at(owner, replacement.clone(), 7000), 7000);
    let after = net.state(viewer);
    assert_eq!(after.watch_activities.len(), 2);
    assert_eq!(after.watch_subscriptions.len(), 1);
    assert_eq!(after.watch_subscriptions[0].id, sibling);
    let successor = after.watch_activities.iter().find(|a| a.id == next).unwrap();
    assert_eq!(json!(successor.source), replacement["source"]);
    assert_eq!(successor.predecessor, Some(ViewSource::Watch(old)));
    assert_eq!(successor.playback.position, 30.0);
    assert_eq!(successor.playback.anchor_time, 6500);
    net.command_at(owner, json!({"type":"stop_watch","roomId":room,"id":next}), 7100);
    let remaining = net.state(viewer);
    assert_eq!(remaining.watch_activities.len(), 1);
    assert_eq!(remaining.watch_activities[0].id, sibling);
    assert_eq!(remaining.watch_activities[0].predecessor, None);
    assert_eq!(remaining.watch_subscriptions.len(), 1);
    assert_eq!(remaining.watch_subscriptions[0].id, sibling);
}

#[test]
fn initial_watch_bytes_validate_before_replacing_the_activity_and_subscriptions() {
    let (mut net, owner, viewer, room) = setup();
    let old = Uuid::new_v4();
    let next = Uuid::new_v4();
    net.command(owner, start(&room, old));
    net.command(
        viewer,
        json!({"type":"join_watch","roomId":room,"id":old,"mode":"direct"}),
    );
    let provider = Uuid::new_v4();
    let provider_session = net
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
    let effects = net.authority.disconnect(provider, 1000);
    net.deliver(effects);
    let before = net.state(viewer);
    let owner_session = before.watch_activities[0].session_id;
    let foreign_session = before.watch_activities[0].viewers[0].session_id;
    let activities = serde_json::to_value(&before.watch_activities).unwrap();
    let subscriptions = before.watch_subscriptions.clone();
    let mut replacement = start(&room, next);
    replacement["replaceId"] = json!(old);
    replacement["source"] = json!({"kind":"website","url":"https://example.com/watch"});
    replacement["byteSource"] =
        json!({"sessionId":provider_session,"resourceId":Uuid::new_v4(),"format":"hls"});
    for unavailable in [provider_session, foreign_session, Uuid::new_v4()] {
        replacement["byteSource"]["sessionId"] = json!(unavailable);
        error(
            net.command(owner, replacement.clone()),
            "watch_provider_unavailable",
        );
        assert_eq!(
            serde_json::to_value(&net.state(viewer).watch_activities).unwrap(),
            activities
        );
        assert_eq!(net.state(viewer).watch_subscriptions, subscriptions);
    }
    replacement["byteSource"]["sessionId"] = json!(owner_session);
    let initial_bytes = replacement["byteSource"].clone();
    ready(net.command_at(owner, replacement, 2000), 2000);
    for connection in [owner, viewer] {
        let state = net.state(connection);
        assert_eq!(state.watch_activities.len(), 1);
        assert_eq!(state.watch_activities[0].id, next);
        assert_eq!(
            serde_json::to_value(&state.watch_activities[0].byte_source).unwrap(),
            initial_bytes
        );
        assert!(state.watch_subscriptions.is_empty());
        assert!(state.watch_activities[0].viewers.is_empty());
    }
}

#[test]
fn start_retry_preserves_later_forwarding_settings_after_initial_provider_retires() {
    let (mut net, owner, viewer, room) = setup();
    let provider = Uuid::new_v4();
    let provider_session = net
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
    let activity = Uuid::new_v4();
    let mut initial = start(&room, activity);
    initial["byteSource"] =
        json!({"sessionId":provider_session,"resourceId":Uuid::new_v4(),"format":"hls"});
    ready(net.command_at(owner, initial.clone(), 2000), 2000);
    assert_baseline_watch(&net.state(viewer).watch_activities[0]);
    net.command(
        viewer,
        json!({"type":"join_watch","roomId":room,"id":activity,"mode":"direct"}),
    );
    let updated_bytes =
        json!({"sessionId":provider_session,"resourceId":Uuid::new_v4(),"format":"file"});
    net.command(owner, json!({"type":"set_watch_byte_source","roomId":room,"id":activity,"byteSource":updated_bytes}));
    net.command(owner, json!({"type":"update_watch","roomId":room,"id":activity,"playback": {"timeline":"media","position":30,"paused":true,"rate":1,"anchorTime":3000}}));
    ready(net.command_at(owner, initial.clone(), 4000), 4000);
    assert_baseline_watch(&net.state(viewer).watch_activities[0]);
    assert_eq!(
        serde_json::to_value(&net.state(viewer).watch_activities[0].byte_source).unwrap(),
        updated_bytes
    );
    net.command(
        owner,
        json!({"type":"set_watch_byte_source","roomId":room,"id":activity,"byteSource":null}),
    );
    let effects = net.authority.disconnect(provider, 5000);
    net.deliver(effects);
    ready(net.command_at(owner, initial, 6000), 6000);
    let state = net.state(viewer);
    assert_eq!(state.watch_activities.len(), 1);
    assert!(state.watch_activities[0].byte_source.is_none());
    assert_eq!(state.watch_activities[0].playback.position, 30.0);
    assert_eq!(state.watch_subscriptions[0].id, activity);
}

#[test]
fn replacement_watch_uses_the_recovered_pair_without_another_join() {
    let (mut net, owner, viewer, room) = setup();
    let source = net.authority.session_for_connection(owner).unwrap();
    let receiver = net.authority.session_for_connection(viewer).unwrap();
    let [old, next] = [(); 2].map(|_| Uuid::new_v4());
    let publish = |id| {
        let mut value = start(&room, id);
        value["byteSource"] = json!({"sessionId":source,"resourceId":Uuid::new_v4(),"format":"file"});
        if id == next { value["replaceId"] = json!(old); }
        value
    };
    let join = |id: Uuid| json!({"type":"join_watch","roomId":room,"id":id,"mode":"peer","requestId":"join"});
    ready(net.command_at(owner, publish(old), 200), 200);
    ready(net.command_at(viewer, join(old), 300), 300);
    let pair = net.state(viewer).pairs.iter().find(|p| p.peer_id == source).unwrap().id;
    let report = |state: &str| json!({"type":"link_state","pairId":pair,"state":state});
    for socket in [owner, viewer] {
        net.command_at(socket, report("connected"), 400);
    }
    assert_eq!(net.state(viewer).watch_bytes[0].upstream, Some(source));
    for socket in [owner, viewer] {
        net.command_at(socket, report("disconnected"), 500);
    }
    ready(net.command_at(owner, publish(next), 600), 600);
    ready(net.command_at(viewer, join(next), 700), 700);
    let waiting = &net.state(viewer).watch_bytes[0];
    assert_eq!(waiting.activity_id, next);
    assert!(waiting.receiving && waiting.upstream.is_none());
    assert!(net.state(viewer).pairs.iter().any(|p| p.id == pair));
    net.command_at(viewer, report("connected"), 9500);
    assert_eq!(net.state(viewer).watch_bytes[0].upstream, None);
    net.command_at(owner, report("connected"), 9501);
    let resumed = &net.state(viewer).watch_bytes[0];
    assert_eq!((resumed.activity_id, resumed.upstream), (next, Some(source)));
    assert_eq!(net.state(owner).watch_bytes[0].downstream, vec![receiver]);
}

#[test]
fn watch_byte_source_and_mode_cross_the_real_room_projection() {
    let (mut net, writer, viewer, room) = setup();
    // The browser controls the watch over signaling. Its native sibling serves the bytes.
    let owner = Uuid::new_v4();
    net.command(owner, json!({"type":"join","name":"Browser","ownerKey":"owner","canUsePeerTransport":false}));
    let provider = Uuid::new_v4();
    let provider_session = net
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
    let activity = Uuid::new_v4();
    net.command(owner, start(&room, activity));
    let set_source = json!({"type":"set_watch_byte_source","roomId":room,"id":activity,"byteSource":{"sessionId":provider_session,"resourceId":Uuid::new_v4(),"format":"file"},"requestId":"source"});
    error(net.command(viewer, set_source.clone()), "not_watch_owner");
    net.command(owner, set_source);
    assert!(net.state(owner).pairs.is_empty());
    assert_eq!(
        net.state(viewer).watch_activities[0]
            .byte_source
            .as_ref()
            .unwrap()
            .session_id,
        provider_session
    );
    ready(net.command_at(viewer,json!({"type":"join_watch","roomId":room,"id":activity,"mode":"direct","requestId":"join"}),200),200);
    assert!(
        net.state(viewer).watch_bytes.is_empty()
            && net
                .state(viewer)
                .pairs
                .iter()
                .all(|pair| pair.rooms.is_empty()
                    && pair.incoming.is_empty()
                    && pair.outgoing.is_empty())
    );
    ready(net.command_at(viewer,json!({"type":"join_watch","roomId":room,"id":activity,"mode":"peer","requestId":"join"}),300),300);
    let pair = net
        .state(viewer)
        .pairs
        .iter()
        .find(|pair| pair.peer_id == provider_session)
        .expect("the peer viewer requests a transport to the provider")
        .id;
    assert!(net.state(viewer).watch_bytes[0].upstream.is_none());
    for connection in [provider, viewer] {
        let effects = net.command_at(
            connection,
            json!({"type":"link_state","pairId":pair,"state":"connected"}),
            300,
        );
        assert!(
            !effects
                .events
                .iter()
                .any(|(_, event)| matches!(event, Event::Error { .. } | Event::Reply { result: ReplyResult::Error { .. }, .. })),
            "projection must validate the connected watch path"
        );
    }
    assert_eq!(net.state(viewer).watch_bytes.len(), 1);
    assert!(net.state(viewer).watch_bytes[0].receiving);
    assert_eq!(
        net.state(viewer).watch_bytes[0].upstream,
        Some(provider_session)
    );
    // A signaling interruption keeps the admitted source and existing range lease.
    let before = net.state(viewer).clone();
    let viewer_session = before.watch_activities[0].viewers[0].session_id;
    let source = before.watch_activities[0].byte_source.clone();
    let peers = |state: &piik_core::wire::Snapshot| {
        state
            .pairs
            .iter()
            .map(|pair| (pair.peer_id, pair.rooms.clone()))
            .collect()
    };
    use piik_core::byte_delivery::{ByteDelivery, ByteEffect, ByteKey, BytePlan};
    let plans = |state: &piik_core::wire::Snapshot| -> Vec<BytePlan> {
        state
            .watch_bytes
            .iter()
            .map(|plan| BytePlan::watch(plan, viewer_session))
            .collect()
    };
    let mut delivery = ByteDelivery::new();
    assert!(delivery.update(plans(&before), peers(&before)).is_empty());
    let request = Uuid::new_v4();
    let key = ByteKey::Watch(piik_core::wire::WatchKey {
        room_id: room.clone(),
        activity_id: activity,
        resource_id: source.as_ref().unwrap().resource_id,
    });
    assert!(matches!(
        delivery.read(key, request, 0, 1024).as_slice(),
        [ByteEffect::SendControl { .. }]
    ));
    let effects = net.authority.disconnect(provider, 400);
    for (connection, event) in &effects.events {
        if let Event::State { state } = event {
            if *connection == viewer {
                assert_eq!(
                    state.watch_activities[0].byte_source, source,
                    "Domain projection must retain the admitted source before the host reconciles"
                );
            }
        }
    }
    net.deliver(effects);
    assert_eq!(net.state(viewer).watch_activities[0].byte_source, source);
    assert_eq!(net.state(viewer).watch_bytes, before.watch_bytes);
    assert_eq!(
        net.state(viewer).watch_subscriptions,
        before.watch_subscriptions
    );
    assert!(delivery
        .update(plans(net.state(viewer)), peers(net.state(viewer)))
        .is_empty());
    error(
        net.command(
            owner,
            json!({"type":"set_watch_byte_source","roomId":room,"id":activity,
        "byteSource":{"sessionId":provider_session,"resourceId":Uuid::new_v4(),"format":"file"}}),
        ),
        "watch_provider_unavailable",
    );
    assert_eq!(net.state(viewer).watch_activities[0].byte_source, source);
    let resumed = Uuid::new_v4();
    let joined = net.command_at(
        resumed,
        json!({"type":"join","name":"App","ownerKey":"owner","sessionId":provider_session}),
        7400,
    );
    assert!(joined.events.iter().any(|(_, event)| matches!(event,
        Event::Welcome { session_id, .. } if *session_id == provider_session)));
    assert_eq!(net.state(viewer).watch_activities[0].byte_source, source);
    assert_eq!(
        net.state(viewer).watch_subscriptions,
        before.watch_subscriptions
    );
    assert!(delivery
        .update(plans(net.state(viewer)), peers(net.state(viewer)))
        .is_empty());
    // Retirement after the provider loses its signal and peer paths ends this grant.
    let effects = net.authority.disconnect(resumed, 8000);
    net.deliver(effects);
    let effects = net
        .authority
        .expire(8000 + piik_core::RECOVERY_MS - 1);
    net.deliver(effects);
    assert_eq!(net.state(viewer).watch_activities[0].byte_source, source);
    for witness in [writer, viewer] {
        if let Some(id) = net.state(witness).pairs.iter().find(|pair| pair.peer_id == provider_session).map(|pair| pair.id) {
            net.command_at(witness, json!({"type":"link_state","pairId":id,"state":"disconnected"}),
                8000 + piik_core::RECOVERY_MS - 1);
        }
    }
    let effects = net.authority.expire(8000 + piik_core::RECOVERY_MS);
    net.deliver(effects);
    assert!(net.state(viewer).watch_activities[0].byte_source.is_none());
    assert!(net.state(viewer).watch_bytes.is_empty());
    assert_eq!(
        net.state(viewer).watch_subscriptions,
        before.watch_subscriptions
    );
    assert!(delivery.update(vec![], peers(net.state(viewer))).iter().any(|effect|
        matches!(effect, ByteEffect::Failed { request_id, code } if *request_id == request && code == "unavailable")));
    let request = piik_core::wire::Request::parse(
        &json!({"type":"join_watch","roomId":room,"id":activity,"enabled":true}).to_string()
    ).unwrap();
    assert!(matches!(request.command, piik_core::wire::Command::JoinWatch { mode: None, .. }));
}

#[test]
fn provider_lost_before_first_admission_does_not_strand_room_requests() {
    use piik_core::wire::Request;
    #[derive(Debug)]
    enum Case { Start, Select, OnVoice, FailBeforeRetry, FailAfterRetry }
    use Case::*;
    for case in [Start, Select, OnVoice, FailBeforeRetry, FailAfterRetry] {
        let with_start = matches!(case, Start);
        let shared_pair = !matches!(case, Start | Select);
        let (mut net, owner, viewer, room) = setup();
        let app = Uuid::new_v4();
        net.command(app, json!({"type":"join","name":"App","ownerKey":"owner"}));
        let provider = net.authority.session_for_connection(app).unwrap();
        let activity = Uuid::new_v4();
        if shared_pair {
            // A new video can use a connection that already carries a call.
            for socket in [app, viewer] {
                net.command(socket, json!({"type":"voice","roomId":room,"joined":true,"muted":false,"deafened":false}));
            }
            let pair = net.state(viewer).pairs.iter().find(|p| p.peer_id == provider).unwrap().id;
            for socket in [app, viewer] {
                net.command(socket, json!({"type":"link_state","pairId":pair,"state":"connected"}));
            }
        }
        let mut request = start(&room, activity);
        if !with_start {
            ready(net.command_at(owner, request, 1000), 1000);
            ready(net.command_at(viewer, json!({"type":"join_watch","roomId":room,"id":activity,"mode":"peer"}), 1100), 1100);
            request = json!({"type":"set_watch_byte_source","roomId":room,"id":activity,"requestId":"source"});
        }
        request["byteSource"] = json!({"sessionId":provider,"resourceId":Uuid::new_v4(),"format":"file"});
        let issued = net.authority.handle(owner, Request::parse(&request.to_string()).unwrap(), 2000);
        let input = issued.events.into_iter().find_map(|(_, e)| match e {
            Event::HostInput { input, .. } => Some(input), _ => None,
        }).unwrap();
        let output = net.host_turn(&room, input);
        assert!(output.projection.watch_activities[0].byte_source.is_some());
        assert_eq!(output.projection.views.values().any(|v|
            v.watch_bytes.iter().any(|p| p.upstream == Some(provider))), shared_pair);
        let covering = net.authority.disconnect(app, 2001);
        let early = net.command_at(owner, json!({"type":"host_output","roomId":room,"output":output}), 2002);
        let settled = net.deliver(covering);
        let browse = net.command_at(viewer, json!({"type":"browse","roomId":room,"active":true,"requestId":"browse"}), 2003);
        let events = early.events.iter().chain(&settled.events).chain(&browse.events);
        for (_, event) in events.clone() {
            if let Event::Error { code, .. } = event { panic!("shared pair {shared_pair}: {code}"); }
        }
        assert!(net.state(viewer).watch_activities.iter().all(|a| a.byte_source.is_none()));
        assert!(net.state(viewer).watch_bytes.is_empty());
        assert_eq!(events.clone().filter(|(target, event)| *target == owner && matches!(event,
            Event::Reply { request_id, result: ReplyResult::Unknown, .. } if request_id == request["requestId"].as_str().unwrap())).count(), 1);
        assert!(browse.events.iter().any(|(target, event)| *target == viewer && matches!(event,
            Event::Reply { request_id, result: ReplyResult::Done, .. } if request_id == "browse")));
        let resumed = Uuid::new_v4();
        net.command_at(resumed, json!({"type":"join","name":"App","ownerKey":"owner","sessionId":provider}), 2004);
        assert_eq!(net.authority.current_connection(provider), Some(resumed));
        assert!(net.state(viewer).watch_activities.iter().all(|a| a.byte_source.is_none()));
        if with_start {
            let mut conflict = request.clone();
            conflict["source"]["url"] = json!("https://example.com/different.mp4");
            error(net.command(owner, conflict), "watch_identity_conflict");
            assert!(net.state(viewer).watch_activities[0].byte_source.is_none());
            // Retrying StartWatch preserves the existing settings, even after the App returns.
            net.command(owner, request.clone());
            assert!(net.state(viewer).watch_activities[0].byte_source.is_none());
            // A real stop followed by a fresh start is not a retry. Queue both
            // outputs behind a scope change so the writer's next Sync covers them.
            let other = Uuid::new_v4();
            net.command(other, json!({"type":"join","name":"Other"}));
            let mut inputs = Vec::new();
            for (socket, command) in [
                (owner, json!({"type":"stop_watch","roomId":room,"id":activity,"requestId":"stop"})),
                (owner, request.clone()),
                (other, json!({"type":"leave"})),
            ] {
                inputs.extend(net.authority.handle(socket, Request::parse(&command.to_string()).unwrap(), 2006).events);
            }
            let result = net.deliver(piik_core::Effects { events: inputs, ..Default::default() });
            assert_eq!(serde_json::to_value(&net.state(viewer).watch_activities[0].byte_source).unwrap(), request["byteSource"]);
            ready(result, 2006);
        } else {
            assert_eq!(net.state(viewer).watch_subscriptions[0].id, activity);
            let provider_pair = |net: &RoomNetwork| net.state(viewer).pairs.iter()
                .find(|p| p.peer_id == provider).unwrap().id;
            let fail = |net: &mut RoomNetwork| {
                let pair = provider_pair(net);
                net.command_at(viewer, json!({"type":"link_state","pairId":pair,"state":"failed"}), 2005);
            };
            if matches!(case, FailBeforeRetry) {
                fail(&mut net);
            }
            let retry = net.command_at(owner, request.clone(), 2005);
            for (_, event) in &retry.events {
                if let Event::Error { code, .. } = event { panic!("retry {case:?}: {code}"); }
            }
            assert_eq!(retry.events.iter().filter(|(target, event)| *target == owner && matches!(event,
                Event::Reply { request_id, result: ReplyResult::Done, .. } if request_id == "source")).count(), 1);
            assert_eq!(serde_json::to_value(&net.state(viewer).watch_activities[0].byte_source).unwrap(), request["byteSource"]);
            if shared_pair {
                if matches!(case, FailAfterRetry) {
                    fail(&mut net);
                }
                let next = net.command_at(viewer, json!({"type":"browse","roomId":room,"active":true,"requestId":"next"}), 2006);
                assert_eq!(next.events.iter().filter(|(target, event)| *target == viewer && matches!(event,
                    Event::Reply { request_id, result: ReplyResult::Done, .. } if request_id == "next")).count(), 1, "{case:?}");
                assert!(net.state(viewer).watch_bytes[0].upstream.is_none());
                if matches!(case, FailAfterRetry) {
                    // A stale direct assignment at the writer would keep a working relay idle.
                    let relay = net.authority.session_for_connection(owner).unwrap();
                    net.command_at(owner, json!({"type":"voice","roomId":room,"joined":true,"muted":false,"deafened":false}), 2007);
                    for end in [viewer, resumed] {
                        let id = net.state(end).pairs.iter().find(|p| p.peer_id == relay).expect("relay leg").id;
                        for socket in [owner, end] {
                            net.command_at(socket, json!({"type":"link_state","pairId":id,"state":"connected"}), 2008);
                        }
                    }
                    assert_eq!(net.state(viewer).watch_bytes[0].upstream, Some(relay), "use confirmed relay");
                    continue;
                }
                let pair = provider_pair(&net);
                for socket in [viewer, resumed] {
                    let state = net.command_at(socket, json!({"type":"link_state","pairId":pair,"state":"connected"}), 2007);
                    assert!(!state.events.iter().any(|(_, e)| matches!(e, Event::Error { .. })));
                }
                assert_eq!(net.state(viewer).watch_bytes[0].upstream, Some(provider));
            }
        }
    }
}

#[test]
fn offline_provider_keeps_only_its_previously_admitted_source() {
    let (mut net, owner, viewer, room) = setup();
    let provider = Uuid::new_v4();
    let provider_session = net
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
    let activity = Uuid::new_v4();
    let source = json!({"sessionId":provider_session,"resourceId":Uuid::new_v4(),"format":"file"});
    let mut initial = start(&room, activity);
    initial["byteSource"] = source.clone();
    net.command(owner, initial);
    let effects = net.authority.disconnect(provider, 400);
    net.deliver(effects);
    let mut replacement = start(&room, Uuid::new_v4());
    replacement["byteSource"] = source.clone();
    error(
        net.command(owner, replacement),
        "watch_provider_unavailable",
    );
    assert_eq!(net.state(viewer).watch_activities[0].id, activity);

    // The Domain also rejects a host inventing an offline source. Reuse an actual
    // host output, changing only the claimed source, so room/revision ownership is valid.
    let command = json!({"type":"update_watch","roomId":room,"id":activity,"playback":playback(),"requestId":"update"});
    let effects = net.authority.handle(
        owner,
        piik_core::wire::Request::parse(&command.to_string()).unwrap(),
        500,
    );
    let input = effects
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::HostInput { input, .. } => Some(input),
            _ => None,
        })
        .unwrap();
    let output = net.host_turn(&room, input);
    for replace_activity in [false, true] {
        let mut invalid = serde_json::to_value(&output).unwrap();
        if replace_activity {
            invalid["projection"]["watchActivities"][0]["id"] = json!(Uuid::new_v4());
        } else {
            invalid["projection"]["watchActivities"][0]["byteSource"]["resourceId"] =
                json!(Uuid::new_v4());
        }
        error(
            net.command(
                owner,
                json!({"type":"host_output","roomId":room,"output":invalid}),
            ),
            "invalid_room_projection",
        );
    }
    let accepted = net.command(
        owner,
        json!({"type":"host_output","roomId":room,"output":output}),
    );
    assert!(accepted.events.iter().any(|(_, event)| matches!(
        event,
        Event::Reply { room_id: Some(_), result: ReplyResult::Done, .. } | Event::Deferred { result: ReplyResult::Done, .. }
    )));
    assert_eq!(
        serde_json::to_value(&net.state(viewer).watch_activities[0].byte_source).unwrap(),
        source
    );

    // Explicit withdrawal still ends the grant during recovery; the old source
    // cannot be restored by either the owner command or a stale host declaration.
    net.command(
        owner,
        json!({"type":"set_watch_byte_source","roomId":room,"id":activity,"byteSource":null}),
    );
    assert!(net.state(viewer).watch_activities[0].byte_source.is_none());
    error(
        net.command(
            owner,
            json!({"type":"set_watch_byte_source","roomId":room,"id":activity,"byteSource":source}),
        ),
        "watch_provider_unavailable",
    );
    let effects = net.authority.handle(
        owner,
        piik_core::wire::Request::parse(&command.to_string()).unwrap(),
        600,
    );
    let input = effects
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::HostInput { input, .. } => Some(input),
            _ => None,
        })
        .unwrap();
    let mut output = serde_json::to_value(net.host_turn(&room, input)).unwrap();
    output["projection"]["watchActivities"][0]["byteSource"] = source;
    error(
        net.command(
            owner,
            json!({"type":"host_output","roomId":room,"output":output}),
        ),
        "invalid_room_projection",
    );
    assert!(net.state(viewer).watch_activities[0].byte_source.is_none());
}

#[test]
fn watch_audience_projects_all_modes_and_sessions_without_peer_demand() {
    let (mut net, owner, viewer, room) = setup();
    let other = Uuid::new_v4();
    let other_page = Uuid::new_v4();
    let (other_session, credential) = net
        .command(other, json!({"type":"join","name":"Other"}))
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
    let other_page_session = net
        .command(
            other_page,
            json!({"type":"join","name":"Other page","credential":credential}),
        )
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::Welcome { session_id, .. } => Some(session_id),
            _ => None,
        })
        .unwrap();
    let activity = Uuid::new_v4();
    let mut website = start(&room, activity);
    website["source"] = json!({"kind":"website","url":"https://example.com/watch"});
    net.command(owner, website);
    for (connection, mode) in [(viewer, "direct"), (other, "peer"), (other_page, "direct")] {
        net.command(
            connection,
            json!({"type":"join_watch","roomId":room,"id":activity,"mode":mode}),
        );
    }
    use piik_core::wire::{Request, WatchViewingState};
    let report = |mode: &str, state: serde_json::Value| {
        json!({"type":"report_watch_viewing","roomId":room,"id":activity,"mode":mode,"state":state})
    };
    let observed = |net: &RoomNetwork| net.state(owner).watch_activities[0].viewers.iter()
        .find(|viewer| viewer.session_id == other_session).unwrap().state.clone();
    assert_eq!(observed(&net), WatchViewingState::Joined);
    net.command(other, report("direct", json!("active")));
    assert_eq!(observed(&net), WatchViewingState::Joined);
    for (state, expected) in [
        ("preparing", WatchViewingState::Preparing),
        ("active", WatchViewingState::Active),
        ("failed", WatchViewingState::Failed),
    ] {
        net.command(other, report("peer", json!(state)));
        assert_eq!(observed(&net), expected);
        assert_eq!(serde_json::to_value(&expected).unwrap(), json!(state));
    }
    assert_eq!(
        Request::parse(&report("peer", json!("completed")).to_string()).err(),
        Some((None, "unsupported")),
    );
    for invalid in [
        json!(""),
        json!("not a key"),
        json!("x".repeat(65)),
        json!(7),
        json!({"active": true}),
    ] {
        assert_eq!(
            Request::parse(&report("peer", invalid).to_string()).err(),
            Some((None, "invalid_request")),
        );
    }
    assert_eq!(observed(&net), WatchViewingState::Failed);

    let mut unfamiliar = serde_json::to_value(Event::State { state: net.state(owner).clone() }).unwrap();
    let viewer_index = unfamiliar["state"]["watchActivities"][0]["viewers"]
        .as_array()
        .unwrap()
        .iter()
        .position(|viewer| viewer["sessionId"] == json!(other_session))
        .unwrap();
    unfamiliar["state"]["watchActivities"][0]["viewers"][viewer_index]["state"] = json!("completed");
    let mut decoder = piik_core::wire_images::StateImageDecoder::default();
    let decoded = decoder.decode(&unfamiliar.to_string()).unwrap();
    let Event::State { state } = &decoded else {
        panic!("expected decoded state event");
    };
    assert_eq!(
        state.watch_activities[0].viewers[viewer_index].state,
        WatchViewingState::Other("completed".into()),
    );
    assert_eq!(serde_json::to_value(&decoded).unwrap(), unfamiliar);
    for invalid in [json!(1), json!(""), json!("not a key"), json!("x".repeat(65)), json!({"joined": true})] {
        let mut malformed = unfamiliar.clone();
        malformed["state"]["watchActivities"][0]["viewers"][viewer_index]["state"] = invalid;
        assert_eq!(
            decoder.decode(&malformed.to_string()).err(),
            Some("invalid_channel_event"),
        );
    }
    for connection in [owner, viewer, other, other_page] {
        let state = net.state(connection);
        let audience = &state.watch_activities[0].viewers;
        assert_eq!(audience.len(), 3);
        assert!(
            audience.iter().any(|viewer| viewer.session_id == other_session) && audience.iter().any(|viewer| viewer.session_id == other_page_session),
            "same user's endpoints remain separate wire facts"
        );
        assert_eq!(state.channel.rooms[0].participant_session_ids.len(), 4);
        assert!(
            state.pairs.iter().all(|pair| pair.rooms.is_empty()
                && pair.incoming.is_empty()
                && pair.outgoing.is_empty())
                && state.watch_bytes.is_empty()
                && state.publications.is_empty()
        );
    }
    net.command(
        other,
        json!({"type":"join_watch","roomId":room,"id":activity,"mode":"direct"}),
    );
    assert_eq!(
        net.state(owner).watch_activities[0]
            .viewers
            .len(),
        3,
        "mode changes do not duplicate participation"
    );
    let effects = net.authority.disconnect(other, 1000);
    net.deliver(effects);
    assert!(
        net.state(owner).watch_activities[0]
            .viewers
            .iter().any(|viewer| viewer.session_id == other_session),
        "temporary signaling loss keeps existing participation"
    );
    let effects = net.authority.expire(30_000);
    net.deliver(effects);
    assert!(!net.state(owner).watch_activities[0]
        .viewers
        .iter().any(|viewer| viewer.session_id == other_session));
    assert!(net.state(owner).watch_activities[0]
        .viewers
        .iter().any(|viewer| viewer.session_id == other_page_session));
    net.command(
        other_page,
        json!({"type":"join_watch","roomId":room,"id":activity,"mode":null}),
    );
    assert_eq!(
        net.state(owner).watch_activities[0]
            .viewers
            .len(),
        1
    );
}

#[test]
fn watch_audience_is_room_private_and_revoke_removes_viewer_only() {
    let (mut net, owner, viewer, _) = setup();
    let private = net.create(owner, RoomAccess::Private, false);
    net.command(owner,json!({"type":"update_room","roomId":private,"name":"Private","icon":"couch","access":"private","hidden":false,"password":"secret"}));
    let activity = Uuid::new_v4();
    net.command(owner, start(&private, activity));
    assert!(net.state(viewer).watch_activities.is_empty());
    assert!(net
        .state(viewer)
        .channel
        .rooms
        .iter()
        .find(|r| r.id == private)
        .unwrap()
        .participant_session_ids
        .is_empty());
    net.command(
        viewer,
        json!({"type":"enter_room","roomId":private,"password":"secret"}),
    );
    net.command(
        viewer,
        json!({"type":"join_watch","roomId":private,"id":activity,"mode":"direct"}),
    );
    let viewer_session = net.state(owner).watch_activities[0].viewers[0].session_id;
    let viewer_user = net
        .state(owner)
        .sessions
        .iter()
        .find(|session| session.id == viewer_session)
        .unwrap()
        .user_id;
    net.command(
        owner,
        json!({"type":"revoke_room_access","roomId":private,"userId":viewer_user}),
    );
    assert!(net.state(viewer).watch_activities.is_empty());
    assert!(net.state(owner).watch_activities[0]
        .viewers
        .is_empty());
    assert_eq!(net.state(owner).watch_activities[0].id, activity);
    assert_eq!(
        net.state(owner)
            .channel
            .rooms
            .iter()
            .find(|r| r.id == private)
            .unwrap()
            .participant_session_ids,
        vec![net.state(owner).watch_activities[0].session_id]
    );
}

#[test]
fn confirmed_exit_links_once_to_an_existing_source_in_the_same_room() {
    let (mut net, owner, viewer, room) = setup();
    let old = Uuid::new_v4();
    let screen = Uuid::new_v4();
    let next = Uuid::new_v4();
    let stop = json!({"type":"stop_watch","roomId":room,"id":old,"successorScreenId":screen});
    let unpublish = json!({"type":"unpublish","publicationId":screen,"successorWatchId":next});
    net.command(owner, start(&room, old));
    net.command(viewer, json!({"type":"join_watch","roomId":room,"id":old,"mode":"direct"}));
    error(net.command(owner, stop.clone()), "publication_unavailable");
    assert_eq!(net.state(viewer).watch_subscriptions[0].id, old);
    net.command(owner, json!({"type":"publish","publication":{"id":screen,"roomId":room,"kind":"screen","source":{"kind":"screen","name":"Desktop"}}}));
    error(net.command(viewer, stop.clone()), "publication_unavailable");
    net.command(owner, stop);
    assert!(net.state(viewer).watch_subscriptions.is_empty());
    assert_eq!(net.state(viewer).publications[0].screen.as_ref().unwrap().predecessor, Some(ViewSource::Watch(old)));
    net.command(viewer, json!({"type":"subscribe","publicationId":screen,"enabled":true}));
    assert!(net.state(viewer).subscriptions.contains(&screen));
    assert_eq!(net.state(viewer).publications[0].screen.as_ref().unwrap().predecessor, None);
    net.command(owner, start(&room, next));
    let snapshot = json!(net.state(viewer));
    let mut future = snapshot.clone();
    for field in ["publications", "watchActivities"] {
        future[field][0]["predecessor"] = json!({"kind":"other","id":old});
    }
    let decoded: piik_core::wire::Snapshot = serde_json::from_value(future.clone()).unwrap();
    assert_eq!(json!(decoded), snapshot);
    future["watchActivities"][0]["predecessor"]["kind"] = json!(0);
    assert!(serde_json::from_value::<piik_core::wire::Snapshot>(future).is_err());
    error(net.command(viewer, unpublish.clone()), "watch_identity_conflict");
    net.command(owner, unpublish);
    assert!(net.state(viewer).subscriptions.is_empty());
    assert!(net.state(viewer).publications.is_empty());
    assert!(net.state(viewer).watch_subscriptions.is_empty());
    assert_eq!(net.state(viewer).watch_activities[0].predecessor, Some(ViewSource::Screen(screen)));
}

#[test]
fn queued_joins_and_batched_retirements_preserve_both_windows() {
    use piik_core::wire::Request;
    let (mut net, owner, viewer, room) = setup();
    let bystander = Uuid::new_v4();
    net.command(bystander, json!({"type":"join","name":"Bystander"}));
    let sources = [(owner, Uuid::new_v4(), Uuid::new_v4()), (owner, Uuid::new_v4(), Uuid::new_v4())];
    for (publisher, watch, screen) in sources {
        net.command(publisher, start(&room, watch));
        net.command(publisher, json!({"type":"publish","publication":{"id":screen,"roomId":room,"kind":"screen","source":{"kind":"screen","name":"Desktop"}}}));
    }
    let mut outputs = Vec::new();
    let mut delay = |net: &mut RoomNetwork, sender, command: Value| {
        let effects = net.authority.handle(sender, Request::parse(&command.to_string()).unwrap(), 120);
        for (host, event) in effects.events {
            if let Event::HostInput { room_id, input } = event {
                let output = net.host_turn(&room_id, input);
                outputs.push((host, json!({"type":"host_output","roomId":room_id,"output":output})));
            }
        }
    };
    for (_, watch, _) in sources {
        delay(&mut net, viewer, json!({"type":"join_watch","id":watch,"roomId":room,"mode":"direct"}));
    }
    for (publisher, watch, screen) in sources {
        delay(&mut net, publisher, json!({"type":"stop_watch","id":watch,"roomId":room,"successorScreenId":screen}));
    }
    // Changing the participant scope requires a covering revision before either stop reply is delivered.
    delay(&mut net, bystander, json!({"type":"leave"}));
    assert!(outputs.len() >= 5);
    let covering = &mut outputs.last_mut().unwrap().1["output"]["projection"]["views"];
    let handoffs = covering.as_object_mut().unwrap().values_mut()
        .find_map(|view| view.get_mut("handoffs")?.as_array_mut()).unwrap();
    let known = handoffs[0].clone();
    for field in ["predecessor", "target"] {
        let mut hint = known.clone();
        hint[field]["kind"] = json!("future");
        handoffs.push(hint);
    }
    let mut marked = Vec::new();
    for (host, output) in outputs {
        let effects = net.command(host, output);
        for (target, event) in effects.events {
            if let Event::State { state } = event {
                let markers: Vec<_> = state.publications.iter().filter_map(|p| Some((p.id, p.screen.as_ref()?.predecessor?))).collect();
                if !markers.is_empty() {
                    assert_eq!(target, viewer);
                    marked.push(markers);
                }
            }
        }
    }
    assert_eq!(marked.len(), 1);
    assert_eq!(marked[0].len(), 2);
    for (_, watch, screen) in sources { assert!(marked[0].contains(&(screen,ViewSource::Watch(watch)))); }
}

#[test]
fn resumed_viewer_follows_retired_source() {
    let (mut net, owner, _, room) = setup();
    let viewer = Uuid::new_v4();
    let welcome = net.command(viewer,json!({"type":"join","name":"Viewer"}));
    let credential = welcome.events.iter().find_map(|(_,e)| match e {Event::Welcome {credential,..} => Some(credential.clone()), _ => None}).unwrap();
    let old = Uuid::new_v4();
    let screen = Uuid::new_v4();
    net.command(owner, start(&room, old));
    net.command(viewer, json!({"type":"join_watch","roomId":room,"id":old,"mode":"direct"}));
    let session = net.state(owner).watch_activities[0].viewers[0].session_id;
    let effects = net.authority.disconnect(viewer, 1000);
    net.deliver(effects);
    net.command(owner,json!({"type":"publish","publication":{"id":screen,"roomId":room,"kind":"screen","source":{"kind":"screen","name":"Desktop"}}}));
    net.command(owner,json!({"type":"stop_watch","roomId":room,"id":old,"successorScreenId":screen}));
    let next = Uuid::new_v4();
    net.command(owner, start(&room, next));
    net.command(owner,json!({"type":"unpublish","publicationId":screen,"successorWatchId":next}));
    let fresh = Uuid::new_v4();
    net.command(fresh, json!({"type":"join","name":"Viewer","credential":credential}));
    assert_eq!(net.state(fresh).watch_activities[0].predecessor, None);
    let resumed = Uuid::new_v4();
    let effects = net.command_at(resumed,json!({"type":"join","name":"Viewer","sessionId":session,"credential":credential}),1200);
    assert!(effects.events.iter().any(|(_,e)| matches!(e, Event::Welcome {session_id,..} if *session_id == session)));
    assert_eq!(net.state(resumed).watch_activities[0].predecessor, Some(ViewSource::Watch(old)));
    net.command(resumed, json!({"type":"join_watch","roomId":room,"id":old,"mode":null}));
    assert_eq!(net.state(resumed).watch_activities[0].predecessor, None);
}

#[test]
fn revoked_screen_viewer_does_not_inherit_the_pending_successor_after_readmission() {
    let (mut net, owner, viewer, _) = setup();
    let room = net.create(owner, RoomAccess::Private, false);
    net.command(owner, json!({"type":"update_room","roomId":room,"name":"Private","icon":"couch","access":"private","hidden":false,"password":"secret"}));
    net.command(viewer, json!({"type":"enter_room","roomId":room,"password":"secret"}));
    let a = Uuid::new_v4();
    let b = Uuid::new_v4();
    let c = Uuid::new_v4();
    let publish = |id| json!({"type":"publish","publication":{"id":id,"roomId":room,"kind":"screen","source":{"kind":"screen","name":"Desktop"}}});
    net.command(owner, publish(a));
    net.command(viewer, json!({"type":"subscribe","publicationId":a,"enabled":true}));
    let session = net.state(owner).publications[0].audience[0].session_id;
    let user = net.state(owner).sessions.iter().find(|s| s.id == session).unwrap().user_id;
    net.command(owner, start(&room, b));
    net.command(owner, json!({"type":"unpublish","publicationId":a,"successorWatchId":b}));
    net.command(owner, publish(c));
    net.command(owner, json!({"type":"stop_watch","roomId":room,"id":b,"successorScreenId":c}));
    assert_eq!(net.state(viewer).publications[0].screen.as_ref().unwrap().predecessor, Some(ViewSource::Screen(a)));
    net.command(owner, json!({"type":"revoke_room_access","roomId":room,"userId":user}));
    assert!(net.state(viewer).publications.is_empty());
    net.command(viewer, json!({"type":"enter_room","roomId":room,"password":"secret"}));
    assert_eq!(net.state(viewer).publications[0].screen.as_ref().unwrap().predecessor, None);
}

#[test]
fn leaving_retired_screen_cancels_only_the_callers_pending_handoff() {
    let (mut net, owner, viewer, room) = setup();
    let other = Uuid::new_v4();
    net.command(other, json!({"type":"join","name":"Other"}));
    let screen = Uuid::new_v4();
    let watch = Uuid::new_v4();
    net.command(owner, json!({"type":"publish","publication":{"id":screen,"roomId":room,"kind":"screen","source":{"kind":"screen","name":"Desktop"}}}));
    for connection in [viewer, other] {
        net.command(connection, json!({"type":"subscribe","publicationId":screen,"enabled":true}));
    }
    net.command(owner, start(&room, watch));
    net.command(owner, json!({"type":"unpublish","publicationId":screen,"successorWatchId":watch}));
    net.command(viewer, json!({"type":"subscribe","publicationId":screen,"enabled":false}));
    assert_eq!(net.state(viewer).watch_activities[0].predecessor, None);
    assert_eq!(net.state(other).watch_activities[0].predecessor, Some(ViewSource::Screen(screen)));
    let repeated = net.command(viewer, json!({"type":"subscribe","publicationId":screen,"enabled":false,"requestId":"again"}));
    assert!(repeated.events.iter().any(|(recipient, event)| *recipient == viewer && matches!(event,
        Event::Reply { request_id, result: ReplyResult::Done, .. } if request_id == "again")));
}

#[test]
fn retiring_host_after_watch_commit_reports_unknown_to_requester() {
    use piik_core::{host::RoomResult, wire::{Command, Request}};
    let (mut net, owner, viewer, room) = setup();
    let request = Request::parse(&start(&room, Uuid::new_v4()).to_string()).unwrap();
    let dispatched = net.authority.handle(viewer, request, 2000);
    let input = dispatched.events.into_iter().find_map(|(_, event)| match event {
        Event::HostInput { input, .. } => Some(input),
        _ => None,
    }).unwrap();
    let output = net.host_turn(&room, input);
    assert!(matches!(output.reply.as_ref().unwrap().result, RoomResult::WatchReady { .. }));
    let update = Request::parse(&json!({"type":"update_room","roomId":room,"name":"Renamed","requestId":"manage"}).to_string()).unwrap();
    let management = net.authority.handle(owner, update, 2000);
    assert!(management.events.iter().any(|(_, event)| matches!(event, Event::HostInput { .. })));
    let stopped = net.authority.handle(owner, Request {
        request_id: None,
        command: Command::HostStop { room_id: room.clone(), binding_id: output.binding_id },
    }, 2001);
    assert!(stopped.events.iter().any(|(target, event)| *target == viewer && matches!(event,
        Event::Reply { request_id, result: ReplyResult::Unknown, .. } if request_id == "start")));
    assert!(stopped.events.iter().any(|(target, event)| *target == owner && matches!(event,
        Event::Reply { request_id, result: ReplyResult::Unknown, .. } if request_id == "manage")));
    let late = net.authority.handle(owner, Request {
        request_id: None, command: Command::HostOutput { room_id: room.clone(), output },
    }, 2002);
    assert!(!late.events.iter().any(|(target, event)| *target == viewer && matches!(event, Event::Reply { .. })));
    let retry = net.command_at(viewer, start(&room, Uuid::new_v4()), 2003);
    assert!(retry.events.iter().any(|(target, event)| *target == viewer && matches!(event,
        Event::Reply { request_id, result: ReplyResult::Error { .. }, .. } if request_id == "start")));
}
