use super::*;
use crate::capture::{Settings, Target};
use piik_core::wire::SessionInfo;
use serde_json::json;

#[test]
fn live_picture_notices_keep_each_readers_wire_packet() {
    let [local, author, first, last, attachment] = std::array::from_fn(|_| Uuid::new_v4());
    let mut notice: ConversationReply = serde_json::from_value(json!({
        "roomId":"room", "bindingId":Uuid::new_v4(), "sender":local, "recipient":author, "requestId":"send",
        "notice":{"type":"live_message","message":{
            "seq":1, "id":Uuid::new_v4(), "userId":Uuid::new_v4(), "time":0, "text":"picture",
            "attachments":[{"id":attachment,"name":"pic.png","size":100,"mediaType":"image/png","sha256":"a".repeat(64)}],
            "inlineImages":{(attachment.to_string()):{"data":"iVBORw0KGgo=", "mediaType":"image/png", "width":1, "height":1}}
        }}
    })).unwrap();
    let mut commands = Vec::new();
    RoomTurns::append_notice(&mut commands, local, vec![local, author], &notice, true).unwrap();
    assert!(commands.is_empty());
    RoomTurns::append_notice(&mut commands, local, vec![first, author, local, last], &notice, false).unwrap();
    assert_eq!(commands.len(), 2);
    for (actual, recipient) in commands.iter().zip([first, last]) {
        notice.address.recipient = recipient;
        let expected = Command::Conversation { packet: ConversationPacket::from_message(&notice).unwrap() };
        assert_eq!(serde_json::to_vec(actual).unwrap(), serde_json::to_vec(&expected).unwrap());
    }
}

#[tokio::test]
async fn live_notices_follow_only_the_admitting_carrier() -> Result<()> {
    use piik_core::{
        conversation::{ConversationAddress, ConversationCommand, ConversationRequest},
        host::{HostAction, HostInput, RequestContext},
        wire::Request,
        Endpoint, Member,
    };
    let (mut session, mut socket, mut remote, mut state) = capture_projection_session().await;
    assert!(!state.channel.conversation_fanout); // Old Welcome omitted the capability.
    let local = session.live.as_ref().unwrap().session;
    let author = state.sessions[1].id;
    let binding_id = Uuid::new_v4();
    let directory = tempfile::tempdir()?;
    let policy = RoomState::new("target".into(), "Target".into(), Default::default(),
        state.sessions[0].user_id, RoomAccess::Public, false, None).unwrap();
    let mut host = HostedRoom::create(&directory.path().join("room.sqlite"), policy)?;
    host.bind(binding_id)?;
    // The author's other endpoints are readers in their own right.
    for _ in 0..2 {
        state.sessions.push(SessionInfo { id: Uuid::new_v4(), ..state.sessions[1].clone() });
    }
    let input = |action| HostInput {
        hosting_mode: Default::default(), channel_owner_id: Uuid::nil(),
        service_endpoint: None, transit_policy: Default::default(), now: 1,
        binding_id, host_session_id: local, revision: 1, confirmed_pairs: Default::default(),
        disconnected_pairs: Default::default(), failed_pairs: vec![],
        endpoints: state.sessions.iter().map(|s| (s.id, Endpoint {
            helper_session_id: None, linked_forwarding_limit: None,
            member: Member { user_id: s.user_id }, can_use_peer_transport: true,
            can_forward_strict_video: false, connected: true,
        })).collect(),
        action,
    };
    host.dispatch(input(HostAction::Sync)).unwrap();
    for s in &state.sessions {
        host.dispatch(input(HostAction::Command {
            context: RequestContext { connection: Uuid::new_v4(), session_id: s.id, request_id: None, now: 1 },
            command: Command::Browse { room_id: "target".into(), active: true },
        })).unwrap();
    }
    assert_eq!(host.current_readers().len(), 4);
    let mut readers = [state.sessions[2].id, state.sessions[3].id];
    readers.sort();
    let room = &mut session.live.as_mut().unwrap().room;
    room.rooms.insert("target".into(), host);
    let chat = |id: &str| ConversationPacket::from_message(&ConversationRequest {
        address: ConversationAddress { room_id: "target".into(), binding_id,
            sender: author, recipient: local, request_id: id.into() },
        command: ConversationCommand::Chat {
            mentions: vec![], reply: None, inline_images: Default::default(),
            text: id.into(), nonce: id.into(), attachments: vec![],
        },
    }).unwrap();
    async fn next(remote: &mut WebSocketStream<tokio::net::TcpStream>) -> Result<Command> {
        let frame = time::timeout(Duration::from_secs(2), remote.next()).await?.unwrap()?;
        Ok(Request::parse(frame.to_text()?).unwrap().command)
    }

    for (id, fanout) in [("old", false), ("new", true), ("resumed", false)] {
        state.channel.conversation_fanout = fanout;
        session.live.as_mut().unwrap().room.snapshot.send_replace(Some(state.clone()));
        session.event(Event::Conversation { packet: chat(id) }, &mut socket).await?;
        assert!(matches!(next(&mut remote).await?, Command::Conversation { packet }
            if packet.address.recipient == author && packet.address.request_id == id));
        if !fanout {
            for reader in readers {
                assert!(matches!(next(&mut remote).await?, Command::Conversation { packet }
                    if packet.address.recipient == reader && packet.address.request_id == id));
            }
            continue;
        }
        assert!(matches!(next(&mut remote).await?, Command::ConversationFanout { recipients, packet }
            if recipients == readers && packet.address.request_id == id));

        // Storage committed, but signaling retires before the completion can write.
        session.route_event(Event::Conversation { packet: chat("late") }, &mut socket).await?;
        let room = &mut session.live.as_mut().unwrap().room;
        let done = time::timeout(Duration::from_secs(2), room.rooms.finished.recv()).await?.unwrap();
        room.disconnected();
        assert!(room.conversation_context(&chat("offline")).is_err());
        room.rooms.connected();
        session.finish_room(done, Some(&mut socket)).await?;
        // The next frame must be the new carrier's confirmation, never the old reply or notice.
    }
    session.release().await
}

#[test]
fn fanout_limit_includes_the_serialized_recipient_list() {
    let packet = ConversationPacket::from_message(&json!({
        "roomId":"room", "bindingId":Uuid::new_v4(), "sender":Uuid::new_v4(),
        "recipient":Uuid::new_v4(), "requestId":"post", "notice":{"type":"live_message"}
    })).unwrap();
    let command = Command::ConversationFanout {
        packet, recipients: vec![Uuid::new_v4(); conversation::CONVERSATION_FRAME_BYTES / 36],
    };
    assert!(matches!(command_frame(&command, None), Err(e) if e.to_string() == "control_frame_too_large"));
}

#[tokio::test]
async fn a_hosted_file_does_not_confirm_channel_registration() -> Result<()> {
    use piik_core::wire::Request;
    for lose_completion in [false, true] {
        let (mut session, mut socket, mut remote, state) = capture_projection_session().await;
        let creator = Uuid::new_v4();
        let id = Uuid::new_v4().to_string();
        let directory = tempfile::tempdir()?;
        let (_commands, received) = mpsc::channel(1);
        session.hosting = Some(Hosting {
            preparation: None,
        relay_capacity: None,
            directory: directory.path().into(),
            identity: (state.channel.id, Uuid::new_v4()),
            commands: received,
            ready: watch::channel(None).0,
            desktop: None,
        });
        session.service_admission = Some(mpsc::channel(1).0);
        let policy = RoomState::new(id.clone(), "Hosted".into(), Default::default(), creator, RoomAccess::Public, false, None).unwrap();
        let install = super::composition_tests::create_from_fixture(&policy);
        let (result, response) = oneshot::channel();
        session.open_room(install, result)?;
        if lose_completion {
            let rooms = &mut session.live.as_mut().unwrap().room.rooms;
            drop(rooms.finished.recv().await.unwrap());
        } else {
            session.flush_tests(&mut socket).await?;
            let registration = Request::parse(remote.next().await.unwrap()?.to_text()?).unwrap();
            assert!(matches!(registration.command, Command::HostRegister { .. }));
            session.event(Event::Reply {
                request_id: registration.request_id.unwrap(),
                room_id: None,
                result: ReplyResult::Error { code: "forbidden".into() },
            }, &mut socket).await?;
        }
        let error = response.await?.err().unwrap();
        session.release().await?;
        let file = directory.path().join(format!("{id}.sqlite"));
        assert_eq!(HostedRoom::open(&file, &id, creator)?.summary().id, id);
        assert_eq!(error.reason(), "room_creation_unconfirmed");
    }
    Ok(())
}

#[tokio::test]
async fn accepted_room_deletion_survives_rejected_startup_registration() -> Result<()> {
    let (mut session, mut socket, _remote, state) = capture_projection_session().await;
    let directory = tempfile::tempdir()?;
    let creator = Uuid::new_v4();
    let id = "retired";
    let path = directory.path().join("retired.sqlite");
    let policy = RoomState::new(id.into(), "Retired".into(), Default::default(), creator,
        RoomAccess::Private, true, None).unwrap();
    let host = HostedRoom::create(&path, policy)?;
    let (_commands, received) = mpsc::channel(1);
    session.hosting = Some(Hosting {
        preparation: None,
        relay_capacity: None,
        directory: directory.path().into(),
        identity: (state.channel.id, state.channel.owner_id.unwrap()),
        commands: received,
        ready: watch::channel(None).0,
        desktop: None,
    });
    session.service_admission = Some(mpsc::channel(1).0);
    let rooms = &mut session.live.as_mut().unwrap().room.rooms;
    rooms.insert(id.into(), host);
    // The actor waits for this preceding turn's completion before taking the deletion.
    rooms.post(id, true, false, |_| Ok(Box::new(|_, _| Ok(vec![]))))?;
    let preceding = rooms.finished.recv().await.unwrap();
    let (result, response) = oneshot::channel();
    session.delete_retired_room(id.into(), creator, result)?;
    session.reply(
        id.into(),
        None,
        ReplyResult::Error { code: "room_creation_restricted".into() },
        &mut socket,
    ).await?;
    assert!(!session.live.as_ref().unwrap().room.rooms.contains_key(id));
    session.finish_room(preceding, Some(&mut socket)).await?;
    session.flush_tests(&mut socket).await?;
    assert!(response.await?);
    assert!(stored_room_policy(&path)?.is_none());
    session.release().await
}

#[test]
fn discovery_reclaims_only_abandoned_room_installations() -> Result<()> {
    let folder = tempfile::tempdir()?;
    let path = folder.path().join(format!("{}.sqlite", Uuid::new_v4()));
    let lock = std::fs::File::create_new(path.with_added_extension("lock"))?;
    crate::hosted_room::try_lock_file(&lock)?;
    let staging = path.with_added_extension("piik-room-install");
    std::fs::create_dir(&staging)?;
    let history = staging.join("room.sqlite");
    std::fs::write(&history, b"private import")?;
    let unrelated = folder.path().join("other.sqlite.piik-room-install");
    std::fs::create_dir(&unrelated)?;
    assert!(stored_rooms(folder.path())?.is_empty());
    assert!(history.try_exists()?);
    drop(lock);
    assert!(stored_rooms(folder.path())?.is_empty());
    assert!(!staging.try_exists()?);
    assert!(unrelated.try_exists()?);
    Ok(())
}

#[test]
fn discovery_skips_non_room_entries_and_preserves_the_root_error() -> Result<()> {
    let folder = tempfile::tempdir()?;
    std::fs::create_dir(folder.path().join("a.sqlite"))?;
    std::fs::write(folder.path().join("b.sqlite"), b"damaged")?;
    let path = folder.path().join("c.sqlite");
    let policy = RoomState::new(
        "healthy".into(),
        "Healthy".into(),
        Default::default(),
        Uuid::new_v4(),
        RoomAccess::Public,
        false,
        None,
    )
    .unwrap();
    drop(HostedRoom::create(&path, policy)?);
    let files = stored_rooms(folder.path())?;
    assert_eq!(files.len(), 1);
    assert_eq!(files["healthy"].as_ref().unwrap().path, path);
    std::fs::remove_file(&path)?;
    assert!(stored_room_policy(&path)?.is_none());
    assert!(stored_rooms(&path).is_err());
    Ok(())
}

fn self_profile(state: &Snapshot, session: Uuid) -> piik_core::wire::UserInfo {
    let user_id = state
        .sessions
        .iter()
        .find(|endpoint| endpoint.id == session)
        .unwrap()
        .user_id;
    let user = state.users.iter().find(|user| user.id == user_id).unwrap();
    piik_core::wire::UserInfo {
        id: user.id,
        name: user.name.clone(),
        avatar: None,
        version: user.version.clone(),
    }
}

#[tokio::test]
async fn welcome_restores_stored_rooms_for_the_admitted_creator_or_hosted_service() -> Result<()> {
    for (hosted_service, inventory_only) in [(true, false), (false, false), (true, true)] {
        let (mut session, mut socket, _remote, mut state) = capture_projection_session().await;
        let session_id = session.live.as_ref().unwrap().session;
        let user = self_profile(&state, session_id).id;
        session.release().await?;
        let directory = tempfile::tempdir()?;
        let guest = Uuid::new_v4();
        if hosted_service {
            state.channel.hosting_mode = piik_core::wire::HostingMode::Hosted;
            let (admission, mut requests) = mpsc::channel::<ServiceAdmission>(1);
            session.service_admission = Some(admission);
            tokio::spawn(async move {
                let (_, ack) = requests.recv().await.unwrap();
                ack.send(()).unwrap();
            });
        }
        for (index, room) in state.channel.rooms.iter_mut().enumerate() {
            let creator = if index == 0 { guest } else { user };
            room.creator_id = if hosted_service { creator } else { user };
            room.delivery = None;
            room.available = false;
            let policy = RoomState::new(
                room.id.clone(),
                room.name.clone(),
                Default::default(),
                creator,
                RoomAccess::Public,
                false,
                None,
            )
            .unwrap();
            let path = directory.path().join(format!("{index}.sqlite"));
            drop(HostedRoom::create(&path, policy)?);
            session.files.push(RoomFile {
                path,
                id: room.id.clone(),
                name: String::new(),
                bootstrap: false,
            });
        }
        if inventory_only {
            state.channel.rooms.retain(|room| room.id != "target");
            state.channel.managed_room_ids.push("target".into());
            state.channel.removable_room_count = Some(1);
            assert!(state.channel.removable_rooms.is_empty());
        }
        session
            .event(
                Event::Welcome {
                    answers_every_request: true,
                    connection_id: Uuid::new_v4(),
                    version: piik_core::PRODUCT_VERSION,
                    self_profile: self_profile(&state, session_id),
                    credential: "fixture".into(),
                    session_id,
                    state,
                },
                &mut socket,
            )
            .await?;
        let rooms = &session.live.as_ref().unwrap().room.rooms;
        assert!(rooms.contains_key("offline"));
        assert_eq!(rooms.contains_key("target"), hosted_service);
        session.release().await?;
    }
    Ok(())
}

#[tokio::test]
async fn failed_rebind_retires_only_the_room_that_cannot_reload() {
    let (mut session, mut socket, mut remote, _) = capture_projection_session().await;
    let directory = tempfile::tempdir().unwrap();
    let old = Uuid::new_v4();
    for id in ["damaged", "healthy"] {
        let policy = RoomState::new(
            id.into(),
            id.into(),
            Default::default(),
            Uuid::new_v4(),
            RoomAccess::Public,
            false,
            None,
        )
        .unwrap();
        let path = directory.path().join(format!("{id}.sqlite"));
        let mut room = HostedRoom::create(&path, policy).unwrap();
        room.bind(old).unwrap();
        if id == "damaged" {
            let mut store = piik_core::storage::Storage::open_existing(&path).unwrap();
            let mut invalid = store.load().unwrap().unwrap();
            invalid.name.clear();
            store.save(&invalid).unwrap();
        }
        session
            .live
            .as_mut()
            .unwrap()
            .room
            .rooms
            .insert(id.into(), room);
    }
    let binding_id = Uuid::new_v4();
    session
        .event(
            Event::HostBound {
                room_id: "damaged".into(),
                binding_id,
            },
            &mut socket,
        )
        .await
        .unwrap();
    let request = piik_core::wire::Request::parse(
        remote.next().await.unwrap().unwrap().to_text().unwrap(),
    )
    .unwrap();
    assert!(
        matches!(request.command, Command::HostStop { room_id, binding_id: id } if room_id == "damaged" && id == binding_id)
    );
    let rooms = &session.live.as_ref().unwrap().room.rooms;
    assert!(!rooms.contains_key("damaged"));
    assert_eq!(rooms["healthy"].binding(), Some(old));
    session.release().await.unwrap();
}

#[tokio::test]
async fn resumed_endpoint_retires_its_missing_host_after_a_deleted_output_cannot_be_sent() {
    use piik_core::{
        host::{HostAction, HostInput, RequestContext},
        Endpoint, Member,
    };
    let (mut session, mut socket, mut remote, mut state) = capture_projection_session().await;
    let native = session.live.as_ref().unwrap().session;
    let user = state
        .sessions
        .iter()
        .find(|entry| entry.id == native)
        .unwrap()
        .user_id;
    let binding = state.channel.rooms[0].delivery.as_ref().unwrap().binding_id;
    state.channel.rooms[0].creator_id = user;
    state.channel.rooms[0]
        .delivery
        .as_mut()
        .unwrap()
        .host_session_id = native;
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("room.sqlite");
    let policy = RoomState::new(
        "target".into(),
        "Target".into(),
        Default::default(),
        user,
        RoomAccess::Public,
        false,
        None,
    )
    .unwrap();
    let mut host = HostedRoom::create(&path, policy).unwrap();
    host.bind(binding).unwrap();
    session
        .live
        .as_mut()
        .unwrap()
        .room
        .rooms
        .insert("target".into(), host);
    session.files.push(RoomFile {
        path: path.clone(),
        id: "target".into(),
        name: "Target".into(),
        bootstrap: false,
    });
    session.state(state.clone(), &mut socket, BTreeSet::new()).await.unwrap();
    remote.close(None).await.unwrap();
    let _ = socket.close(None).await;
    let input = HostInput {
        hosting_mode: Default::default(),
        channel_owner_id: Uuid::nil(),
        service_endpoint: None,
        transit_policy: Default::default(),
        now: 1,
        binding_id: binding,
        host_session_id: native,
        revision: 1,
        confirmed_pairs: Default::default(),
        disconnected_pairs: Default::default(),
        failed_pairs: Vec::new(),
        endpoints: [(
            native,
            Endpoint {
                helper_session_id: None, linked_forwarding_limit: None,
                member: Member { user_id: user },
                can_use_peer_transport: true,
                can_forward_strict_video: false,
                connected: true,
            },
        )]
        .into(),
        action: HostAction::Command {
            context: RequestContext {
                connection: Uuid::new_v4(),
                session_id: native,
                request_id: Some("delete".into()),
                now: 1,
            },
            command: Command::DeleteRoom {
                room_id: "target".into(),
                delete_data: true,
            },
        },
    };
    assert!(session
        .event(
            Event::HostInput {
                room_id: "target".into(),
                input
            },
            &mut socket
        )
        .await
        .is_err());
    assert!(!session
        .live
        .as_ref()
        .unwrap()
        .room
        .rooms
        .contains_key("target"));
    assert!(session.files.is_empty());
    assert!(piik_core::storage::Storage::open(&path)
        .unwrap()
        .load()
        .unwrap()
        .is_none());

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}", listener.local_addr().unwrap());
    let (client, peer) = tokio::join!(tokio_tungstenite::connect_async(url), async {
        tokio_tungstenite::accept_async(listener.accept().await.unwrap().0).await
    });
    let (mut socket, _) = client.unwrap();
    let mut peer = peer.unwrap();
    session
        .event(
            Event::Welcome {
                answers_every_request: true,
                connection_id: Uuid::new_v4(),
                version: piik_core::PRODUCT_VERSION,
                self_profile: self_profile(&state, native),
                credential: "fixture".into(),
                session_id: native,
                state,
            },
            &mut socket,
        )
        .await
        .unwrap();
    let packet = tokio::time::timeout(std::time::Duration::from_secs(1), peer.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let request = piik_core::wire::Request::parse(packet.to_text().unwrap()).unwrap();
    assert!(
        matches!(request.command, Command::HostStop { room_id, binding_id } if room_id == "target" && binding_id == binding)
    );
    session.release().await.unwrap();
}

#[tokio::test]
async fn backup_controls_only_expose_rooms_created_by_the_hosting_identity() {
    let (mut session, _socket, _remote, state) = capture_projection_session().await;
    let directory = tempfile::tempdir().unwrap();
    let session_id = session.live.as_ref().unwrap().session;
    let owner = state.sessions.iter().find(|s| s.id == session_id).unwrap().user_id;
    assert_ne!(state.channel.owner_id, Some(owner));
    let (_commands, received) = mpsc::channel(1);
    session.hosting = Some(Hosting {
        preparation: None,
        relay_capacity: None,
        directory: directory.path().into(),
        identity: (state.channel.id, owner),
        commands: received,
        ready: watch::channel(None).0,
        desktop: None,
    });
    for (id, creator) in [("own", owner), ("guest", Uuid::new_v4())] {
        let policy = RoomState::new(id.into(), id.into(), Default::default(), creator,
            RoomAccess::Private, true, None).unwrap();
        let room = HostedRoom::create(&directory.path().join(format!("{id}.sqlite")), policy).unwrap();
        session.live.as_mut().unwrap().room.rooms.insert(id.into(), room);
    }
    session
        .live
        .as_mut()
        .unwrap()
        .room
        .rooms
        .reserve("pending", owner);
    assert_eq!(session.hosting_description().unwrap().room_ids, ["own"]);
    let (result, response) = oneshot::channel();
    session.snapshot_room(SnapshotRoom { room_id: "guest".into(), creator: None, own_credential: None, result }).await;
    assert_eq!(response.await.unwrap().err().unwrap(), "room_unavailable");
    assert!(session.snapshot_jobs.is_empty());

    let (result, response) = oneshot::channel();
    session.snapshot_room(SnapshotRoom {
        room_id: "own".into(),
        creator: None,
        own_credential: Some(OwnCredential { user_id: owner, credential: "fixture".into() }),
        result,
    }).await;
    let export = response.await.unwrap().unwrap();
    assert_eq!(export.snapshot.room.metadata().own_credential.as_ref().unwrap().credential, "fixture");
    session.release().await.unwrap();
}

#[tokio::test]
async fn queued_room_export_cannot_read_a_new_installation_at_the_same_path() -> Result<()> {
    use piik_core::{backup::RoomMetadata, RoomBackup};
    let (mut session, mut socket, _remote, state) = capture_projection_session().await;
    let directory = tempfile::tempdir()?;
    let owner = Uuid::new_v4();
    let identity = (state.channel.id, owner);
    let (_commands, received) = mpsc::channel(2);
    session.hosting = Some(Hosting {
        preparation: None, relay_capacity: None, directory: directory.path().into(), identity,
        commands: received, ready: watch::channel(None).0, desktop: None,
    });
    let policy = |name: &str| RoomState::new("test".into(), name.into(), Default::default(),
        owner, RoomAccess::Private, true, None).unwrap();
    let host = HostedRoom::create(&directory.path().join("test.sqlite"), policy("Original"))?;
    let rooms = &mut session.live.as_mut().unwrap().room.rooms;
    rooms.insert("test".into(), host);
    let capacity = rooms.snapshot_permits();
    let all = capacity.available_permits();
    let held = capacity.clone().acquire_many_owned(all as u32).await?;
    let snapshot = |result| SnapshotRoom {
        room_id: "test".into(), creator: None, own_credential: None, result,
    };
    let (send, stale) = oneshot::channel();
    session.snapshot_room(snapshot(send)).await;
    // Complete the source turn before replacing its database. The copy still needs a permit.
    session.flush_tests(&mut socket).await?;
    let stage = tempfile::tempdir()?;
    let replacement = RoomBackup::stage(&stage.path().join("room.sqlite"), RoomMetadata {
        version: RoomMetadata::VERSION, domain_id: identity.0, policy: policy("New"),
        own_credential: None, retained_files: vec![],
    }, std::iter::empty()).map_err(storage_error)?;
    session.live.as_mut().unwrap().room.rooms.post("test", true, false, move |slot| {
        slot.as_mut().unwrap().replace(&replacement, identity)?;
        Ok(Box::new(|_, _| Ok(vec![])))
    })?;
    session.flush_tests(&mut socket).await?;
    drop(held);
    let reply = time::timeout(Duration::from_secs(3), stale).await??;
    assert!(matches!(reply, Err(ref code) if code == "room_unavailable"),
        "an old export crossed the installation boundary");

    let (send, fresh) = oneshot::channel();
    session.snapshot_room(snapshot(send)).await;
    session.flush_tests(&mut socket).await?;
    let export = time::timeout(Duration::from_secs(3), fresh).await??.map_err(anyhow::Error::msg)?;
    assert_eq!(export.snapshot.room.metadata().policy.name, "New");
    drop(export);
    assert_eq!(capacity.available_permits(), all);
    session.release().await
}

#[tokio::test]
async fn independent_room_snapshots_finish_while_another_waits_or_is_cancelled() -> Result<()> {
    use piik_core::{backup::HistoryRow, history::{HistoryRequest, MessageDraft}, storage::Storage};
    for cancel_first in [false, true] {
        let (mut session, mut socket, _remote, state) = capture_projection_session().await;
        let directory = tempfile::tempdir()?;
        let owner = Uuid::new_v4();
        let (_commands, received) = mpsc::channel(2);
        session.hosting = Some(Hosting {
            preparation: None,
        relay_capacity: None, directory: directory.path().into(), identity: (state.channel.id, owner),
            commands: received, ready: watch::channel(None).0, desktop: None,
        });
        for id in ["first", "second"] {
            let path = directory.path().join(format!("{id}.sqlite"));
            let policy = RoomState::new(id.into(), id.into(), Default::default(), owner, RoomAccess::Private, true, None).unwrap();
            drop(HostedRoom::create(&path, policy)?);
            let mut store = Storage::open_existing(&path).map_err(storage_error)?;
            store.history(&HistoryRequest::Send { room_id: id.into(), draft: MessageDraft::new(owner,
                format!("{id}-nonce"), format!("{id}-stored-message"), vec![], BTreeMap::new(), vec![], None, 1).unwrap(),
            }).map_err(anyhow::Error::msg)?;
            drop(store);
            let mut host = HostedRoom::open(&path, id, owner)?;
            host.bind(Uuid::new_v4())?;
            session.live.as_mut().unwrap().room.rooms.insert(id.into(), host);
        }
        let (release_first, held) = std::sync::mpsc::channel();
        let (entered, waiting) = oneshot::channel();
        session.live.as_mut().unwrap().room.rooms.post("first", true, true, move |_| {
            let _ = entered.send(());
            held.recv()?;
            Ok(Box::new(|_, _| Ok(vec![])))
        })?;
        time::timeout(Duration::from_secs(3), waiting).await??;
        let (first, first_result) = oneshot::channel();
        session.snapshot_room(SnapshotRoom { room_id: "first".into(), creator: None, own_credential: None, result: first }).await;
        let (second, second_result) = oneshot::channel();
        session.snapshot_room(SnapshotRoom { room_id: "second".into(), creator: None, own_credential: None, result: second }).await;
        let first_result = if cancel_first { drop(first_result); None } else { Some(first_result) };

        // B must return a real consistent SQLite copy while A's source turn is
        // still blocked. The old session-wide gate returned room_busy here.
        let second = time::timeout(Duration::from_secs(3), second_result).await;
        if !matches!(&second, Ok(Ok(Ok(_)))) {
            let _ = release_first.send(());
            session.release().await?;
            return Err(anyhow!("second room snapshot failed while first remained pending"));
        }
        let second = second.unwrap().unwrap().map_err(anyhow::Error::msg)?;
        release_first.send(())?;
        let mut rows = Vec::new();
        second.snapshot.room.for_each_row(|row| { rows.push(row); Ok(()) }).map_err(storage_error)?;
        assert_eq!(second.snapshot.room.metadata().policy.id, "second");
        assert!(matches!(&rows[..], [HistoryRow::Message(row)] if row.message.message.text == "second-stored-message"));
        let second_directory = second.snapshot.directory.path().to_owned();
        assert!(second_directory.exists());
        session.flush_tests(&mut socket).await?;
        if let Some(first_result) = first_result {
            let first = time::timeout(Duration::from_secs(3), first_result).await??.map_err(anyhow::Error::msg)?;
            let mut rows = Vec::new();
            first.snapshot.room.for_each_row(|row| { rows.push(row); Ok(()) }).map_err(storage_error)?;
            assert_eq!(first.snapshot.room.metadata().policy.id, "first");
            assert!(matches!(&rows[..], [HistoryRow::Message(row)] if row.message.message.text == "first-stored-message"));
            let first_directory = first.snapshot.directory.path().to_owned();
            drop(first);
            assert!(!first_directory.exists());
        }
        time::timeout(Duration::from_secs(3), async {
            while !session.snapshot_jobs.is_empty() {
                let (index, result) = next_snapshot(&mut session.snapshot_jobs).await;
                session.snapshot_jobs.swap_remove(index).finished(result);
            }
        }).await?;
        assert!(second_directory.exists(), "retiring completed worker dropped the caller's snapshot");
        let capacity = session.live.as_ref().unwrap().room.rooms.snapshot_permits();
        let before_drop = capacity.available_permits();
        drop(second);
        assert!(!second_directory.exists());
        assert_eq!(capacity.available_permits(), before_drop + 1,
            "a snapshot still held by its export must retain its scratch slot");
        if !cancel_first {
            let (a, a_result) = oneshot::channel();
            let (b, b_result) = oneshot::channel();
            session.snapshot_room(SnapshotRoom { room_id: "second".into(), creator: None, own_credential: None, result: a }).await;
            session.snapshot_room(SnapshotRoom { room_id: "second".into(), creator: None, own_credential: None, result: b }).await;
            session.flush_tests(&mut socket).await?;
            let a = time::timeout(Duration::from_secs(3), a_result).await??.map_err(anyhow::Error::msg)?;
            let b = time::timeout(Duration::from_secs(3), b_result).await??.map_err(anyhow::Error::msg)?;
            assert_ne!(a.snapshot.directory.path(), b.snapshot.directory.path());
            for copy in [&a, &b] {
                let mut rows = Vec::new();
                copy.snapshot.room.for_each_row(|row| { rows.push(row); Ok(()) }).map_err(storage_error)?;
                assert!(matches!(&rows[..], [HistoryRow::Message(row)] if row.message.message.text == "second-stored-message"));
            }
            let paths = [a.snapshot.directory.path().to_owned(), b.snapshot.directory.path().to_owned()];
            drop(a); drop(b);
            assert!(paths.iter().all(|path| !path.exists()));
        }
        // Fill every slot with real, unconsumed exports. Shutdown must release the next waiter
        // without taking away any snapshot already handed to its archive writer.
        let mut held = Vec::new();
        for _ in 0..capacity.available_permits() {
            let (result, response) = oneshot::channel();
            session.snapshot_room(SnapshotRoom { room_id: "second".into(), creator: None, own_credential: None, result }).await;
            session.flush_tests(&mut socket).await?;
            held.push(time::timeout(Duration::from_secs(3), response).await??.map_err(anyhow::Error::msg)?);
        }
        assert_eq!(capacity.available_permits(), 0);
        let (result, response) = oneshot::channel();
        session.snapshot_room(SnapshotRoom { room_id: "second".into(), creator: None, own_credential: None, result }).await;
        session.flush_tests(&mut socket).await?;
        time::timeout(Duration::from_secs(3), session.release()).await??;
        assert_eq!(response.await?.err().as_deref(), Some("hosting_stopped"));
        assert!(held.iter().all(|export| export.snapshot.directory.path().exists()));
        drop(held);
        assert!(session.snapshot_jobs.is_empty());
    }
    Ok(())
}

#[tokio::test]
async fn missing_room_restore_waits_for_domain_admission_and_drops_denied_or_retired_staging() {
    use piik_core::{backup::RoomMetadata, wire::Request, RoomBackup};
    let (mut session, mut socket, mut remote, state) = capture_projection_session().await;
    let directory = tempfile::tempdir().unwrap();
    let user = state
        .sessions
        .iter()
        .find(|entry| Some(entry.id) == session.live.as_ref().map(|live| live.session))
        .unwrap()
        .user_id;
    let (_commands, received) = mpsc::channel(1);
    session.hosting = Some(Hosting {
        preparation: None,
        relay_capacity: None,
        directory: directory.path().into(),
        identity: (state.channel.id, user),
        commands: received,
        ready: watch::channel(None).0,
        desktop: None,
    });
    for outcome in ["cancel-offline", "cancel-before-replay", "denied", "remote-host", "retired"] {
        let staging = tempfile::tempdir().unwrap();
        let path = staging.path().to_owned();
        let policy = RoomState::new(
            "restored".into(),
            "Restored".into(),
            Default::default(),
            user,
            RoomAccess::Public,
            false,
            None,
        )
        .unwrap();
        let room = RoomBackup::stage(
            &path.join("room.sqlite"),
            RoomMetadata {
                version: RoomMetadata::VERSION,
                domain_id: state.channel.id,
                policy,
                own_credential: None,
                retained_files: vec![],
            },
            std::iter::empty(),
        )
        .unwrap();
        let (result, mut response) = oneshot::channel();
        session
            .restore_room(
                RestoreRoom {
                    accept_installation: None,
                    scratch: None,
                    existing: None,
                    snapshot: RoomSnapshot {
                        room,
                        directory: staging,
                    },
                    result,
                },
            )
            .await
            .unwrap();
        session.flush_tests(&mut socket).await.unwrap();
        let request =
            Request::parse(remote.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert!(matches!(request.command, Command::AdmitRoom { .. }));
        assert!(
            stored_rooms(directory.path()).unwrap().is_empty(),
            "no destination room was written before admission"
        );
        if outcome == "cancel-offline" {
            session.disconnect_openings();
            assert!(path.exists(), "a live restore can still resume");
            drop(response);
            let mut stop = std::future::pending::<()>();
            let retried = session.wait_unadmitted(std::future::ready(()), &mut stop).await.unwrap();
            assert_eq!(retried, Some(()));
        } else if outcome == "cancel-before-replay" {
            session.disconnect_openings();
            drop(response);
            let native = session.live.as_ref().unwrap().session;
            session.event(Event::Welcome {
                answers_every_request: true,
                connection_id: Uuid::new_v4(),
                version: piik_core::PRODUCT_VERSION,
                self_profile: self_profile(&state, native),
                credential: "fixture".into(),
                session_id: native,
                state: state.clone(),
            }, &mut socket).await.unwrap();
        } else if outcome == "denied" {
            session
                .event(
                    Event::Reply { request_id: request.request_id.unwrap(), room_id: None, result: ReplyResult::Error { code: "forbidden".into() } },
                    &mut socket,
                )
                .await
                .unwrap();
            assert_eq!(response.await.unwrap().err().unwrap().reason(), "forbidden");
        } else if outcome == "remote-host" {
            let mut online = state.clone();
            online.channel.rooms[0].id = "restored".into();
            online.channel.rooms[0].creator_id = user;
            online.sessions[1].user_id = user;
            session.state(online, &mut socket, BTreeSet::new()).await.unwrap();
            session.event(Event::Reply {
                request_id: request.request_id.unwrap(), room_id: None, result: ReplyResult::Done,
            }, &mut socket).await.unwrap();
            assert_eq!(response.try_recv().unwrap().err().unwrap().reason(), "room_host_conflict");
        } else {
            session.release().await.unwrap();
            assert_eq!(
                response.await.unwrap().err().unwrap().reason(),
                "hosting_unavailable"
            );
        }
        assert!(
            !path.exists(),
            "the staged database is released with its request"
        );
        assert!(stored_rooms(directory.path()).unwrap().is_empty());
        assert!(session.opening.is_empty());
    }
}

#[tokio::test]
async fn hosted_private_backup_checks_creator_and_policy_before_replacing_bound_writer() {
    use piik_core::{
        backup::RoomMetadata,
        wire::{Request, RoomCreationPolicy},
        RoomBackup,
    };
    let (mut session, mut socket, mut remote, mut state) = capture_projection_session().await;
    let directory = tempfile::tempdir().unwrap();
    let native = session.live.as_ref().unwrap().session;
    let owner = self_profile(&state, native).id;
    let creator = Uuid::new_v4();
    let binding = Uuid::new_v4();
    let (_send, commands) = mpsc::channel(1);
    session.hosting = Some(Hosting {
        preparation: None,
        relay_capacity: None,
        directory: directory.path().into(),
        identity: (state.channel.id, owner),
        commands,
        ready: watch::channel(None).0,
        desktop: None,
    });
    state.channel.rooms.clear();
    state.channel.owner_id = Some(owner);
    state.channel.room_creation_policy = RoomCreationPolicy::InviteOnly;
    session.state(state.clone(), &mut socket, BTreeSet::new()).await.unwrap();
    let policy = RoomState::new(
        "guest".into(),
        "Private".into(),
        Default::default(),
        creator,
        RoomAccess::Private,
        true,
        None,
    )
    .unwrap();
    let mut host =
        HostedRoom::create(&directory.path().join("guest.sqlite"), policy.clone()).unwrap();
    host.bind(binding).unwrap();
    session
        .live
        .as_mut()
        .unwrap()
        .room
        .rooms
        .insert("guest".into(), host);
    for caller in [owner, creator] {
        let (result, response) = oneshot::channel();
        session
            .snapshot_room(SnapshotRoom {
                room_id: "guest".into(),
                creator: Some(caller),
                own_credential: None,
                result,
            })
            .await;
        let result = response.await.unwrap();
        if caller == owner {
            assert_eq!(result.err().unwrap(), "room_unavailable");
        } else {
            assert_eq!(result.unwrap().snapshot.room.metadata().policy.name, "Private");
        }
    }
    for (access, cancelled, reject_acceptance) in [
        (RoomAccess::Private, true, false),
        (RoomAccess::Private, false, true),
        (RoomAccess::Public, false, false),
        (RoomAccess::Private, false, false),
    ] {
        let directory = tempfile::tempdir().unwrap();
        let mut replacement = policy.clone();
        replacement.name = "Restored".into();
        replacement.access = access;
        replacement.hidden = access == RoomAccess::Private;
        let room = RoomBackup::stage(
            &directory.path().join("room.sqlite"),
            RoomMetadata {
                version: RoomMetadata::VERSION,
                domain_id: state.channel.id,
                policy: replacement,
                own_credential: None,
                retained_files: vec![],
            },
            std::iter::empty(),
        )
        .unwrap();
        let (result, response) = oneshot::channel();
        let (resume, wait) = std::sync::mpsc::channel();
        if cancelled {
            session
                .live
                .as_mut()
                .unwrap()
                .room
                .rooms
                .post("guest", true, false, move |_| {
                    wait.recv().unwrap();
                    Ok(Box::new(|_, _| Ok(vec![])))
                })
                .unwrap();
        }
        if reject_acceptance {
            state.channel.hosting_mode = piik_core::wire::HostingMode::Hosted;
            state.channel.managed_room_ids.push("guest".into());
            session.service_admission = Some(mpsc::channel(1).0);
            session.state(state.clone(), &mut socket, BTreeSet::new()).await.unwrap();
            session.event(Event::Reply {
                request_id: "guest".into(), room_id: None,
                result: ReplyResult::Error { code: "room_installation_mismatch".into() },
            }, &mut socket).await.unwrap();
            let description = session.hosting_description().unwrap();
            assert!(description.unavailable.iter().any(|room| room.room_id == "guest"
                && room.reason == NativeRoomOpenReason::InstallationMismatch));
        }
        session
            .restore_room(
                RestoreRoom {
                    accept_installation: Some(Box::new(move |id, installation| {
                        assert_eq!(id, "guest");
                        assert!(!installation.is_nil());
                        if reject_acceptance { Err("directory_storage_failed".into()) } else { Ok(()) }
                    })),
                    scratch: Some(Arc::new(tokio::sync::Semaphore::new(1)).try_acquire_owned().unwrap()),
                    existing: Some(ExistingRoomRestore {
                        room_id: "guest".into(),
                        creator,
                    }),
                    snapshot: RoomSnapshot { room, directory },
                    result,
                },
            )
            .await
            .unwrap();
        if cancelled {
            drop(response);
            resume.send(()).unwrap();
            session.flush_tests(&mut socket).await.unwrap();
            assert!(!session.opening.contains_key("guest"));
            let slot = &session.live.as_ref().unwrap().room.rooms["guest"];
            assert!(!slot.installing);
            assert_eq!(
                piik_core::StoredRoomHost::open(slot.source.as_ref().unwrap())
                    .unwrap()
                    .summary()
                    .name,
                "Private"
            );
            continue;
        }
        session.flush_tests(&mut socket).await.unwrap();
        if reject_acceptance {
            assert_eq!(response.await.unwrap().err().unwrap().reason(), "room_restore_acceptance_unconfirmed");
            continue;
        }
        let registration =
            Request::parse(remote.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert!(matches!(
            &registration.command,
            Command::HostRegister { room, .. }
                if room.name == "Restored"
                    && matches!(room.access, RoomAccess::Private)
                    && room.hidden
                    && !room.has_password
        ));
        session
            .event(
                Event::HostBound {
                    room_id: "guest".into(),
                    binding_id: Uuid::new_v4(),
                },
                &mut socket,
            )
            .await
            .unwrap();
        session
            .event(
                Event::Reply { request_id: registration.request_id.unwrap(), room_id: None, result: ReplyResult::Done },
                &mut socket,
            )
            .await
            .unwrap();
        let restored = response.await.unwrap().unwrap();
        assert_eq!(restored.name, "Restored");
        assert!(matches!(restored.access, RoomAccess::Private));
        assert!(restored.hidden);
        assert!(!restored.has_password);
    }
    let bound = session.live.as_ref().unwrap().room.rooms["guest"].binding().unwrap();
    let directory = &session.hosting.as_ref().unwrap().directory;
    drop(HostedRoom::create(&directory.join("another.sqlite"), policy).unwrap());
    state.channel.hosting_mode = piik_core::wire::HostingMode::Hosted;
    assert!(state.channel.rooms.is_empty());
    let (admission, mut requests) = mpsc::channel::<ServiceAdmission>(1);
    session.service_admission = Some(admission);
    tokio::spawn(async move {
        let (_, response) = requests.recv().await.unwrap();
        response.send(()).unwrap();
    });
    session.event(Event::Welcome {
        answers_every_request: true,
        connection_id: Uuid::new_v4(),
        version: piik_core::PRODUCT_VERSION,
        self_profile: self_profile(&state, native),
        credential: "fixture".into(),
        session_id: native,
        state,
    }, &mut socket).await.unwrap();
    let stop = Request::parse(remote.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
    assert!(matches!(stop.command, Command::HostStop { room_id, binding_id } if room_id == "guest" && binding_id == bound));
    assert!(!session.live.as_ref().unwrap().room.rooms.contains_key("guest"));
    session.release().await.unwrap();
}

#[tokio::test]
async fn invite_only_existing_room_restore_admits_by_preserved_authority_in_both_directions() {
    use piik_core::{
        backup::RoomMetadata,
        wire::{Request, RoomAccess, RoomCreationPolicy},
        RoomBackup,
    };

    let (mut session, mut socket, mut remote, mut state) = capture_projection_session().await;
    let native = session.live.as_ref().unwrap().session;
    let creator = state
        .sessions
        .iter()
        .find(|s| s.id == native)
        .unwrap()
        .user_id;
    let owner = Uuid::new_v4();
    assert_ne!(creator, owner);
    state.channel.owner_id = Some(owner);
    state.channel.room_creation_policy = RoomCreationPolicy::InviteOnly;

    let directory = tempfile::tempdir().unwrap();
    let (_commands, received) = mpsc::channel(1);
    session.hosting = Some(Hosting {
        preparation: None,
        relay_capacity: None,
        directory: directory.path().to_owned(),
        identity: (state.channel.id, creator),
        commands: received,
        ready: watch::channel(None).0,
        desktop: None,
    });
    session.state(state.clone(), &mut socket, BTreeSet::new()).await.unwrap();

    // 1. Existing Private+hidden+no-password room; Public backup must be admitted as Private+hidden under InviteOnly.
    let priv_policy = RoomState::new(
        "priv-room".into(),
        "Current Private".into(),
        Default::default(),
        creator,
        RoomAccess::Private,
        true,
        None,
    )
    .unwrap();
    let priv_path = directory.path().join("priv-room.sqlite");
    let mut priv_host = HostedRoom::create(&priv_path, priv_policy).unwrap();
    priv_host.bind(Uuid::new_v4()).unwrap();
    session.live.as_mut().unwrap().room.rooms.insert("priv-room".into(), priv_host);

    let pub_backup_policy = RoomState::new(
        "priv-room".into(),
        "Old Public History".into(),
        Default::default(),
        creator,
        RoomAccess::Public,
        false,
        None,
    )
    .unwrap();
    let pub_stage_dir = tempfile::tempdir().unwrap();
    let pub_backup = RoomBackup::stage(
        &pub_stage_dir.path().join("room.sqlite"),
        RoomMetadata {
            version: RoomMetadata::VERSION,
            domain_id: state.channel.id,
            policy: pub_backup_policy,
            own_credential: None,
            retained_files: vec![],
        },
        std::iter::empty(),
    )
    .unwrap();
    let (tx, rx) = oneshot::channel();
    session
        .restore_room(
            RestoreRoom {
                accept_installation: None,
                scratch: None,
                existing: None,
                snapshot: RoomSnapshot { room: pub_backup, directory: pub_stage_dir },
                result: tx,
            },
        )
        .await
        .unwrap();
    session.flush_tests(&mut socket).await.unwrap();
    let admit = Request::parse(remote.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
    assert!(matches!(
        &admit.command,
        Command::AdmitRoom { room }
            if room.id == "priv-room"
                && room.name == "Old Public History"
                && matches!(room.access, RoomAccess::Private)
                && room.hidden
                && !room.has_password
    ));
    // Reconnect replay of pending AdmitRestore must also send the preserved Private+hidden summary.
    session
        .event(
            Event::Welcome {
                answers_every_request: true,
                connection_id: Uuid::new_v4(),
                version: piik_core::PRODUCT_VERSION,
                self_profile: self_profile(&state, native),
                credential: "fixture".into(),
                session_id: native,
                state: state.clone(),
            },
            &mut socket,
        )
        .await
        .unwrap();
    let mut replayed_admit = None;
    while let Ok(Some(Ok(frame))) = tokio::time::timeout(std::time::Duration::from_millis(50), remote.next()).await {
        if let Ok(req) = Request::parse(frame.to_text().unwrap()) {
            if matches!(req.command, Command::AdmitRoom { .. }) {
                replayed_admit = Some(req);
                break;
            }
        }
    }
    let replayed = replayed_admit.expect("pending AdmitRestore must replay after Welcome");
    assert!(matches!(
        &replayed.command,
        Command::AdmitRoom { room }
            if room.id == "priv-room"
                && matches!(room.access, RoomAccess::Private)
                && room.hidden
                && !room.has_password
    ));
    session
        .event(
            Event::Reply { request_id: replayed.request_id.unwrap(), room_id: None, result: ReplyResult::Done },
            &mut socket,
        )
        .await
        .unwrap();
    let accept = Request::parse(remote.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
    assert!(matches!(accept.command, Command::AcceptRoomInstallation { .. }));
    session
        .event(
            Event::Reply { request_id: accept.request_id.unwrap(), room_id: None, result: ReplyResult::Done },
            &mut socket,
        )
        .await
        .unwrap();
    let reg = Request::parse(remote.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
    assert!(matches!(
        &reg.command,
        Command::HostRegister { room, .. }
            if room.id == "priv-room"
                && room.name == "Old Public History"
                && matches!(room.access, RoomAccess::Private)
                && room.hidden
                && !room.has_password
    ));
    session
        .event(Event::HostBound { room_id: "priv-room".into(), binding_id: Uuid::new_v4() }, &mut socket)
        .await
        .unwrap();
    session
        .event(
            Event::Reply { request_id: reg.request_id.unwrap(), room_id: None, result: ReplyResult::Done },
            &mut socket,
        )
        .await
        .unwrap();
    let ok = rx.await.unwrap().unwrap();
    assert_eq!(ok.name, "Old Public History");
    assert!(matches!(ok.access, RoomAccess::Private));
    assert!(ok.hidden);

    // 2. Existing suspended/offline Public room on disk; hidden Private backup must be rejected BEFORE touching disk
    //    on BOTH the `existing: None` (AdmitRoom) and `existing: Some` (Server HTTP) paths.
    let pub_live_policy = RoomState::new(
        "pub-room".into(),
        "Suspended Public".into(),
        Default::default(),
        creator,
        RoomAccess::Public,
        false,
        None,
    )
    .unwrap();
    let pub_path = directory.path().join("pub-room.sqlite");
    drop(HostedRoom::create(&pub_path, pub_live_policy).unwrap());
    let before_disk = piik_core::StoredRoomHost::open(&pub_path).unwrap().summary();
    assert_eq!(before_disk.name, "Suspended Public");
    assert!(matches!(before_disk.access, RoomAccess::Public));

    let make_hidden_backup = || {
        let dir = tempfile::tempdir().unwrap();
        let hidden_policy = RoomState::new(
            "pub-room".into(),
            "Old Hidden Archive".into(),
            Default::default(),
            creator,
            RoomAccess::Private,
            true,
            None,
        )
        .unwrap();
        let backup = RoomBackup::stage(
            &dir.path().join("room.sqlite"),
            RoomMetadata {
                version: RoomMetadata::VERSION,
                domain_id: state.channel.id,
                policy: hidden_policy,
                own_credential: None,
                retained_files: vec![],
            },
            std::iter::empty(),
        )
        .unwrap();
        RoomSnapshot { room: backup, directory: dir }
    };

    // The HTTP caller can go away after the worker reads policy, before the session asks for admission.
    let (result, cancelled) = oneshot::channel();
    let snapshot = make_hidden_backup();
    let scratch = snapshot.directory.path().to_owned();
    session.restore_room(RestoreRoom {
        accept_installation: None,
        scratch: None,
        existing: None,
        snapshot,
        result,
    }).await.unwrap();
    let done = session.live.as_mut().unwrap().room.rooms.finished.recv().await.unwrap();
    assert_eq!(done.id, "pub-room");
    drop(cancelled);
    session.finish_room(done, Some(&mut socket)).await.unwrap();
    assert!(!session.opening.contains_key("pub-room"));
    assert!(!session.live.as_ref().unwrap().room.rooms.contains_key("pub-room"));
    assert!(!scratch.exists());

    // 2a. `existing: None` sends AdmitRoom with preserved `Public` access; even if a server replied Done,
    //     `install_room_backup` still refuses before mutating disk.
    let (tx_admit, rx_admit) = oneshot::channel();
    session
        .restore_room(
            RestoreRoom {
                accept_installation: None,
                scratch: None,
                existing: None,
                snapshot: make_hidden_backup(),
                result: tx_admit,
            },
        )
        .await
        .unwrap();
    session.flush_tests(&mut socket).await.unwrap();
    let pub_admit = Request::parse(remote.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
    assert!(matches!(
        &pub_admit.command,
        Command::AdmitRoom { room }
            if room.id == "pub-room"
                && room.name == "Old Hidden Archive"
                && matches!(room.access, RoomAccess::Public)
                && !room.hidden
    ));
    // Simulate server rejecting AdmitRoom with `room_creation_restricted`: disk stays untouched.
    session
        .event(
            Event::Reply {
                request_id: pub_admit.request_id.unwrap(),
                room_id: None,
                result: ReplyResult::Error { code: "room_creation_restricted".into() },
            },
            &mut socket,
        )
        .await
        .unwrap();
    assert_eq!(rx_admit.await.unwrap().err().unwrap().reason(), "room_creation_restricted");
    assert_eq!(piik_core::StoredRoomHost::open(&pub_path).unwrap().summary().name, "Suspended Public");

    // 2b. `existing: Some` (Server HTTP route, unloaded offline Public room) refuses before mutating disk.
    let (tx_http, rx_http) = oneshot::channel();
    session
        .restore_room(
            RestoreRoom {
                accept_installation: Some(Box::new(|_, _| panic!("must not accept non-compliant room"))),
                scratch: None,
                existing: Some(ExistingRoomRestore { room_id: "pub-room".into(), creator }),
                snapshot: make_hidden_backup(),
                result: tx_http,
            },
        )
        .await
        .unwrap();
    session.flush_tests(&mut socket).await.unwrap();
    assert_eq!(rx_http.await.unwrap().err().unwrap().reason(), "room_creation_restricted");
    let after_disk = piik_core::StoredRoomHost::open(&pub_path).unwrap().summary();
    assert_eq!(after_disk.name, "Suspended Public");
    assert!(matches!(after_disk.access, RoomAccess::Public));

    session.release().await.unwrap();
}

#[tokio::test]
async fn committed_restore_registration_completes_each_coalesced_reply_with_its_own_result() {
    use piik_core::{backup::RoomMetadata, wire::Request, RoomBackup};
    for failure in ["acceptance-refused", "acceptance-disconnected", "unknown", "rejected", "missing-binding", "disconnected", "success", "ambiguous-at-install", "recovered-original"] {
        let (mut session, mut socket, mut remote, mut state) = capture_projection_session().await;
        let native = session.live.as_ref().unwrap().session;
        let user = state
            .sessions
            .iter()
            .find(|s| s.id == native)
            .unwrap()
            .user_id;
        let directory = tempfile::tempdir().unwrap();
        let (_commands, received) = mpsc::channel(1);
        session.hosting = Some(Hosting {
            preparation: None,
        relay_capacity: None,
            directory: directory.path().into(),
            identity: (state.channel.id, user),
            commands: received,
            ready: watch::channel(None).0,
            desktop: None,
        });
        let policy = RoomState::new(
            "target".into(),
            "Original".into(),
            Default::default(),
            user,
            RoomAccess::Public,
            false,
            None,
        )
        .unwrap();
        let path = directory.path().join("target.sqlite");
        let binding = state.channel.rooms[0].delivery.as_ref().unwrap().binding_id;
        let mut host = HostedRoom::create(&path, policy.clone()).unwrap();
        host.bind(binding).unwrap();
        session
            .live
            .as_mut()
            .unwrap()
            .room
            .rooms
            .insert("target".into(), host);
        session.files.push(RoomFile {
            path: path.clone(),
            id: "target".into(),
            name: "Original".into(),
            bootstrap: false,
        });
        state.channel.rooms[0].creator_id = user;
        state.channel.rooms[0]
            .delivery
            .as_mut()
            .unwrap()
            .host_session_id = native;
        session.state(state.clone(), &mut socket, BTreeSet::new()).await.unwrap();
        let staging = tempfile::tempdir().unwrap();
        let stage_path = staging.path().to_owned();
        let offline = matches!(failure, "ambiguous-at-install" | "recovered-original");
        if offline {
            session.live.as_mut().unwrap().room.rooms.remove("target");
        }
        let original = std::fs::read(&path).unwrap();
        if failure == "recovered-original" {
            std::fs::write(&path, b"unreadable room checkpoint").unwrap();
        }
        let mut replacement = policy.clone();
        replacement.name = "Restored".into();
        let room = RoomBackup::stage(
            &stage_path.join("room.sqlite"),
            RoomMetadata {
                version: RoomMetadata::VERSION,
                domain_id: state.channel.id,
                policy: replacement,
                own_credential: None,
                retained_files: vec![],
            },
            std::iter::empty(),
        )
        .unwrap();
        let (restored, restored_reply) = oneshot::channel();
        session
            .restore_room(
                RestoreRoom {
                    accept_installation: None,
                    scratch: None,
                    existing: None,
                    snapshot: RoomSnapshot {
                        room,
                        directory: staging,
                    },
                    result: restored,
                },
            )
            .await
            .unwrap();
        session.flush_tests(&mut socket).await.unwrap();
        let admission =
            Request::parse(remote.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert!(matches!(admission.command, Command::AdmitRoom { .. }));
        assert!(stage_path.exists());
        let duplicate = directory.path().join("returned.sqlite");
        if failure == "ambiguous-at-install" {
            std::fs::write(&duplicate, &original).unwrap();
        }
        session.event(Event::Reply { request_id: admission.request_id.unwrap(), room_id: None, result: ReplyResult::Done }, &mut socket).await.unwrap();
        if failure == "ambiguous-at-install" {
            assert_eq!(restored_reply.await.unwrap().err().unwrap().reason(), "room_unavailable");
            assert_eq!(std::fs::read(&path).unwrap(), original);
            assert_eq!(std::fs::read(&duplicate).unwrap(), original);
            assert!(!stage_path.exists());
            session.release().await.unwrap();
            continue;
        }
        let acceptance = Request::parse(remote.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert!(matches!(acceptance.command, Command::AcceptRoomInstallation { .. }));
        if failure == "acceptance-disconnected" {
            session.disconnect_openings();
            assert_eq!(restored_reply.await.unwrap().err().unwrap().reason(), "room_restore_acceptance_unconfirmed");
            session.event(Event::Welcome {
                answers_every_request: true,
                connection_id: Uuid::new_v4(), version: PRODUCT_VERSION,
                self_profile: self_profile(&state, native), credential: "fixture".into(), session_id: native, state,
            }, &mut socket).await.unwrap();
            let reopened = Request::parse(remote.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
            assert!(matches!(reopened.command, Command::HostRegister { room, .. } if room.id == "target"));
            assert_eq!(reopened.request_id.as_deref(), Some("target"));
            session.release().await.unwrap();
            continue;
        }
        let result = if failure == "acceptance-refused" {
            ReplyResult::Error { code: "forbidden".into() }
        } else {
            ReplyResult::Done
        };
        session.event(Event::Reply { request_id: acceptance.request_id.unwrap(), room_id: None, result }, &mut socket).await.unwrap();
        if failure == "acceptance-refused" {
            assert_eq!(restored_reply.await.unwrap().err().unwrap().reason(), "room_restore_acceptance_unconfirmed");
            assert!(session.opening.is_empty());
            session.release().await.unwrap();
            continue;
        }
        let registration =
            Request::parse(remote.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert!(matches!(registration.command, Command::HostRegister { .. }));
        if failure == "recovered-original" {
            let installed = session.files.iter().find(|file| file.path != path).unwrap().path.clone();
            session.event(Event::HostBound { room_id: "target".into(), binding_id: binding }, &mut socket).await.unwrap();
            session.event(Event::Reply { request_id: registration.request_id.unwrap(), room_id: None, result: ReplyResult::Done }, &mut socket).await.unwrap();
            assert_eq!(restored_reply.await.unwrap().unwrap().name, "Restored");
            let imported = std::fs::read(&installed).unwrap();
            std::fs::write(&path, &original).unwrap();
            session.event(Event::Welcome {
                answers_every_request: true,
                connection_id: Uuid::new_v4(),
                version: piik_core::PRODUCT_VERSION,
                self_profile: self_profile(&state, native),
                credential: "fixture".into(),
                session_id: native,
                state,
            }, &mut socket).await.unwrap();
            let stop = Request::parse(remote.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
            assert!(matches!(stop.command, Command::HostStop { room_id, binding_id } if room_id == "target" && binding_id == binding));
            assert!(!session.live.as_ref().unwrap().room.rooms.contains_key("target"));
            assert_eq!(std::fs::read(&path).unwrap(), original);
            assert_eq!(std::fs::read(&installed).unwrap(), imported);
            session.release().await.unwrap();
            continue;
        }
        assert!(
            !stage_path.exists(),
            "the committed restore released its staging data"
        );
        let (opened, open_reply) = oneshot::channel();
        session.open_room(super::composition_tests::create_from_fixture(&policy), opened).unwrap();
        session.flush_tests(&mut socket).await.unwrap();
        assert_eq!(
            session.opening.len(),
            1,
            "Open joins the existing registration"
        );
        if failure == "success" {
            use piik_core::{
                conversation::{ConversationAddress, ConversationCommand, ConversationRequest},
                history::{HistoryRequest, HistoryResult, InlineImages},
                host::{HostAction, HostInput},
                Endpoint, Member,
            };
            let binding = Uuid::new_v4();
            session
                .event(
                    Event::HostBound {
                        room_id: "target".into(),
                        binding_id: binding,
                    },
                    &mut socket,
                )
                .await
                .unwrap();
            session
                .event(
                    Event::Reply { request_id: registration.request_id.unwrap(), room_id: None, result: ReplyResult::Done },
                    &mut socket,
                )
                .await
                .unwrap();
            let restored = restored_reply.await.unwrap().ok().unwrap();
            let opened = open_reply.await.unwrap().ok().unwrap();
            assert_eq!(restored.name, "Restored");
            assert_eq!(opened.name, "Restored");
            assert_eq!(
                serde_json::to_value(restored).unwrap(),
                serde_json::to_value(opened).unwrap()
            );
            assert!(
                session.opening.is_empty(),
                "the shared registration completes once"
            );
            state.channel.rooms[0].delivery.as_mut().unwrap().binding_id = binding;

            session.state(state, &mut socket, BTreeSet::new()).await.unwrap();
            session
                .event(
                    Event::HostInput {
                        room_id: "target".into(),
                        input: HostInput {
                            hosting_mode: Default::default(),
                            channel_owner_id: Uuid::nil(),
                            service_endpoint: None,
                            transit_policy: Default::default(),
                            now: 1,
                            binding_id: binding,
                            host_session_id: native,
                            revision: 1,
                            confirmed_pairs: Default::default(),
                            disconnected_pairs: Default::default(),
                            failed_pairs: Vec::new(),
                            endpoints: [(
                                native,
                                Endpoint {
                                    helper_session_id: None, linked_forwarding_limit: None,
                                    member: Member { user_id: user },
                                    can_use_peer_transport: true,
                                    can_forward_strict_video: false,
                                    connected: true,
                                },
                            )]
                            .into(),
                            action: HostAction::Sync,
                        },
                    },
                    &mut socket,
                )
                .await
                .unwrap();
            let sync =
                Request::parse(remote.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
            assert!(matches!(sync.command, Command::HostOutput { .. }));
            let packet = ConversationPacket::from_message(&ConversationRequest {
                address: ConversationAddress {
                    room_id: "target".into(),
                    binding_id: binding,
                    sender: native,
                    recipient: native,
                    request_id: "post-restore-chat".into(),
                },
                command: ConversationCommand::Chat {
                    mentions: vec![],
                    reply: None,
                    inline_images: Default::default(),
                    text: "Saved after restore".into(),
                    nonce: "post-restore-chat".into(),
                    attachments: vec![],
                },
            }).unwrap();
            session
                .event(Event::Conversation { packet }, &mut socket)
                .await
                .unwrap();
            let confirmation =
                Request::parse(remote.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
            assert!(matches!(confirmation.command, Command::Conversation { .. }));
            session.release().await.unwrap();
            let mut store = piik_core::storage::Storage::open(&path).unwrap();
            assert_eq!(store.load().unwrap().unwrap().name, "Restored");
            let HistoryResult::Page { messages, .. } = store
                .history(&HistoryRequest::Read {
                    room_id: "target".into(),
                    before: None,
                    inline_images: InlineImages::Full,
                })
                .unwrap()
            else {
                panic!("restored history")
            };
            assert_eq!(messages.len(), 1);
            assert_eq!(messages[0].message.text, "Saved after restore");
            continue;
        }
        match failure {
            "unknown" => session.event(Event::Reply { request_id: registration.request_id.unwrap(), room_id: None, result: ReplyResult::Unknown }, &mut socket).await.unwrap(),
            "rejected" => session
                .event(
                    Event::Reply { request_id: registration.request_id.unwrap(), room_id: None, result: ReplyResult::Error { code: "forbidden".into() } },
                    &mut socket,
                )
                .await
                .unwrap(),
            "missing-binding" => session
                .event(
                    Event::Reply { request_id: registration.request_id.unwrap(), room_id: None, result: ReplyResult::Done },
                    &mut socket,
                )
                .await
                .unwrap(),
            _ => {
                remote.close(None).await.unwrap();
                session.release().await.unwrap();
                // run_host completes these retained registration replies when
                // its connection/recovery owner finally exits.
                for opening in std::mem::take(&mut session.opening).into_values() {
                    opening.fail("hosting_unavailable");
                }
            }
        }
        assert_eq!(
            restored_reply.await.unwrap().err().unwrap().reason(),
            "room_restored_connection_failed",
            "{failure}: restored bytes cannot be reported as uncommitted"
        );
        let expected_open = match failure {
            "unknown" => "room_creation_unconfirmed",
            "rejected" => "forbidden",
            "missing-binding" => "room_unavailable",
            _ => "hosting_unavailable",
        };
        assert_eq!(open_reply.await.unwrap().err().unwrap().reason(), expected_open);
        session.release().await.unwrap();
        let reopened = HostedRoom::open(&path, "target", user).unwrap();
        assert_eq!(
            reopened.summary().name,
            "Restored",
            "registration failure does not roll back committed room storage"
        );
    }
}

async fn capture_projection_session() -> (
    Session,
    WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
    WebSocketStream<tokio::net::TcpStream>,
    Snapshot,
) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}", listener.local_addr().unwrap());
    let (client, remote) = tokio::join!(tokio_tungstenite::connect_async(&url), async {
        tokio_tungstenite::accept_async(listener.accept().await.unwrap().0).await
    });
    let (mut socket, _) = client.unwrap();
    let session_id = Uuid::new_v4();
    let host = Uuid::new_v4();
    let user = Uuid::new_v4();
    let owner = Uuid::new_v4();
    let room = |id, available, delivery| {
        json!({
            "id":id,"name":id,"icon":"couch","creatorId":owner,"access":"private","hidden":true,
            "hasPassword":false,"voiceBitrate":64_000,"relayCapacity":2,"can":["read"],"available":available,
            "reading":false,"lastMessageSeq":0,"participantSessionIds":[],"fileActivity":[],"capabilities":{"attachments":false},"delivery":delivery
        })
    };
    let state: Snapshot = serde_json::from_value(json!({
        "channel":{"id":Uuid::new_v4(),"name":"Capture projection","icon":"couch","ownerId":owner,
            "hostingMode":"lightweight","roomCreationPolicy":"ordinary","askUnnamedMemberName":false,"managedRoomIds":[],
            "userCount":2,"historyWindow":100,"rooms":[room("target",true,json!({
                "hostSessionId":host,"bindingId":Uuid::new_v4()
            })),room("offline",false,serde_json::Value::Null)]},
        "users":[{"id":user,"name":"Source","version":"a".repeat(64)},{"id":owner,"name":"Owner","version":"b".repeat(64)}],
        "sessions":[SessionInfo {
            helper_session_id: None,
            id: session_id,
            user_id: user,
            online: true,
            version: piik_core::PRODUCT_VERSION,
        },
            SessionInfo {
                helper_session_id: None,
                id: host,
                user_id: owner,
                online: true,
                version: piik_core::PRODUCT_VERSION,
            }],
        "watchActivities":[],"watchSubscriptions":[],"watchBytes":[],"files":[],"publications":[],"voice":[],"subscriptions":[],"pairs":[],"iceServers":[]
    }))
    .unwrap();
    let mut session = Session {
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
            url,
            origin: "http://localhost".into(),
            name: "Source".into(),
            owner_key: None,
            credential: None,
            server_udp: None,
        },
        files: vec![],
        live: None,
        hosting: None,
        opening: BTreeMap::new(),
        #[cfg(feature = "capture")]
        retained: Default::default(),
        pending_captures: BTreeMap::new(),

        snapshot_jobs: Vec::new(),

        room_discovery: None,
    };
    let mut welcome = state.clone();
    // A fresh Native endpoint has no view of this already-authorized hidden room.
    welcome.channel.rooms.remove(0);
    session
        .event(
            Event::Welcome {
                answers_every_request: true,
                connection_id: Uuid::new_v4(),
                version: piik_core::PRODUCT_VERSION,
                self_profile: self_profile(&welcome, session_id),
                credential: "fixture".into(),
                session_id,
                state: welcome,
            },
            &mut socket,
        )
        .await
        .unwrap();
    (session, socket, remote.unwrap(), state)
}

#[tokio::test]
async fn signaling_loss_releases_a_ready_pool_before_the_next_welcome() -> Result<()> {
    use piik_core::wire::{PairInfo, UdpPreparation};
    let (mut session, mut setup, _site, mut state) = capture_projection_session().await;
    let local = session.live.as_ref().unwrap().session;
    let pair = Uuid::new_v4();
    state.pairs.push(PairInfo {
        id: pair,
        peer_id: state.sessions.iter().find(|s| s.id != local).unwrap().id,
        udp_preparation: Some(UdpPreparation(Uuid::nil())),
        can_receive_large_h264: false,
        can_receive_video_layers: false,
        rooms: vec![], incoming: vec![], outgoing: vec![],
    });
    session.event(Event::State { state: state.clone() }, &mut setup).await?;
    let live = session.live.as_ref().unwrap();
    let before = live.peers.diagnostic_connection_metrics().await?;
    let instance = before["connections"][0]["connectionId"].as_str().unwrap();
    let mut authority = live.room.snapshot.subscribe();
    let (installed, ready) = oneshot::channel();
    let pool = crate::peer::pool_retirement(&live.peers, pair, installed).await;

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    session.config.url = format!("ws://{}", listener.local_addr()?);
    let (stop, stopped) = oneshot::channel();
    let mut stopping = std::pin::pin!(async { let _ = stopped.await; });
    let site = async move {
        let mut socket = tokio_tungstenite::accept_async(listener.accept().await?.0).await?;
        let join = socket.next().await.ok_or_else(|| anyhow!("missing Join"))??;
        let request = piik_core::wire::Request::parse(join.to_text()?).map_err(|(_, error)| anyhow!(error))?;
        assert!(matches!(request.command, Command::Join { .. }));
        let welcome = Event::Welcome {
            answers_every_request: true,
            connection_id: Uuid::new_v4(), version: PRODUCT_VERSION, self_profile: self_profile(&state, local),
            credential: "fixture".into(), session_id: local, state,
        };
        socket.send(Message::Text(piik_core::wire_images::StateImageEncoder::default().encode(&welcome)?.into())).await?;
        authority.changed().await?;
        assert!(authority.borrow().is_some());
        let lose_carrier = async {
            ready.await?;
            socket.close(None).await?;
            Ok::<_, anyhow::Error>(())
        };
        tokio::try_join!(pool, lose_carrier)?;
        // The retry is still in its handshake. The session's driver remains live for inspection.
        let _retry = listener.accept().await?;
        let _ = stop.send(());
        Ok::<_, anyhow::Error>(())
    };
    tokio::try_join!(site, session.drive(&mut stopping, Routing::Configured))?;
    let live = session.live.as_ref().unwrap();
    assert!(live.room.snapshot.borrow().is_none());
    let after = live.peers.diagnostic_connection_metrics().await?;
    assert_eq!(after["connections"][0]["connectionId"], instance);
    assert!(after["connections"][0]["preparation"].is_null());
    session.release().await
}

#[tokio::test]
async fn dial_releases_stopped_driver_and_accepts_fresh_generation() -> Result<()> {
    let (mut session, mut socket, _remote, mut state) = capture_projection_session().await;
    let live = session.live.as_mut().unwrap();
    let old = live.session;
    let fixed = crate::peer::server_udp::ServerUdp::bind(&[("127.0.0.1:0".parse()?, None)])?;
    let held = crate::peer::hold_udp_for_test(&fixed);
    live.peers.close().await?;
    let (commands, receiver) = mpsc::channel(64);
    live.events.commands = receiver;
    live.peers = NativePeers::with_input(
        old, vec![], commands, live.room.snapshot.subscribe(), None, Some(fixed.clone()),
    );
    time::timeout(Duration::from_secs(3), async {
        while live.events.commands.recv().await.is_some() {}
    }).await?;
    drop(held);
    session.config.server_udp = Some(fixed);

    let welcome = |session_id, state: Snapshot| Event::Welcome {
        answers_every_request: true,
        connection_id: Uuid::new_v4(),
        version: piik_core::PRODUCT_VERSION,
        self_profile: self_profile(&state, session_id),
        credential: "resumed-fixture".into(),
        session_id,
        state,
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    session.config.url = format!("ws://{}", listener.local_addr()?);
    let mut stop = std::future::pending();
    let terminal = time::timeout(Duration::from_secs(3), session.drive(&mut stop, Routing::Configured)).await?;
    assert!(terminal.unwrap_err().to_string().contains("native_peer_stopped"));
    // The run owner always finishes release after drive returns.
    let _ = session.release().await;
    assert!(session.live.is_none());

    let fresh = Uuid::new_v4();
    state.sessions.iter_mut().find(|s| s.id == old).unwrap().id = fresh;
    session.event(welcome(fresh, state), &mut socket).await?;
    let live = session.live.as_ref().unwrap();
    assert_eq!(live.session, fresh);
    live.peers.resync(vec![]).await?;
    session.release().await
}

#[tokio::test]
async fn release_keeps_peer_shutdown_owned_when_cancelled() {
    use futures_util::FutureExt;

    let (mut session, _socket, _remote, _state) = capture_projection_session().await;
    let mut commands = std::mem::replace(
        &mut session.live.as_mut().unwrap().events.commands,
        mpsc::channel(1).1,
    );
    {
        let mut closing = Box::pin(session.release());
        // This current-thread task cannot finish the spawned Driver until we yield.
        assert!(closing.as_mut().now_or_never().is_none());
    }
    let retained = session.live.is_some();
    session.release().await.unwrap();
    let joined = commands.is_closed();
    // Drain notifications even if the first release lost its join handle.
    while commands.recv().await.is_some() {}
    assert!(
        retained && joined,
        "shutdown owner retained={retained}, joined={joined}"
    );
    assert!(session.live.is_none());
}

fn projection_capture(result: oneshot::Sender<Result<CaptureLease, String>>) -> PrepareCapture {
    PrepareCapture {
        publication_id: Uuid::new_v4(),
        room_id: "target".into(),
        options: CaptureOptions {
            target: Target {
                kind: crate::capture::TargetKind::Picker,
                source_id: "1".into(),
                title: "Unavailable fixture picker".into(),
                pid: 0,
                creation_time: None,
            },
            settings: Settings {
                degradation_preference: piik_core::wire::DegradationPreference::Balanced,
                width: 640,
                height: 360,
                fps: 30,
                bitrate: 1_000_000,
            },
            codec_mode: crate::capture::VideoCodecMode::Vp8,
            encoding_execution: crate::capture::EncodingExecution::Auto,
            audio: false,
            show_capture_border: false,
            show_cursor: None,
            exclude_audio: None,
            audio_process: Ok(None),
            render_endpoint_id: None,
        },
        replaces: None,
        result,
    }
}

#[tokio::test]
async fn capture_confirmation_returns_shared_signal_failure_to_carrier() {
    let (mut session, mut socket, _remote, state) = capture_projection_session().await;
    session.state(state, &mut socket, BTreeSet::new()).await.unwrap();
    let (result, response) = oneshot::channel();
    let mut request = projection_capture(result);
    request.replaces = Some(Uuid::new_v4());
    session.prepare_capture(request, &mut socket).await.unwrap();
    let id = session.pending_captures.keys().next().unwrap().clone();
    let live = session.live.as_mut().unwrap();
    let pair_id = Uuid::new_v4();
    live.events.pairs.insert(pair_id);
    let (send, commands) = mpsc::channel(1);
    let _driver_output = std::mem::replace(&mut live.events.commands, commands);
    send.send(NativeEvent::Command(Command::Signal {
        pair_id,
        payload: serde_json::from_value(json!({"resync":true})).unwrap(),
    })).await.unwrap();
    let mut failed = Box::pin(futures_util::sink::unfold((), |(), message: Message| async move {
        let frame: serde_json::Value = serde_json::from_str(message.to_text().unwrap()).unwrap();
        assert_eq!(frame["type"], "signal");
        Err::<(), _>(tokio_tungstenite::tungstenite::Error::ConnectionClosed)
    }));
    let outcome = session.event(Event::Reply {
        room_id: Some("target".into()),
        request_id: id,
        result: ReplyResult::Done,
    }, &mut failed).await;
    assert!(outcome.unwrap_err().is::<tokio_tungstenite::tungstenite::Error>());
    assert!(matches!(response.await, Ok(Err(code)) if code == "disconnected"));
    session.release().await.unwrap();
}

#[tokio::test]
async fn capture_prepare_waits_for_room_authority_before_platform_preparation() {
    tokio::time::timeout(Duration::from_secs(10), async {
        let (mut session, mut socket, mut remote, state) = capture_projection_session().await;
        let (result, mut response) = oneshot::channel();
        let mut request = projection_capture(result);
        // Replacement ownership must reject before the invalid audio request.
        request.replaces = Some(Uuid::new_v4());
        request.options.render_endpoint_id = Some(String::new());
        session.prepare_capture(request, &mut socket).await.unwrap();
        match response.try_recv() {
            Err(oneshot::error::TryRecvError::Empty) => {}
            Ok(Err(code)) => panic!("preparation completed before room confirmation: {code}"),
            _ => panic!("preparation must wait for room confirmation"),
        }
        let Message::Text(text) = remote.next().await.unwrap().unwrap() else {
            panic!("EnterRoom confirmation")
        };
        let command: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(command["type"], "enter_room");
        assert_eq!(command["roomId"], "target");
        assert!(command["password"].is_null() && command["inviteKey"].is_null());
        let id = command["requestId"].as_str().unwrap().to_owned();
        session
            .event(
                serde_json::from_value(serde_json::json!({"type":"future_event","requestId":id})).unwrap(),
                &mut socket,
            )
            .await
            .unwrap();
        session
            .event(
                Event::Reply {
                    room_id: Some("offline".into()),
                    request_id: id.clone(),
                    result: ReplyResult::Done,
                },
                &mut socket,
            )
            .await
            .unwrap();
        assert!(!state.channel.rooms[1].available);
        session
            .event(Event::State { state }, &mut socket)
            .await
            .unwrap();
        assert_eq!(session.pending_captures.len(), 1);
        assert!(matches!(
            response.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ));
        assert!(session
            .live
            .as_ref()
            .unwrap()
            .peers
            .capture_publications()
            .await
            .unwrap()
            .is_empty());
        session
            .event(
                Event::Reply {
                    room_id: Some("target".into()),
                    request_id: id,
                    result: ReplyResult::Done,
                },
                &mut socket,
            )
            .await
            .unwrap();
        assert!(matches!(response.await, Ok(Err(code)) if code == "capture_not_owned"));
        assert!(session.pending_captures.is_empty());
        session.release().await.unwrap();
    })
    .await
    .expect("room confirmation and source admission complete");
}

#[tokio::test]
async fn waiting_capture_prepare_retires_before_late_room_confirmation() {
    tokio::time::timeout(Duration::from_secs(10), async {
        for change in ["room-error", "released", "caller-closed"] {
            let (mut session, mut socket, _remote, state) = capture_projection_session().await;
            let (result, response) = oneshot::channel();
            let mut response = Some(response);
            session
                .prepare_capture(projection_capture(result), &mut socket)
                .await
                .unwrap();
            assert_eq!(session.pending_captures.len(), 1);
            let id = session.pending_captures.keys().next().unwrap().clone();
            match change {
                "room-error" => {
                    session
                        .event(
                            Event::Reply {
                                room_id: Some("target".into()),
                                request_id: id.clone(),
                                result: ReplyResult::Error {
                                    code: "room_context_changed".into(),
                                },
                            },
                            &mut socket,
                        )
                        .await
                        .unwrap();
                }
                "released" => session.release().await.unwrap(),
                "caller-closed" => {
                    session.state(state, &mut socket, BTreeSet::new()).await.unwrap();
                    drop(response.take());
                }
                _ => unreachable!(),
            }
            if let Some(response) = response {
                let expected = if change == "released" {
                    "hosting_unavailable"
                } else {
                    "room_context_changed"
                };
                assert!(
                    matches!(response.await, Ok(Err(code)) if code == expected),
                    "{change}"
                );
            }
            session
                .event(
                    Event::Reply {
                        room_id: Some("target".into()),
                        request_id: id,
                        result: ReplyResult::Done,
                    },
                    &mut socket,
                )
                .await
                .unwrap();
            assert!(session.pending_captures.is_empty(), "{change}");
            if session.live.is_some() {
                assert!(
                    session
                        .live
                        .as_ref()
                        .unwrap()
                        .peers
                        .capture_publications()
                        .await
                        .unwrap()
                        .is_empty(),
                    "{change}: a later projection must not start a retired source"
                );
                session.release().await.unwrap();
            }
        }
    })
    .await
    .expect("all pending requests retire without starting capture");
}

#[tokio::test]
async fn capture_command_completes_only_on_the_correlated_room_reply() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}", listener.local_addr().unwrap());
    let (client, remote) = tokio::join!(tokio_tungstenite::connect_async(&url), async {
        tokio_tungstenite::accept_async(listener.accept().await.unwrap().0).await
    });
    let (mut socket, _) = client.unwrap();
    let _remote = remote.unwrap();
    let mut session = Session {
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
            url,
            origin: "http://localhost".into(),
            name: "Source".into(),
            owner_key: None,
            credential: None,
            server_udp: None,
        },
        files: vec![],
        live: None,
        hosting: None,
        opening: BTreeMap::new(),
        #[cfg(feature = "capture")]
        retained: Default::default(),
        pending_captures: BTreeMap::new(),

        snapshot_jobs: Vec::new(),

        room_discovery: None,
    };
    for result in [
        ReplyResult::Unknown,
        ReplyResult::Done,
        ReplyResult::Error {
            code: "room_rejected".into(),
        },
    ] {
        let (done, mut response) = oneshot::channel();
        let id = Uuid::new_v4().to_string();
        session.pending_captures.insert(
            id.clone(),
            PendingCapture::RoomCommand {
                scope: CaptureScope {
                    publication_id: Uuid::new_v4(),
                    room_id: "room".into(),
                    binding_id: Uuid::new_v4(),
                },
                result: done,
            },
        );
        session
            .event(
                serde_json::from_value(serde_json::json!({"type":"future_event","requestId":id})).unwrap(),
                &mut socket,
            )
            .await
            .unwrap();
        session
            .event(
                Event::Reply {
                    room_id: Some("other".into()),
                    request_id: id.clone(),
                    result: ReplyResult::Done,
                },
                &mut socket,
            )
            .await
            .unwrap();
        assert!(matches!(
            response.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ));
        let expected = match &result {
            ReplyResult::Unknown => Err("unknown_outcome".into()),
            ReplyResult::Done => Ok(()),
            ReplyResult::Error { code } => Err(code.clone()),
            _ => unreachable!(),
        };
        session
            .event(
                Event::Reply {
                    room_id: Some("room".into()),
                    request_id: id.clone(),
                    result,
                },
                &mut socket,
            )
            .await
            .unwrap();
        assert_eq!(response.await.unwrap(), expected);
        assert!(session.pending_captures.is_empty());
        session
            .event(
                Event::Reply {
                    room_id: Some("room".into()),
                    request_id: id,
                    result: ReplyResult::Done,
                },
                &mut socket,
            )
            .await
            .unwrap();
        assert!(session.pending_captures.is_empty());
    }
}

#[tokio::test]
async fn pending_capture_commit_ends_with_its_room_and_retires_a_late_publication() {
    tokio::time::timeout(Duration::from_secs(10), async {
        for change in ["offline", "replaced", "revoked"] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("ws://{}", listener.local_addr().unwrap());
            let (client, remote) = tokio::join!(tokio_tungstenite::connect_async(&url), async {
                tokio_tungstenite::accept_async(listener.accept().await.unwrap().0).await
            });
            let (mut socket, _) = client.unwrap();
            let mut remote = remote.unwrap();
            let session_id = Uuid::new_v4();
            let user = Uuid::new_v4();
            let binding = Uuid::new_v4();
            let room = |id| {
                json!({
                    "id":id,"name":id,"icon":"couch","creatorId":user,"access":"public","hidden":false,
                    "hasPassword":false,"voiceBitrate":64_000,"relayCapacity":2,"can":["read","manage"],"available":true,
                    "reading":false,"lastMessageSeq":0,"participantSessionIds":[],"fileActivity":[],"capabilities":{"attachments":false},
                    "delivery":{"hostSessionId":Uuid::new_v4(),"bindingId":binding}
                })
            };
            let mut state: Snapshot = serde_json::from_value(json!({
            "channel":{"id":Uuid::new_v4(),"name":"Capture lifecycle","icon":"couch","ownerId":user,
                "hostingMode":"lightweight","roomCreationPolicy":"ordinary","askUnnamedMemberName":false,"managedRoomIds":[],
                "userCount":1,"historyWindow":100,"rooms":[room("affected"),room("other")]},
            "users":[{"id":user,"name":"Source","version":"a".repeat(64)}],
            "sessions":[SessionInfo {
                helper_session_id: None,
                id: session_id,
                user_id: user,
                online: true,
                version: piik_core::PRODUCT_VERSION,
            }],
            "files":[],"publications":[],"voice":[],"subscriptions":[],"pairs":[],"iceServers":[],
            "watchActivities":[],"watchSubscriptions":[],"watchBytes":[]
        }))
        .unwrap();
            let mut session = Session {
                release_error:None, ingress:signaling_budget(),turn:None,local_slots:None, forwarding_limit: None, forwarding_seq: 0, last_decrease_seq: 0, min_valid_seq: 0,
                service_admission: None,
                signaling_retry: Duration::from_secs(1),
                starting_service: false,
                config: Config {
                    url,
                    origin: "http://localhost".into(),
                    name: "Source".into(),
                    owner_key: None,
                    credential: None,
                    server_udp: None,
                },
                files: vec![],
                live: None,
                hosting: None,
                opening: BTreeMap::new(),
                #[cfg(feature = "capture")]
        retained: Default::default(),
        pending_captures: BTreeMap::new(),

                snapshot_jobs: Vec::new(),

                room_discovery:None,
            };
            session
                .event(
                    Event::Welcome {
                        answers_every_request: true,
                        connection_id: Uuid::new_v4(),
                        version: piik_core::PRODUCT_VERSION,
                        self_profile: self_profile(&state, session_id),
                        credential: "fixture".into(),
                        session_id,
                        state: state.clone(),
                    },
                    &mut socket,
                )
                .await
                .unwrap();
            let mut requests = Vec::new();
            for id in ["affected", "other"] {
                let publication_id = Uuid::new_v4();
                let (result, response) = oneshot::channel();
                let request_id = Uuid::new_v4().to_string();
                // Preparation owns the platform device; this fixture starts at
                // the real Session's pending room-authority acknowledgement.
                session.pending_captures.insert(request_id.clone(), PendingCapture::Commit(CommitCapture {
                    scope: CaptureScope { publication_id, room_id: id.into(), binding_id: binding },
                    capture_id: Uuid::new_v4(), lifetime: CaptureLifetime::NetworkSession, control_off: false, replacing: false, retaining: false,
                    video_settings: Some(Settings { degradation_preference: piik_core::wire::DegradationPreference::Balanced,  width: 640, height: 360, fps: 30, bitrate: 5_000_000 }.into()), result,
                }));
                requests.push((
                    publication_id,
                    response,
                    request_id,
                ));
            }
            session.state(state.clone(), &mut socket, BTreeSet::new()).await.unwrap();
            assert!(requests.iter_mut().all(|(_, response, _)| matches!(
                response.try_recv(),
                Err(oneshot::error::TryRecvError::Empty)
            )));
            match change {
                "offline" => state.channel.rooms[0].available = false,
                "replaced" => {
                    state.channel.rooms[0].delivery.as_mut().unwrap().binding_id = Uuid::new_v4()
                }
                "revoked" => state.channel.rooms[0].can.clear(),
                _ => unreachable!(),
            }
            session.state(state.clone(), &mut socket, BTreeSet::new()).await.unwrap();
            let cancelled = requests[0].1.try_recv();
            assert!(
                matches!(&cancelled, Ok(Err(code)) if code == "room_unavailable"),
                "{change}: retiring the room must resolve capture startup"
            );
            assert!(
                matches!(
                    requests[1].1.try_recv(),
                    Err(oneshot::error::TryRecvError::Empty)
                ),
                "another room's pending producer remains owned"
            );

            state.channel.rooms[0].available = true;
            state.channel.rooms[0].can = vec![piik_core::wire::Permission::Read];
            state.publications = requests
                .iter()
                .map(|(id, _, _)| piik_core::wire::PublicationInfo {
                    screen: Some(piik_core::wire::ScreenInfo { predecessor: None, direct_limit: None, source: Default::default(), title: None }),
                    id: *id,
                    room_id: if *id == requests[0].0 {
                        "affected"
                    } else {
                        "other"
                    }
                    .into(),
                    session_id,
                    user_id: user,
                    kind: Kind::Screen,
                    paused: false,
                    audience: Vec::new(),
                    video_settings: Some(Settings { degradation_preference: piik_core::wire::DegradationPreference::Balanced,  width: 640, height: 360, fps: 30, bitrate: 5_000_000 }.into()),
                })
                .collect();
            session.state(state, &mut socket, BTreeSet::new()).await.unwrap();
            let Message::Text(text) = remote.next().await.unwrap().unwrap() else {
                panic!("Unpublish")
            };
            let cleanup: serde_json::Value = serde_json::from_str(&text).unwrap();
            assert_eq!(cleanup["type"], "unpublish");
            assert_eq!(cleanup["publicationId"], requests[0].0.to_string());
            session
                .event(
                    Event::Reply {
                        room_id: Some("affected".into()),
                        request_id: requests[0].2.clone(),
                        result: ReplyResult::Done,
                    },
                    &mut socket,
                )
                .await
                .unwrap();
            assert_eq!(
                session.pending_captures.len(),
                1,
                "late completion cannot revive retired capture"
            );
            session.release().await.unwrap();
            let (_, response, _) = requests.pop().unwrap();
            assert!(matches!(response.await, Ok(Err(code)) if code == "hosting_unavailable"));
        }
    })
    .await
    .expect("capture lifecycle and websocket responses complete");
}

#[test]
fn unreadable_forwarding_limit_never_enables_auto_or_rewrites_the_file() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("forwarding-limit.json");
    let read = || Hosting::forwarding_limit(directory.path());
    assert_eq!(read().unwrap(), None);
    for input in ["", "{", "nul", "false", "-1", "4294967296", "0 trailing"] {
        std::fs::write(&path, input).unwrap();
        assert_eq!(read().unwrap(), Some(0));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), input);
    }
    for (input, expected) in [("0", Some(0)), ("24", Some(24)), ("null", None)] {
        std::fs::write(&path, input).unwrap();
        assert_eq!(read().unwrap(), expected);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        std::fs::write(&path, "24").unwrap();
        let hold = std::fs::OpenOptions::new().read(true).share_mode(0).open(&path).unwrap();
        assert!(read().is_err());
        drop(hold);
        assert_eq!(read().unwrap(), Some(24));
    }
    let blocked = tempfile::tempdir().unwrap();
    std::fs::create_dir(blocked.path().join("forwarding-limit.json")).unwrap();
    assert_eq!(Hosting::forwarding_limit(blocked.path()).unwrap_err().to_string(), "storage_failed");
}

#[test]
fn blocked_room_directory_returns_only_the_storage_code_on_welcome() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("blocked");
    std::fs::write(&path, b"sentinel").unwrap();
    for resumed in [false, true] {
        let result = welcome_files(vec![], Some(path.clone()), BTreeMap::new(), resumed);
        assert_eq!(result.err().unwrap().to_string(), "storage_failed");
    }
    assert_eq!(std::fs::read(&path).unwrap(), b"sentinel");
}

#[tokio::test]
async fn app_forwarding_limit_follows_the_admitted_identity_across_rooms_and_restarts() {
    let (mut session, mut socket, mut remote, mut state) = capture_projection_session().await;
    let root = tempfile::tempdir().unwrap();
    let mut parent = root.path().to_owned();
    while parent.as_os_str().len() < 270 {
        parent.push("nested-forwarding-settings");
    }
    std::fs::create_dir_all(&parent).unwrap();
    let directory = tempfile::tempdir_in(parent).unwrap();
    let session_id = session.live.as_ref().unwrap().session;
    state.channel.rooms[0].reading = true;
    session.state(state.clone(), &mut socket, BTreeSet::new()).await.unwrap();
    let (_commands, received) = mpsc::channel(1);
    let (publish, mut observed) = watch::channel(None);
    session.hosting = Some(Hosting {
        preparation: None,
        relay_capacity: Some(publish),
        directory: directory.path().into(), identity: (state.channel.id, state.sessions[0].user_id),
        commands: received, ready: watch::channel(None).0, desktop: None,
    });
    assert_eq!(Hosting::forwarding_limit(&session.hosting.as_ref().unwrap().directory).unwrap(), None);
    let saved = directory.path().join("forwarding-limit.json");
    std::fs::write(&saved, "nul").unwrap();
    session.forwarding_limit = Hosting::forwarding_limit(directory.path()).unwrap();
    let (answer, response) = oneshot::channel();
    session.relay_capacity(RelayCapacityRequest::Read {}, answer, Some(&mut socket)).await.unwrap();
    assert_eq!(response.await.unwrap().unwrap().relay_override, Some(0));
    let (answer, response) = oneshot::channel();
    session.relay_capacity(RelayCapacityRequest::Set { session_id: Uuid::new_v4(), capacity: None }, answer, Some(&mut socket)).await.unwrap();
    assert!(matches!(response.await.unwrap(), Err(code) if code == "app_context_changed"));
    assert_eq!(std::fs::read_to_string(&saved).unwrap(), "nul");
    assert!(!observed.has_changed().unwrap());
    for capacity in [Some(24), Some(0), None] {
        let (answer, response) = oneshot::channel();
        session.relay_capacity(RelayCapacityRequest::Set { session_id, capacity }, answer, Some(&mut socket)).await.unwrap();
        assert_eq!(response.await.unwrap().unwrap().relay_override, capacity);
        assert!(observed.has_changed().unwrap());
        assert_eq!(*observed.borrow_and_update(), session.relay_capacity_state());
        assert_eq!(Hosting::forwarding_limit(&session.hosting.as_ref().unwrap().directory).unwrap(), capacity);
        let frame = tokio::time::timeout(Duration::from_secs(2), remote.next()).await.unwrap().unwrap().unwrap();
        let request = piik_core::wire::Request::parse(frame.to_text().unwrap()).unwrap();
        assert!(matches!(request.command, Command::SetAppForwardingLimit { limit, .. } if limit == capacity));
        let frame = tokio::time::timeout(Duration::from_secs(2), remote.next()).await.unwrap().unwrap().unwrap();
        let request = piik_core::wire::Request::parse(frame.to_text().unwrap()).unwrap();
        assert!(matches!(request.command, Command::RelayCapacity { room_id, capacity: sent }
            if room_id == "target" && sent == capacity));
    }
    let (answer, response) = oneshot::channel();
    session.relay_capacity(RelayCapacityRequest::Set { session_id: Uuid::new_v4(), capacity: Some(24) }, answer, Some(&mut socket)).await.unwrap();
    assert!(matches!(response.await.unwrap(), Err(code) if code == "app_context_changed"));
    assert_eq!(Hosting::forwarding_limit(&session.hosting.as_ref().unwrap().directory).unwrap(), None);

    // Persistence fails before either the planner or the watch can see the proposed limit.
    std::fs::rename(&saved, directory.path().join("saved.json")).unwrap();
    std::fs::create_dir(&saved).unwrap();
    let before = session.relay_capacity_state();
    let (answer, response) = oneshot::channel();
    session.relay_capacity(RelayCapacityRequest::Set { session_id, capacity: Some(0) }, answer, None).await.unwrap();
    assert!(matches!(response.await.unwrap(), Err(code) if code == "storage_failed"));
    assert_eq!(session.relay_capacity_state(), before);
    assert!(!observed.has_changed().unwrap());
    std::fs::remove_dir(&saved).unwrap();

    session.live.as_mut().unwrap().room.disconnected();
    let (answer, response) = oneshot::channel();
    session.relay_capacity(RelayCapacityRequest::Set { session_id, capacity: Some(0) }, answer, None).await.unwrap();
    let offline = response.await.unwrap().unwrap();
    assert_eq!(offline.relay_override, Some(0));
    assert_eq!(*observed.borrow_and_update(), Some(offline));
    session.state(state, &mut socket, BTreeSet::new()).await.unwrap();
    assert!(!observed.has_changed().unwrap());
    session.release().await.unwrap();
    assert!(observed.has_changed().unwrap());
    assert!(observed.borrow().is_none());
}

#[tokio::test]
async fn room_file_failures_keep_the_sibling_on_the_same_session() -> Result<()> {
    let (mut session, mut socket, _remote, state) = capture_projection_session().await;
    let session_id = session.live.as_ref().unwrap().session;
    let profile = self_profile(&state, session_id);
    session.release().await?;
    let dir = tempfile::tempdir()?;
    let mut locked = None;
    for id in ["target", "offline"] {
        let path = dir.path().join(format!("{id}.sqlite"));
        let policy = RoomState::new(id.into(), id.into(), Default::default(), profile.id,
            RoomAccess::Public, false, None).map_err(anyhow::Error::msg)?;
        let host = HostedRoom::create(&path, policy)?;
        if id == "target" { locked = Some(host); }
        session.files.push(RoomFile { path, id: id.into(), name: String::new(), bootstrap: false });
    }
    session.files.push(RoomFile {
        path: dir.path().join("missing").join("create.sqlite"),
        id: "pending".into(), name: "New room".into(), bootstrap: false,
    });
    session.event(Event::Welcome {
        answers_every_request: true,
        connection_id: Uuid::new_v4(), version: piik_core::PRODUCT_VERSION,
        self_profile: profile, credential: "fixture".into(), session_id, state,
    }, &mut socket).await?;
    let binding_id = Uuid::new_v4();
    session.event(Event::HostBound { room_id: "offline".into(), binding_id }, &mut socket).await?;
    let request_id = session.opening["pending"].request_id.clone();
    let mut room = piik_core::StoredRoomHost::open(
        session.live.as_ref().unwrap().room.rooms["offline"]
            .source
            .as_ref()
            .unwrap(),
    )
    .unwrap()
    .summary();
    room.id = "domain-created".into();
    session.event(Event::Reply { room_id: None, request_id, result: ReplyResult::RoomCreated { room } }, &mut socket).await?;
    let live = session.live.as_ref().unwrap();
    assert_eq!(live.session, session_id);
    assert_eq!(live.room.rooms.len(), 1);
    assert_eq!(live.room.rooms["offline"].binding(), Some(binding_id));
    assert!(session.opening.is_empty());
    drop(locked);
    session.release().await
}

#[tokio::test]
async fn hosting_description_reports_only_admitted_owned_room_file_failures() -> Result<()> {
    for hosted_service in [false, true] {
        check_hosting_description_file_failures(hosted_service).await?;
    }
    Ok(())
}

async fn check_hosting_description_file_failures(hosted_service: bool) -> Result<()> {
    let (mut session, mut socket, _remote, mut state) = capture_projection_session().await;
    let session_id = session.live.as_ref().unwrap().session;
    let profile = self_profile(&state, session_id);
    session.release().await?;
    session.files.clear();
    let directory = tempfile::tempdir()?;
    let (_, commands) = mpsc::channel(1);
    session.hosting = Some(Hosting {
        preparation: None,
        relay_capacity: None,
        directory: directory.path().into(),
        identity: (state.channel.id, profile.id),
        commands,
        ready: watch::channel(None).0,
        desktop: None,
    });
    if hosted_service {
        state.channel.hosting_mode = piik_core::wire::HostingMode::Hosted;
        let (admission, mut requests) = mpsc::channel::<ServiceAdmission>(1);
        session.service_admission = Some(admission);
        tokio::spawn(async move {
            let (_, ack) = requests.recv().await.unwrap();
            ack.send(()).unwrap();
        });
    }
    let mut locked = None;
    for (id, copy, owned) in [
        ("target", false, true),
        ("duplicate", true, true),
        ("foreign", true, false),
        ("unadmitted", true, true),
        ("offline", false, true),
    ] {
        if !matches!(id, "target" | "offline" | "unadmitted") {
            let mut room = state.channel.rooms[1].clone();
            room.id = id.into();
            if owned {
                room.creator_id = profile.id;
            }
            state.channel.rooms.push(room);
        }
        let path = directory.path().join(format!("{id}.sqlite"));
        let creator = if hosted_service && id == "target" {
            state.channel.rooms[0].creator_id
        } else {
            profile.id
        };
        let policy = RoomState::new(id.into(), id.into(), Default::default(), creator,
            RoomAccess::Public, false, None).map_err(anyhow::Error::msg)?;
        let host = HostedRoom::create(&path, policy)?;
        if id == "target" {
            locked = Some(host);
        } else {
            drop(host);
        }
        if copy {
            std::fs::copy(path, directory.path().join(format!("{id}-copy.sqlite")))?;
        }
    }
    if !hosted_service {
        state.channel.rooms[0].creator_id = profile.id;
    }
    state.channel.rooms[1].creator_id = profile.id;
    std::fs::write(directory.path().join("unreadable.sqlite"), b"invalid database")?;
    session.event(Event::Welcome {
        answers_every_request: true,
        connection_id: Uuid::new_v4(), version: piik_core::PRODUCT_VERSION,
        self_profile: profile, credential: "fixture".into(), session_id, state: state.clone(),
    }, &mut socket).await?;
    let description = serde_json::to_value(session.hosting_description().unwrap())?;
    assert_eq!(description["roomIds"], json!(["offline"]));
    // The description lists its recorded reasons by room.
    let mut expected = vec![json!({"roomId": "duplicate", "reason": "ambiguous"})];
    if hosted_service {
        expected.push(json!({"roomId": "foreign", "reason": "ambiguous"}));
    }
    expected.push(json!({"roomId": "target", "reason": "in_use"}));
    assert_eq!(description["unavailable"], json!(expected));

    let admitted = state.clone();
    state.channel.rooms.retain(|room| room.id == "offline");
    session.event(Event::State { state }, &mut socket).await?;
    session.event(Event::State { state: admitted }, &mut socket).await?;
    let description = serde_json::to_value(session.hosting_description().unwrap())?;
    assert_eq!(description["roomIds"], json!(["offline"]));
    assert!(description.get("unavailable").is_none());
    drop(locked);
    session.release().await
}

#[tokio::test]
async fn capture_ended_drains_saturated_native_driver() -> Result<()> {
    let (mut session, mut socket, mut remote, mut state) = capture_projection_session().await;
    let live = session.live.as_mut().unwrap();
    let publication = Uuid::new_v4();
    state.publications.push(piik_core::wire::PublicationInfo {
        id: publication, session_id: live.session, user_id: state.sessions[0].user_id,
        room_id: "target".into(), kind: Kind::Screen, paused: false,
        audience: vec![], video_settings: None, screen: None,
    });
    live.room.snapshot.send_replace(Some(state));
    live.peers.close().await?;
    let (output, events) = mpsc::channel(64);
    live.events.commands = events;
    live.peers = NativePeers::new(live.session, vec![], output.clone());
    for _ in 0..64 {
        // A stale pair command still consumes a bounded output slot.
        output.try_send(NativeEvent::Command(Command::Unpublish {
            publication_id: Uuid::new_v4(), successor_watch_id: None,
        }))?;
    }
    let result = time::timeout(Duration::from_secs(2), async {
        live.peers.block_output_for_test(Command::Unpublish {
            publication_id: Uuid::new_v4(), successor_watch_id: None,
        }).await?;
        live.events.process(
            NativeEvent::CaptureEnded { publication_id: publication, error: None },
            &live.room, &live.peers, &session.pending_captures, &mut socket,
        ).await?;
        let message = remote.next().await.ok_or_else(|| anyhow!("missing unpublish"))??.into_text()?;
        let value: serde_json::Value = serde_json::from_str(&message)?;
        assert_eq!(value["publicationId"], publication.to_string());
        Ok::<_, anyhow::Error>(())
    }).await;
    live.peers.close().await?;
    result?
}

#[cfg(feature = "capture")]
#[tokio::test]
async fn capture_ended_preserves_replacement_and_audio_only() -> Result<()> {
    let (mut session, mut socket, mut remote, mut state) = capture_projection_session().await;
    let live = session.live.as_mut().unwrap();
    let video = Uuid::new_v4();
    let audio = Uuid::new_v4();
    let ended = Uuid::new_v4();
    for id in [video, audio, ended] {
        state.publications.push(piik_core::wire::PublicationInfo {
            id, session_id: live.session, user_id: state.sessions[0].user_id,
            room_id: "target".into(), kind: Kind::Screen, paused: false,
            audience: vec![], video_settings: None, screen: None,
        });
    }
    live.room.snapshot.send_replace(Some(state));
    for (publication_id, audio_only) in [(video, false), (audio, true)] {
        live.peers.install_capture_fixture(CaptureScope {
            publication_id, room_id: "target".into(), binding_id: Uuid::new_v4(),
        }, audio_only).await?;
    }
    let result = time::timeout(Duration::from_secs(2), async {
        for publication_id in [video, audio, ended] {
            live.events.process(
                NativeEvent::CaptureEnded { publication_id, error: None },
                &live.room, &live.peers, &session.pending_captures, &mut socket,
            ).await?;
        }
        let message = remote.next().await.ok_or_else(|| anyhow!("missing unpublish"))??.into_text()?;
        let value: serde_json::Value = serde_json::from_str(&message)?;
        assert_eq!(value["publicationId"], ended.to_string());
        Ok::<_, anyhow::Error>(())
    }).await;
    live.peers.close().await?;
    result?
}

#[cfg(all(feature = "capture", target_os = "windows"))]
#[tokio::test]
async fn retained_source_republishes_only_after_current_writer_confirmation() -> Result<()> {
    for end in ["confirmed", "done_first", "lost_reply", "room_denied", "offline_stop", "stop_before_publish_reply", "same_session"] {
        let (mut session, mut socket, mut remote, mut state) = capture_projection_session().await;
        let old = session.live.as_ref().unwrap().session;
        let old_pub = Uuid::new_v4();
        let binding = capture_binding(&state, "target").unwrap();
        let publication = piik_core::wire::PublicationInfo {
            id: old_pub, session_id: old, room_id: "target".into(), user_id: state.sessions[0].user_id,
            kind: Kind::Screen, video_settings: None, paused: false, audience: vec![],
            screen: Some(piik_core::wire::ScreenInfo { predecessor: None, direct_limit: None, source: Default::default(), title: None }),
        };
        let mut fixture = session.live.as_ref().unwrap().peers.selected_fixture(CaptureScope {
            publication_id: old_pub, room_id: "target".into(), binding_id: binding,
        }, CaptureLifetime::PageControl).await?;
        let baseline_pub = Uuid::new_v4();
        let baseline = session.live.as_ref().unwrap().peers.selected_fixture(CaptureScope {
            publication_id: baseline_pub, room_id: "target".into(), binding_id: binding,
        }, CaptureLifetime::NetworkSession).await?;
        state.publications.push(piik_core::wire::PublicationInfo { id: baseline_pub, ..publication.clone() });
        state.publications.push(publication.clone());
        session.event(Event::State { state: state.clone() }, &mut socket).await?;
        session.release_network().await?;
        assert!(session.live.is_none() && !fixture.control.is_stopped());
        assert!(baseline.control.is_stopped());
        if end == "offline_stop" { fixture.control.stop(); }
        let fresh = if end == "same_session" { old } else { Uuid::new_v4() };
        state.sessions.iter_mut().find(|s| s.id == old).unwrap().id = fresh;
        state.publications.clear();
        state.channel.rooms[0].delivery.as_mut().unwrap().binding_id = Uuid::new_v4();
        session.event(Event::Welcome { answers_every_request: true, connection_id: Uuid::new_v4(), version: PRODUCT_VERSION,
            self_profile: self_profile(&state, fresh), credential: "fixture".into(), session_id: fresh, state: state.clone(),
        }, &mut socket).await?;
        if end == "offline_stop" {
            assert!(session.pending_captures.is_empty());
            fixture.ended.await?.map_err(anyhow::Error::msg)?;
        } else {
            let next = session.pending_captures.keys().next().unwrap().clone();
            let result = if end == "room_denied" { ReplyResult::Error { code: "room_access_required".into() } } else { ReplyResult::Done };
            session.event(Event::Reply { request_id: next, room_id: Some("target".into()), result }, &mut socket).await?;
            if end == "room_denied" {
                assert!(fixture.control.is_stopped());
                fixture.ended.await?.map_err(anyhow::Error::msg)?;
                assert!(session.pending_captures.is_empty());
            } else {
                let (request, pending) = session.pending_captures.iter().next().unwrap();
                let request = request.clone();
                let new_pub = pending.publication_id();
                assert_eq!(new_pub == old_pub, end == "same_session");
                time::timeout(Duration::from_secs(2), async {
                    loop {
                        let frame = remote.next().await.ok_or_else(|| anyhow!("missing publish"))??;
                        let value: serde_json::Value = serde_json::from_str(frame.to_text()?)?;
                        if value["requestId"] != request { continue; }
                        assert_eq!(value["type"], "publish");
                        assert_eq!(value["publication"]["id"], new_pub.to_string());
                        assert_eq!(value["publication"]["videoSettings"]["strictCodec"], "vp8");
                        if end == "same_session" {
                            assert!(value["publication"].get("previousId").is_none());
                        } else {
                            assert_eq!(value["publication"]["previousId"], old_pub.to_string());
                        }
                        return Ok::<_, anyhow::Error>(());
                    }
                }).await??;
                state.publications.push(piik_core::wire::PublicationInfo {
                    id: new_pub, session_id: fresh, video_settings: fixture.control.publication_settings(), ..publication
                });
                let epoch = std::time::Instant::now();
                let frame = |byte: u8, keyframe| crate::EncodedFrame {
                    bytes: vec![byte], vp8: None, keyframe, presentation_time: epoch + Duration::from_millis(byte.into()),
                };
                fixture.feed.write(frame(1, true));
                let requests = fixture.feed.requests();
                let before = *requests.borrow();
                let done = Event::Reply { request_id: request, room_id: Some("target".into()), result: ReplyResult::Done };
                match end {
                    "stop_before_publish_reply" => {
                        session.event(Event::State { state }, &mut socket).await?;
                        fixture.control.stop();
                        session.reap_stopped_captures().await;
                        fixture.ended.await?.map_err(anyhow::Error::msg)?;
                        session.event(done, &mut socket).await?;
                        time::timeout(Duration::from_secs(2), async {
                            loop {
                                let frame = remote.next().await.ok_or_else(|| anyhow!("missing unpublish"))??;
                                let value: serde_json::Value = serde_json::from_str(frame.to_text()?)?;
                                if value["type"] == "unpublish" {
                                    assert_eq!(value["publicationId"], new_pub.to_string());
                                    return Ok::<_, anyhow::Error>(());
                                }
                            }
                        }).await??;
                        session.release().await?;
                        continue;
                    }
                    "done_first" => {
                        session.event(done, &mut socket).await?;
                        assert!(fixture.changed.borrow().is_none() && session.pending_captures.is_empty());
                        session.event(Event::State { state }, &mut socket).await?;
                    }
                    "lost_reply" => {
                        session.fail_pending_requests("disconnected");
                        session.event(Event::Welcome { answers_every_request: true, connection_id: Uuid::new_v4(), version: PRODUCT_VERSION,
                            self_profile: self_profile(&state, fresh), credential: "fixture".into(), session_id: fresh, state }, &mut socket).await?;
                        assert!(session.pending_captures.is_empty());
                    }
                    _ => {
                        session.event(Event::State { state }, &mut socket).await?;
                        assert!(fixture.changed.borrow().is_none());
                        session.event(done, &mut socket).await?;
                    }
                }
                assert_eq!(fixture.changed.borrow_and_update().as_ref().unwrap().scope.publication_id, new_pub);
                assert!(!fixture.control.is_stopped());
                assert!(*requests.borrow() > before);
                let receiver = fixture.feed.subscribe();
                fixture.feed.write(frame(2, false));
                assert!(futures_util::poll!(Box::pin(receiver.recv())).is_pending());
                fixture.feed.write(frame(3, true));
                assert_eq!(receiver.recv().await.unwrap().bytes, [3]);
            }
        }
        session.release().await?;
    }
    Ok(())
}

#[tokio::test]
async fn offline_diagnostics_share_local_capacity_until_room_delivery() -> Result<()> {
    let (mut session, _socket, _remote, _) = capture_projection_session().await;
    let slots = Arc::new(tokio::sync::Semaphore::new(1));
    session.local_slots = Some(slots.clone());
    session.live.as_mut().unwrap().room.rooms.reserve("probe", Uuid::new_v4());
    let (first, response) = oneshot::channel();
    HostCommand::LocalDiagnostics(first).unavailable(&mut session).await?;
    let first = response.await?;
    assert_eq!(slots.available_permits(), 0);
    let (second, response) = oneshot::channel();
    HostCommand::LocalDiagnostics(second).unavailable(&mut session).await?;
    assert_eq!(response.await?.snapshot["partial"], true);
    drop(first);
    session.release().await?;
    assert_eq!(slots.available_permits(), 1);
    Ok(())
}
