use crate::identity::PeerCapabilities;
use super::*;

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
    for (id, session) in [("a", creator), ("b", owner), ("c", reader), ("d", creator), ("e", reader)] {
        let summary = RoomSummary {
            id: id.into(), name: id.into(), icon: RoomIcon::default(),
            creator_id: channel.identity.sessions[&session].user_id,
            access: RoomAccess::Private, hidden: true, has_password: false,
            voice_bitrate: crate::DEFAULT_VOICE_BITRATE, relay_capacity: None,
        };
        let mut room = RemoteRoom::restored(summary.clone());
        if id == "c" {
            room.bind(session, channel.identity.sessions[&session].connection.unwrap(), summary, None);
        }
        if id == "e" { room.reserve_for(session); }
        channel.remote.insert(id.into(), room);
    }
    for scoped in [true, false] {
        channel.room_scoped_presence = scoped;
        let directory = channel.broadcast_directory();
        let candidates = |id: Uuid| directory.for_user(channel.identity.sessions[&id].user_id)
            .iter().map(|room| room.summary().id.clone()).collect::<Vec<_>>();
        assert_eq!(candidates(creator), if scoped { vec!["a", "d"] } else { vec!["a", "c", "d"] });
        assert_eq!(candidates(reader), ["c", "e"]);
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
        assert_eq!(serde_json::to_vec(&channel.broadcast_event(session, &channel.broadcast_directory())).unwrap(),
            serde_json::to_vec(&direct).unwrap());
    }
    // A resumed socket has no service role before its own registration.
    channel.identity.sessions.get_mut(&service.session_id).unwrap().connection = Some(Uuid::new_v4());
    assert_eq!(channel.snapshot(service.session_id).channel.managed_room_ids.len(), 4);
    channel.identity.sessions.get_mut(&service.session_id).unwrap().connection = Some(service.connection_id);
    channel.hosting_mode = HostingMode::Hosted;
    assert_eq!(channel.snapshot(service.session_id).channel.managed_room_ids.len(), 4);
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
    authority.channel.accept_host(&room.id, writer_session, writer, host.finish(None).unwrap(), 0).unwrap();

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
fn pair_repair_uses_only_an_acknowledged_room_scope() {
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
        assert_eq!(binding.awaiting_pair_failure(), !invalidate_scope);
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
    assert!(channel
        .handle(
            &context,
            Command::SetProfile {
                avatar: Some(None),
                name: Some("\u{1f600}".repeat(21))
            },
            &prior
        )
        .is_err());
    assert!(channel
        .handle(
            &context,
            Command::UpdateDomain {
                ask_unnamed_member_name: None,
                name: Some("\u{1f600}".repeat(33)),
                icon: Default::default(),
            },
            &prior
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
            &prior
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
            &prior,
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

    let image = "data:image/png;base64,iVBORw0KGgo=";
    let session = owner.session_id;
    let user_id = channel.identity.owner_id;
    let context = crate::host::RequestContext {
        connection: channel.identity.sessions[&session].connection.unwrap(),
        session_id: session,
        request_id: None,
        now: 0,
    };
    let prior = crate::Effects::default();
    let mut apply = |value| channel.handle(&context, serde_json::from_value(value).unwrap(), &prior);
    apply(serde_json::json!({"type":"set_profile","avatar":image})).unwrap();
    apply(serde_json::json!({"type":"set_profile","name":"Renamed"})).unwrap();
    apply(serde_json::json!({"type":"update_domain","icon":"star"})).unwrap();
    apply(serde_json::json!({"type":"update_domain","name":"New site"})).unwrap();
    let user = &channel.identity.users[&user_id];
    assert_eq!(user.name, "Renamed");
    assert_eq!(user.avatar.as_deref(), Some(image));
    let domain = channel.snapshot(session).channel;
    assert_eq!(domain.name, "New site");
    assert_eq!(serde_json::to_value(domain.icon).unwrap(), "star");
    let clear =
        serde_json::from_value(serde_json::json!({"type":"set_profile","avatar":null})).unwrap();
    channel.handle(&context, clear, &prior).unwrap();
    assert_eq!(channel.identity.users[&user_id].avatar, None);
    assert_eq!(channel.identity.users[&user_id].name, "Renamed");
    assert!(serde_json::from_value::<Command>(
        serde_json::json!({"type":"set_profile","avatar":"bad"})
    )
    .is_err());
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
    channel.handle(&ctx(page, page_conn), Command::SetHelper { helper_session_id: Some(app) }, &prior).unwrap();

    // 2 -> 0 -> 2 causal seq update triggers broadcast even when scalar returns to 2.
    let mut seq_channel = channel.clone();
    let unchanged_same_seq = seq_channel.handle(
        &ctx(app, app_conn),
        Command::SetAppForwardingLimit { limit: Some(2), seq: 0 },
        &prior,
    ).unwrap();
    assert!(!unchanged_same_seq.broadcast);
    let return_to_two = seq_channel.handle(
        &ctx(app, app_conn),
        Command::SetAppForwardingLimit { limit: Some(2), seq: 2 },
        &prior,
    ).unwrap();
    assert!(return_to_two.broadcast);
    assert_eq!(seq_channel.snapshot(app).linked_forwarding.as_ref().unwrap().limit_seq, 2);
    assert_eq!(seq_channel.snapshot(page).linked_forwarding.as_ref().unwrap().limit_seq, 2);
    // Out-of-order older seq cannot regress limit_seq.
    let stale_cmd = seq_channel.handle(
        &ctx(app, app_conn),
        Command::SetAppForwardingLimit { limit: Some(0), seq: 1 },
        &prior,
    ).unwrap();
    assert!(!stale_cmd.broadcast);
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
