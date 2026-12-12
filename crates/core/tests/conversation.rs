#![cfg(feature = "sqlite")]
mod support;
use piik_core::wire::ReplyResult;
use piik_core::{
    conversation::{
        ConversationAddress, ConversationCommand, ConversationRecord,
        ConversationReply, ConversationRequest, ConversationView, ConversationPacket,
    },
    wire::{Event, Request, RoomAccess},
};
use serde_json::json;
use support::RoomNetwork;
use uuid::Uuid;

#[test]
fn conversation_budget_counts_the_original_frame_and_reports_the_outer_request() {
    use piik_core::conversation::CONVERSATION_FRAME_BYTES;

    let mut frame = json!({
        "type":"conversation","requestId":"outer","packet":{
            "roomId":"room\u{754c}","bindingId":Uuid::new_v4(),"sender":Uuid::new_v4(),
            "recipient":Uuid::new_v4(),"requestId":"inner","command":{"type":"history"}
        }
    }).to_string();
    frame.push_str(&" ".repeat(CONVERSATION_FRAME_BYTES - frame.len()));
    assert!(Request::parse(&frame).is_ok());
    assert!(Request::parse_first(&frame).is_ok());
    frame.push(' ');
    assert_eq!(Request::parse(&frame).err(), Some((Some("outer".into()), "control_frame_too_large")));
    let error = Request::parse_first(&frame).err().expect("oversized conversation");
    assert!(matches!(*error, Event::Reply { request_id, result: ReplyResult::Error { code }, .. }
        if request_id == "outer" && code == "control_frame_too_large"));

    let leave = format!(r#"{{"type":"leave"}}{}"#, " ".repeat(CONVERSATION_FRAME_BYTES));
    assert!(Request::parse(&leave).is_ok());
    assert!(Request::parse_first(&leave).is_ok());
}

fn join(network: &mut RoomNetwork, connection: Uuid) -> Uuid {
    network
        .command(connection, json!({"type":"join","name":"Reader"}))
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::Welcome { session_id, .. } => Some(session_id),
            _ => None,
        })
        .unwrap()
}

fn relay(
    network: &mut RoomNetwork,
    connection: Uuid,
    target: Uuid,
    packet: &ConversationPacket,
) -> ConversationPacket {
    let effects = network.command(
        connection,
        json!({"type":"conversation","packet":packet,"requestId":"chat"}),
    );
    assert!(
        !effects
            .events
            .iter()
            .any(|(_, event)| matches!(event, Event::Reply { result: ReplyResult::Done, .. })),
        "forwarding is not confirmation"
    );
    effects
        .events
        .into_iter()
        .find_map(|(recipient, event)| match event {
            Event::Conversation { packet } => {
                assert_eq!(recipient, target);
                Some(packet)
            }
            _ => None,
        })
        .expect("domain forwards to the intended endpoint")
}

fn refused(network: &mut RoomNetwork, connection: Uuid, target: Uuid, packet: &ConversationPacket, code: &str) {
    let effects = network.command(
        connection,
        json!({"type":"conversation","packet":packet,"requestId":"chat"}),
    );
    let [(recipient, event)] = effects.events.as_slice() else { panic!("expected one refusal") };
    assert_eq!(*recipient, target);
    if target == connection {
        assert!(matches!(event, Event::Reply { request_id: id, result: ReplyResult::Error { code: actual }, .. } if actual == code && id == "chat"));
    } else {
        assert!(matches!(event, Event::Reply { room_id: Some(_), request_id: id, result: ReplyResult::Error { code: actual } } if actual == code && id == "chat"));
    }
}

fn rejected(network: &mut RoomNetwork, connection: Uuid, packet: &ConversationPacket, code: &str) {
    refused(network, connection, connection, packet, code);
}

#[test]
fn conversation_uses_domain_carriage_without_payload_grants_or_a_second_confirmation() {
    let mut network = RoomNetwork::new();
    let owner = Uuid::new_v4();
    let reader = Uuid::new_v4();
    let outsider = Uuid::new_v4();
    let joined = network.command(owner, json!({"type":"join","name":"Owner"}));
    let (owner_session, credential) = joined.events.into_iter().find_map(|(_, event)| match event {
        Event::Welcome { session_id, credential, .. } => Some((session_id, credential)),
        _ => None,
    }).unwrap();
    let compact = network.command(Uuid::new_v4(), json!({
        "type":"join","name":"Owner","credential":credential,"snapshotForm":"conversation","canUsePeerTransport":false
    }));
    assert!(compact.events.iter().any(|(_, e)| matches!(e, Event::ConversationWelcome { .. })));
    let reader_session = join(&mut network, reader);
    join(&mut network, outsider);
    let room = network.create(owner, RoomAccess::Private, false);
    let key = network
        .command(owner, json!({"type":"room_invite","roomId":room,"requestId":"invite"}))
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::Reply { room_id: Some(_), result: ReplyResult::Invite { key }, .. } => Some(key),
            _ => None,
        })
        .unwrap();
    network.command(
        reader,
        json!({"type":"enter_room","roomId":room,"inviteKey":key}),
    );
    network.command(reader, json!({"type":"browse","roomId":room,"active":true}));
    for connection in [owner, reader] {
        assert_no_payload_grants(&network, connection);
    }
    let view = network
        .state(reader)
        .channel
        .rooms
        .iter()
        .find(|value| value.id == room)
        .unwrap();
    assert!(
        view.participant_session_ids.contains(&reader_session),
        "reading still has room presence"
    );
    let address = ConversationAddress {
        room_id: room.clone(),
        binding_id: view.delivery.as_ref().unwrap().binding_id,
        sender: reader_session,
        recipient: owner_session,
        request_id: "chat".into(),
    };

    let packet = ConversationPacket::from_message(&ConversationRequest {
        address: address.clone(),
        command: ConversationCommand::Chat {
            mentions: vec![],
            reply: None,
            inline_images: Default::default(),
            text: "Works without ICE".into(),
            nonce: "one-write".into(),
            attachments: vec![piik_core::AttachmentDescriptor {
                id: Uuid::new_v4(),
                name: "sample.bin".into(),
                size: 3,
                media_type: "image/x-piik-test".into(),
                sha256: piik_core::attachment::sha256_hex(b"abc"),
            }],
        },
    }).unwrap();
    let mut future = serde_json::to_value(&address).unwrap();
    future["command"] = json!(["future_action"]);
    let array = ConversationPacket::from_message(&future).unwrap();
    rejected(&mut network, reader, &array, "invalid_conversation");
    let react = |target| json!({"type":"react", "nonce":1, "reaction":"heart", "target":target});
    for (command, expected) in [
        (json!({"type":"future_action","detail":1}), "unsupported"),
        (react(json!({"type":"future_target"})), "unsupported"),
        (react(json!({"type":"source", "source":{"kind":"future_source", "id":Uuid::new_v4()}})), "unsupported"),
        (react(json!({"type":""})), "invalid_conversation"),
        (react(json!({"type":"person"})), "invalid_conversation"),
        (react(json!({"type":"source", "source":{"kind":7}})), "invalid_conversation"),
        (react(json!({"type":"source", "source":{"kind":"screen"}})), "invalid_conversation"),
    ] {
        future["command"] = command;
        let outbound = ConversationPacket::from_message(&future).unwrap();
        let delivered = relay(&mut network, reader, owner, &outbound);
        assert_eq!(serde_json::to_value(&delivered).unwrap(), serde_json::to_value(&outbound).unwrap());
        let error = network.conversation(&room, &delivered).replies().unwrap().remove(0);
        assert!(matches!(
            &error.body,
            piik_core::conversation::WriterBody::Record(ConversationRecord::Error { code }) if code == expected
        ), "{future}");
    }
    let reader_view: ConversationView = serde_json::from_value(serde_json::to_value(network.state(reader)).unwrap()).unwrap();
    future["command"] = json!({
        "type":"react", "nonce":1, "reaction":"heart", "futureCommand":true,
        "target":{"type":"person","userId":network.policy(&room).creator_id,"futureTarget":true}
    });
    let outbound = ConversationPacket::from_message(&future).unwrap();
    let delivered = relay(&mut network, reader, owner, &outbound);
    let replies = network.conversation(&room, &delivered).replies().unwrap();
    assert!(matches!(replies[0].content(), ConversationRecord::Reaction { event: Some(_), .. }));
    for field in ["record", "notice"] {
        let mut reply = serde_json::to_value(address.reply()).unwrap();
        reply[field] = serde_json::to_value(replies[0].content()).unwrap();
        reply[field]["futureRecord"] = json!(true);
        reply[field]["event"]["target"]["futureTarget"] = json!(true);
        let outbound = ConversationPacket::from_message(&reply).unwrap();
        let mut envelope = serde_json::to_value(&outbound).unwrap();
        envelope["futurePacket"] = json!(true);
        let packet = serde_json::from_value(envelope).unwrap();
        let delivered = relay(&mut network, owner, reader, &packet);
        assert_eq!(serde_json::to_value(&delivered).unwrap(), serde_json::to_value(&packet).unwrap());
        let result = serde_json::to_value(reader_view.verify(&delivered, reader_session).unwrap()).unwrap();
        assert_eq!(result["role"], field);
        assert_eq!(result[field]["event"]["reaction"], "heart");
        for (choice, future) in [("event", "future_target"), ("snapshot", "future_snapshot")] {
            let mut unknown = reply.clone();
            if choice == "event" {
                unknown[field]["event"]["target"]["type"] = json!(future);
            } else {
                unknown[field]["snapshot"] = json!({"type": future});
            }
            let packet = ConversationPacket::from_message(&unknown).unwrap();
            let result = serde_json::to_value(reader_view.verify(&packet, reader_session).unwrap()).unwrap();
            if field == "record" {
                assert_eq!(result["role"], "unknown_record");
                assert_eq!(result["requestId"], address.request_id);
            } else {
                assert_eq!(result, json!({"role":"ignored"}));
            }
        }
        for (choice, target_or_snapshot) in [
            ("event", json!({"type":"source", "source":{"kind":"future_source", "id":Uuid::new_v4()}})),
            ("snapshot", json!({"type":"source", "source":{"kind":"future_source", "id":Uuid::new_v4()}, "revision":1, "counts":{"heart":1}})),
        ] {
            let mut unknown = reply.clone();
            if choice == "event" {
                unknown[field]["event"]["target"] = target_or_snapshot;
            } else {
                unknown[field]["snapshot"] = target_or_snapshot;
            }
            let packet = ConversationPacket::from_message(&unknown).unwrap();
            let result = serde_json::to_value(reader_view.verify(&packet, reader_session).unwrap()).unwrap();
            if field == "record" {
                assert_eq!(result["role"], "unknown_record");
                assert_eq!(result["requestId"], address.request_id);
            } else {
                assert_eq!(result, json!({"role":"ignored"}));
            }
        }
        for (path, bad) in [
            ("event", json!({"type":"person"})),
            ("event", json!({"type":"source"})),
            ("event", json!({"type":"source", "source":{"kind":""}})),
            ("event", json!({"type":"source", "source":{"kind":7}})),
            ("event", json!({"type":"source", "source":{"kind":"screen"}})),
            ("snapshot", json!({"type":"source"})),
            ("snapshot", json!({"type":"source", "source":{"kind":""}, "revision":1, "counts":{}})),
            ("snapshot", json!({"type":"source", "source":{"kind":"screen"}, "revision":1, "counts":{}})),
        ] {
            let mut malformed = reply.clone();
            if path == "event" {
                malformed[field]["event"]["target"] = bad;
            } else {
                malformed[field]["snapshot"] = bad;
            }
            let malformed = ConversationPacket::from_message(&malformed).unwrap();
            assert!(matches!(reader_view.verify(&malformed, reader_session), Err("invalid_conversation")));
        }
    }
    {
        let screen_id = Uuid::new_v4();
        let watch_id = Uuid::new_v4();
        let mut ready = serde_json::to_value(address.reply()).unwrap();
        ready["record"] = json!({
            "type": "interaction_ready",
            "serverTime": 1000,
            "reactionIds": ["heart"],
            "sourceReactions": [
                {"source": {"kind": "screen", "id": screen_id}, "revision": 2, "counts": {"heart": 2}},
                {"source": {"kind": "future_source", "id": Uuid::new_v4()}, "revision": 1, "counts": {"heart": 1}},
                {"source": {"kind": "watch", "id": watch_id}, "revision": 3, "counts": {"fire": 1}}
            ]
        });
        let packet = ConversationPacket::from_message(&ready).unwrap();
        let verified = serde_json::to_value(reader_view.verify(&packet, reader_session).unwrap()).unwrap();
        assert_eq!(verified["role"], "record");
        assert_eq!(verified["record"]["sourceReactions"], json!([
            {"source": {"kind": "screen", "id": screen_id}, "revision": 2, "counts": {"heart": 2}},
            {"source": {"kind": "watch", "id": watch_id}, "revision": 3, "counts": {"fire": 1}}
        ]));
        for bad_entry in [
            json!({"source": {"kind": "screen"}, "revision": 1, "counts": {}}),
            json!({"source": {"kind": 7, "id": screen_id}, "revision": 1, "counts": {}}),
            json!({"source": {"id": screen_id}, "revision": 1, "counts": {}}),
            json!({"source": {"kind": "future_source", "id": screen_id}, "revision": "bad", "counts": {}}),
            json!({"source": {"kind": "screen", "id": screen_id}, "revision": 1}),
        ] {
            let mut malformed = ready.clone();
            malformed["record"]["sourceReactions"] = json!([bad_entry]);
            let packet = ConversationPacket::from_message(&malformed).unwrap();
            assert!(matches!(reader_view.verify(&packet, reader_session), Err("invalid_conversation")));
        }
    }
    for field in ["record", "notice"] {
        let mut reply = serde_json::to_value(address.reply()).unwrap();
        reply[field] = json!({"type":"future_result","detail":2});
        let outbound = ConversationPacket::from_message(&reply).unwrap();
        let delivered = relay(&mut network, owner, reader, &outbound);
        assert_eq!(serde_json::to_value(&delivered).unwrap(), serde_json::to_value(&outbound).unwrap());

        let result = serde_json::to_value(reader_view.verify(&delivered, reader_session).unwrap()).unwrap();
        if field == "record" {
            assert_eq!(result["role"], "unknown_record");
            assert_eq!(result["requestId"], address.request_id);
        } else {
            assert_eq!(result, json!({"role":"ignored"}));
        }
    }
    // Join before the commit so the join's Sync cannot publish the new history head.
    let leaver = Uuid::new_v4();
    join(&mut network, leaver);
    let mut confirmed = None;
    for retry in [false, true] {
        let forwarded = relay(&mut network, reader, owner, &packet);
        let mut described = serde_json::to_value(network.state(owner)).unwrap();
        described["watchActivities"] = json!([{"playback":{"timeline":"future-timeline"}}]);
        described["pairs"] = json!([{"futureTransport":true}]);
        let text_view: ConversationView = serde_json::from_value(described).unwrap();
        assert!(matches!(
            text_view.verify(&forwarded, owner_session).unwrap(),
            piik_core::conversation::ReceivedConversation::Command(received) if received == address
        ));
        let replies = network.conversation(&room, &forwarded).replies().unwrap();
        // Hold the covering HostInput after the writer commits. The person
        // leaving is neither the writer nor the still-connected chat sender.
        let covering = (!retry).then(|| {
            let leave = piik_core::wire::Request::parse(r#"{"type":"leave"}"#).unwrap();
            let effects = network.authority.handle(leaver, leave, 101);
            assert!(effects.events.iter().any(|(_, event)| matches!(event, Event::HostInput { .. })));
            effects
        });
        for reply in replies {
            let returned = ConversationPacket::from_message(&reply).unwrap();
            let delivered = network.command(owner, json!({"type":"conversation","packet":returned,"requestId":"chat"}));
            let mut events = delivered.events.into_iter();
            let Some((target, Event::Conversation { packet: returned })) = events.next() else {
                panic!("the confirmation must precede the state update")
            };
            assert_eq!(target, reader);
            let recipients = events.map(|(target, event)| {
                assert!(matches!(event, Event::State { .. }));
                target
            }).collect::<std::collections::BTreeSet<_>>();
            assert_eq!(recipients, if retry { Default::default() } else { [owner, reader].into() });
            serde_json::from_value::<ConversationView>(serde_json::to_value(network.state(reader)).unwrap()).unwrap().verify(&returned, reader_session).unwrap();
            let parsed: ConversationReply = serde_json::from_value(serde_json::to_value(&returned).unwrap()).unwrap();
            if let ConversationRecord::Confirmed { message, inserted } = parsed.content() {
                assert_eq!(*inserted, !retry);
                if retry {
                    assert_eq!(confirmed, Some(message.message.id));
                } else {
                    confirmed = Some(message.message.id);
                }
                assert_eq!(message.message.seq, 1);
            }
        }
        if let Some(covering) = covering {
            network.deliver(covering);
        }
    }
    assert!(confirmed.is_some());
    assert_eq!(
        network
            .state(owner)
            .channel
            .rooms
            .iter()
            .find(|value| value.id == room)
            .unwrap()
            .last_message_seq,
        1,
        "the authorized owner learns the head without browsing or media paths"
    );
    assert_eq!(
        network
            .state(outsider)
            .channel
            .rooms
            .iter()
            .find(|value| value.id == room)
            .unwrap()
            .last_message_seq,
        0,
        "a locked private-room directory does not reveal its message head"
    );
    let history = ConversationPacket::from_message(&ConversationRequest {
        address: address.clone(),
        command: ConversationCommand::History {
            before: None,
            parts: vec!["unknownPart".into(), "inlineImages".into(), "inlineImages".into()],
        },
    }).unwrap();
    let forwarded = relay(&mut network, reader, owner, &history);
    let replies = network.conversation(&room, &forwarded).replies().unwrap();
    assert_eq!(replies.len(), 1);
    assert!(matches!(replies[0].content(), ConversationRecord::HistoryPage { parts, messages, .. }
        if parts == &["inlineImages"] && messages.len() == 1 && messages[0].message.id == confirmed.unwrap()
            && messages[0].message.attachments[0].media_type == "image/x-piik-test"));
    rejected(
        &mut network,
        outsider,
        &packet,
        "invalid_conversation_sender",
    );
    let mut forged = packet.clone();
    forged.address.sender = Uuid::new_v4();
    rejected(
        &mut network,
        reader,
        &forged,
        "invalid_conversation_sender",
    );
    let mut peer_address = address.clone();
    peer_address.recipient = reader_session;
    let peer_packet = ConversationPacket::from_message(&ConversationRequest {
        address: peer_address,
        command: ConversationCommand::History { before: None, parts: vec!["inlineImages".into()] },
    }).unwrap();
    rejected(
        &mut network,
        reader,
        &peer_packet,
        "invalid_conversation_scope",
    );
    let reader_user = network
        .state(reader)
        .sessions
        .iter()
        .find(|session| session.id == reader_session)
        .unwrap()
        .user_id;
    let private_reply = ConversationPacket::from_message(&replies[0]).unwrap();
    // Resuming the same binding must verify its current read policy before
    // relaying private history from a preceding turn.
    let summary = piik_core::host::RoomSummary::from_policy(&network.policy(&room));
    let register = piik_core::wire::Request::parse(
        &json!({"type":"host_register","installation":network.installation(&room),"room":summary,"resumeBinding":address.binding_id}).to_string(),
    ).unwrap();
    let resume = network.authority.handle(owner, register, 108);
    refused(&mut network, owner, reader, &private_reply, "room_busy");
    network.deliver(resume);
    relay(&mut network, owner, reader, &private_reply);

    // A policy command that fails still produces a covering read projection.
    let owner_user = network.policy(&room).creator_id;
    let own_revoke = network.command(owner, json!({"type":"revoke_room_access","roomId":room,"userId":owner_user}));
    assert!(own_revoke.events.iter().any(|(_, event)| matches!(event,
        Event::Error { room_id: Some(_), code } if code == "forbidden")));
    relay(&mut network, owner, reader, &private_reply);
    let revoke = piik_core::wire::Request::parse(
        &json!({"type":"revoke_room_access","roomId":room,"userId":reader_user}).to_string(),
    ).unwrap();
    let revoke = network.authority.handle(owner, revoke, 110);
    let input = revoke.events.into_iter().find_map(|(_, event)| match event {
        Event::HostInput { input, .. } => Some(input),
        _ => None,
    }).unwrap();
    let revoked = network.host_turn(&room, input);
    assert!(!revoked.projection.views[&reader_session].reads());

    // An unrelated later input supersedes this projection while the durable
    // removal of the reader's grant already took effect at the room writer.
    let leave = piik_core::wire::Request::parse(r#"{"type":"leave"}"#).unwrap();
    let cover = network.authority.handle(outsider, leave, 111);
    let output = piik_core::wire::Request::parse(
        &json!({"type":"host_output","roomId":room,"output":revoked}).to_string(),
    ).unwrap();
    let stale = network.authority.handle(owner, output, 112);
    assert!(!stale.events.iter().any(|(_, event)| matches!(event, Event::Error { .. } | Event::Reply { result: ReplyResult::Error { .. }, .. })));
    refused(&mut network, owner, reader, &private_reply, "room_busy");
    network.deliver(cover);
    refused(&mut network, owner, reader, &private_reply, "room_access_required");
    rejected(&mut network, reader, &packet, "room_access_required");
    network.command(
        reader,
        json!({"type":"enter_room","roomId":room,"inviteKey":key}),
    );
    let policy = network.policy(&room);
    network.restore_room(owner, policy);
    rejected(&mut network, reader, &packet, "invalid_conversation_scope");
    assert!(serde_json::from_value::<ConversationView>(serde_json::to_value(network.state(owner)).unwrap()).unwrap().verify(&packet, owner_session).is_err());
    network.authority.disconnect(owner, 113);
    rejected(&mut network, reader, &packet, "room_host_offline");
}

#[test]
fn committed_chat_crossing_read_revalidation_reaches_its_online_requester() {
    let mut network = RoomNetwork::new();
    let owner = Uuid::new_v4();
    let reader = Uuid::new_v4();
    let observer = Uuid::new_v4();
    let observer_session = join(&mut network, observer);
    let owner_session = join(&mut network, owner);
    let reader_session = join(&mut network, reader);
    let room = network.create(owner, RoomAccess::Public, false);
    for connection in [owner, reader, observer] {
        network.command(connection, json!({"type":"browse","roomId":room,"active":true}));
    }
    let state = network.state(reader);
    let view = state.channel.rooms.iter().find(|value| value.id == room).unwrap();
    let pair = state.pairs.iter().find(|pair| pair.peer_id == owner_session).unwrap().id;
    let owner_user = state.sessions.iter().find(|s| s.id == owner_session).unwrap().user_id;

    let address = ConversationAddress {
        room_id: room.clone(),
        binding_id: view.delivery.as_ref().unwrap().binding_id,
        sender: reader_session,
        recipient: owner_session,
        request_id: "online-chat".into(),
    };
    let packet = ConversationPacket::from_message(&ConversationRequest {
        address: address.clone(),
        command: ConversationCommand::Chat {
            text: "committed before permission check".into(),
            nonce: "stable-nonce".into(),
            mentions: vec![], reply: None, inline_images: Default::default(), attachments: vec![],
        },
    }).unwrap();
    let forwarded = relay(&mut network, reader, owner, &packet);
    let replies = network.conversation(&room, &forwarded).replies().unwrap();
    assert!(matches!(replies[0].content(), ConversationRecord::Confirmed { message, inserted: true } if message.message.seq == 1));
    let confirmed = ConversationPacket::from_message(&replies[0]).unwrap();

    let live = ConversationReply {
        address: ConversationAddress { recipient: observer_session, ..replies[0].address.clone() },
        body: piik_core::conversation::WriterBody::Notice(replies[0].content().broadcast().unwrap()),
    };
    let live = ConversationPacket::from_message(&live).unwrap();

    // Confirming the transport changes the room's routes while its writer still holds this reply.
    let link = json!({"type":"link_state","pairId":pair,"state":"connected"});
    network.command(owner, link.clone());
    let route = network.authority.handle(reader, piik_core::wire::Request::parse(&link.to_string()).unwrap(), 101);
    assert!(route.events.iter().any(|(_, event)| matches!(event, Event::HostInput { .. })));
    relay(&mut network, owner, reader, &confirmed);
    network.deliver(route);

    // A retry of this committed write produces the same idempotent confirmation.
    let mut retry: ConversationRequest = serde_json::from_value(serde_json::to_value(&packet).unwrap()).unwrap();
    retry.address.request_id = "retry-chat".into();
    let packet = ConversationPacket::from_message(&retry).unwrap();
    let forwarded = relay(&mut network, reader, owner, &packet);
    let replies = network.conversation(&room, &forwarded).replies().unwrap();
    assert!(matches!(replies[0].content(), ConversationRecord::Confirmed { message, inserted: false } if message.message.seq == 1));
    let confirmed = ConversationPacket::from_message(&replies[0]).unwrap();
    // This real permission check will fail. Read remains available after the writer answers.
    let change = json!({"type":"revoke_room_access","roomId":room,"userId":owner_user});
    let covering = network.authority.handle(owner, piik_core::wire::Request::parse(&change.to_string()).unwrap(), 102);
    assert!(covering.events.iter().any(|(_, event)| matches!(event, Event::HostInput { .. })));
    let blocked = network.command(owner, json!({"type":"conversation","packet":confirmed,"requestId":"writer-send"}));
    assert!(!blocked.events.iter().any(|(_, event)| matches!(event, Event::Conversation { .. })));
    let mut forged = confirmed.clone();
    forged.address.sender = Uuid::new_v4();
    rejected(&mut network, owner, &forged, "invalid_conversation_sender");
    rejected(&mut network, observer, &confirmed, "invalid_conversation_sender");
    let mut stale = replies[0].clone();
    stale.address.binding_id = Uuid::new_v4();
    rejected(&mut network, owner, &ConversationPacket::from_message(&stale).unwrap(), "invalid_conversation_scope");
    let fanout = network.command(owner, json!({"type":"conversation","packet":live}));
    assert!(fanout.events.is_empty());
    let after = network.deliver(covering);
    assert!(after.events.iter().any(|(connection, event)| *connection == owner && matches!(event,
        Event::Error { room_id: Some(_), code } if code == "forbidden")));
    assert!(network.state(reader).channel.rooms.iter().any(|r| r.id == room && r.reads() && r.available));
    assert!(matches!(blocked.events.as_slice(),
        [(target, Event::Reply { room_id: Some(room_id), request_id: id, result: ReplyResult::Error { code } })]
            if *target == reader && room_id == &room && code == "room_busy" && id == &retry.address.request_id));
}

#[test]
fn reading_keeps_standby_idle_until_voice_delivery_begins() {
    let mut network = RoomNetwork::new();
    let owner = Uuid::new_v4();
    let reader = Uuid::new_v4();
    let owner_session = join(&mut network, owner);
    let reader_session = join(&mut network, reader);
    let room = network.create(owner, RoomAccess::Public, false);
    for connection in [owner, reader] {
        network.command(
            connection,
            json!({"type":"browse","roomId":room,"active":true}),
        );
        assert_no_payload_grants(&network, connection);
    }
    let standby = network
        .state(reader)
        .pairs
        .iter()
        .find(|pair| pair.peer_id == owner_session)
        .expect("room readers can establish a standby pair")
        .id;
    for connection in [owner, reader] {
        network.command(
            connection,
            json!({"type":"link_state","pairId":standby,"state":"connected"}),
        );
        network.command(
            connection,
            json!({"type":"voice","roomId":room,"joined":true,"muted":true,"deafened":false}),
        );
        assert_no_payload_grants(&network, connection);
    }
    assert_eq!(network.state(reader).voice.len(), 2);
    network.command(
        reader,
        json!({"type":"voice","roomId":room,"joined":true,"muted":false,"deafened":false}),
    );
    let publication = Uuid::new_v4();
    network.command(
        reader,
        json!({"type":"publish","publication":{"id":publication,"roomId":room,"kind":"voice","source":null,"videoSettings":null}}),
    );
    let incoming = network
        .state(owner)
        .pairs
        .iter()
        .find(|pair| pair.peer_id == reader_session)
        .unwrap();
    assert_eq!(incoming.id, standby);
    assert!(incoming
        .incoming
        .iter()
        .any(|flow| flow.publication_id == publication && flow.selected));
    network.command(
        reader,
        json!({"type":"voice","roomId":room,"joined":false,"muted":true,"deafened":false}),
    );
    for connection in [owner, reader] {
        assert_no_payload_grants(&network, connection);
    }
    assert!(network
        .state(owner)
        .voice
        .iter()
        .all(|voice| voice.session_id != reader_session));
    assert!(network
        .state(reader)
        .pairs
        .iter()
        .any(|pair| pair.id == standby));
}

fn assert_no_payload_grants(network: &RoomNetwork, connection: Uuid) {
    let state = network.state(connection);
    assert!(state.pairs.iter().all(|pair| {
        pair.rooms.is_empty() && pair.incoming.is_empty() && pair.outgoing.is_empty()
    }));
    assert!(state.files.is_empty() && state.watch_bytes.is_empty());
}

#[test]
fn unsupported_read_policy_recovers_through_one_writer_sync() {
    use piik_core::{host::{HostAction, HostInput}, wire::Request};

    let mut network = RoomNetwork::new();
    let owner = Uuid::new_v4();
    let reader = Uuid::new_v4();
    let writer_session = join(&mut network, owner);
    let reader_session = join(&mut network, reader);
    let room = network.create(owner, RoomAccess::Public, false);
    network.command(reader, json!({"type":"browse","roomId":room,"active":true}));
    // Keep a decoded screen flow active while the read policy is revalidated.
    let screen = Uuid::new_v4();
    network.command(owner, json!({"type":"publish","publication":{
        "id":screen,"roomId":room,"kind":"screen","source":{"kind":"screen","name":null},
        "videoSettings":{"ceiling":{"resolution":{"width":1280,"height":720},"maxFramerate":30,
            "maxBitrate":2500000},"degradationPreference":"balanced"}
    }}));
    network.command(reader, json!({"type":"subscribe","publicationId":screen,"enabled":true}));
    let edge = network.state(reader).pairs.iter().find(|p| p.peer_id == writer_session).unwrap().id;
    for connection in [reader, owner] {
        network.command(connection, json!({"type":"link_state","pairId":edge,"state":"connected"}));
    }
    let active_flow = |net: &RoomNetwork| net.state(reader).pairs.iter().find(|p| p.id == edge)
        .unwrap().incoming.iter().find(|f| f.publication_id == screen).unwrap().id;
    let flow = active_flow(&network);
    network.command(reader, json!({"type":"flow_state","pairId":edge,"flowId":flow,"state":"decoded"}));
    let audience = |net: &RoomNetwork| net.state(owner).publications.iter().find(|p| p.id == screen)
        .unwrap().audience.iter().find(|a| a.session_id == reader_session).unwrap().state.clone();
    assert_eq!(audience(&network), piik_core::wire::AudienceState::Active);
    let binding = network.state(reader).channel.rooms.iter().find(|r| r.id == room)
        .unwrap().delivery.as_ref().unwrap().binding_id;
    let history = ConversationPacket::from_message(&ConversationRequest {
        address: ConversationAddress {
            room_id: room.clone(), binding_id: binding, sender: reader_session,
            recipient: writer_session, request_id: "chat".into(),
        },
        command: ConversationCommand::History { before: None, parts: vec![] },
    }).unwrap();
    relay(&mut network, reader, owner, &history);

    let handle = |net: &mut RoomNetwork, request: serde_json::Value| {
        net.authority.handle(owner, Request::parse(&request.to_string()).unwrap(), 101)
    };
    let take_input = |net: &mut RoomNetwork, request| {
        handle(net, request).events.into_iter().find_map(|(_, event)| match event {
            Event::HostInput { input, .. } => Some(input),
            _ => None,
        }).unwrap()
    };
    // Hold a real, earlier writer output while the Domain issues the read barrier.
    let earlier = take_input(&mut network, json!({"type":"browse","roomId":room,"active":true,"requestId":"earlier"}));
    let earlier = network.host_turn(&room, earlier);
    let barrier = take_input(&mut network, json!({"type":"update_room","roomId":room,"access":"private","requestId":"policy"}));
    let revision = barrier.revision;
    // Simulate a new read-policy request as decoded by an older writer.
    let mut wire = serde_json::to_value(barrier).unwrap();
    wire["action"] = json!({"type":"future_read_policy"});
    let older: HostInput = serde_json::from_value(wire).unwrap();
    assert!(older.action.is_unsupported());
    let unsupported = json!({"type":"host_unsupported","roomId":room,"bindingId":binding,"revision":revision});
    let answer = handle(&mut network, unsupported.clone());
    assert!(answer.events.iter().any(|(_, e)| matches!(e, Event::Reply {
        request_id, result: ReplyResult::Error { code }, ..
    } if request_id == "policy" && code == "unsupported")));
    assert!(handle(&mut network, unsupported).events.is_empty());
    rejected(&mut network, reader, &history, "room_busy");
    let lower = handle(&mut network, json!({"type":"host_output","roomId":room,"output":earlier}));
    assert!(lower.events.iter().any(|(_, e)| matches!(e, Event::Reply {
        request_id, result: ReplyResult::Done, ..
    } if request_id == "earlier")));
    rejected(&mut network, reader, &history, "room_busy");

    assert_eq!(answer.events.iter().filter(|(_, e)| matches!(e, Event::HostInput { input, .. }
        if matches!(input.action, HostAction::Sync) && input.binding_id == binding && input.revision > revision)).count(), 1);
    network.deliver(answer);
    relay(&mut network, reader, owner, &history);
    assert_eq!(active_flow(&network), flow);
    assert_eq!(audience(&network), piik_core::wire::AudienceState::Active);
}
