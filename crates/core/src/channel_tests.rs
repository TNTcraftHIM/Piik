use crate::identity::PeerCapabilities;
use super::*;

#[test]
fn profile_updates_only_reach_sessions_with_the_member_in_their_directory() {
    use serde_json::json;
    let mut site = crate::Authority::new("owner".into(), vec![]).unwrap();
    site.set_hosting_mode(HostingMode::Lightweight);
    site.set_room_creation_policy(RoomCreationPolicy::InviteOnly);
    site.set_room_scoped_presence(true);
    let mut join = |credential: Option<&str>, form: SnapshotForm, minor| {
        let socket = Uuid::new_v4();
        let request = json!({"type":"join","name":"Guest","major":crate::PRODUCT_VERSION.major,
            "minor":minor,"credential":credential,"snapshotForm":form});
        let events = site.handle(socket, Request::parse(&request.to_string()).unwrap(), 0).events;
        events.into_iter().find_map(|(_, event)| match event {
            Event::Welcome { session_id, self_profile, credential, .. } =>
                Some((socket, session_id, self_profile.id, credential)),
            Event::ConversationWelcome { session_id, self_profile, credential, .. } =>
                Some((socket, session_id, self_profile.id, credential)),
            _ => None,
        }).unwrap()
    };
    let current = crate::PRODUCT_VERSION.minor;
    let (socket, page, user, token) = join(None, SnapshotForm::Full, current);
    let (app, _, _, _) = join(Some(&token), SnapshotForm::Full, 0);
    let (writer, host, creator, _) = join(None, SnapshotForm::Full, current);
    let (observer, _, _, _) = join(None, SnapshotForm::Full, current);
    let (reader, _, reader_id, _) = join(None, SnapshotForm::Full, current);
    join(Some(&token), SnapshotForm::Conversation, current);
    let mut policy = crate::RoomState::new("room".into(), "Room".into(), Default::default(),
        creator, RoomAccess::Private, true, None).unwrap();
    policy.grants.extend([user, reader_id]);

    // The host knows the grant before the room has a view for the member.
    let project = |site: &mut crate::Authority, policy: &crate::RoomState, include: bool| {
        let endpoints = site.channel.identity.endpoints_for(|s| s.user_id != user || (include && s.id == page));
        let projection = crate::RoomRuntime::new(policy.clone()).projection(&endpoints, site.channel.identity.owner_id);
        let summary = projection.summary.clone();
        let mut room = RemoteRoom::restored(summary.clone());
        room.bind(host, writer, summary.clone(), None);
        room.apply_output(1, projection, Some(&site.channel.identity));
        site.channel.remote.insert(summary.id.clone(), room);
    };
    let update = |site: &mut crate::Authority, mut cmd: Value, expected: &[Uuid]| {
        let before = site.channel.identity.users[&user].version.clone();
        cmd["type"] = json!("set_profile");
        cmd["requestId"] = json!("edit");
        let fx = site.handle(socket, Request::parse(&cmd.to_string()).unwrap(), 1);
        let saved = &site.channel.identity.users[&user];
        assert_eq!(saved.version != before, !expected.is_empty());
        assert!(matches!(fx.events.last(), Some((id, Event::Reply { result: ReplyResult::Done, .. })) if *id == socket));
        let mut delivered = BTreeSet::new();
        for (to, event) in &fx.events[..fx.events.len() - 1] {
            let Event::State { state } = event else { panic!("unexpected profile event") };
            assert!(delivered.insert(*to));
            assert!(state.users.iter().any(|u| u.id == user && u.name == saved.name && u.version == saved.version));
            let id = site.session_for_connection(*to).unwrap();
            assert_eq!(serde_json::to_vec(state).unwrap(), serde_json::to_vec(&site.channel.snapshot(id)).unwrap());
        }
        assert_eq!(delivered, expected.iter().copied().collect());
        assert_eq!(fx.checkpoint.is_some(), !expected.is_empty());
    };
    project(&mut site, &policy, false);
    update(&mut site, json!({"name":"Granted"}), &[socket, app, writer]);
    project(&mut site, &policy, true);
    update(&mut site, json!({"name":"Visible"}), &[socket, app, writer, reader]);
    update(&mut site, json!({"name":"Visible"}), &[]);
    update(&mut site, json!({"avatar":"data:image/png;base64,iVBORw0KGgo="}), &[socket, app, writer, reader]);
    assert_eq!(site.channel.identity.users[&user].name, "Visible");
    policy.grants.remove(&user);
    project(&mut site, &policy, false);
    update(&mut site, json!({"avatar":null}), &[socket, app]);
    site.set_room_scoped_presence(false);
    update(&mut site, json!({"name":"Listed"}), &[socket, app, writer, observer, reader]);
}

#[test]
fn retiring_a_reserved_room_under_scoped_presence_updates_the_site_owner() {
    use serde_json::json;
    let mut site = crate::Authority::new("owner".into(), vec![]).unwrap();
    site.set_hosting_mode(HostingMode::Lightweight);
    site.set_room_creation_policy(RoomCreationPolicy::InviteOnly);
    site.set_room_scoped_presence(true);
    site.set_standby_scope(crate::StandbyScope::Room);
    assert!(site.channel.room_scoped_presence());
    assert!(site.channel.can_scope_presence());

    let mut join = |owner_key: Option<&str>| {
        let socket = Uuid::new_v4();
        let request = json!({"type":"join","name":"Member","ownerKey":owner_key,
            "major":crate::PRODUCT_VERSION.major,"minor":crate::PRODUCT_VERSION.minor});
        let events = site.handle(socket, Request::parse(&request.to_string()).unwrap(), 0).events;
        let session_id = events.into_iter().find_map(|(_, event)| match event {
            Event::Welcome { session_id, .. } => Some(session_id),
            _ => None,
        }).unwrap();
        (socket, session_id)
    };
    let (owner_socket, owner_session) = join(Some("owner"));
    let (creator_socket, creator_session) = join(None);
    let (bystander_socket, _bystander_session) = join(None);

    let mut policy = crate::RoomState::new("draft".into(), "Draft".into(), Default::default(),
        site.channel.identity.sessions[&creator_session].user_id, RoomAccess::Private, true, None).unwrap();
    policy.hidden = true;
    let settings = crate::host::RoomSummary::from_policy(&policy).creation_settings();
    let create = json!({"type":"create_room","requestId":"r1","room":settings});
    let created = site.handle(creator_socket, Request::parse(&create.to_string()).unwrap(), 1);
    let room_id = created.events.iter().find_map(|(_, event)| match event {
        Event::Reply { result: ReplyResult::RoomCreated { room }, .. } => Some(room.id.clone()),
        _ => None,
    }).unwrap();
    assert!(site.channel.snapshot(owner_session).channel.managed_room_ids.contains(&room_id));

    let leave = json!({"type":"leave"});
    let fx = site.handle(creator_socket, Request::parse(&leave.to_string()).unwrap(), 2);
    let owner_state = fx.events.iter().find_map(|(to, event)| match event {
        Event::State { state } if *to == owner_socket => Some(state),
        _ => None,
    }).expect("site owner receives state update when an uncommitted reservation retires");
    assert!(!owner_state.channel.managed_room_ids.contains(&room_id));
    assert!(
        !fx.events.iter().any(|(to, _)| *to == bystander_socket),
        "unrelated member must not receive scoped presence update"
    );
}

#[test]
fn broadcast_matches_personal_directory_for_active_reserved_and_offline_rooms() {
    use serde_json::json;
    let mut authority = crate::Authority::new("owner".into(), vec![]).unwrap();
    authority.set_hosting_mode(HostingMode::Lightweight);
    authority.set_room_creation_policy(RoomCreationPolicy::InviteOnly);
    let sessions = [Some("owner"), None, None].map(|key| {
        let connection = Uuid::new_v4();
        let request = json!({"type":"join","name":"Friend","major":crate::PRODUCT_VERSION.major,
            "minor":crate::PRODUCT_VERSION.minor,"ownerKey":key,"canUsePeerTransport":true});
        authority.handle(connection, Request::parse(&request.to_string()).unwrap(), 0);
        authority.channel.identity.session_for_connection(connection).unwrap()
    });
    let channel = &mut authority.channel;
    let [owner, creator, reader] = sessions;
    let mut recovering = channel.identity.sessions[&reader].clone();
    recovering.id = Uuid::new_v4();
    recovering.connection = None;
    recovering.disconnected_at = Some(1);
    let other_device = recovering.id;
    channel.identity.sessions.insert(other_device, recovering);
    for (id, session) in [("a", creator), ("b", owner), ("c", reader), ("d", creator), ("e", reader)] {
        let summary = RoomSummary {
            id: id.into(), name: id.into(), icon: RoomIcon::default(),
            creator_id: channel.identity.sessions[&session].user_id,
            access: RoomAccess::Private, hidden: true, has_password: false,
            voice_bitrate: crate::DEFAULT_VOICE_BITRATE, relay_capacity: None,
        };
        let mut room = RemoteRoom::restored(summary.clone());
        if id == "c" {
            let policy = crate::RoomState::new(id.into(), id.into(), Default::default(),
                summary.creator_id, RoomAccess::Private, true, None).unwrap();
            let projection = crate::RoomRuntime::new(policy)
                .projection(&channel.identity.endpoints(), channel.identity.owner_id);
            room.bind(session, channel.identity.sessions[&session].connection.unwrap(), summary, None);
            room.apply_output(1, projection, Some(&channel.identity));
            // A creator can appear in both the retained and live reader sets.
            assert!(room.directory_sessions().filter(|id| **id == session).count() >= 2);
        }
        if id == "e" { room.reserve_for(session); }
        channel.remote.insert(id.into(), room);
    }
    for scoped in [true, false] {
        channel.room_scoped_presence = scoped;
        // A profile edit from a conversation-only client can have no full-state recipients.
        let empty = channel.broadcast_directory(std::iter::empty());
        assert!(empty.shared.is_empty() && empty.by_user.is_empty());
        let directory = channel.broadcast_directory(channel.identity.sessions.values().map(|s| s.user_id));
        let candidates = |id: Uuid| directory.for_user(channel.identity.sessions[&id].user_id)
            .iter().map(|room| room.summary().id.clone()).collect::<Vec<_>>();
        assert_eq!(candidates(creator), if scoped { vec!["a", "d"] } else { vec!["a", "c", "d"] });
        assert_eq!(candidates(reader), ["c", "e"]);
        let reader_id = channel.identity.sessions[&reader].user_id;
        let only_reader = channel.broadcast_directory([reader_id, reader_id].into_iter());
        assert_eq!(only_reader.by_user.len(), 1);
        if scoped {
            let expected = BTreeSet::from([reader, other_device]);
            assert_eq!(only_reader.by_user[&reader_id].sessions, expected.iter().copied().collect::<Vec<_>>());
            let rows = channel.session_rows(channel.presence(reader), Some(&only_reader), |session| session.id);
            assert!(rows.contains(&other_device));
            assert_eq!(rows, channel.session_rows(channel.presence(reader), None, |session| session.id));
        }
        assert_eq!(only_reader.for_user(reader_id).iter().map(|room| room.summary().id.as_str())
            .collect::<Vec<_>>(), ["c", "e"]);
        let creator_id = channel.identity.sessions[&creator].user_id;
        assert!(!only_reader.by_user.contains_key(&creator_id));
        let reader_session = &channel.identity.sessions[&reader];
        assert_eq!(serde_json::to_vec(&channel.broadcast_event(reader_session, &only_reader)).unwrap(),
            serde_json::to_vec(&channel.broadcast_event(reader_session, &directory)).unwrap());
        for session in channel.identity.sessions.values() {
            for form in [SnapshotForm::Full, SnapshotForm::Conversation] {
                let mut recipient = session.clone();
                recipient.snapshot_form = form;
                let direct = channel.state_event(session.id, form, channel.remote.values());
                assert_eq!(serde_json::to_vec(&channel.broadcast_event(&recipient, &directory)).unwrap(),
                    serde_json::to_vec(&direct).unwrap());
            }
        }
    }
}

#[test]
fn paused_rooms_release_the_projection_and_preserve_only_confirmed_directory_access() {
    let mut site = crate::Authority::new("owner".into(), vec![]).unwrap();
    site.set_hosting_mode(HostingMode::Lightweight);
    site.set_room_creation_policy(RoomCreationPolicy::InviteOnly);
    site.set_room_scoped_presence(true);
    let mut join = || {
        let socket = Uuid::new_v4();
        let request = serde_json::json!({"type":"join","name":"Guest",
            "major":crate::PRODUCT_VERSION.major,"minor":crate::PRODUCT_VERSION.minor});
        site.handle(socket, Request::parse(&request.to_string()).unwrap(), 0);
        let session = site.session_for_connection(socket).unwrap();
        (socket, session, site.channel.identity.sessions[&session].user_id)
    };
    let (writer, host, creator) = join();
    let (_, reader, user) = join();
    let (_, pending, other) = join();
    let (_, outsider, _) = join();
    let channel = &mut site.channel;
    let mut policy = crate::RoomState::new("room".into(), "Room".into(), Default::default(),
        creator, RoomAccess::Private, true, None).unwrap();
    policy.grants.extend([user, other]);
    let runtime = crate::RoomRuntime::new(policy);
    let project = |endpoints: &_| runtime.projection(endpoints, channel.identity.owner_id);
    let all = project(&channel.identity.endpoints());
    let summary = all.summary.clone();
    let mut room = RemoteRoom::restored(summary.clone());
    room.bind(host, writer, summary.clone(), None);
    room.apply_output(1, all, Some(&channel.identity));
    // The writer still lists the second grant, but its latest projection
    // does not yet include a readable view for that device.
    let partial = project(&channel.identity.endpoints_for(|s| s.id != pending));
    room.apply_output(2, partial, Some(&channel.identity));
    room.pause(OfflineReason::Stopped);
    assert!(room.projection().is_none());
    channel.remote.insert(summary.id.clone(), room);
    let check = |channel: &Channel, session, read| {
        let state = channel.snapshot(session);
        let row = &state.channel.rooms[0];
        assert_eq!(row.reads(), read);
        assert!(!row.available && row.delivery.is_none() && row.members.is_none());
        let directory = channel.broadcast_directory([channel.identity.sessions[&session].user_id].into_iter());
        for form in [SnapshotForm::Full, SnapshotForm::Conversation] {
            let mut recipient = channel.identity.sessions[&session].clone();
            recipient.snapshot_form = form;
            let direct = channel.state_event(session, form, channel.remote.values());
            assert_eq!(serde_json::to_vec(&channel.broadcast_event(&recipient, &directory)).unwrap(),
                serde_json::to_vec(&direct).unwrap());
        }
    };
    check(channel, reader, true);
    check(channel, pending, false);
    assert!(channel.snapshot(outsider).channel.rooms.is_empty());
    let mut retired = channel.remote["room"].clone();
    let mut replies = Vec::new();
    retired.retire_session(reader, user, false, OfflineReason::Disconnected, &mut replies);
    assert!(!retired.creator_only());
    retired.retire_session(pending, other, false, OfflineReason::Disconnected, &mut replies);
    retired.retire_session(host, creator, false, OfflineReason::Disconnected, &mut replies);
    assert!(replies.is_empty());
    assert!(retired.creator_only());
    channel.remote.get_mut("room").unwrap().bind(host, writer, summary.clone(), None);
    check(channel, reader, false);
    check(channel, pending, false);
    // A second reload retains only the same already-confirmed offline rows.
    channel.remote.get_mut("room").unwrap().pause(OfflineReason::Stopped);
    check(channel, reader, false);
    check(channel, pending, false);
    assert!(channel.snapshot(outsider).channel.rooms.is_empty());
    let mut changed = summary.clone();
    changed.name = "Changed".into();
    let room = channel.remote.get_mut("room").unwrap();
    room.bind(host, writer, changed, None);
    room.pause(OfflineReason::Stopped);
    assert!(channel.snapshot(reader).channel.rooms.is_empty());
    assert!(channel.snapshot(pending).channel.rooms.is_empty());
    let room = channel.remote.get_mut("room").unwrap();
    room.bind(host, writer, summary, None);
    room.apply_output(1, project(&channel.identity.endpoints()), Some(&channel.identity));
    room.pause(OfflineReason::Stopped);
    check(channel, reader, true);
    channel.remote.get_mut("room").unwrap().pause_and_forget_readers(OfflineReason::Replaced);
    assert!(channel.snapshot(reader).channel.rooms.is_empty());
}

#[test]
fn switching_host_checks_the_active_writer_and_preserves_private_room_state() {
    use crate::host::ServiceEndpoint;
    use HostingModeChange::*;
    let mut authority = crate::Authority::new("owner".into(), vec![]).unwrap();
    let [writer, page] = std::array::from_fn(|_| {
        let socket = Uuid::new_v4();
        let join = serde_json::json!({"type":"join","name":"Owner","ownerKey":"owner",
            "major":crate::PRODUCT_VERSION.major,"minor":crate::PRODUCT_VERSION.minor});
        authority.handle(socket, Request::parse(&join.to_string()).unwrap(), 0);
        ServiceEndpoint { connection_id: socket, session_id: authority.session_for_connection(socket).unwrap() }
    });
    let status = |site: &crate::Authority| site.channel.snapshot(page.session_id).channel.hosting_mode_change;
    let change = |site: &mut crate::Authority| site.handle(page.connection_id,
        Request::parse(r#"{"type":"set_hosting_mode","mode":"hosted","requestId":"switch"}"#).unwrap(), 1);
    assert_eq!(status(&authority), None);
    assert!(matches!(change(&mut authority).events.as_slice(), [(_, Event::Reply {
        result: ReplyResult::Error { code }, ..
    })] if code == "forbidden"));
    authority.set_room_writer(writer).unwrap();
    assert_eq!(status(&authority), Some(Available));
    authority.set_room_creation_policy(RoomCreationPolicy::InviteOnly);
    authority.set_room_scoped_presence(true);
    assert_eq!(status(&authority), Some(RoomPresence));
    let rejected = change(&mut authority);
    assert!(rejected.checkpoint.is_none());
    assert!(matches!(rejected.events.as_slice(), [(_, Event::Reply {
        result: ReplyResult::Error { code }, ..
    })] if code == "hosting_mode_unavailable"));
    assert!(authority.channel.room_scoped_presence());
    authority.set_room_scoped_presence(false);
    authority.channel.restorable_rooms.insert("former".into(), Uuid::new_v4());
    assert_eq!(status(&authority), Some(RoomStorage));
    authority.channel.restorable_rooms.clear();
    authority.reserve_bootstrap_rooms(writer, &[("living", "Living room")]).unwrap();
    assert_eq!(status(&authority), Some(RoomBusy));
    authority.cancel_reservation(writer.session_id, "living", &mut crate::Effects::default());
    let policy = crate::RoomState::new("own".into(), "Owner".into(), Default::default(),
        authority.identity().1, RoomAccess::Private, true, None).unwrap();
    let projection = crate::RoomRuntime::new(policy).projection(&BTreeMap::new(), Uuid::nil());
    for endpoint in [page, writer] {
        let binding = Binding::for_test(Uuid::new_v4(), endpoint.session_id, endpoint.connection_id, 1, 1);
        authority.channel.remote.insert("own".into(), RemoteRoom::hosted_for_test(binding, projection.clone()));
        if endpoint == page { assert_eq!(status(&authority), Some(RoomStorage)); }
    }
    let changed = change(&mut authority);
    assert!(changed.checkpoint.is_some());
    assert!(changed.events.iter().any(|(to, event)| *to == writer.connection_id && matches!(event,
        Event::HostInput { input, .. } if input.hosting_mode == HostingMode::Hosted && matches!(input.action, HostAction::Sync))));
    assert!(change(&mut authority).checkpoint.is_none());
    authority.channel.pending_room_deletions.insert("removing".into(), authority.identity().1);
    assert_eq!(status(&authority), Some(RoomBusy));
    authority.channel.pending_room_deletions.clear();
    authority.disconnect(writer.connection_id, 2);
    assert_eq!(status(&authority), Some(WriterOffline));
}

#[test]
fn only_the_registered_lightweight_writer_skips_other_owners_inventory() {
    use crate::host::ServiceEndpoint;
    let mut authority = crate::Authority::new("owner".into(), vec![]).unwrap();
    authority.set_hosting_mode(HostingMode::Lightweight);
    authority.set_room_creation_policy(RoomCreationPolicy::InviteOnly);
    authority.set_room_scoped_presence(true);
    let [service, page, guest] = [Some("owner"), Some("owner"), None].map(|key| {
        let socket = Uuid::new_v4();
        let request = serde_json::json!({"type":"join","name":"Guest","major":crate::PRODUCT_VERSION.major,
            "minor":crate::PRODUCT_VERSION.minor,"ownerKey":key,"canUsePeerTransport":true});
        authority.handle(socket, Request::parse(&request.to_string()).unwrap(), 0);
        ServiceEndpoint { connection_id: socket,
            session_id: authority.channel.identity.session_for_connection(socket).unwrap() }
    });
    authority.set_room_writer(service).unwrap();
    let channel = &mut authority.channel;
    for (id, creator, reserved) in [("own", service, false), ("seed", service, true), ("hidden", guest, false)] {
        let mut room = RemoteRoom::restored(RoomSummary {
            id: id.into(), name: id.into(), icon: RoomIcon::default(),
            creator_id: channel.identity.sessions[&creator.session_id].user_id,
            access: RoomAccess::Private, hidden: true, has_password: false,
            voice_bitrate: crate::DEFAULT_VOICE_BITRATE, relay_capacity: None,
        });
        if reserved { room.reserve_for(creator.session_id); }
        channel.remote.insert(id.into(), room);
    }
    channel.restorable_rooms.insert("left".into(), channel.identity.sessions[&guest.session_id].user_id);
    let expected = channel.snapshot(page.session_id);
    assert_eq!(expected.channel.managed_room_ids, ["hidden", "own", "seed", "left"]);
    assert!(expected.channel.removable_rooms.iter().any(|row| row.id == "hidden"));
    let own = channel.snapshot(service.session_id);
    assert_eq!(own.channel.managed_room_ids, ["own", "seed"]);
    assert!(own.channel.removable_rooms.is_empty());
    assert!(own.channel.rooms.iter().any(|row| row.id == "own"));
    assert_eq!(own.channel.can, expected.channel.can);
    assert!(channel.snapshot(guest.session_id).channel.managed_room_ids.is_empty());
    for (endpoint, state) in [(service, own), (page, expected)] {
        let session = &channel.identity.sessions[&endpoint.session_id];
        let direct = Event::State { state };
        let directory = channel.broadcast_directory(std::iter::once(session.user_id));
        assert_eq!(serde_json::to_vec(&channel.broadcast_event(session, &directory)).unwrap(),
            serde_json::to_vec(&direct).unwrap());
    }
    // A resumed socket has no service role before its own registration.
    channel.identity.sessions.get_mut(&service.session_id).unwrap().connection = Some(Uuid::new_v4());
    assert_eq!(channel.snapshot(service.session_id).channel.managed_room_ids.len(), 4);
    channel.identity.sessions.get_mut(&service.session_id).unwrap().connection = Some(service.connection_id);
    channel.hosting_mode = HostingMode::Hosted;
    assert_eq!(channel.snapshot(service.session_id).channel.managed_room_ids.len(), 4);
    channel.hosting_mode = HostingMode::Lightweight;

    // The service joins before its socket is registered. Paging changes only the
    // removal list, including when the same session returns on another socket.
    let mut resume = None::<Uuid>;
    for now in [1, 2] {
        let socket = Uuid::new_v4();
        let request = serde_json::json!({
            "type":"join", "name":"Owner", "ownerKey":"owner", "sessionId":resume,
            "major":crate::PRODUCT_VERSION.major, "minor":crate::PRODUCT_VERSION.minor,
            "canPageRoomRemovals":true
        });
        let effects = authority.handle(socket, Request::parse(&request.to_string()).unwrap(), now);
        let (session_id, state) = effects.events.into_iter().find_map(|(to, event)| match event {
            Event::Welcome { session_id, state, .. } if to == socket => Some((session_id, state)),
            _ => None,
        }).expect("service Welcome");
        if let Some(previous) = resume { assert_eq!(session_id, previous); }
        assert_eq!(state.channel.managed_room_ids, ["hidden", "own", "seed", "left"]);
        assert!(state.channel.removable_rooms.is_empty());
        assert_eq!(state.channel.removable_room_count, Some(2));
        assert!(!state.channel.rooms.iter().any(|room| room.id == "hidden"));
        authority.set_room_writer(ServiceEndpoint { connection_id: socket, session_id }).unwrap();
        let registered = authority.channel.snapshot(session_id);
        assert_eq!(registered.channel.managed_room_ids, ["own", "seed"]);
        assert!(registered.channel.removable_room_count.is_none());
        resume = Some(session_id);
    }
    let remove = serde_json::json!({"type":"delete_room","roomId":"hidden","deleteData":false});
    authority.handle(page.connection_id, Request::parse(&remove.to_string()).unwrap(), 3);
    assert_eq!(authority.channel.snapshot(page.session_id).channel.managed_room_ids, ["own", "seed", "left"]);
}

#[test]
fn ambiguous_room_code_never_routes_to_the_first_matching_writer() {
    let mut authority = crate::Authority::new("owner".into(), vec![]).unwrap();
    authority.channel.id = Uuid::from_u128(1);
    let connection = Uuid::new_v4();
    let request = serde_json::json!({"type":"join","name":"Host","major":crate::PRODUCT_VERSION.major,
        "minor":crate::PRODUCT_VERSION.minor,"ownerKey":"owner"});
    authority.handle(connection, Request::parse(&request.to_string()).unwrap(), 0);
    let channel = &mut authority.channel;
    let session = channel.identity.session_for_connection(connection).unwrap();
    let creator = channel.identity.sessions[&session].user_id;
    // These different room identities both reduce to 040970 in this channel.
    for id in ["example-592", "example-1160"] {
        let policy = crate::RoomState::new(id.into(), id.into(), Default::default(), creator,
            RoomAccess::Public, false, None).unwrap();
        let projection = crate::RoomRuntime::new(policy).projection(&BTreeMap::new(), Uuid::nil());
        let binding = Binding::for_test(Uuid::new_v4(), session, connection, 1, 1);
        channel.remote.insert(id.into(), RemoteRoom::hosted_for_test(binding, projection));
        if id == "example-592" {
            assert!(matches!(channel.issue_room_code(session, id),
                Ok(ReplyResult::RoomCode { code, .. }) if code == "040970"));
        }
    }
    assert!(matches!(channel.issue_room_code(session, "example-592"), Err("room_code_ambiguous")));
    assert!(matches!(channel.resolve_room_code(40970), Err("room_code_ambiguous")));
    let attempt = |now| RequestContext { connection, session_id: session, request_id: None, now };
    // A collision spends a miss and leaves the last slot to another member.
    for _ in 1..ROOM_CODE_MISSES {
        assert!(matches!(channel.enter_room_code(attempt(5), "040970", None), Err("room_code_ambiguous")));
    }
    assert!(matches!(channel.enter_room_code(attempt(6), "040970", None), Err("rate_limited")));
    // Reading the current code is independent of the entry limit.
    channel.remote.remove("example-1160");
    assert!(channel.issue_room_code(session, "example-592").is_ok());
    assert!(channel.enter_room_code(attempt(5 + ROOM_CODE_REFILL_MS), "040970", None).is_ok());
}

#[test]
fn malformed_confirmation_replies_to_the_readers_request() {
    use serde_json::json;
    let mut authority = crate::Authority::new("owner".into(), vec![]).unwrap();
    let writer = Uuid::new_v4();
    let reader = Uuid::new_v4();
    let [writer_session, reader_session] = [writer, reader].map(|connection| {
        let request = json!({"type":"join", "name":"Friend", "major":crate::PRODUCT_VERSION.major,
            "minor":crate::PRODUCT_VERSION.minor, "canUsePeerTransport":true});
        authority.handle(connection, Request::parse(&request.to_string()).unwrap(), 0);
        authority.channel.identity.session_for_connection(connection).unwrap()
    });
    let room = authority.channel.create_room(writer_session, serde_json::from_value(json!({
        "name":"Chat", "icon":"couch", "access":"public", "hidden":false
    })).unwrap(), false).unwrap();
    let mut host = crate::host::RoomHost::new(room.new_policy(None, None, None).unwrap());
    let (events, _) = authority.channel.register_host(
        writer_session, writer, room.clone(), host.installation(), None, 0, |_, _, _| Ok(()),
    ).unwrap();
    let input = events.into_iter().find_map(|(_, event)| match event {
        Event::HostInput { input, .. } => Some(input),
        _ => None,
    }).unwrap();
    let binding = input.binding_id;
    host.dispatch(input).unwrap();
    authority.channel.accept_host(&room.id, writer_session, writer, host.finish(None).unwrap(), 0, None).unwrap();

    let request = json!({"type":"conversation", "packet":{
        "sender":writer_session, "recipient":reader_session, "roomId":room.id,
        "bindingId":binding, "requestId":"reader-send", "record":{"type":"confirmed"}
    }});
    let effects = authority.handle(writer, Request::parse(&request.to_string()).unwrap(), 0);
    assert!(matches!(effects.events.as_slice(), [(connection, Event::Reply {
        room_id: Some(id), request_id, result: ReplyResult::Error { code },
    })] if *connection == reader && id == &room.id && request_id == "reader-send" && code == "invalid_conversation"));
}

#[test]
fn a_stalled_writer_backpressures_only_new_requests_for_its_room() {
    use crate::remote::MAX_PENDING_ROOM_REQUESTS;
    let mut authority = crate::Authority::new("owner".into(), vec![]).unwrap();
    let connection = Uuid::new_v4();
    let join = serde_json::json!({"type":"join","name":"Owner","ownerKey":"owner",
        "major":crate::PRODUCT_VERSION.major,"minor":crate::PRODUCT_VERSION.minor});
    authority.handle(connection, Request::parse(&join.to_string()).unwrap(), 0);
    let channel = &mut authority.channel;
    let session = channel.identity.session_for_connection(connection).unwrap();
    let creator = channel.identity.sessions[&session].user_id;
    for id in ["slow", "other"] {
        let mut policy = crate::RoomState::new(id.into(), id.into(), Default::default(), creator,
            RoomAccess::Private, true, None).unwrap();
        // Only this room has a code, so the independent room cannot collide with it.
        if id == "slow" { policy.invite(); }
        let projection = crate::RoomRuntime::new(policy).projection(&BTreeMap::new(), Uuid::nil());
        let binding = Binding::for_test(Uuid::new_v4(), session, connection, 1, 1);
        channel.remote.insert(id.into(), RemoteRoom::hosted_for_test(binding, projection));
    }
    let caller = |request_id| RequestContext { session_id: session, connection, request_id, now: 1 };
    let browse = |room: &str| Command::Browse { room_id: room.into(), active: true };
    for i in 0..MAX_PENDING_ROOM_REQUESTS {
        channel.forward_room("slow", caller(Some(i.to_string())), browse("slow")).unwrap();
    }
    assert!(matches!(channel.forward_room("slow", caller(None), browse("slow")), Err("room_busy")));
    let request = serde_json::json!({"type":"browse","roomId":"slow","active":true,"requestId":"overflow"});
    let rejected = authority.handle(connection, Request::parse(&request.to_string()).unwrap(), 2);
    assert!(matches!(rejected.events.as_slice(), [(to, Event::Reply {
        room_id: Some(id), request_id, result: ReplyResult::Error { code },
    })] if *to == connection && id == "slow" && request_id == "overflow" && code == "room_busy"));
    let mut stalled = authority.clone();
    assert!(stalled.expire(crate::ROOM_REQUEST_WAIT_MS).events.is_empty());
    let expired = stalled.expire(1 + crate::ROOM_REQUEST_WAIT_MS);
    let mut ids = BTreeSet::new();
    let mut sync = None;
    for (target, event) in expired.events {
        assert_eq!(target, connection);
        match event {
            Event::Reply { request_id, room_id: Some(id), result: ReplyResult::Unknown } if id == "slow" =>
                assert!(ids.insert(request_id)),
            Event::HostInput { room_id, input } if room_id == "slow" && matches!(input.action, HostAction::Sync) =>
                assert!(sync.replace(input).is_none()),
            _ => panic!("only the slow binding needs a reply or repair"),
        }
    }
    assert_eq!(ids.len(), MAX_PENDING_ROOM_REQUESTS);
    assert!(stalled.expire(2 + crate::ROOM_REQUEST_WAIT_MS).events.is_empty());
    let sync = sync.unwrap();
    let room = stalled.channel.remote.get_mut("slow").unwrap();
    room.apply_output(sync.revision, room.projection().unwrap().clone(), None);
    assert!(stalled.channel.forward_room("slow", caller(Some("fresh".into())), browse("slow")).is_ok());
    assert_eq!(stalled.channel.remote.get_mut("slow").unwrap().pause(crate::wire::OfflineReason::Stopped).len(), 1);

    let channel = &mut authority.channel;
    let (code, Some(_)) = channel.room_code(&channel.remote["slow"]).unwrap() else { unreachable!() };
    assert!(matches!(channel.enter_room_code(caller(None), &format!("{code:06}"), None), Err("room_busy")));
    let revoke = Command::RevokeRoomAccess { room_id: "slow".into(), user_id: creator };
    assert!(matches!(channel.forward_room("slow", caller(None), revoke), Err("room_busy")));
    assert!(channel.remote["slow"].binding().unwrap().read_policy_current());
    assert!(channel.forward_room("other", caller(None), browse("other")).is_ok());
    let (_, Event::HostInput { input, .. }) = channel.host_input("slow", HostAction::Sync, 2).unwrap()
        else { panic!("sync must still reach the stalled writer") };
    assert_eq!(input.revision, MAX_PENDING_ROOM_REQUESTS as u64 + 2);
    let refusal = HostAction::FlowState {
        context: caller(None), flow_id: Uuid::new_v4(), sender: session, receiver: Uuid::new_v4(),
        state: FlowState::CapacityUnavailable,
    };
    assert!(matches!(channel.forward_request("slow", refusal.clone(), 2), Err("room_busy")));
    let (_, Event::HostInput { input: internal, .. }) = channel.host_input("slow", refusal, 2).unwrap()
        else { panic!("internal capacity refusals must still reach the writer") };
    channel.unsupported_host_input("slow", session, connection, input.binding_id, internal.revision, 2).unwrap();
    let (_, Event::HostInput { input: wake, .. }) = channel.host_input("slow", HostAction::RouteWake, 2).unwrap()
        else { panic!("the route wake needs its own acknowledgement") };
    assert!(channel.remote["slow"].binding().unwrap().route_wake_pending());
    channel.unsupported_host_input("slow", session, connection, input.binding_id, wake.revision, 2).unwrap();
    let binding = channel.remote["slow"].binding().unwrap();
    let valid = RoomReply { context: caller(Some("0".into())), result: RoomResult::Invite { key: "x".repeat(ID_BYTES) } };
    assert!(binding.validate_reply(2, Some(&valid)).is_ok());
    for result in [
        RoomResult::Invite { key: "x".repeat(ID_BYTES + 1) },
        RoomResult::InviteState { invitation: RoomInvitation::Available { key: "x".repeat(ID_BYTES + 1) } },
    ] {
        let reply = RoomReply { context: caller(Some("0".into())), result };
        assert_eq!(binding.validate_reply(2, Some(&reply)), Err("invalid_room_reply"));
    }
    let completed = channel.unsupported_host_input("slow", session, connection, input.binding_id, 2, 3).unwrap();
    assert_eq!(completed.replies.len(), 1);
    assert_eq!(completed.replies[0].context.request_id.as_deref(), Some("0"));
    assert!(channel.forward_room("slow", caller(None), browse("slow")).is_ok());
    let retired = channel.remote.get_mut("slow").unwrap().pause(crate::wire::OfflineReason::Stopped);
    assert_eq!(retired.len(), MAX_PENDING_ROOM_REQUESTS);
    assert!(retired.iter().all(|(_, reply)| reply.context.request_id.as_deref() != Some("0")));
}

#[test]
fn an_interrupted_registered_handoff_withdraws_the_new_leaf_from_the_source() {
    use serde_json::json;
    let mut site = crate::Authority::new("owner".into(), vec![]).unwrap();
    let mut join = |credential: Option<String>| {
        let connection = Uuid::new_v4();
        let join = json!({"type":"join", "credential":credential, "name":"Guest", "canUsePeerTransport":true,
            "major":crate::PRODUCT_VERSION.major, "minor":crate::PRODUCT_VERSION.minor});
        site.handle(connection, Request::parse(&join.to_string()).unwrap(), 0).events.into_iter()
            .find_map(|(_, event)| match event {
                Event::Welcome { session_id, credential, .. } => Some((connection, session_id, credential)),
                _ => None,
            }).unwrap()
    };
    let (writer, host, _) = join(None);
    let (publisher, source, source_key) = join(None);
    let (socket, viewer, viewer_key) = join(None);
    let (_, sibling, _) = join(None);
    let (bystander, unrelated, _) = join(None);
    let (second_view, viewer_device, _) = join(Some(viewer_key));
    let (second_source, source_device, _) = join(Some(source_key));
    assert_ne!(viewer_device, viewer);
    assert_ne!(source_device, source);
    let channel = &mut site.channel;
    let creator = channel.identity.sessions[&host].user_id;
    let mut policy = crate::RoomState::new("room".into(), "Room".into(), Default::default(),
        creator, RoomAccess::Private, true, None).unwrap();
    policy.grants.extend([source, viewer, sibling, unrelated].map(|id| channel.identity.sessions[&id].user_id));
    let mut projection = crate::RoomRuntime::new(policy).projection(&channel.identity.endpoints(), channel.identity.owner_id);
    let [publication, old, fresh, other, binding] = std::array::from_fn(|_| Uuid::new_v4());
    projection.publications.push(PublicationInfo {
        id: publication, room_id: "room".into(), session_id: source, user_id: channel.identity.sessions[&source].user_id,
        kind: Kind::Screen, paused: false, audience: vec![], video_settings: None,
        screen: Some(ScreenInfo { predecessor: None, direct_limit: None, source: Default::default(), title: None }),
    });
    for (receiver, id) in [(viewer, old), (sibling, other)] {
        projection.views.get_mut(&receiver).unwrap().subscriptions.push(publication);
        projection.flows.push(Flow {
            id, publication_id: publication, sender: source, receiver,
            selected: true, input_flow_id: None, proof: None, presentation: false,
        });
    }
    channel.remote.insert("room".into(), RemoteRoom::hosted_for_test(
        Binding::for_test(binding, host, writer, 2, 1), projection.clone()));
    let register = |c: &mut Channel, session, flow_id, byte| {
        let context = RequestContext { session_id: session, connection: c.identity.sessions[&session].connection.unwrap(),
            request_id: None, now: 1 };
        c.handle(&context, Command::InputRegister { publication_id: publication, flow_id, secret: [byte; 32] },
            &crate::Effects::default(), None).unwrap().events
    };
    register(channel, sibling, other, 1);
    register(channel, viewer, old, 2);
    channel.input_presence.insert(publication, vec![InputParticipant { controller_session_id: viewer, flow_id: old }]);
    projection.flows[0].id = fresh;
    channel.remote.get_mut("room").unwrap().replace_projection(projection);
    let handoff = channel.input_states(None);
    assert!(matches!(handoff.as_slice(), [(to, Event::InputState { rerouting, .. })]
        if *to == source && rerouting.len() == 1 && rerouting[0].flow_id == old));
    let registered = register(channel, viewer, fresh, 3);
    assert!(matches!(registered.as_slice(), [(to, Event::InputState { registrations, rerouting })]
        if *to == source && rerouting.is_empty() && registrations.len() == 2
            && registrations.iter().any(|r| r.flow_id == fresh)));
    assert!(channel.input_states(None).is_empty());
    // Rekeying retires the source's old registration. A confirmed replacement
    // also leaves the handoff window. Both now behave like the ordinary sibling.
    for confirmed in [false, true] {
        let mut current = channel.clone();
        register(&mut current, sibling, other, 1);
        register(&mut current, viewer, fresh, 3);
        if confirmed {
            let context = RequestContext { session_id: source, connection: publisher, request_id: None, now: 2 };
            let controllers = vec![InputParticipant { controller_session_id: viewer, flow_id: fresh }];
            current.handle(&context, Command::InputPresence { publication_id: publication, controllers },
                &crate::Effects::default(), None).unwrap();
            assert!(current.input_states(None).is_empty());
        } else {
            register(&mut current, viewer, fresh, 4);
        }
        current.remote.get_mut("room").unwrap().binding_mut().unwrap().invalidate_scope();
        assert!(current.input_states(None).is_empty());
        let expected = if confirmed { [3; 32] } else { [4; 32] };
        assert!(matches!(current.input_states(Some(source)).as_slice(),
            [(to, Event::InputState { registrations, rerouting })] if *to == source && rerouting.is_empty()
                && registrations.len() == 2 && registrations.iter().any(|r| r.flow_id == other)
                && registrations.iter().any(|r| r.flow_id == fresh && r.secret == expected)));
    }
    for cause in ["viewer", "source", "routes", "read", "repeat"] {
        let mut current = channel.clone();
        match cause {
            "repeat" => {
                // The source ignores identical registrations, retaining the pending handoff.
                register(&mut current, viewer, fresh, 3);
                register(&mut current, viewer, fresh, 3);
                current.remote.get_mut("room").unwrap().binding_mut().unwrap().invalidate_scope();
            }
            "viewer" => current.identity.disconnect(viewer, socket, 2),
            "source" => current.identity.disconnect(source, publisher, 2),
            "routes" => current.remote.get_mut("room").unwrap().binding_mut().unwrap().invalidate_scope(),
            "read" => {
                let context = RequestContext { session_id: host, connection: writer, request_id: None, now: 2 };
                let target = crate::identity::Member { user_id: current.identity.sessions[&viewer].user_id };
                current.host_input("room", HostAction::Revoke { context, target }, 2).unwrap();
                let b = current.remote["room"].binding().unwrap();
                assert!(b.routes_current() && !b.read_policy_current());
            }
            _ => unreachable!(),
        }
        let only_sibling = |events: &[(Uuid, Event)]| matches!(events,
            [(to, Event::InputState { registrations, rerouting })] if *to == source
                && rerouting.is_empty() && registrations.len() == 1 && registrations[0].flow_id == other);
        assert!(only_sibling(&current.input_states(None)), "no withdrawal after {cause}");
        assert!(current.input_states(None).is_empty());
        assert!(only_sibling(&current.input_states(Some(source))), "stale registration on refresh after {cause}");
    }

    // Keep the writer's reply pending. Only the affected handoff loses its old consent.
    let pending = channel.clone();
    let revoke = |id: Uuid| json!({"type":"revoke_room_access","roomId":"room",
        "userId":pending.identity.sessions[&id].user_id});
    let policy = json!({"type":"update_room","roomId":"room","access":"private"});
    for steps in [
        vec![(revoke(viewer), false)],
        vec![(revoke(source_device), false)],
        vec![(revoke(unrelated), true), (revoke(viewer), false)],
        vec![(policy, false), (revoke(unrelated), false)],
    ] {
        site.channel = pending.clone();
        let mut present = true;
        for (action, keep) in steps {
            let effects = site.handle(writer, Request::parse(&action.to_string()).unwrap(), 2);
            assert!(effects.events.iter().any(|(to, event)| *to == writer && matches!(event, Event::HostInput { .. })));
            let binding = site.channel.remote["room"].binding().unwrap();
            assert!(binding.routes_current() && !binding.read_policy_current());
            let expected = |event: &Event| matches!(event, Event::InputState { registrations, rerouting }
                if rerouting.is_empty() && registrations.iter().any(|r| r.flow_id == other)
                    && registrations.iter().any(|r| r.flow_id == fresh) == keep);
            let mut sent = false;
            for (to, event) in &effects.events {
                if matches!(event, Event::InputState { .. }) {
                    assert!(*to == publisher && expected(event));
                    sent = true;
                }
            }
            assert!(sent || present == keep, "withdrawal must reach the source before the writer replies");
            assert!(matches!(site.channel.input_states(Some(source)).as_slice(),
                [(to, event)] if *to == source && expected(event)));
            present = keep;
        }
    }
    for (actor, target) in [(bystander, viewer), (socket, source), (second_source, viewer)] {
        site.channel = pending.clone();
        let effects = site.handle(actor, Request::parse(&revoke(target).to_string()).unwrap(), 2);
        assert!(effects.events.iter().any(|(to, event)| *to == actor && matches!(event,
            Event::Error { code, .. } if code == "forbidden")));
        assert!(!effects.events.iter().any(|(_, event)| matches!(event, Event::HostInput { .. } | Event::InputState { .. })));
        assert!(site.channel.remote["room"].binding().unwrap().read_policy_current());
        assert!(site.channel.input_states(None).is_empty());
    }
    // Leave belongs to the person, not just the session that requested it.
    for (actor, target) in [(second_source, source), (second_view, viewer)] {
        site.channel = pending.clone();
        let effects = site.handle(actor, Request::parse(&revoke(target).to_string()).unwrap(), 2);
        assert!(effects.events.iter().any(|(to, event)| *to == writer && matches!(event, Event::HostInput { .. })));
        assert!(effects.events.iter().any(|(to, event)| *to == publisher && matches!(event,
            Event::InputState { registrations, rerouting } if rerouting.is_empty()
                && !registrations.iter().any(|r| r.flow_id == fresh))));
    }
}

#[test]
fn pair_repair_still_requires_a_covering_room_output() {
    for invalidate_scope in [false, true] {
        let mut binding = crate::remote::Binding::for_test(
            Uuid::from_u128(1),
            Uuid::from_u128(2),
            Uuid::from_u128(3),
            24,
            23,
        );
        if invalidate_scope {
            binding.invalidate_scope();
        }
        binding.retire_routes();
        assert!(!binding.routes_current());
        assert!(!binding.routes_covered_by(24));
        assert!(binding.routes_covered_by(25));
    }
}

#[test]
fn decorative_icon_keys_are_bounded_but_not_a_preset_enum() {
    let key = "future-Preset_42";
    let icon: IdentityIcon = serde_json::from_value(serde_json::json!(key)).unwrap();
    assert_eq!(serde_json::to_value(icon).unwrap(), key);
    for invalid in [
        String::new(),
        "x".repeat(65),
        "https://example.com/icon".into(),
        "two words".into(),
    ] {
        assert!(serde_json::from_value::<IdentityIcon>(serde_json::json!(invalid)).is_err());
    }
    use base64ct::{Base64, Encoding};
    let image = format!(
        "data:image/png;base64,{}",
        Base64::encode_string(b"\x89PNG\r\n\x1a\n")
    );
    let icon: IdentityIcon = serde_json::from_value(serde_json::json!(image)).unwrap();
    assert_eq!(serde_json::to_value(icon).unwrap(), image);
    assert!(Request::parse(
        &serde_json::json!({
            "type":"set_profile", "name":"Friend", "avatar":image
        })
        .to_string()
    )
    .is_ok());
    for invalid in [
        "data:image/png;base64,".into(),
        "data:image/png;base64,not-an-image".into(),
        "data:image/png;base64,PHN2Zz4=".into(),
        image.replace("image/png", "image/webp"),
        image.replace("image/png", "image/svg+xml"),
        format!("{image}{}", "A".repeat(IDENTITY_IMAGE_URL_BYTES)),
    ] {
        assert!(serde_json::from_value::<IdentityIcon>(serde_json::json!(invalid)).is_err());
        assert!(Request::parse(
            &serde_json::json!({
                "type":"set_profile", "name":"Friend", "avatar":invalid
            })
            .to_string()
        )
        .is_err());
    }
    for invalid in [
        serde_json::json!({"type":"set_name", "name":"Friend"}),
        serde_json::json!({"type":"set_profile", "name":"Friend", "avatar":"couch"}),
    ] {
        assert!(Request::parse(&invalid.to_string()).is_err());
    }
    assert!(Request::parse(r#"{"type":"set_profile","name":"Friend"}"#).is_ok());
    let personal = Request::parse(&serde_json::json!({
        "type": "set_profile", "name": "Friend", "avatar": null, "userId": Uuid::new_v4()
    }).to_string()).unwrap();
    assert_eq!(serde_json::to_value(personal).unwrap(), serde_json::json!({
        "type": "set_profile", "name": "Friend", "avatar": null
    }));
}

#[test]
fn image_directory_and_active_host_output_fit_the_domain_socket_budget() {
    use crate::{
        file_room::FilePlan,
        host::{HostAction, HostInput, RoomHost},
        wire::*,
    };
    use base64ct::{Base64, Encoding};

    let mut bytes = Base64::decode_vec("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==").unwrap();
    bytes.resize(
        (IDENTITY_IMAGE_URL_BYTES - "data:image/png;base64,".len()) / 4 * 3,
        0,
    );
    let picture = format!("data:image/png;base64,{}", Base64::encode_string(&bytes));
    let icon = IdentityIcon::try_from(picture.clone()).unwrap();
    let mut channel = Channel::new("owner".into(), vec![]);
    let sessions: Vec<_> = (0..20)
        .map(|index| {
            let (admitted, _) = channel
                .join(
                    Admission {
                        app_forwarding_limit: None,
                        app_forwarding_seq: 0,
                        version: crate::PRODUCT_VERSION,
                        snapshot_form: Default::default(),
                        capabilities: PeerCapabilities {
                            can_use_peer_transport: true,
                            ..PeerCapabilities::default()
                        },
                        name: "Participant",
                        avatar: None,
                        credential: None,
                        owner_key: (index == 0).then_some("owner"),
                        resume: None,
                    },
                    Uuid::new_v4(),
                    0,
                )
                .unwrap();
            admitted.session_id
        })
        .collect();
    let owner = channel.identity.sessions[&sessions[0]].user_id;
    let room_id = "r".repeat(128);
    let mut policy = crate::RoomState::new(
        room_id.clone(),
        "房".repeat(64),
        RoomIcon::default(),
        owner,
        RoomAccess::Public,
        false,
        None,
    )
    .unwrap();
    policy.appearance.picture = Some(picture.clone());
    let mut host = RoomHost::new(policy);
    host.dispatch(HostInput {
        hosting_mode: Default::default(),
        channel_owner_id: Uuid::nil(),
        service_endpoint: None,
        transit_policy: Default::default(),
        now: 0,
        binding_id: Uuid::new_v4(),
        host_session_id: sessions[0],
        revision: 1,
        confirmed_pairs: Default::default(),
        disconnected_pairs: Default::default(),
        failed_pairs: Vec::new(),
        endpoints: channel.identity.endpoints(),
        action: HostAction::Sync,
    })
    .unwrap();
    let mut output = host.finish(None).unwrap();
    // Full directory, three active rooms, both publication kinds, voice and one
    // attachment selection per active room. This is not a total catalog limit.
    output.projection.participant_session_ids = sessions.clone();
    output.projection.picture = Some(picture.clone());
    output.projection.publications = sessions
        .iter()
        .flat_map(|session| {
            [Kind::Screen, Kind::Voice].map(|kind| PublicationInfo {
                screen: (kind == Kind::Screen).then(|| crate::wire::ScreenInfo {
                    predecessor: None,
                    direct_limit: None,
                    source: Default::default(),
                    title: None,
                }),
                id: Uuid::new_v4(),
                room_id: room_id.clone(),
                session_id: *session,
                user_id: channel.identity.sessions[session].user_id,
                kind,
                paused: false,
                audience: if kind == Kind::Screen {
                    sessions
                        .iter()
                        .filter(|viewer| *viewer != session)
                        .map(|viewer| PublicationAudience {
                            controlling: false,
                            waiting_reason: None,
                            session_id: *viewer,
                            helper_session_id: None,
                            state: AudienceState::Active,
                        })
                        .collect()
                } else {
                    Vec::new()
                },
                video_settings: (kind == Kind::Screen).then_some(VideoSettings {
                    strict_codec: None,
                    degradation_preference: DegradationPreference::Balanced,
                    ceiling: VideoCeiling {
                        resolution: VideoResolution {
                            width: 1280,
                            height: 720,
                        },
                        max_framerate: 29.97,
                        max_bitrate: 2_500_000,
                    },
                }),
            })
        })
        .collect();
    output.projection.voice = sessions
        .iter()
        .map(|session| VoiceInfo {
            session_id: *session,
            room_id: room_id.clone(),
            muted: false,
            deafened: false,
        })
        .collect();
    for view in output.projection.views.values_mut() {
        view.reading = true;
        view.subscriptions = output
            .projection
            .publications
            .iter()
            .map(|source| source.id)
            .collect();
        view.files = (0..8)
            .map(|index| FilePlan {
                author_id: sessions[0],
                room_id: room_id.clone(),
                message_seq: index + 1,
                attachment: crate::AttachmentDescriptor {
                    id: Uuid::new_v4(),
                    name: "🖼".repeat(240),
                    size: crate::ATTACHMENT_LIMITS.max_file_bytes,
                    media_type: "application/octet-stream".into(),
                    sha256: "f".repeat(64),
                },
                source_id: Some(sessions[0]),
                upstream: Some(sessions[1]),
                downstream: vec![sessions[2], sessions[3]],
                receiving: true,
            })
            .collect();
    }
    let room = output.projection.snapshot(sessions[0], true).unwrap();
    output.projection.flows = room
        .publications
        .iter()
        .flat_map(|source| {
            sessions
                .iter()
                .filter(move |session| **session != source.session_id)
                .map(|receiver| crate::transport::Flow {
                    id: Uuid::new_v4(),
                    publication_id: source.id,
                    input_flow_id: Some(Uuid::new_v4()),
                    sender: sessions[0],
                    receiver: *receiver,
                    selected: true,
                    proof: None,
                    presentation: false,
                })
        })
        .collect();
    let host_bytes = serde_json::to_vec(&Command::HostOutput {
        room_id: room_id.clone(),
        output,
    })
    .unwrap()
    .len();
    let mut state = channel.snapshot(sessions[0]);
    state.channel.icon = picture.clone();
    state.channel.name = "域".repeat(64);
    state.users = (0..64)
        .map(|_| UserSummary {
            id: Uuid::new_v4(),
            name: "名".repeat(40),
            version: "a".repeat(64),
            unlisted: false,
        })
        .collect();
    for index in 0..64 {
        let id = format!("{index:0128}");
        let mut view = room.clone();
        view.room.id = id.clone();
        view.room.members = Some(state.users.iter().map(|user| user.id).collect());
        view.room.delivery = Some(RoomDelivery {
            host_session_id: sessions[0],
            binding_id: Uuid::new_v4(),
        });
        for publication in &mut view.publications {
            publication.id = Uuid::new_v4();
            publication.room_id = id.clone();
        }
        for voice in &mut view.voice {
            voice.room_id = id.clone();
        }
        for file in &mut view.files {
            file.room_id = id.clone();
        }
        if index < 3 {
            state
                .subscriptions
                .extend(view.publications.iter().map(|source| source.id));
            state.publications.extend(view.publications);
            state.voice.extend(view.voice);
            state.files.extend(view.files);
        } else {
            view.room.reading = false;
            view.room.picture = None;
            view.room.participant_session_ids.clear();
            view.room.file_activity.clear();
            view.room.delivery = None;
        }
        state.channel.rooms.push(view.room);
    }
    state.pairs = sessions
        .iter()
        .skip(1)
        .map(|peer| PairInfo {
            udp_preparation: None,
            can_receive_large_h264: false,
            can_receive_video_layers: false,
            id: Uuid::new_v4(),
            peer_id: *peer,
            rooms: state
                .channel
                .rooms
                .iter()
                .map(|room| room.id.clone())
                .collect(),
            outgoing: state
                .publications
                .iter()
                .take(64)
                .map(|source| FlowBinding {
                    id: Uuid::new_v4(),
                    publication_id: source.id,
                    input_flow_id: Some(Uuid::new_v4()),
                    presentation: false,
                    selected: true,
                })
                .collect(),
            incoming: state
                .publications
                .iter()
                .take(64)
                .map(|source| FlowBinding {
                    id: Uuid::new_v4(),
                    publication_id: source.id,
                    input_flow_id: Some(Uuid::new_v4()),
                    presentation: false,
                    selected: true,
                })
                .collect(),
        })
        .collect();
    let mut durable = channel.export_state();
    durable.header.icon = icon.clone();
    durable.users = state
        .users
        .iter()
        .map(|user| StoredUser {
            id: user.id,
            name: user.name.clone(),
            avatar: Some(picture.clone()),
            credential: [255; 32],
            unlisted: false,
        })
        .collect();
    durable.header.hosted_rooms = state
        .channel
        .rooms
        .iter()
        .map(|room| {
            (
                room.id.clone(),
                DirectoryRoom { installation: None, summary: crate::host::RoomSummary {
                    id: room.id.clone(),
                    name: room.name.clone(),
                    icon: room.icon.clone(),
                    creator_id: room.creator_id,
                    access: room.access,
                    hidden: room.hidden,
                    has_password: room.has_password,
                    voice_bitrate: room.voice_bitrate,
                    relay_capacity: room.relay_capacity,
                } },
            )
        })
        .collect();
    let backup_bytes = serde_json::to_vec(&crate::backup::DomainMetadata {
        version: crate::backup::DomainMetadata::VERSION,
        state: durable,
        owner_key: "owner".into(),
    })
    .unwrap()
    .len();
    let event = Event::State { state };
    let snapshot_bytes = serde_json::to_vec(&event).unwrap().len();
    let mut encoder = crate::wire_images::StateImageEncoder::default();
    let mut decoder = crate::wire_images::StateImageDecoder::default();
    let full = encoder.encode(&event).unwrap();
    decoder.decode(&full).unwrap();
    let compact = encoder.encode(&event).unwrap();
    let restored = decoder.decode(&compact).unwrap();
    assert_eq!(
        serde_json::to_value(&restored).unwrap(),
        serde_json::to_value(&event).unwrap()
    );
    assert!(compact.len() < full.len());
    let mut oversized: serde_json::Value = serde_json::from_str(&compact).unwrap();
    oversized["padding"] =
        serde_json::Value::String("x".repeat(CHANNEL_MESSAGE_BYTES - snapshot_bytes));
    let oversized = oversized.to_string();
    assert!(oversized.len() < CHANNEL_MESSAGE_BYTES);
    assert_eq!(decoder.decode(&oversized).err(), Some("message_too_large"));
    eprintln!("identity directory: {snapshot_bytes} bytes; host output: {host_bytes} bytes; domain backup: {backup_bytes} bytes");
    assert!(snapshot_bytes < CHANNEL_MESSAGE_BYTES);
    assert!(host_bytes < CHANNEL_MESSAGE_BYTES);
    assert!(backup_bytes < crate::backup::RECORD_BYTES);
}

#[test]
fn reconcile_screen_routes_only_to_the_original_writer_and_rejects_unknown_codecs() {
    use serde_json::json;
    let mut site = crate::Authority::new("owner".into(), vec![]).unwrap();
    let [connection, binding, screen] = std::array::from_fn(|_| Uuid::new_v4());
    let join = json!({"type":"join", "name":"Guest", "canUsePeerTransport":true,
        "major":crate::PRODUCT_VERSION.major, "minor":crate::PRODUCT_VERSION.minor});
    site.handle(connection, Request::parse(&join.to_string()).unwrap(), 0);
    let session = site.channel.identity.session_for_connection(connection).unwrap();
    let user = site.channel.identity.sessions[&session].user_id;
    let policy = crate::RoomState::new("room".into(), "Room".into(), Default::default(),
        user, RoomAccess::Public, false, None).unwrap();
    let description = json!({"source":{"kind":"screen","name":null},"videoSettings":{
        "ceiling":{"resolution":{"width":1280,"height":720},"maxFramerate":30,"maxBitrate":3000000},
        "degradationPreference":"balanced"}});
    let mut request = json!({"type":"reconcile_screen","requestId":"restore","publicationId":screen,
        "bindingId":binding,"expected":description,"restore":description});
    request["restore"]["videoSettings"]["strictCodec"] = json!("av1");
    for (side, value) in [("expected", json!("future")), ("restore", json!("future")), ("expected", json!(null))] {
        let mut bad = request.clone();
        bad[side]["videoSettings"]["strictCodec"] = value;
        assert!(matches!(Request::parse(&bad.to_string()), Err((Some(id), "invalid_request")) if id == "restore"));
    }
    let mut room = crate::RoomRuntime::new(policy);
    let endpoints = site.channel.identity.endpoints();
    room.publish(endpoints[&session].member, session, screen, Kind::Screen,
        Some(serde_json::from_value(description["videoSettings"].clone()).unwrap()), Some(Default::default()), None).unwrap();
    site.channel.remote.insert("room".into(), RemoteRoom::hosted_for_test(
        Binding::for_test(binding, session, connection, 1, 1), room.projection(&endpoints, user)));
    let mut stale = request.clone();
    stale["bindingId"] = json!(Uuid::new_v4());
    let rejected = site.handle(connection, Request::parse(&stale.to_string()).unwrap(), 1);
    assert!(matches!(rejected.events.as_slice(), [(_, Event::Reply {
        result: ReplyResult::Error { code }, .. })] if code == "stale_room_host"));
    let accepted = site.handle(connection, Request::parse(&request.to_string()).unwrap(), 2);
    assert!(matches!(accepted.events.as_slice(), [(_, Event::HostInput { input, .. })]
        if input.binding_id == binding && matches!(&input.action,
            HostAction::Command { command: Command::ReconcileScreen { publication_id, .. }, .. } if *publication_id == screen)));
}

#[test]
fn malformed_known_command_preserves_request_id() {
    let request = Request::parse(
        r#"{"type":"set_profile","requestId":"operation","name":false}"#,
    );
    assert!(
        matches!(request, Err((Some(request_id), "invalid_request")) if request_id == "operation")
    );
}

#[test]
fn text_limits_match_browser_utf16_and_room_history() {
    let mut channel = Channel::new("owner".into(), vec![]);
    let (owner, _) = channel
        .join(
            Admission {
                app_forwarding_limit: None,
                app_forwarding_seq: 0,
                version: crate::PRODUCT_VERSION,
                snapshot_form: Default::default(),
                capabilities: PeerCapabilities {
                    can_use_peer_transport: true,
                    ..PeerCapabilities::default()
                },
                name: "Owner",
                avatar: None,
                credential: None,
                owner_key: Some("owner"),
                resume: None,
            },
            Uuid::new_v4(),
            0,
        )
        .unwrap();
    let context = crate::host::RequestContext {
        connection: channel.identity.sessions[&owner.session_id].connection.unwrap(),
        session_id: owner.session_id,
        request_id: None,
        now: 0,
    };
    let prior = crate::Effects::default();
    assert_eq!(channel.identity.users.get_mut(&channel.identity.owner_id).unwrap()
        .set_profile(Some("\u{1f600}".repeat(21)), Some(None)), Err("invalid_name"));
    assert!(channel
        .handle(
            &context,
            Command::UpdateDomain {
                ask_unnamed_member_name: None,
                name: Some("\u{1f600}".repeat(33)),
                icon: Default::default(),
            },
            &prior, None
        )
        .is_err());
    assert!(channel
        .handle(
            &context,
            Command::UpdateDomain {
                ask_unnamed_member_name: None,
                name: Some("   ".into()),
                icon: Default::default(),
            },
            &prior, None
        )
        .is_err());
    channel
        .handle(
            &context,
            Command::UpdateDomain {
                ask_unnamed_member_name: None,
                name: Some(format!(" {} ", "\u{1f600}".repeat(32))),
                icon: Default::default(),
            },
            &prior, None,
        )
        .unwrap();
    assert_eq!(
        channel.snapshot(owner.session_id).channel.name,
        "\u{1f600}".repeat(32)
    );
    let mut old = serde_json::to_value(channel.export_state()).unwrap();
    old["version"] = serde_json::json!(3);
    assert_eq!(
        channel.import_state(serde_json::from_value(old).unwrap()),
        Err("invalid_state")
    );
    assert!(crate::history::MessageDraft::new(
        channel.identity.sessions[&owner.session_id].user_id,
        "limit".into(),
        "\u{1f600}".repeat(2000),
        vec![],
        Default::default(),
        vec![],
        None,
        0
    )
    .is_ok());
    assert!(crate::history::MessageDraft::new(
        channel.identity.sessions[&owner.session_id].user_id,
        "excess".into(),
        "\u{1f600}".repeat(2001),
        vec![],
        Default::default(),
        vec![],
        None,
        0
    )
    .is_err());
}

#[test]
fn consecutive_profile_and_domain_patches_merge_before_projection() {
    use serde_json::json;
    let mut site = crate::Authority::new("owner".into(), vec![]).unwrap();
    let socket = Uuid::new_v4();
    let join = json!({"type":"join","name":"Owner","ownerKey":"owner","major":crate::PRODUCT_VERSION.major,
        "minor":crate::PRODUCT_VERSION.minor,"canUsePeerTransport":true});
    site.handle(socket, Request::parse(&join.to_string()).unwrap(), 0);
    let session = site.session_for_connection(socket).unwrap();
    let user_id = site.channel.identity.owner_id;
    let image = "data:image/png;base64,iVBORw0KGgo=";
    let apply = |site: &mut crate::Authority, mut value: Value| {
        value["requestId"] = json!("edit");
        let fx = site.handle(socket, Request::parse(&value.to_string()).unwrap(), 0);
        assert!(matches!(fx.events.last(), Some((to, Event::Reply { result: ReplyResult::Done, .. })) if *to == socket));
    };
    apply(&mut site, json!({"type":"set_profile","avatar":image}));
    apply(&mut site, json!({"type":"set_profile","name":"Renamed"}));
    apply(&mut site, json!({"type":"update_domain","icon":"star"}));
    apply(&mut site, json!({"type":"update_domain","name":"New site"}));
    let user = &site.channel.identity.users[&user_id];
    assert_eq!(user.name, "Renamed");
    assert_eq!(user.avatar.as_deref(), Some(image));
    let domain = site.channel.snapshot(session).channel;
    assert_eq!(domain.name, "New site");
    assert_eq!(serde_json::to_value(domain.icon).unwrap(), "star");
    apply(&mut site, json!({"type":"set_profile","avatar":null}));
    assert_eq!(site.channel.identity.users[&user_id].avatar, None);
    assert_eq!(site.channel.identity.users[&user_id].name, "Renamed");
    assert!(serde_json::from_value::<Command>(json!({"type":"set_profile","avatar":"bad"})).is_err());
}

#[test]
fn domain_terminals_and_notifications_have_distinct_wire_roles() {
    use crate::wire::{Event, ReplyResult, Request};
    use serde_json::json;

    let scoped = |result| json!({"type":"reply", "requestId":"a", "roomId":"r", "result":result});
    let invite = scoped(json!({"type":"invite", "key":"k"}));
    let event: Event = serde_json::from_value(invite.clone()).unwrap();
    assert_eq!(serde_json::to_value(event).unwrap(), invite);
    for result in [json!({"type":"future", "detail":3}),
        json!({"type":"invite_state","invitation":{"state":"later","key":"unusable"}})] {
        let unknown: Event = serde_json::from_value(scoped(result)).unwrap();
        assert!(matches!(unknown, Event::Reply { request_id, room_id: Some(room), result: ReplyResult::Unknown }
            if request_id == "a" && room == "r"));
    }
    for malformed in [
        json!({"type":"reply","result":{"type":"done"}}),
        json!({"type":"reply","requestId":"","result":{"type":"done"}}),
        scoped(json!({"type":"invite"})),
        scoped(json!({"type":"invite_state","invitation":{"state":"available"}})),
        scoped(json!({"type":"invite_state","invitation":{"state":17}})),
        scoped(json!({"type":"room_created"})),
    ] {
        assert!(serde_json::from_value::<Event>(malformed).is_err());
    }
    let notice: Event = serde_json::from_value(json!({"type":"later_notice","requestId":"a"})).unwrap();
    assert!(matches!(notice, Event::Unknown));
    assert!(matches!(Request::parse(r#"{"type":"later_command","requestId":"a","detail":3}"#),
        Err((Some(id), "unsupported")) if id == "a"));
    let deferred = Event::completion(None, Some("r".into()), ReplyResult::Deleted { data_removed: true });
    assert!(matches!(deferred, Event::Deferred { .. }));
    assert!(serde_json::to_value(deferred).is_err());
}

#[test]
fn linked_forwarding_projects_group_state_only_to_app_and_converges_split_withdrawal() {
    use crate::{
        forwarding::{shrink_retained, ForwardingBudget, ForwardingKind, LocalAppForwarding},
        wire::{Command, Kind},
    };
    let mut channel = Channel::new("owner".into(), vec![]);
    let admit = |ch: &mut Channel, name: &str, owner_key: Option<&str>, credential: Option<&str>, app_limit: Option<Option<u32>>| {
        let conn = Uuid::new_v4();
        let (res, _) = ch.join(
            Admission {
                app_forwarding_limit: app_limit,
                app_forwarding_seq: 0,
                version: crate::PRODUCT_VERSION,
                snapshot_form: Default::default(),
                capabilities: PeerCapabilities {
                    can_use_peer_transport: true,
                    ..PeerCapabilities::default()
                },
                name,
                avatar: None,
                credential,
                owner_key,
                resume: None,
            },
            conn,
            10,
        ).unwrap();
        (conn, res)
    };
    let (app_conn, app_adm) = admit(&mut channel, "Owner", Some("owner"), None, Some(Some(2)));
    let (page_conn, page_adm) = admit(&mut channel, "Owner", None, Some(&app_adm.credential), None);
    let (_src_conn, src_adm) = admit(&mut channel, "Source", None, None, None);
    let (_p_a_conn, p_a_adm) = admit(&mut channel, "PeerA", None, None, None);
    let (_p_b_conn, p_b_adm) = admit(&mut channel, "PeerB", None, None, None);
    let (app, page, source, peer_a, peer_b) = (
        app_adm.session_id, page_adm.session_id, src_adm.session_id, p_a_adm.session_id, p_b_adm.session_id,
    );
    let ctx = |session_id: Uuid, connection: Uuid| crate::host::RequestContext {
        connection,
        session_id,
        request_id: None,
        now: 10,
    };
    let prior = crate::Effects::default();
    channel.handle(&ctx(page, page_conn), Command::SetHelper { helper_session_id: Some(app) }, &prior, None).unwrap();

    // 2 -> 0 -> 2 causal seq update triggers broadcast even when scalar returns to 2.
    let mut seq_channel = channel.clone();
    let unchanged_same_seq = seq_channel.handle(
        &ctx(app, app_conn),
        Command::SetAppForwardingLimit { limit: Some(2), seq: 0 },
        &prior, None,
    ).unwrap();
    assert!(!unchanged_same_seq.broadcast.any());
    let return_to_two = seq_channel.handle(
        &ctx(app, app_conn),
        Command::SetAppForwardingLimit { limit: Some(2), seq: 2 },
        &prior, None,
    ).unwrap();
    assert!(return_to_two.broadcast.any());
    assert_eq!(seq_channel.snapshot(app).linked_forwarding.as_ref().unwrap().limit_seq, 2);
    assert_eq!(seq_channel.snapshot(page).linked_forwarding.as_ref().unwrap().limit_seq, 2);
    // Out-of-order older seq cannot regress limit_seq.
    let stale_cmd = seq_channel.handle(
        &ctx(app, app_conn),
        Command::SetAppForwardingLimit { limit: Some(0), seq: 1 },
        &prior, None,
    ).unwrap();
    assert!(!stale_cmd.broadcast.any());
    assert_eq!(seq_channel.snapshot(app).linked_forwarding.as_ref().unwrap().limit, Some(2));
    assert_eq!(seq_channel.snapshot(app).linked_forwarding.as_ref().unwrap().limit_seq, 2);

    // Verify Browser projection leaves group_admitted/group_selected empty,
    // while split-endpoint 2 -> 1 converges on the selected peer across App and Browser.
    let mut app_snap = channel.snapshot(app);
    let mut page_snap = channel.snapshot(page);
    let page_lf = page_snap.linked_forwarding.as_mut().unwrap();
    assert!(page_lf.group_admitted.is_empty());
    assert!(page_lf.group_selected.is_empty());
    let pub_id = Uuid::new_v4();
    let pub_info = crate::wire::PublicationInfo {
        id: pub_id, room_id: "r".into(), session_id: source, user_id: channel.identity.sessions[&source].user_id,
        kind: Kind::Voice, screen: None, paused: false, audience: vec![], video_settings: None,
    };
    app_snap.publications.push(pub_info.clone());
    page_snap.publications.push(pub_info);
    let flow_a = crate::wire::FlowBinding { id: Uuid::new_v4(), publication_id: pub_id, input_flow_id: Some(Uuid::new_v4()), presentation: false, selected: false };
    let flow_b = crate::wire::FlowBinding { id: Uuid::new_v4(), publication_id: pub_id, input_flow_id: Some(Uuid::new_v4()), presentation: false, selected: true };
    page_snap.pairs = vec![crate::wire::PairInfo { id: Uuid::new_v4(), peer_id: peer_a, rooms: vec!["r".into()], incoming: vec![], outgoing: vec![flow_a], udp_preparation: None, can_receive_large_h264: false, can_receive_video_layers: false }];
    app_snap.pairs = vec![crate::wire::PairInfo { id: Uuid::new_v4(), peer_id: peer_b, rooms: vec!["r".into()], incoming: vec![], outgoing: vec![flow_b], udp_preparation: None, can_receive_large_h264: false, can_receive_video_layers: false }];
    page_snap.linked_forwarding.as_mut().unwrap().admitted = [(ForwardingKind::Voice, peer_a)].into();
    let app_lf = app_snap.linked_forwarding.as_mut().unwrap();
    app_lf.admitted = [(ForwardingKind::Voice, peer_b)].into();
    app_lf.group_admitted = [(page, ForwardingKind::Voice, peer_a), (app, ForwardingKind::Voice, peer_b)].into();
    app_lf.group_selected = [(ForwardingKind::Voice, peer_b)].into();

    let mut app_budget = ForwardingBudget::default();
    let mut page_budget = ForwardingBudget::default();
    app_budget.apply_linked(app, Some(2), None, &mut app_snap.clone());
    page_budget.apply_linked(page, Some(2), None, &mut page_snap.clone());

    let retained = shrink_retained(Some(1), None, app_snap.linked_forwarding.as_ref());
    assert_eq!(retained, Some([(app, ForwardingKind::Voice, peer_b)].into()));
    let local = LocalAppForwarding { app_session_id: app, limit: Some(1), seq: 1, min_valid_seq: 0, retained };
    let mut app_after = app_snap.clone();
    let mut page_after = page_snap.clone();
    app_budget.apply_linked_retained(app, Some(1), Some(&local), &mut app_after);
    page_budget.apply_linked_retained(page, None, Some(&local), &mut page_after);
    assert_eq!(app_after.pairs.iter().find(|p| p.peer_id == peer_b).unwrap().outgoing, [flow_b]);
    assert!(page_after.pairs.iter().find(|p| p.peer_id == peer_a).unwrap().outgoing.is_empty(),
        "Browser must withdraw unselected PeerA when App selects PeerB");
}

#[test]
fn set_helper_and_forwarding_limit_scope_under_room_scoped_presence_and_preserve_bystander_snapshots() {
    use crate::wire::Command;

    let mut channel = Channel::new("owner".into(), vec![]);
    channel.hosting_mode = HostingMode::Lightweight;
    channel.room_creation_policy = RoomCreationPolicy::InviteOnly;
    channel.room_scoped_presence = true;
    channel.standby_scope = crate::StandbyScope::Room;

    let admit = |ch: &mut Channel, name: &str, owner_key: Option<&str>, credential: Option<&str>, app_limit: Option<Option<u32>>| {
        let conn = Uuid::new_v4();
        let (res, _) = ch.join(
            Admission {
                version: crate::PRODUCT_VERSION,
                snapshot_form: crate::wire::SnapshotForm::Full,
                capabilities: PeerCapabilities {
                    can_use_peer_transport: true,
                    ..PeerCapabilities::default()
                },
                app_forwarding_limit: app_limit,
                app_forwarding_seq: 0,
                name,
                avatar: None,
                credential,
                owner_key,
                resume: None,
            },
            conn,
            10,
        ).unwrap();
        (conn, res)
    };
    let (app_conn, app_adm) = admit(&mut channel, "Alice", None, None, Some(Some(2)));
    let (page_conn, page_adm) = admit(&mut channel, "Alice", None, Some(&app_adm.credential), None);
    let (_bystander_conn, bystander_adm) = admit(&mut channel, "Bystander", None, None, None);

    let ctx = |session_id: Uuid, connection: Uuid| crate::host::RequestContext {
        connection,
        session_id,
        request_id: None,
        now: 20,
    };
    let prior = crate::Effects::default();

    // Unlinked App updating its forwarding limit leaves shared_forwarding and bystanders untouched.
    let before_bystander = channel.snapshot(bystander_adm.session_id);
    let limit_unlinked = channel.handle(
        &ctx(app_adm.session_id, app_conn),
        Command::SetAppForwardingLimit { limit: Some(1), seq: 1 },
        &prior,
        None,
    ).unwrap();
    assert_eq!(limit_unlinked.broadcast, BroadcastScope::None);
    assert!(channel.snapshot(bystander_adm.session_id) == before_bystander);

    let members = BTreeSet::from([app_adm.session_id, page_adm.session_id]);
    let linked_user = channel.identity.sessions[&page_adm.session_id].user_id;
    let helper_scope = || BroadcastScope::Scoped {
        users: BTreeSet::from([linked_user]), sessions: members.clone(),
    };
    let link_outcome = channel.handle(
        &ctx(page_adm.session_id, page_conn),
        Command::SetHelper { helper_session_id: Some(app_adm.session_id) },
        &prior,
        None,
    ).unwrap();
    assert_eq!(link_outcome.broadcast, helper_scope());
    let limit = channel.handle(
        &ctx(app_adm.session_id, app_conn),
        Command::SetAppForwardingLimit { limit: None, seq: 2 },
        &prior,
        None,
    ).unwrap();
    assert_eq!(limit.broadcast, BroadcastScope::Scoped { users: BTreeSet::new(), sessions: members.clone() });
    for &id in &members {
        let linked = channel.snapshot(id).linked_forwarding.unwrap();
        assert_eq!((linked.app_session_id, linked.limit, linked.limit_seq), (app_adm.session_id, None, 2));
    }
    assert!(channel.snapshot(bystander_adm.session_id) == before_bystander);

    // The old members must both clear the group after unlink.
    let unlink_outcome = channel.handle(
        &ctx(page_adm.session_id, page_conn),
        Command::SetHelper { helper_session_id: None },
        &prior,
        None,
    ).unwrap();
    assert_eq!(unlink_outcome.broadcast, helper_scope());
    assert!(members.iter().all(|&id| channel.snapshot(id).linked_forwarding.is_none()));
    assert!(channel.snapshot(bystander_adm.session_id) == before_bystander);

    // Linking two non-app devices (same user) does not touch shared_forwarding and scopes strictly to Alice's user_id.
    let (_phone_conn, phone_adm) = admit(&mut channel, "Alice", None, Some(&app_adm.credential), None);
    let scoped_helper = channel.handle(
        &ctx(page_adm.session_id, page_conn),
        Command::SetHelper { helper_session_id: Some(phone_adm.session_id) },
        &prior,
        None,
    ).unwrap();
    let alice_user_id = channel.identity.sessions[&page_adm.session_id].user_id;
    assert_eq!(
        scoped_helper.broadcast,
        BroadcastScope::Scoped {
            users: BTreeSet::from([alice_user_id]),
            sessions: BTreeSet::new(),
        }
    );
    assert!(channel.snapshot(bystander_adm.session_id) == before_bystander);
}

#[cfg(feature = "sqlite")]
#[test]
fn scoped_broadcasts_match_authoritative_snapshots_across_third_bystander_cross_room_helper_and_retry() {
    use crate::{
        wire::{Event, HostingMode, ReplyResult, Request, RoomAccess, RoomCreationPolicy, Snapshot},
        Authority, Effects, RoomState, StandbyScope, StoredRoomHost,
    };
    use serde_json::{json, Value};
    use std::collections::{BTreeMap, BTreeSet, VecDeque};
    use std::path::Path;

    struct VerifiedDemoNet {
        authority: Authority,
        hosts: BTreeMap<String, (Uuid, StoredRoomHost)>,
        names: BTreeMap<Uuid, String>,
        sessions: BTreeMap<Uuid, Uuid>,
        credentials: BTreeMap<Uuid, String>,
        delivered: BTreeMap<Uuid, Snapshot>,
    }

    impl VerifiedDemoNet {
        fn new() -> Self {
            let mut authority = Authority::new("owner".into(), vec![]).unwrap();
            authority.set_hosting_mode(HostingMode::Lightweight);
            authority.set_room_creation_policy(RoomCreationPolicy::InviteOnly);
            authority.set_room_scoped_presence(true);
            authority.set_standby_scope(StandbyScope::Room);
            Self {
                authority,
                hosts: BTreeMap::new(),
                names: BTreeMap::new(),
                sessions: BTreeMap::new(),
                credentials: BTreeMap::new(),
                delivered: BTreeMap::new(),
            }
        }

        fn deliver(&mut self, first: Effects) -> BTreeSet<Uuid> {
            let mut queue = VecDeque::from([first]);
            let mut state_recipients = BTreeSet::new();
            while let Some(effects) = queue.pop_front() {
                for closed in effects.close {
                    self.sessions.remove(&closed);
                    self.delivered.remove(&closed);
                }
                for (conn, event) in effects.events.into_iter().chain(effects.conversation_to_writer) {
                    match event {
                        Event::HostInput { room_id, input } => {
                            let now = input.now;
                            let (host_conn, host) = self.hosts.get_mut(&room_id).expect("registered room host");
                            assert_eq!(*host_conn, conn);
                            let output = host.dispatch(input).unwrap();
                            let req = json!({"type":"host_output","roomId":room_id,"output":output}).to_string();
                            queue.push_back(self.authority.handle(conn, Request::parse(&req).unwrap(), now));
                        }
                        Event::Welcome { session_id, credential, state, .. } => {
                            self.sessions.insert(conn, session_id);
                            self.credentials.insert(conn, credential);
                            self.delivered.insert(conn, state);
                        }
                        Event::State { state } => {
                            state_recipients.insert(conn);
                            self.delivered.insert(conn, state);
                        }
                        Event::Error { code, .. } | Event::Reply { result: ReplyResult::Error { code }, .. } => {
                            panic!("unexpected command error on {:?}: {code}", self.names.get(&conn));
                        }
                        _ => {}
                    }
                }
            }
            state_recipients
        }

        fn assert_all_snapshots_exact(&self, label: &str) {
            for (&conn, &session_id) in &self.sessions {
                let actual = self.delivered.get(&conn).expect("online session has delivered snapshot");
                let expected = self.authority.snapshot_for(session_id);
                if *actual != expected {
                    panic!(
                        "{label}: delivered snapshot drifted from authoritative snapshot for {} ({session_id})\nactual={}\nexpected={}",
                        self.names.get(&conn).map(String::as_str).unwrap_or("?"),
                        serde_json::to_string(actual).unwrap(),
                        serde_json::to_string(&expected).unwrap(),
                    );
                }
            }
        }

        fn cmd(&mut self, label: &str, conn: Uuid, mut value: Value, now: u64) -> BTreeSet<Uuid> {
            if value["type"] == "join" {
                value["major"] = json!(crate::PRODUCT_VERSION.major);
                value["minor"] = json!(crate::PRODUCT_VERSION.minor);
                value.as_object_mut().unwrap().entry("canUsePeerTransport").or_insert(json!(true));
            }
            let effects = self.authority.handle(conn, Request::parse(&value.to_string()).unwrap(), now);
            let recipients = self.deliver(effects);
            self.assert_all_snapshots_exact(label);
            recipients
        }

        fn join(&mut self, name: &str, mut value: Value, now: u64) -> Uuid {
            let conn = Uuid::new_v4();
            self.names.insert(conn, name.into());
            value["type"] = json!("join");
            value.as_object_mut().unwrap().entry("name").or_insert(json!(name));
            self.cmd(&format!("join {name}"), conn, value, now);
            conn
        }

        fn create_hidden_room(&mut self, owner: Uuid, now: u64) -> (String, Uuid) {
            let sess = self.sessions[&owner];
            let user = self.delivered[&owner].sessions.iter().find(|s| s.id == sess).unwrap().user_id;
            let mut policy = RoomState::new(
                Uuid::new_v4().to_string(), "Private".into(), Default::default(), user, RoomAccess::Private, true, None,
            ).unwrap();
            let summary = crate::host::RoomSummary::from_policy(&policy);
            let req = json!({
                "type": "create_room",
                "room": summary.creation_settings(),
                "hasPassword": false,
                "requestId": "create"
            }).to_string();
            let first = self.authority.handle(owner, Request::parse(&req).unwrap(), now);
            let room_id = first.events.iter().find_map(|(_, ev)| match ev {
                Event::Reply { result: ReplyResult::RoomCreated { room }, .. }
                | Event::Deferred { result: ReplyResult::RoomCreated { room }, .. } => Some(room.id.clone()),
                _ => None,
            }).expect("room created");
            self.deliver(first);
            policy.id = room_id.clone();
            let host = StoredRoomHost::create(Path::new(":memory:"), policy).unwrap();
            let reg_req = json!({
                "type": "host_register",
                "installation": host.installation(),
                "room": crate::host::RoomSummary::from_policy(host.policy()),
            });
            self.hosts.insert(room_id.clone(), (owner, host));
            let reg_effects = self.authority.handle(owner, Request::parse(&reg_req.to_string()).unwrap(), now);
            let binding_id = reg_effects.events.iter().find_map(|(_, ev)| match ev {
                Event::HostInput { input, .. } => Some(input.binding_id),
                _ => None,
            }).expect("binding id from host registration");
            self.deliver(reg_effects);
            self.assert_all_snapshots_exact("create_hidden_room");
            (room_id, binding_id)
        }

        fn invite_and_browse(&mut self, owner: Uuid, guest: Uuid, room: &str, now: u64) {
            let req = json!({"type":"room_invite","roomId":room,"requestId":"inv"}).to_string();
            let first = self.authority.handle(owner, Request::parse(&req).unwrap(), now);
            let mut queue = VecDeque::from([first]);
            let mut key = None;
            while let Some(effects) = queue.pop_front() {
                for (conn, event) in effects.events.into_iter().chain(effects.conversation_to_writer) {
                    match event {
                        Event::HostInput { room_id, input } => {
                            let t = input.now;
                            let (_, host) = self.hosts.get_mut(&room_id).unwrap();
                            let output = host.dispatch(input).unwrap();
                            let cmd = json!({"type":"host_output","roomId":room_id,"output":output}).to_string();
                            queue.push_back(self.authority.handle(conn, Request::parse(&cmd).unwrap(), t));
                        }
                        Event::Reply { result: ReplyResult::Invite { key: k }, .. } => key = Some(k),
                        Event::State { state } => { self.delivered.insert(conn, state); }
                        _ => {}
                    }
                }
            }
            self.assert_all_snapshots_exact("room_invite");
            self.cmd("enter_room", guest, json!({"type":"enter_room","roomId":room,"inviteKey":key.unwrap()}), now);
            self.cmd("browse", guest, json!({"type":"browse","roomId":room,"active":true}), now);
        }

        fn pair_id(&self, conn: Uuid, peer_conn: Uuid) -> Option<Uuid> {
            let peer_session = self.sessions[&peer_conn];
            self.delivered[&conn].pairs.iter().find(|p| p.peer_id == peer_session).map(|p| p.id)
        }

        fn confirm_pair(&mut self, a: Uuid, b: Uuid, now: u64) -> Uuid {
            let id = self.pair_id(a, b).expect("pair exists on a");
            assert_eq!(self.pair_id(b, a), Some(id));
            self.cmd("confirm a", a, json!({"type":"link_state","pairId":id,"state":"connected"}), now);
            self.cmd("confirm b", b, json!({"type":"link_state","pairId":id,"state":"connected"}), now);
            id
        }
    }

    let mut net = VerifiedDemoNet::new();
    let owner = net.join("Owner", json!({"ownerKey":"owner"}), 100);
    let alice = net.join("Alice", json!({}), 100);
    let alice_cred = net.credentials[&alice].clone();
    let alice_app = net.join("AliceApp", json!({"credential":alice_cred,"appForwardingLimit":2}), 100);
    let alice_phone = net.join("AlicePhone", json!({"credential":alice_cred}), 100);
    let bob = net.join("Bob", json!({}), 100);
    let charlie = net.join("Charlie", json!({}), 100);
    let carol = net.join("Carol", json!({}), 100);
    let dave = net.join("Dave", json!({}), 100);
    let eve = net.join("Eve", json!({}), 100);
    let frank = net.join("Frank", json!({}), 100);
    let idle = net.join("Idle", json!({}), 100);

    // Room A has 3 readers: Alice, Bob, and Charlie (same-room 3rd bystander).
    let (room_a, room_a_binding) = net.create_hidden_room(alice, 100);
    net.cmd("alice browse A", alice, json!({"type":"browse","roomId":room_a,"active":true}), 100);
    net.invite_and_browse(alice, bob, &room_a, 100);
    net.invite_and_browse(alice, charlie, &room_a, 100);

    // Room B has Carol, Dave, and cross-room helper AliceApp (same user_id as Alice).
    let (room_b, _) = net.create_hidden_room(carol, 100);
    net.cmd("carol browse B", carol, json!({"type":"browse","roomId":room_b,"active":true}), 100);
    net.invite_and_browse(carol, dave, &room_b, 100);
    net.invite_and_browse(carol, alice_app, &room_b, 100);

    // Room C has Eve and Frank (completely unrelated to Alice/Room A/Room B).
    let (room_c, _) = net.create_hidden_room(eve, 100);
    net.cmd("eve browse C", eve, json!({"type":"browse","roomId":room_c,"active":true}), 100);
    net.invite_and_browse(eve, frank, &room_c, 100);

    let room_b_c_idle = BTreeSet::from([carol, dave, eve, frank, idle]);
    let unrelated_c_idle = BTreeSet::from([eve, frank, idle]);

    // 1. Same-room 3rd bystander (Charlie) + Room B + Idle stay quiet on (Alice, Bob) standby transitions.
    let ab = net.confirm_pair(alice, bob, 110);
    let disc = net.cmd("ab disconnected", alice, json!({"type":"link_state","pairId":ab,"state":"disconnected"}), 120);
    assert!(disc.is_empty());
    let reconn = net.cmd("ab reconnected", alice, json!({"type":"link_state","pairId":ab,"state":"connected"}), 130);
    assert!(reconn.is_empty());
    let fail_standby = net.cmd("ab standby failed", alice, json!({"type":"link_state","pairId":ab,"state":"failed"}), 200);
    assert_eq!(fail_standby, BTreeSet::from([alice, bob]), "same-room 3rd bystander Charlie must not receive standby pair fail");

    // 2. Active screen demand -> due retry at 5200 notifies ONLY (Alice, Bob), not Charlie or Room B.
    let pub_a = Uuid::new_v4();
    net.cmd("alice publish screen", alice, json!({"type":"publish","publication":{
        "id":pub_a,"roomId":room_a,"kind":"screen","source":{"kind":"screen","name":null},
        "videoSettings":{"ceiling":{"resolution":{"width":1280,"height":720},"maxFramerate":30,"maxBitrate":2500000},"degradationPreference":"balanced"}
    }}), 250);
    net.cmd("bob subscribe screen", bob, json!({"type":"subscribe","publicationId":pub_a,"enabled":true}), 260);
    let retry_eff = net.authority.expire(5_200);
    let retry_rec = net.deliver(retry_eff);
    net.assert_all_snapshots_exact("expire retry (alice, bob)");
    assert_eq!(retry_rec, BTreeSet::from([alice, bob]));

    // 3. Active screen flow + InputPresence + active LinkState::Failed MUST update same-room 3rd bystander Charlie.
    let ab2 = net.confirm_pair(alice, bob, 5_210);
    let alice_sess = net.sessions[&alice];
    let bob_sess = net.sessions[&bob];
    let flow_id = net.delivered[&bob].pairs.iter().find(|p| p.peer_id == alice_sess).unwrap().incoming[0].id;
    net.cmd("bob decoded", bob, json!({"type":"flow_state","pairId":ab2,"flowId":flow_id,"state":"decoded"}), 5_220);
    net.cmd("bob input_register", bob, json!({"type":"input_register","publicationId":pub_a,"flowId":flow_id,"secret":vec![9u8;32]}), 5_230);
    let pres = net.cmd("input_presence", alice, json!({
        "type":"input_presence","publicationId":pub_a,
        "controllers":[{"controllerSessionId":bob_sess,"flowId":flow_id}]
    }), 5_240);
    assert_eq!(pres, BTreeSet::from([alice, alice_app, alice_phone, bob, charlie]));
    assert!(pres.is_disjoint(&room_b_c_idle));
    assert!(net.delivered[&charlie].publications.iter().find(|p| p.id == pub_a).unwrap()
        .audience.iter().any(|a| a.session_id == bob_sess && a.controlling));

    let active_fail = net.cmd("active ab failed", bob, json!({"type":"link_state","pairId":ab2,"state":"failed"}), 5_250);
    assert!(active_fail.is_disjoint(&room_b_c_idle));
    assert!(active_fail.contains(&charlie), "3rd bystander Charlie must observe controlling cleared on active pair fail");
    assert!(!net.delivered[&charlie].publications.iter().find(|p| p.id == pub_a).unwrap()
        .audience.iter().any(|a| a.session_id == bob_sess && a.controlling));

    // 4. Cross-room App helper (AliceApp in Room B helping Alice in Room A): every snapshot stays exact.
    // Because AliceApp gives Alice read access in Room B, Room B readers see Alice's sessions,
    // while unrelated Room C (Eve/Frank) and Idle stay quiet throughout.
    let alice_app_sess = net.sessions[&alice_app];
    let alice_phone_sess = net.sessions[&alice_phone];
    let linked = net.cmd("link cross-room app helper", alice, json!({"type":"set_helper","helperSessionId":alice_app_sess}), 5_300);
    // A visible participant changes recipient_owners even for a reader without a media branch.
    assert!(linked.is_disjoint(&unrelated_c_idle));
    assert!(linked.contains(&charlie));
    assert_eq!(net.delivered[&charlie].recipient_owners.get(&alice_sess), Some(&alice_app_sess));
    let limited = net.cmd("cross-room app limit=1", alice_app, json!({"type":"set_app_forwarding_limit","limit":1,"seq":1}), 5_310);
    assert!(limited.is_disjoint(&unrelated_c_idle));
    let blocked = net.cmd("cross-room app limit=0", alice_app, json!({"type":"set_app_forwarding_limit","limit":0,"seq":2}), 5_320);
    assert!(blocked.is_disjoint(&unrelated_c_idle));
    let unlinked = net.cmd("unlink cross-room app helper", alice, json!({"type":"set_helper","helperSessionId":null}), 5_330);
    assert!(unlinked.is_disjoint(&unrelated_c_idle));
    assert!(unlinked.contains(&charlie));
    assert!(!net.delivered[&charlie].recipient_owners.contains_key(&alice_sess));
    let non_app_helper = net.cmd("link non-app phone helper", alice, json!({"type":"set_helper","helperSessionId":alice_phone_sess}), 5_340);
    assert!(non_app_helper.is_disjoint(&unrelated_c_idle), "non-app helper link must not wake unrelated Room C or Idle");
    assert!(non_app_helper.contains(&carol), "cross-room peer Carol seeing Alice via Room B must receive updated helper_session_id");

    // 5. Disconnect + resume + simultaneous session expiry (Room A) & due retry (Room B) in one expire() tick.
    let cd = net.confirm_pair(carol, dave, 10_000);
    let pub_b = Uuid::new_v4();
    net.cmd("carol publish screen", carol, json!({"type":"publish","publication":{
        "id":pub_b,"roomId":room_b,"kind":"screen","source":{"kind":"screen","name":null},
        "videoSettings":{"ceiling":{"resolution":{"width":1280,"height":720},"maxFramerate":30,"maxBitrate":2500000},"degradationPreference":"balanced"}
    }}), 10_010);
    net.cmd("dave subscribe screen", dave, json!({"type":"subscribe","publicationId":pub_b,"enabled":true}), 10_020);

    // Charlie disconnects at 10_000 (expires after 20_000ms at 30_000).
    let disc_charlie = net.authority.disconnect(charlie, 10_000);
    net.sessions.remove(&charlie);
    net.delivered.remove(&charlie);
    net.deliver(disc_charlie);
    net.assert_all_snapshots_exact("disconnect charlie");

    // Bob disconnects and resumes on a fresh socket before expiry.
    let bob_cred = net.credentials[&bob].clone();
    let disc_bob = net.authority.disconnect(bob, 25_000);
    net.sessions.remove(&bob);
    net.delivered.remove(&bob);
    net.deliver(disc_bob);
    net.assert_all_snapshots_exact("disconnect bob");
    let bob2 = net.join("BobResumed", json!({"credential":bob_cred,"sessionId":bob_sess}), 25_500);
    assert_eq!(net.sessions[&bob2], bob_sess);

    // Fail (carol, dave) at 26_000 so due retry fires at 31_000 alongside Charlie's expiry (>= 30_000).
    net.cmd("cd failed before combined expire", carol, json!({"type":"link_state","pairId":cd,"state":"failed"}), 26_000);
    let combined_eff = net.authority.expire(31_000);
    let combined_rec = net.deliver(combined_eff);
    net.assert_all_snapshots_exact("combined expiry (room A) + due retry (room B)");
    assert!(combined_rec.is_disjoint(&unrelated_c_idle), "unrelated Room C and Idle must stay quiet during combined expiry + due retry");
    assert!(net.pair_id(carol, dave).is_some(), "Room B pair retried on combined expire tick");
    assert!(!net.delivered[&alice].sessions.iter().any(|s| s.id == charlie), "Charlie retired");

    // 6. HostStop and DeleteRoom on hidden private Room A leave Room B, Room C and Idle quiet and exact.
    let stop_rec = net.cmd("host_stop room A", alice, json!({"type":"host_stop","roomId":room_a,"bindingId":room_a_binding}), 31_100);
    assert!(stop_rec.is_disjoint(&room_b_c_idle));
    let del_rec = net.cmd("delete_room room A", alice, json!({"type":"delete_room","roomId":room_a,"deleteData":false}), 31_200);
    assert!(del_rec.is_disjoint(&room_b_c_idle));
    let _ = owner;
}

#[test]
fn idle_room_loses_its_relay_when_the_writer_no_longer_supports_peers() {
    let mut site = crate::Authority::new("owner".into(), vec![]).unwrap();
    let connection = Uuid::new_v4();
    let join = serde_json::json!({"type":"join","name":"Host","major":crate::PRODUCT_VERSION.major,
        "minor":crate::PRODUCT_VERSION.minor,"canUsePeerTransport":true});
    site.handle(connection, Request::parse(&join.to_string()).unwrap(), 0);
    let channel = &mut site.channel;
    let writer = channel.identity.session_for_connection(connection).unwrap();
    let policy = crate::RoomState::new("idle".into(), "Idle".into(), Default::default(),
        channel.identity.sessions[&writer].user_id, RoomAccess::Private, true, None).unwrap();
    let mut room = crate::RoomRuntime::new(policy);
    room.set_writer(writer, HostingMode::Lightweight);
    let projection = room.projection(&channel.identity.endpoints(), channel.identity.owner_id);
    assert!(projection.relay_session_ids.contains(&writer));
    let binding = Binding::for_test(Uuid::new_v4(), writer, connection, 1, 1);
    channel.remote.insert("idle".into(), RemoteRoom::hosted_for_test(binding, projection));
    assert!(channel.reconcile_scoped(1, &BTreeSet::new()).is_some());

    channel.identity.sessions.get_mut(&writer).unwrap().capabilities.can_use_peer_transport = false;
    assert!(channel.reconcile_scoped(2, &BTreeSet::new()).is_none());
    assert!(channel.remote["idle"].projection().unwrap().relay_session_ids.is_empty());
    assert!(channel.reconcile_scoped(3, &BTreeSet::new()).is_some());
}
