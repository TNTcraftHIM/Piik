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
    let waiting = network.command(owner, json!({"type":"conversation","packet":private_reply}));
    assert!(waiting.events.is_empty());
    let resumed = network.deliver(resume);
    assert!(resumed.events.iter().any(|(target, event)| *target == reader && matches!(event,
        Event::Conversation { packet } if packet.address == private_reply.address)));

    // A policy command that fails still produces a covering read projection.
    let owner_user = network.policy(&room).creator_id;
    let own_revoke = network.command(owner, json!({"type":"revoke_room_access","roomId":room,"userId":owner_user}));
    assert!(own_revoke.events.iter().any(|(_, event)| matches!(event,
        Event::Error { room_id: Some(_), code } if code == "forbidden")));
    relay(&mut network, owner, reader, &private_reply);
    let link = network.state(reader).pairs.iter().find(|p| p.peer_id == owner_session).unwrap().id;
    for socket in [owner, reader] {
        network.command(socket, json!({"type":"link_state","pairId":link,"state":"connected"}));
    }
    let edge = (owner_session.min(reader_session), owner_session.max(reader_session));
    let revoke = piik_core::wire::Request::parse(
        &json!({"type":"revoke_room_access","roomId":room,"userId":reader_user}).to_string(),
    ).unwrap();
    let revoke = network.authority.handle(owner, revoke, 110);
    let input = revoke.events.into_iter().find_map(|(_, event)| match event {
        Event::HostInput { input, .. } => Some(input),
        _ => None,
    }).unwrap();
    assert!(input.confirmed_pairs.contains(&edge), "the pair was live before revocation");
    let revoked = network.host_turn(&room, input);
    assert!(!revoked.projection.views[&reader_session].reads());

    // An unrelated later input supersedes this projection while the durable
    // removal of the reader's grant already took effect at the room writer.
    let leave = piik_core::wire::Request::parse(r#"{"type":"leave"}"#).unwrap();
    let cover = network.authority.handle(outsider, leave, 111);
    let update = cover.events.iter().find_map(|(_, event)| match event {
        Event::HostInput { room_id, input } if room_id == &room => Some(input),
        _ => None,
    }).expect("departure must cover the old projection");
    assert!(!update.confirmed_pairs.contains(&edge), "pending read policy reused the revoked route");
    rejected(&mut network, reader, &packet, "room_busy");
    let output = piik_core::wire::Request::parse(
        &json!({"type":"host_output","roomId":room,"output":revoked}).to_string(),
    ).unwrap();
    let stale = network.authority.handle(owner, output, 112);
    assert!(!stale.events.iter().any(|(_, event)| matches!(event, Event::Error { .. } | Event::Reply { result: ReplyResult::Error { .. }, .. })));
    let waiting = network.command(owner, json!({"type":"conversation","packet":private_reply}));
    assert!(waiting.events.is_empty());
    let covered = network.deliver(cover);
    assert!(!covered.events.iter().any(|(target, event)| *target == reader && matches!(event, Event::Conversation { .. })));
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
fn fanout_keeps_the_writers_readers_but_rechecks_each_socket_after_revocation() {
    use piik_core::conversation::ReactionTarget;

    let mut net = RoomNetwork::new();
    let [host, author, reader, revoked, moving, leaving] = std::array::from_fn(|_| Uuid::new_v4());
    let [writer, requester, kept, lost, gone] = [host, author, reader, revoked, leaving].map(|socket| join(&mut net, socket));
    let (resumed, credential) = net.command(moving, json!({"type":"join","name":"Moving"}))
        .events.into_iter().find_map(|(_, event)| match event {
            Event::Welcome { session_id, credential, .. } => Some((session_id, credential)),
            _ => None,
        }).unwrap();
    let room = net.create(host, RoomAccess::Private, false);
    let key = net.command(host, json!({"type":"room_invite","roomId":room,"requestId":"invite"}))
        .events.into_iter().find_map(|(_, event)| match event {
            Event::Reply { result: ReplyResult::Invite { key }, .. } => Some(key),
            _ => None,
        }).unwrap();
    for socket in [host, author, reader, revoked, moving, leaving] {
        if socket != host {
            net.command(socket, json!({"type":"enter_room","roomId":room,"inviteKey":key}));
        }
        net.command(socket, json!({"type":"browse","roomId":room,"active":true}));
        assert!(net.state(socket).channel.rooms.iter().any(|r| r.id == room && r.reading));
    }
    let target = net.policy(&room).creator_id;
    let (records, reaction) = net.peer_request(author, &room, ConversationCommand::React {
        nonce: 1, target: ReactionTarget::Person { user_id: target }, reaction: "heart".into(),
    }).delivery().unwrap();
    let mut packet = json!(reaction.unwrap());
    packet["futurePacket"] = json!(true);
    packet["notice"]["event"]["futureField"] = json!(42);
    let batch = |packet: &serde_json::Value, recipients: &[Uuid]| {
        json!({"type":"conversation_fanout","packet":packet,"recipients":recipients})
    };
    let reject = |net: &mut RoomNetwork, socket, value: serde_json::Value| {
        let effects = net.command(socket, value);
        assert!(matches!(effects.events.as_slice(), [(to, Event::Error { .. })] if *to == socket));
    };
    let recipients = [writer, kept];
    for invalid in [vec![], vec![writer], vec![writer, kept, writer], vec![writer, kept, requester]] {
        reject(&mut net, host, batch(&packet, &invalid));
    }
    reject(&mut net, author, batch(&packet, &recipients));
    reject(&mut net, host, batch(&json!(records[0]), &recipients));
    let mut replay = packet.clone();
    replay["notice"]["event"] = json!(null);
    reject(&mut net, host, batch(&replay, &recipients));
    let mut unknown = packet.clone();
    unknown["notice"]["event"]["target"] = json!({"type":"future_target","payload":"kept"});
    let forwarded = net.command(host, batch(&unknown, &recipients));
    assert_eq!(forwarded.events.len(), 2);
    for (_, event) in forwarded.events {
        let Event::Conversation { packet } = event else { panic!("expected an individual notice") };
        assert_eq!(json!(packet)["notice"], unknown["notice"]);
    }
    for notice in [json!({"type":"live_message"}), json!({"type":"message_deleted", "messageSeq":1})] {
        let mut invalid = packet.clone();
        invalid["notice"] = notice;
        reject(&mut net, host, batch(&invalid, &recipients));
    }

    // A reading browser writer is a recipient too. Never expand the list to other readers.
    let left = net.authority.disconnect(leaving, 100);
    net.deliver(left);
    let delivered = net.command(host, batch(&packet, &[gone, writer, kept]));
    assert_eq!(delivered.events.len(), 2);
    for (socket, session) in [(host, writer), (reader, kept)] {
        let mut expected = packet.clone();
        expected["recipient"] = json!(session);
        assert!(delivered.events.iter().any(|(to, event)| *to == socket
            && matches!(event, Event::Conversation { packet } if json!(packet) == expected)));
    }

    let (records, live) = net.peer_request(author, &room, ConversationCommand::Chat {
        text: "before revoke".into(), nonce: "once".into(), mentions: vec![],
        reply: None, inline_images: Default::default(), attachments: vec![],
    }).delivery().unwrap();
    let confirmation = ConversationPacket::from_message(&records[0]).unwrap();
    relay(&mut net, host, author, &confirmation);
    let live = json!(live.unwrap());
    let user = net.state(host).sessions.iter().find(|s| s.id == lost).unwrap().user_id;
    let revoke = json!({"type":"revoke_room_access","roomId":room,"userId":user});
    let pending = net.authority.handle(host, Request::parse(&revoke.to_string()).unwrap(), 101);
    assert!(pending.events.iter().any(|(_, e)| matches!(e, Event::HostInput { .. })));
    let delivered = net.command(host, batch(&live, &[lost, resumed, kept, writer]));
    let mut expected = std::collections::BTreeMap::from([(host, writer), (reader, kept), (moving, resumed)]);
    for (to, event) in delivered.events {
        let Event::Conversation { packet } = event else { panic!("expected a live message") };
        let mut addressed = live.clone();
        addressed["recipient"] = json!(expected.remove(&to).expect("unexpected or duplicate notice"));
        assert_eq!(json!(packet), addressed);
    }
    assert!(expected.is_empty());

    let disconnect = net.authority.disconnect(moving, 102);
    let next = Uuid::new_v4();
    let resume = json!({"type":"join","name":"Moving","credential":credential,"sessionId":resumed,
        "major":piik_core::PRODUCT_VERSION.major,"minor":piik_core::PRODUCT_VERSION.minor,"canUsePeerTransport":true});
    let welcome = net.authority.handle(next, Request::parse(&resume.to_string()).unwrap(), 103);
    assert!(welcome.events.iter().any(|(to, e)| *to == next
        && matches!(e, Event::Welcome { session_id, .. } if *session_id == resumed)));
    for turn in [pending, disconnect, welcome] {
        assert!(!net.deliver(turn).events.iter().any(|(_, event)| matches!(event, Event::Conversation { .. })));
    }
    assert!(!net.state(revoked).channel.rooms.iter().any(|r| r.id == room && r.reads()));
    let policy = net.policy(&room);
    net.restore_room(host, policy);
    reject(&mut net, host, batch(&live, &recipients));
}

#[test]
fn conversation_goes_on_while_the_writer_has_not_answered_a_departure() {
    let mut network = RoomNetwork::new();
    let [owner, reader, observer, leaver, second] = std::array::from_fn(|_| Uuid::new_v4());
    let [owner_session, reader_session, observer_session] = [owner, reader, observer].map(|id| join(&mut network, id));
    let (leaver_session, credential) = network.command(leaver, json!({"type":"join","name":"Leaving"}))
        .events.into_iter().find_map(|(_, event)| match event {
            Event::Welcome { session_id, credential, .. } => Some((session_id, credential)),
            _ => None,
        }).unwrap();
    let sibling = network.command(second, json!({"type":"join","name":"Leaving","credential":credential}))
        .events.into_iter().find_map(|(_, event)| match event {
            Event::Welcome { session_id, .. } => Some(session_id),
            _ => None,
        }).unwrap();
    assert_ne!(leaver_session, sibling);
    let room = network.create(owner, RoomAccess::Private, false);
    let key = network.command(owner, json!({"type":"room_invite","roomId":room,"requestId":"invite"}))
        .events.into_iter().find_map(|(_, event)| match event {
            Event::Reply { result: ReplyResult::Invite { key }, .. } => Some(key),
            _ => None,
        }).unwrap();
    for connection in [owner, reader, observer, leaver, second] {
        if connection != owner && connection != second {
            network.command(connection, json!({"type":"enter_room","roomId":room,"inviteKey":key}));
        }
        network.command(connection, json!({"type":"browse","roomId":room,"active":true}));
        assert!(network.state(connection).channel.rooms.iter().any(|r| r.id == room && r.reading));
    }
    let state = network.state(reader);
    let binding_id = state.channel.rooms.iter().find(|r| r.id == room).unwrap().delivery.as_ref().unwrap().binding_id;
    let leaving_user = state.sessions.iter().find(|s| s.id == leaver_session).unwrap().user_id;
    let chat = |sender, nonce: &str| ConversationPacket::from_message(&ConversationRequest {
        address: ConversationAddress { room_id: room.clone(), binding_id, sender, recipient: owner_session, request_id: "chat".into() },
        command: ConversationCommand::Chat {
            text: "hello".into(), nonce: nonce.into(), mentions: vec![], reply: None,
            inline_images: Default::default(), attachments: vec![],
        },
    }).unwrap();

    // The leaver's own confirmation is on its way when the departure is asked for.
    let last = relay(&mut network, leaver, owner, &chat(leaver_session, "last"));
    let last = ConversationPacket::from_message(&network.conversation(&room, &last).replies().unwrap()[0]).unwrap();
    let leave = json!({"type":"revoke_room_access","roomId":room,"userId":leaving_user,"requestId":"leave"});
    let pending = network.authority.handle(leaver, Request::parse(&leave.to_string()).unwrap(), 100);
    let input = pending.events.into_iter().find_map(|(to, event)| match event {
        Event::HostInput { room_id, input } if to == owner && room_id == room => Some(input),
        _ => None,
    }).unwrap();
    // The person leaving and their other device are suspended together.
    for (socket, session) in [(leaver, leaver_session), (second, sibling)] {
        rejected(&mut network, socket, &chat(session, "pending"), "room_busy");
    }
    let held = network.command(owner, json!({"type":"conversation", "packet":last}));
    assert!(held.events.is_empty());

    // The writer handles the departure first. Only its output to the Domain is delayed.
    let output = network.host_turn(&room, input);
    assert!(!network.policy(&room).grants.contains(&leaving_user));
    let recipients: Vec<_> = output.projection.views.iter()
        .filter(|(_, view)| view.reading && view.reads())
        .map(|(&session, _)| session)
        .filter(|&session| session != owner_session && session != reader_session)
        .collect();
    assert_eq!(recipients, [observer_session]);
    let asked = relay(&mut network, reader, owner, &chat(reader_session, "meanwhile"));
    let (replies, notice) = network.conversation(&room, &asked).delivery().unwrap();
    assert!(matches!(replies[0].content(), ConversationRecord::Confirmed { inserted: true, .. }));

    // Deliver the control result before the later confirmation and live notice.
    let settled = network.command(owner, json!({"type":"host_output","roomId":room,"output":output}));
    assert!(settled.events.iter().any(|(to, event)| *to == leaver && matches!(event,
        Event::Reply { request_id, result: ReplyResult::Done, .. } if request_id == "leave")));
    relay(&mut network, owner, reader, &ConversationPacket::from_message(&replies[0]).unwrap());
    let commands = piik_core::conversation::notice_commands(&notice.unwrap(), recipients, true).unwrap();
    let [command] = commands.as_slice() else { panic!("one remaining observer") };
    let delivered = network.command(owner, json!(command));
    assert!(matches!(delivered.events.as_slice(), [(to, Event::Conversation { .. })] if *to == observer));
    for (socket, session) in [(leaver, leaver_session), (second, sibling)] {
        assert!(!network.state(socket).channel.rooms.iter().any(|r| r.id == room && r.reads()));
        rejected(&mut network, socket, &chat(session, "after"), "room_access_required");
    }
    refused(&mut network, owner, leaver, &last, "room_access_required");
}

#[test]
fn committed_chat_crossing_read_revalidation_reaches_its_online_requester() {
    check_chat_across_read_revalidation(false);
    check_chat_across_read_revalidation(true);
}

fn check_chat_across_read_revalidation(reconnect: bool) {
    let mut network = RoomNetwork::new();
    let owner = Uuid::new_v4();
    let reader = Uuid::new_v4();
    let observer = Uuid::new_v4();
    let (observer_session, credential) = network.command(observer, json!({"type":"join","name":"Reader"}))
        .events.into_iter().find_map(|(_, event)| match event {
            Event::Welcome { session_id, credential, .. } => Some((session_id, credential)),
            _ => None,
        }).unwrap();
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
    if reconnect {
        // The observer's queued notices must not consume the requester's last reply slot.
        for i in 1..255 {
            let mut notice = live.clone();
            notice.address.request_id = format!("notice-{i}");
            assert!(network.command(owner, json!({"type":"conversation","packet":notice})).events.is_empty());
        }
        // One notice slot remains. The first copy survives rejection of its sibling.
        let mut batch = live.clone();
        batch.address.recipient = reader_session;
        let partial = network.command(owner, json!({
            "type":"conversation_fanout","packet":batch,"recipients":[owner_session, observer_session]
        }));
        assert!(matches!(partial.events.as_slice(), [(to, Event::Error { code, .. })]
            if *to == owner && code == "room_busy"));
        rejected(&mut network, owner, &live, "room_busy");
    }
    let blocked = network.command(owner, json!({"type":"conversation","packet":confirmed,"requestId":"writer-send"}));
    assert!(!blocked.events.iter().any(|(_, event)| matches!(event, Event::Conversation { .. })));
    let mut forged = confirmed.clone();
    forged.address.sender = Uuid::new_v4();
    rejected(&mut network, owner, &forged, "invalid_conversation_sender");
    rejected(&mut network, observer, &confirmed, "invalid_conversation_sender");
    let mut stale = replies[0].clone();
    stale.address.binding_id = Uuid::new_v4();
    rejected(&mut network, owner, &ConversationPacket::from_message(&stale).unwrap(), "invalid_conversation_scope");
    if !reconnect {
        let fanout = network.command(owner, json!({"type":"conversation","packet":live}));
        assert!(fanout.events.is_empty());
    }
    let held_state = network.authority.export_state();
    let snapshot = serde_json::to_string(&held_state).unwrap();
    assert!(!snapshot.contains("committed before permission check"));
    assert!(!snapshot.contains(&observer_session.to_string()));
    if reconnect {
        let disconnect = network.authority.disconnect(observer, 103);
        let new_socket = Uuid::new_v4();
        let resume = network.authority.handle(new_socket, Request::parse(&json!({
            "type":"join","name":"Reader","credential":credential,"sessionId":observer_session,
            "major":piik_core::PRODUCT_VERSION.major,"minor":piik_core::PRODUCT_VERSION.minor,
            "canUsePeerTransport":true
        }).to_string()).unwrap(), 104);
        assert!(resume.events.iter().any(|(to,event)| *to == new_socket && matches!(event,
            Event::Welcome { session_id, .. } if *session_id == observer_session)));
        let mut delivered = Vec::new();
        for turn in [covering, disconnect, resume] {
            for (to,event) in network.deliver(turn).events {
                if let Event::Conversation { packet } = event {
                    delivered.push((to, packet.address));
                }
            }
        }
        let mut local = live.address;
        local.recipient = owner_session;
        assert_eq!(delivered, [(owner, local), (reader, confirmed.address)]);
        return;
    }
    let after = network.deliver(covering);
    assert!(after.events.iter().any(|(connection, event)| *connection == owner && matches!(event,
        Event::Error { room_id: Some(_), code } if code == "forbidden")));
    assert!(network.state(reader).channel.rooms.iter().any(|r| r.id == room && r.reads() && r.available));
    network.authority.disconnect(observer, 103);
    let gone = network.command(owner, json!({"type":"conversation","packet":live}));
    assert!(gone.events.is_empty());
    assert!(blocked.events.is_empty());
    let delivered: Vec<_> = after.events.iter().filter_map(|(target, event)| match event {
        Event::Conversation { packet } => Some((*target, packet.address.clone())),
        _ => None,
    }).collect();
    assert_eq!(delivered, [(reader, confirmed.address), (observer, live.address)]);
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
    let unsupported = json!(older.unsupported_rejection(&room).unwrap());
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
    let synced = network.deliver(answer);
    assert!(!synced.events.iter().any(|(_, e)| matches!(e, Event::Conversation { .. } | Event::Error { .. })));
    let request = relay(&mut network, reader, owner, &history);
    let rows = network.conversation(&room, &request).replies().unwrap();
    assert_eq!(rows.len(), 1);
    let delivered = relay(&mut network, owner, reader, &ConversationPacket::from_message(&rows[0]).unwrap());
    assert_eq!(delivered.address.request_id, history.address.request_id);
    assert!(matches!(rows[0].content(), ConversationRecord::HistoryPage { .. }));
    assert_eq!(active_flow(&network), flow);
    assert_eq!(audience(&network), piik_core::wire::AudienceState::Active);
}
