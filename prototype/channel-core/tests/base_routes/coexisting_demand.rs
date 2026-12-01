use super::*;

#[test]
fn future_screen_origin_stays_with_the_publication_and_its_selected_route() {
    use piik_channel_core::wire::Request;
    use piik_channel_core::wire_images::{StateImageDecoder, StateImageEncoder};

    let mut net = RoomNetwork::new();
    let [host, viewer, outsider] = [(); 3].map(|_| Uuid::new_v4());
    let host_session = join(&mut net, host, None).0;
    let viewer_session = join(&mut net, viewer, None).0;
    join(&mut net, outsider, None);
    let room = net.create(host, RoomAccess::Private, false);
    let invite = net
        .command(host, json!({"type":"room_invite","roomId":room,"requestId":"invite"}))
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::Reply { result: ReplyResult::Invite { key }, .. } => Some(key),
            _ => None,
        })
        .unwrap();
    command(&mut net, viewer, json!({"type":"enter_room","roomId":room,"inviteKey":invite}));
    voice(&mut net, host, &room, true);
    voice(&mut net, viewer, &room, true);
    let microphone = publish(&mut net, host, &room, "voice");
    let picture = Uuid::new_v4();
    let future = "future-Capture_42";
    let request = |kind, source| json!({
        "type": "publish", "requestId":"share",
        "publication": {"id":picture,"roomId":room,"kind":kind,"source":source}
    });

    for malformed in [
        request("screen", json!({"kind":"","name":null})),
        request("screen", json!({"kind":"x".repeat(piik_channel_core::wire::SHORT_KEY_BYTES + 1),"name":null})),
        request("screen", json!({"kind":"two words","name":null})),
        request("screen", json!({"kind":"screen","name":42})),
        request("future_rtp", json!({"kind":future,"name":null})),
    ] {
        assert!(matches!(
            Request::parse(&malformed.to_string()),
            Err((Some(id), "invalid_request")) if id == "share"
        ));
    }
    let sharing = request("screen", json!({"kind":future,"name":"Studio feed"}));
    let denied = net.command(outsider, sharing.clone());
    assert!(denied.events.iter().any(|(_, event)| matches!(
        event,
        Event::Reply { result: ReplyResult::Error { code }, .. } if code == "room_access_required"
    )));
    assert!(net.state(viewer).publications.iter().all(|source| source.id != picture));
    command(&mut net, host, sharing);
    subscribe_screen(&mut net, viewer, picture);
    let edge = pair(&net, viewer, host_session).id;
    connect(&mut net, [host, viewer], edge);
    let (pair_id, selected) = screen_input(&net, viewer, host_session, picture).unwrap();
    assert!(selected.selected);
    command(&mut net, viewer, json!({
        "type":"flow_state","pairId":pair_id,"flowId":selected.id,"state":"decoded"
    }));
    let voice_route = screen_input(&net, viewer, host_session, microphone).unwrap();
    assert!(voice_route.1.selected);

    let mut encoder = StateImageEncoder::default();
    let mut decoder = StateImageDecoder::default();
    for name in [Some("Studio feed"), None] {
        if name.is_none() {
            command(&mut net, host, request("screen", json!({"kind":future,"name":null})));
        }
        let encoded = encoder.encode(&Event::State { state: net.state(viewer).clone() }).unwrap();
        let Event::State { state } = decoder.decode(&encoded).unwrap() else {
            panic!("expected a Domain state event");
        };
        let publication = state.publications.iter().find(|p| p.id == picture).unwrap();
        let origin = &publication.screen.as_ref().unwrap().source;
        assert_eq!(serde_json::to_value(&origin.kind).unwrap(), future);
        assert_eq!(origin.name.as_deref(), name);
        assert_eq!(publication.audience.iter().find(|entry| entry.session_id == viewer_session).unwrap().state, AudienceState::Active);
        assert!(state.subscriptions.contains(&picture));
        assert_eq!(screen_input(&net, viewer, host_session, picture), Some((pair_id, selected)));
    }

    command(&mut net, host, json!({"type":"unpublish","publicationId":picture}));
    let retired = net.state(viewer);
    assert!(retired.publications.iter().all(|p| p.id != picture));
    assert!(!retired.subscriptions.contains(&picture));
    assert!(screen_input(&net, viewer, host_session, picture).is_none());
    assert!(retired.subscriptions.contains(&microphone));
    assert_eq!(screen_input(&net, viewer, host_session, microphone), Some(voice_route));
}

#[test]
fn peer_watch_establishes_the_grant_after_both_provider_pair_reports() {
    let mut net = RoomNetwork::new();
    let [page, provider, viewer] = [(); 3].map(|_| Uuid::new_v4());
    let (page_session, credential) = join(&mut net, page, None);
    let (provider_session, _) = join(&mut net, provider, Some(&credential));
    join(&mut net, viewer, None);
    let room = net.create(page, RoomAccess::Public, false);
    join_room_interests(&mut net, provider, &room);
    let existing = warm_pair(&mut net, page, provider, page_session);
    let activity = Uuid::new_v4();
    command(
        &mut net,
        page,
        json!({
            "type":"start_watch","roomId":room,"id":activity,
            "source":{"kind":"media","url":"https://example.com/movie.mp4"},
            "playback":{"timeline":"media","position":0,"paused":false,"rate":1,"anchorTime":0},
            "byteSource":{"sessionId":provider_session,"resourceId":Uuid::new_v4(),"format":"file"}
        }),
    );
    let watch = |net: &mut RoomNetwork, mode| {
        command(
            net,
            viewer,
            json!({"type":"join_watch","roomId":room,"id":activity,"mode":mode}),
        )
    };
    watch(&mut net, "direct");
    assert!(net.state(viewer).watch_bytes.is_empty());
    assert!(net
        .state(viewer)
        .pairs
        .iter()
        .all(|pair| !pair.rooms.contains(&room)));
    watch(&mut net, "peer");
    let provider_pair = net
        .state(viewer)
        .pairs
        .iter()
        .find(|p| p.peer_id == provider_session)
        .expect("peer-mode demand should request the provider itself")
        .id;
    assert_eq!(net.state(viewer).watch_bytes[0].upstream, None);
    command(
        &mut net,
        provider,
        json!({"type":"link_state","pairId":provider_pair,"state":"connected"}),
    );
    assert_eq!(net.state(viewer).watch_bytes[0].upstream, None);
    command(
        &mut net,
        viewer,
        json!({"type":"link_state","pairId":provider_pair,"state":"connected"}),
    );
    assert_eq!(pair(&net, viewer, provider_session).id, provider_pair);
    assert_eq!(
        net.state(viewer).watch_bytes[0].upstream,
        Some(provider_session)
    );
    watch(&mut net, "direct");
    assert!(net.state(viewer).watch_bytes.is_empty());
    assert_eq!(pair(&net, provider, page_session).id, existing);
}

#[test]
fn one_screen_reduces_two_decoded_outputs_while_another_stays_selected() {
    let mut net = RoomNetwork::new();
    let [a, b, c, x, y] = [(); 5].map(|_| Uuid::new_v4());
    let [as_, bs, cs, xs, _] = [a, b, c, x, y].map(|peer| join(&mut net, peer, None).0);
    let room = net.create(a, RoomAccess::Public, false);
    for peer in [b, c] {
        join_room_interests(&mut net, peer, &room);
        command(
            &mut net,
            peer,
            json!({"type":"relay_capacity","roomId":room,"capacity":1}),
        );
    }
    let sibling = publish(&mut net, x, &room, "screen");
    subscribe_screen(&mut net, y, sibling);
    let edge = physical_pair(&net, y, xs).unwrap();
    connect(&mut net, [x, y], edge);
    let stable = screen_input(&net, y, xs, sibling).unwrap();
    command(
        &mut net,
        y,
        json!({"type":"flow_state","pairId":stable.0,"flowId":stable.1.id,"state":"decoded"}),
    );
    let picture = publish(&mut net, a, &room, "screen");
    let limit = |net: &mut RoomNetwork, limit| {
        command(
            net,
            a,
            json!({"type":"set_screen_direct_limit","publicationId":picture,"limit":limit}),
        )
    };
    limit(&mut net, 2);
    for peer in [b, c] {
        subscribe_screen(&mut net, peer, picture);
        let edge = physical_pair(&net, peer, as_).unwrap();
        connect(&mut net, [a, peer], edge);
        let (pair, flow) = screen_input(&net, peer, as_, picture).unwrap();
        command(
            &mut net,
            peer,
            json!({"type":"flow_state","pairId":pair,"flowId":flow.id,"state":"decoded"}),
        );
    }
    let count = |net: &RoomNetwork| {
        [b, c]
            .into_iter()
            .filter(|peer| screen_input(net, *peer, as_, picture).is_some_and(|(_, f)| f.selected))
            .count()
    };
    assert_eq!(count(&net), 2);
    limit(&mut net, 1);
    assert_eq!(count(&net), 2);
    assert_eq!(screen_input(&net, y, xs, sibling), Some(stable));
    let warm = publish(&mut net, b, &room, "screen");
    subscribe_screen(&mut net, c, warm);
    let alternate = physical_pair(&net, b, cs).expect("physical pair for the sibling subscription");
    connect(&mut net, [b, c], alternate);
    let (peer, (pair, flow)) = [(b, cs), (c, bs)]
        .into_iter()
        .find_map(|(peer, sender)| {
            screen_input(&net, peer, sender, picture).map(|binding| (peer, binding))
        })
        .expect("alternate flow");
    assert!(!flow.selected);
    command(
        &mut net,
        peer,
        json!({"type":"flow_state","pairId":pair,"flowId":flow.id,"state":"switch_ready"}),
    );
    let sender = if peer == b { cs } else { bs };
    assert!(screen_input(&net, peer, sender, picture)
        .is_some_and(|(id, selected)| id == pair && selected.id == flow.id && selected.selected));
    assert_eq!(count(&net), 1);
    assert_eq!(screen_input(&net, y, xs, sibling), Some(stable));
}

#[test]
fn file_receivers_in_one_or_two_rooms_keep_delivery_during_parallel_shortcuts() {
    for separate_rooms in [false, true] {
        let mut network = RoomNetwork::new();
        let sockets = [(); 5].map(|_| Uuid::new_v4());
        let ids = sockets.map(|c| join(&mut network, c, None).0);
        let mut make_chain = |members: &[usize]| {
            let host = sockets[members[0]];
            let room = network.create(host, RoomAccess::Public, false);
            command(
                &mut network,
                host,
                json!({"type":"update_room","roomId":room,"name":"Files","icon":"couch","access":"public","hidden":false,"relayCapacity":1}),
            );
            for peers in members.windows(2) {
                let parent = peers[0];
                let child = peers[1];
                join_room_interests(&mut network, sockets[child], &room);
                warm_pair(&mut network, sockets[parent], sockets[child], ids[parent]);
            }
            room
        };
        let first_room = make_chain(if separate_rooms {
            &[0, 1, 2]
        } else {
            &[0, 1, 2, 3]
        });
        let (second_room, sender, receiver) = if separate_rooms {
            (make_chain(&[3, 1, 4]), 3, 4)
        } else {
            (first_room.clone(), 1, 3)
        };
        let mut receive = |room: &str, source: usize, viewer: usize| {
            let (seq, attachment) = offer_file(&mut network, sockets[source], room, "test.bin");
            command(
                &mut network,
                sockets[viewer],
                json!({"type":"file_receive","roomId":room,"messageSeq":seq,"attachmentId":attachment.id,"enabled":true}),
            );
        };
        receive(&first_room, 0, 2);
        receive(&second_room, sender, receiver);
        let upstream = |n: &RoomNetwork, viewer: usize| {
            n.state(sockets[viewer])
                .files
                .iter()
                .find(|file| file.receiving)
                .unwrap()
                .upstream
        };
        let first = pair(&network, sockets[2], ids[0]).id;
        let second = pair(&network, sockets[receiver], ids[sender]).id;
        assert_ne!(first, second);
        let second_relay = if separate_rooms { 1 } else { 2 };
        assert_eq!(upstream(&network, 2), Some(ids[1]));
        assert_eq!(upstream(&network, receiver), Some(ids[second_relay]));

        connect(&mut network, [sockets[0], sockets[2]], first);
        assert_eq!(upstream(&network, 2), Some(ids[1]));
        assert_eq!(upstream(&network, receiver), Some(ids[second_relay]));
        assert_eq!(pair(&network, sockets[receiver], ids[sender]).id, second);
        connect(&mut network, [sockets[sender], sockets[receiver]], second);
        assert_eq!(upstream(&network, receiver), Some(ids[second_relay]));
        assert_eq!(pair(&network, sockets[2], ids[0]).id, first);
        command(&mut network, sockets[2], json!({"type":"leave"}));
        command(&mut network, sockets[receiver], json!({"type":"leave"}));
        for (source, viewer) in [(0, 2), (sender, receiver)] {
            assert!(network
                .state(sockets[source])
                .pairs
                .iter()
                .all(|p| p.peer_id != ids[viewer]));
        }
    }
}

#[test]
fn cancelling_file_or_screen_preserves_the_other_on_the_same_pair() {
    for cancel_file in [false, true] {
        let mut network = RoomNetwork::new();
        let [source, viewer] = [1, 2].map(Uuid::from_u128);
        let (upstream, _) = join(&mut network, source, None);
        join(&mut network, viewer, None);
        let room = network.create(source, RoomAccess::Public, false);
        let screen = publish(&mut network, source, &room, "screen");
        subscribe_screen(&mut network, viewer, screen);
        let shared = physical_pair(&network, viewer, upstream).unwrap();
        assert!(screen_input(&network, viewer, upstream, screen).is_none());
        let (seq, attachment) = offer_file(&mut network, source, &room, "shared.bin");
        let receive = |n: &mut RoomNetwork, enabled| {
            command(
                n,
                viewer,
                json!({"type":"file_receive","roomId":room,"messageSeq":seq,"attachmentId":attachment.id,"enabled":enabled}),
            )
        };
        receive(&mut network, true);
        for socket in [source, viewer] {
            command(
                &mut network,
                socket,
                json!({"type":"link_state","pairId":shared,"state":"connected"}),
            );
        }
        for socket in [source, viewer] {
            command(
                &mut network,
                socket,
                json!({"type":"room_data_state","roomId":room,"pairId":shared,"ready":true}),
            );
        }
        let (edge, flow) = screen_input(&network, viewer, upstream, screen).unwrap();
        assert_eq!(edge, shared);
        command(
            &mut network,
            viewer,
            json!({"type":"flow_state","pairId":shared,"flowId":flow.id,"state":"decoded"}),
        );
        assert_eq!(network.state(viewer).files[0].upstream, Some(upstream));
        if cancel_file {
            receive(&mut network, false);
            assert!(network.state(viewer).files.iter().all(|f| !f.receiving));
            assert_eq!(
                screen_input(&network, viewer, upstream, screen),
                Some((shared, flow))
            );
        } else {
            command(
                &mut network,
                viewer,
                json!({"type":"subscribe","publicationId":screen,"enabled":false}),
            );
            assert!(screen_input(&network, viewer, upstream, screen).is_none());
            assert_eq!(pair(&network, viewer, upstream).id, shared);
            assert_eq!(network.state(viewer).files[0].upstream, Some(upstream));
        }
    }
}

#[test]
fn room_capacity_changes_apply_to_an_active_screen() {
    let mut network = RoomNetwork::new();
    let host = Uuid::from_u128(1);
    let (source, _) = join(&mut network, host, None);
    let viewers = [2, 3, 4].map(Uuid::from_u128);
    let room = network.create(host, RoomAccess::Public, false);
    let update = |network: &mut RoomNetwork, capacity| {
        command(
            network,
            host,
            json!({
                "type":"update_room","roomId":room,"name":"Capacity","icon":"couch",
                "access":"public","hidden":false,"relayCapacity":capacity
            }),
        )
    };
    update(&mut network, 1);
    let screen = publish(&mut network, host, &room, "screen");
    let inputs =
        |network: &RoomNetwork| viewers.map(|viewer| screen_input(network, viewer, source, screen));
    let decode = |network: &mut RoomNetwork, viewer| {
        let edge = physical_pair(network, viewer, source).unwrap();
        connect(network, [host, viewer], edge);
        let (pair, flow) = screen_input(network, viewer, source, screen).unwrap();
        command(
            network,
            viewer,
            json!({"type":"flow_state","pairId":pair,"flowId":flow.id,"state":"decoded"}),
        );
    };
    for viewer in viewers {
        join(&mut network, viewer, None);
        // A receiver cannot absorb another viewer when the source limit drops.
        command(
            &mut network,
            viewer,
            json!({"type":"relay_capacity","roomId":room,"capacity":0}),
        );
        subscribe_screen(&mut network, viewer, screen);
        if viewer == viewers[0] {
            decode(&mut network, viewer);
        }
    }
    let [Some(first), None, None] = inputs(&network) else {
        panic!("only the first subscriber should have an input");
    };
    update(&mut network, 3);
    assert_eq!(inputs(&network)[0], Some(first));
    for viewer in &viewers[1..] {
        decode(&mut network, *viewer);
    }
    let admitted = inputs(&network);
    update(&mut network, 1);
    assert_eq!(inputs(&network), admitted);
    for (now, remaining) in [(20_100, 2), (40_100, 1)] {
        let effects = network.authority.expire(now);
        network.deliver(effects);
        let current = inputs(&network);
        assert_eq!(current.iter().flatten().count(), remaining);
        assert!(current
            .iter()
            .zip(admitted)
            .all(|(input, old)| input.is_none() || *input == old));
    }
}

#[test]
fn cold_voice_file_and_watch_byte_repair_use_the_only_room_reader() {
    use std::collections::BTreeSet;

    for kind in ["voice", "file", "watch"] {
        let mut network = RoomNetwork::new();
        let [source, helper, receiver, lobby] = [(); 4].map(|_| Uuid::new_v4());
        let (source_id, _) = join(&mut network, source, None);
        let (helper_id, _) = join(&mut network, helper, None);
        let (receiver_id, _) = join(&mut network, receiver, None);
        join(&mut network, lobby, None);
        let room = network.create(source, RoomAccess::Public, false);
        for peer in [source, helper, receiver] {
            browse(&mut network, peer, &room, true);
        }
        let publication = if kind == "voice" {
            voice(&mut network, source, &room, true);
            voice(&mut network, receiver, &room, true);
            Some(publish(&mut network, source, &room, "voice"))
        } else if kind == "watch" {
            let activity = Uuid::new_v4();
            command(
                &mut network,
                source,
                json!({"type":"start_watch","roomId":room,"id":activity,
                "source":{"kind":"media","url":"https://example.com/movie.mp4"},
                "playback":{"timeline":"media","position":0,"paused":false,"rate":1,"anchorTime":0},
                "byteSource":{"sessionId":source_id,"resourceId":Uuid::new_v4(),"format":"file"}}),
            );
            command(
                &mut network,
                receiver,
                json!({"type":"join_watch","roomId":room,"id":activity,"mode":"peer"}),
            );
            None
        } else {
            let (seq, attachment) = offer_file(&mut network, source, &room, "held.bin");
            command(
                &mut network,
                receiver,
                json!({"type":"file_receive","roomId":room,
                "messageSeq":seq,"attachmentId":attachment.id,"enabled":true}),
            );
            None
        };
        let direct = pair(&network, source, receiver_id);
        assert!(network
            .state(helper)
            .pairs
            .iter()
            .all(|p| p.rooms.is_empty() && p.incoming.is_empty() && p.outgoing.is_empty()));
        command(
            &mut network,
            source,
            json!({"type":"link_state","pairId":direct.id,"state":"failed"}),
        );

        let mut confirmed = BTreeSet::new();
        for _ in 0..2 {
            let edge = network
                .state(helper)
                .pairs
                .iter()
                .find(|p| {
                    [source_id, receiver_id].contains(&p.peer_id) && !confirmed.contains(&p.id)
                })
                .expect("failed direct demand should discover the reader")
                .clone();
            confirmed.insert(edge.id);
            let peer = if edge.peer_id == source_id {
                source
            } else {
                receiver
            };

            for socket in [helper, peer] {
                if let Some(publication) = publication {
                    assert!(screen_input(&network, receiver, helper_id, publication).is_none());
                } else if kind == "watch" {
                    assert!(network.state(receiver).watch_bytes[0].upstream.is_none());
                } else {
                    assert!(network.state(receiver).files[0].upstream.is_none());
                }
                command(
                    &mut network,
                    socket,
                    json!({"type":"link_state","pairId":edge.id,"state":"connected"}),
                );
            }
        }
        if let Some(publication) = publication {
            let (first, transit) = screen_input(&network, helper, source_id, publication).unwrap();
            let (last, delivery) =
                screen_input(&network, receiver, helper_id, publication).unwrap();
            assert_eq!(delivery.input_flow_id, Some(transit.id));
            for (socket, pair, flow, state) in [
                (helper, first, transit.id, "forwardable"),
                (receiver, last, delivery.id, "decoded"),
            ] {
                command(
                    &mut network,
                    socket,
                    json!({"type":"flow_state","pairId":pair,"flowId":flow,"state":state}),
                );
            }
        } else if kind == "watch" {
            let hop = &network.state(helper).watch_bytes[0];
            assert_eq!(hop.upstream, Some(source_id));
            assert_eq!(hop.downstream, [receiver_id]);
            assert_eq!(
                network.state(receiver).watch_bytes[0].upstream,
                Some(helper_id)
            );
        } else {
            let hop = &network.state(helper).files[0];
            assert_eq!(hop.upstream, Some(source_id));
            assert_eq!(hop.downstream, [receiver_id]);
            assert_eq!(network.state(receiver).files[0].upstream, Some(helper_id));
            deliver_repaired_file(
                &network,
                [
                    (source, source_id),
                    (helper, helper_id),
                    (receiver, receiver_id),
                ],
            );
        }
        let outside = network.state(lobby);
        assert!(outside.files.is_empty() && outside.watch_bytes.is_empty());
        assert!(outside
            .pairs
            .iter()
            .all(|p| p.incoming.is_empty() && p.outgoing.is_empty() && !p.rooms.contains(&room)));
        browse(&mut network, helper, &room, false);
        assert!(
            network.state(helper).files.is_empty() && network.state(helper).watch_bytes.is_empty()
        );
        assert!(network
            .state(helper)
            .pairs
            .iter()
            .all(|p| p.incoming.is_empty() && p.outgoing.is_empty() && !p.rooms.contains(&room)));
    }
}

fn deliver_repaired_file(network: &RoomNetwork, peers: [(Uuid, Uuid); 3]) {
    use piik_channel_core::{
        byte_delivery::{ByteDelivery, ByteEffect, BytePlan, ByteReply},
        file_room::FileKey,
    };
    use std::collections::{BTreeMap, VecDeque};

    let [(source, source_id), _, (receiver, receiver_id)] = peers;
    let plans = &network.state(receiver).files;
    let plan = &plans[0];
    let key = FileKey {
        room_id: plan.room_id.clone(),
        message_seq: plan.message_seq,
        attachment_id: plan.attachment.id,
    };
    let bytes = network.state(source).files[0].attachment.name.as_bytes();
    let mut nodes = BTreeMap::new();
    for (socket, session) in peers {
        let state = network.state(socket);
        let mut node = ByteDelivery::new();
        let neighbors = state
            .pairs
            .iter()
            .map(|p| (p.peer_id, p.rooms.clone()))
            .collect();
        let plans = state
            .files
            .iter()
            .map(|plan| BytePlan::file(plan, session))
            .collect();
        assert!(node.update(plans, neighbors).is_empty());
        nodes.insert(session, node);
    }
    let mut queue = VecDeque::new();
    for effect in nodes.get_mut(&receiver_id).unwrap().start_download(key) {
        queue.push_back((receiver_id, effect));
    }
    let mut received = Vec::new();
    let mut completed = false;
    while let Some((from, effect)) = queue.pop_front() {
        let (owner, next) = match effect {
            ByteEffect::SendControl { peer, control } => {
                (peer, nodes.get_mut(&peer).unwrap().control(from, control))
            }
            ByteEffect::SendReply { peer, frames, .. } => (
                peer,
                frames.flat_map(|frame| nodes.get_mut(&peer).unwrap().chunk(from, &frame).unwrap()).collect(),
            ),
            ByteEffect::Read {
                offset,
                length,
                request_id,
                ..
            } => {
                assert_eq!(from, source_id);
                let reply = ByteReply {
                    bytes: bytes[offset as usize..offset as usize + length.unwrap()].to_vec(),
                    ..ByteReply::default()
                };
                (
                    from,
                    nodes.get_mut(&from).unwrap().read_result(request_id, reply),
                )
            }
            ByteEffect::Write { key, offset, bytes } => {
                assert_eq!(from, receiver_id);
                assert_eq!(offset as usize, received.len());
                received.extend_from_slice(&bytes);
                (
                    from,
                    nodes
                        .get_mut(&from)
                        .unwrap()
                        .written(&key, offset, bytes.len()),
                )
            }
            ByteEffect::Complete { .. } => {
                assert_eq!(from, receiver_id);
                completed = true;
                continue;
            }
            ByteEffect::DropScope { .. }
            | ByteEffect::DropRequest { .. }
            | ByteEffect::CancelRead { .. } => continue,
            ByteEffect::DownloadFailed { code, .. } => panic!("file transfer failed: {code}"),
            effect @ (ByteEffect::Received { .. } | ByteEffect::Failed { .. }) => {
                panic!("only the file reader asks here: {effect:?}")
            }
        };
        queue.extend(next.into_iter().map(|effect| (owner, effect)));
    }
    assert!(completed);
    assert_eq!(received, bytes);
}

#[test]
fn background_file_trial_survives_another_room_link_failure_until_host_ack() {
    let mut net = RoomNetwork::new();
    let [source, helper, receiver, other] = [(); 4].map(|_| Uuid::new_v4());
    let [src, _, rx, _] = [source, helper, receiver, other].map(|p| join(&mut net, p, None).0);
    let room = net.create(source, RoomAccess::Public, false);
    browse(&mut net, helper, &room, true);
    join_room_interests(&mut net, other, &room);
    command(
        &mut net,
        other,
        json!({"type":"relay_capacity","roomId":room,"capacity":0}),
    );
    let sibling = publish(&mut net, source, &room, "screen");
    subscribe_screen(&mut net, other, sibling);
    let link = pair(&net, other, src).id;
    connect(&mut net, [source, other], link);
    let (seq, file) = offer_file(&mut net, source, &room, "background.bin");
    command(
        &mut net,
        receiver,
        json!({"type":"file_receive","roomId":room,"messageSeq":seq,
        "attachmentId":file.id,"enabled":true}),
    );
    let direct = pair(&net, source, rx);
    command(
        &mut net,
        source,
        json!({"type":"link_state","pairId":direct.id,"state":"failed"}),
    );
    let trial = net.state(helper).pairs[0].id;
    let unrelated = pair(&net, other, src).id;
    let failure = json!({"type":"link_state","pairId":unrelated,"state":"failed"});
    let effects = net.authority.handle(
        other,
        piik_channel_core::wire::Request::parse(&failure.to_string()).unwrap(),
        100,
    );
    assert!(effects
        .events
        .iter()
        .any(|(_, e)| matches!(e, Event::HostInput{input,..} if !input.failed_pairs.is_empty())));
    for (_, e) in effects
        .events
        .iter()
        .filter(|(socket, _)| *socket == helper)
    {
        if let Event::State { state } = e {
            assert!(
                state.pairs.iter().any(|pair| pair.id == trial),
                "lost pending background file trial before room ACK"
            );
        }
    }
    net.deliver(effects);
    assert!(net.state(helper).pairs.iter().any(|pair| pair.id == trial));
}

#[test]
fn new_room_flow_consumes_an_existing_physical_failure() {
    let mut net = RoomNetwork::new();
    let [source, receiver] = [(); 2].map(|_| Uuid::new_v4());
    let (source_id, _) = join(&mut net, source, None);
    let (receiver_id, credential) = join(&mut net, receiver, None);
    let room = net.create(source, RoomAccess::Public, false);
    let other = net.create(source, RoomAccess::Public, false);
    let screen = publish(&mut net, source, &room, "screen");
    let sibling = publish(&mut net, source, &other, "screen");
    let healthy = Uuid::new_v4();
    join(&mut net, healthy, None);
    subscribe_screen(&mut net, healthy, sibling);
    let shared = physical_pair(&net, healthy, source_id).unwrap();
    for endpoint in [healthy, source] {
        command(
            &mut net,
            endpoint,
            json!({"type":"link_state","pairId":shared,"state":"connected"}),
        );
    }
    subscribe_screen(&mut net, receiver, screen);
    let direct = physical_pair(&net, receiver, source_id).unwrap();
    connect(&mut net, [source, receiver], direct);
    // The second room has planned its first lease but the domain hasn't received it.
    let request = json!({"type":"subscribe","publicationId":sibling,"enabled":true});
    let effects = net.authority.handle(
        receiver,
        piik_channel_core::wire::Request::parse(&request.to_string()).unwrap(),
        100,
    );
    let input = effects
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::HostInput { room_id, input } if room_id == other => Some(input),
            _ => None,
        })
        .unwrap();
    let delayed = net.host_turn(&other, input);
    assert!(delayed.projection.flows.iter().any(|flow| {
        flow.publication_id == sibling && flow.sender == source_id && flow.receiver == receiver_id
    }));
    command(
        &mut net,
        receiver,
        json!({"type":"link_state","pairId":direct,"state":"failed"}),
    );
    assert!(net
        .state(receiver)
        .pairs
        .iter()
        .all(|pair| pair.id != direct));
    let update = json!({"type":"host_output","roomId":other,"output":delayed});
    let repair = net.authority.handle(
        source,
        piik_channel_core::wire::Request::parse(&update.to_string()).unwrap(),
        100,
    );
    let edge = (source_id.min(receiver_id), source_id.max(receiver_id));
    assert!(repair.events.iter().any(|(_, event)| matches!(event,
        Event::HostInput { room_id, input } if room_id == &other && input.failed_pairs.iter()
            .any(|failure| (failure.first, failure.second) == edge))));
    net.deliver(repair);
    assert!(net
        .state(receiver)
        .pairs
        .iter()
        .all(|p| p.peer_id != source_id));
    assert!(net.state(receiver).subscriptions.contains(&sibling));
    assert_eq!(
        screen_input(&net, healthy, source_id, sibling).unwrap().0,
        shared
    );

    let resumed = Uuid::new_v4();
    net.command_at(
        resumed,
        json!({"type":"join","sessionId":receiver_id,
        "credential":credential,"name":"Returning receiver"}),
        101,
    );
    let fresh_room = net.create(source, RoomAccess::Public, false);
    let fresh_screen = publish(&mut net, source, &fresh_room, "screen");
    subscribe_screen(&mut net, resumed, fresh_screen);
    let fresh = physical_pair(&net, resumed, source_id).unwrap();
    assert_ne!(fresh, direct);
    connect(&mut net, [source, resumed], fresh);
    assert_eq!(
        screen_input(&net, resumed, source_id, fresh_screen)
            .unwrap()
            .0,
        fresh
    );
}
