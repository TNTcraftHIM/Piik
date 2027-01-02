use piik_core::wire::ReplyResult;
use piik_core::{
    wire::{Event, Request, Snapshot},
    Authority, Effects,
};
use serde_json::{json, Value};
use uuid::Uuid;

fn apply(core: &mut Authority, connection: Uuid, mut command: Value, now: u64) -> Effects {
    if command["type"] == "join" {
        if command.get("major").is_none() {
            command["major"] = json!(piik_core::PRODUCT_VERSION.major);
            command["minor"] = json!(piik_core::PRODUCT_VERSION.minor);
        }
    }
    core.handle(
        connection,
        Request::parse(&command.to_string()).unwrap(),
        now,
    )
}

fn welcome(effects: Effects, connection: Uuid) -> (Uuid, String, Snapshot) {
    effects
        .events
        .into_iter()
        .find_map(|(target, event)| match event {
            Event::Welcome {
                session_id,
                credential,
                state,
                ..
            } if target == connection => Some((session_id, credential, state)),
            _ => None,
        })
        .expect("successful admission")
}

fn join(core: &mut Authority, connection: Uuid, owner: bool, now: u64) -> (Uuid, String, Snapshot) {
    welcome(
        apply(
            core,
            connection,
            json!({"type":"join", "canUsePeerTransport":true, "ownerKey":owner.then_some("owner"), "name":"Friend"}),
            now,
        ),
        connection,
    )
}

fn profiles(
    core: &mut Authority,
    connection: Uuid,
    ids: Vec<Uuid>,
    now: u64,
) -> Vec<piik_core::wire::UserInfo> {
    apply(
        core,
        connection,
        json!({"type":"profiles","requestId":"profiles","ids":ids}),
        now,
    )
    .events
    .into_iter()
    .find_map(|(_, event)| match event {
        Event::Reply { result: ReplyResult::Profiles { profiles, .. }, .. } => Some(profiles),
        _ => None,
    })
    .unwrap()
}

#[test]
fn unnamed_member_and_site_prompt_round_trip_through_the_domain_archive() {
    let mut core = Authority::new("owner".into(), vec![]).unwrap();
    let owner = Uuid::new_v4();
    let (_, _, initial) = join(&mut core, owner, true, 0);
    assert!(!initial.channel.ask_unnamed_member_name);
    let member = Uuid::new_v4();
    let (session, credential, initial) = welcome(
        apply(&mut core, member, json!({"type":"join","name":"  "}), 0),
        member,
    );
    let id = initial
        .sessions
        .iter()
        .find(|entry| entry.id == session)
        .unwrap()
        .user_id;
    assert_eq!(profiles(&mut core, member, vec![id], 0)[0].name, "");
    for (input, expected) in [(" Guest ", "Guest"), (" ", "")] {
        apply(
            &mut core,
            member,
            json!({"type":"set_profile","name":input}),
            1,
        );
        assert_eq!(profiles(&mut core, member, vec![id], 1)[0].name, expected);
    }
    let setting = json!({"type":"update_domain","askUnnamedMemberName":true});
    let rejected = apply(&mut core, member, setting.clone(), 2);
    assert!(rejected
        .events
        .iter()
        .any(|(_, event)| matches!(event, Event::Error { code, .. } | Event::Reply { result: ReplyResult::Error { code }, .. } if code == "forbidden")));
    assert!(
        state(&apply(&mut core, owner, setting, 2), member)
            .channel
            .ask_unnamed_member_name
    );

    let backup = core.export_backup();
    let header = serde_json::to_value(backup.archive_metadata().unwrap()).unwrap();
    let users = serde_json::to_value(backup.users()).unwrap();
    let restore = |header| {
        let archive: piik_core::backup::DomainArchiveMetadata =
            serde_json::from_value(header).unwrap();
        let mut restored = archive
            .into_metadata(serde_json::from_value(users.clone()).unwrap())
            .unwrap()
            .into_authority(vec![])
            .unwrap();
        welcome(
            apply(
                &mut restored,
                member,
                json!({"type":"join","name":"Guest","credential":credential}),
                3,
            ),
            member,
        )
        .2
    };
    let restored = restore(header.clone());
    assert!(restored.channel.ask_unnamed_member_name);
    assert_eq!(
        restored
            .users
            .iter()
            .find(|user| user.id == id)
            .unwrap()
            .name,
        ""
    );
    for field in ["hostingMode", "roomCreationPolicy", "askUnnamedMemberName"] {
        let mut incomplete = header.clone();
        incomplete["state"].as_object_mut().unwrap().remove(field).unwrap();
        assert!(serde_json::from_value::<piik_core::backup::DomainArchiveMetadata>(incomplete).is_err(), "{field}");
    }
}

const PROFILE_AVATAR: &str = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==";

// Compare the wire result so a missing avatar field differs from an explicit null.
fn check_avatar_omission(core: &mut Authority, connection: Uuid, mut query: Value, now: u64) -> Value {
    query["type"] = json!("profiles");
    query["requestId"] = json!("read");
    let mut read = |query| {
        let effects = apply(core, connection, query, now);
        let [(target, Event::Reply { request_id, result: result @ ReplyResult::Profiles { .. }, .. })] =
            effects.events.as_slice() else { panic!("expected one profile reply") };
        assert_eq!(*target, connection);
        assert_eq!(request_id, "read");
        serde_json::to_value(result).unwrap()
    };
    let full = read(query.clone());
    assert!(full.get("omittedAvatars").is_none());
    query["omitAvatars"] = json!(false);
    assert_eq!(read(query.clone()), full);

    let mut expected = full.clone();
    let mut omitted = Vec::new();
    for profile in expected["profiles"].as_array_mut().unwrap() {
        if profile.get_mut("avatar").unwrap().take().is_string() {
            omitted.push(profile["id"].clone());
        }
    }
    if !omitted.is_empty() {
        expected["omittedAvatars"] = Value::Array(omitted);
    }
    query["omitAvatars"] = json!(true);
    assert_eq!(read(query), expected);
    full
}

#[test]
fn omitted_avatars_follow_directory_scope_and_current_profile_versions() {
    let mut core = Authority::new("owner".into(), vec![]).unwrap();
    core.set_hosting_mode(piik_core::wire::HostingMode::Lightweight);
    core.set_room_creation_policy(piik_core::wire::RoomCreationPolicy::InviteOnly);
    core.set_room_scoped_presence(true);
    let owner = Uuid::new_v4();
    let (_, _, initial) = join(&mut core, owner, true, 0);
    let owner_id = initial.users[0].id;
    let guest = Uuid::new_v4();
    let (_, _, state) = join(&mut core, guest, false, 0);
    let guest_id = state.users[0].id;
    let image = PROFILE_AVATAR;
    apply(&mut core, owner, json!({"type":"set_profile","name":"Outside","avatar":image}), 1);
    let scoped = check_avatar_omission(&mut core, guest, json!({}), 1);
    assert_eq!(scoped["total"], 1);
    assert_eq!(scoped["profiles"][0]["id"], json!(guest_id));
    assert_eq!(check_avatar_omission(&mut core, guest, json!({"query":"Outside"}), 1)["total"], 0);

    // A known author remains resolvable by ID outside the current directory.
    let lookup = json!({"ids":[owner_id]});
    let first = check_avatar_omission(&mut core, guest, lookup.clone(), 1);
    assert_eq!(first["profiles"][0]["avatar"], image);
    apply(&mut core, owner, json!({"type":"set_profile","avatar":null}), 2);
    let cleared = check_avatar_omission(&mut core, guest, lookup.clone(), 2);
    assert_eq!(cleared["profiles"][0]["avatar"], Value::Null);
    assert_ne!(cleared["profiles"][0]["version"], first["profiles"][0]["version"]);
    apply(&mut core, owner, json!({"type":"set_profile","avatar":image}), 3);
    assert_eq!(check_avatar_omission(&mut core, guest, lookup, 3), first);
}

#[test]
fn retained_profiles_are_read_in_bounded_pages_without_consuming_live_identity_capacity() {
    let mut core = Authority::new("owner".into(), vec![]).unwrap();
    let owner = Uuid::new_v4();
    let (_, _, initial) = join(&mut core, owner, true, 0);
    let owner_id = initial.users[0].id;
    let image = PROFILE_AVATAR;
    let mut retained = Vec::new();
    for index in 0..75 {
        let connection = Uuid::new_v4();
        let (session, credential, state) = join(&mut core, connection, false, 0);
        let id = state
            .sessions
            .iter()
            .find(|endpoint| endpoint.id == session)
            .unwrap()
            .user_id;
        apply(
            &mut core,
            connection,
            json!({"type":"set_profile","name":format!("Friend {index}"),"avatar":image}),
            0,
        );
        retained.push((id, credential));
        apply(&mut core, connection, json!({"type":"leave"}), 0);
    }
    let hidden = retained[0].0;
    apply(&mut core, owner, json!({"type":"hide_offline_member","userId":hidden,"requestId":"hide"}), 0);
    let current = profiles(&mut core, owner, vec![hidden, hidden, Uuid::new_v4()], 0);
    assert_eq!(current.len(), 1);
    assert_eq!(current[0].avatar.as_deref(), Some(image));
    let original_version = current[0].version.clone();
    let mixed = check_avatar_omission(&mut core, owner, json!({"ids":[hidden, owner_id, hidden, Uuid::new_v4()]}), 0);
    assert_eq!(mixed["total"], 2);
    assert_eq!(mixed["profiles"].as_array().unwrap().iter().filter(|p| p["avatar"] == image).count(), 1);
    check_avatar_omission(&mut core, owner, json!({"ids":[]}), 0);
    let mut cursor = None;
    let mut listed = Vec::new();
    loop {
        let page = apply(
            &mut core,
            owner,
            json!({"type":"profiles","requestId":"page","after":cursor,"query":"  FRIEND "}),
            0,
        );
        let (profiles, total, next) = page
            .events
            .into_iter()
            .find_map(|(_, event)| match event {
                Event::Reply { result: ReplyResult::Profiles { profiles,
                    total,
                    next_cursor,
                    .. }, .. } => Some((profiles, total, next_cursor)),
                _ => None,
            })
            .unwrap();
        let full = check_avatar_omission(&mut core, owner, json!({"after": cursor, "query":"  FRIEND "}), 0);
        assert_eq!(full, json!({"type":"profiles","profiles":profiles,"total":total,"nextCursor":next}));
        assert_eq!(total, 75);
        assert!(profiles.len() <= piik_core::PROFILE_PAGE_SIZE);
        listed.extend(profiles.into_iter().map(|profile| profile.id));
        cursor = next;
        if cursor.is_none() {
            break;
        }
    }
    assert_eq!(listed.len(), 75);
    assert!(!listed.contains(&hidden));
    assert!(listed.windows(2).all(|pair| pair[0] < pair[1]));
    // A cursor is an exclusive UUID bound even when no user owns that UUID.
    for query in [None, Some("  ")] {
        let effects = apply(
            &mut core,
            owner,
            json!({
                "type":"profiles","requestId":"late-page","after":Uuid::from_u128(u128::MAX),"query":query
            }),
            0,
        );
        assert!(effects.events.iter().any(|(_, event)| matches!(event, Event::Reply { result: ReplyResult::Profiles { profiles,total:75,next_cursor:None,.. }, .. } if profiles.is_empty())));
    }
    for query in [
        json!({"type":"profiles","requestId":"bad","ids":vec![owner_id;33]}),
        json!({"type":"profiles","requestId":"bad","ids":[owner_id],"query":"Friend"}),
        json!({"type":"profiles","requestId":"bad","query":"x".repeat(piik_core::MEMBER_NAME_UTF16_LIMIT + 1)}),
    ] {
        assert!(apply(&mut core, owner, query, 0).events.iter().any(
            |(_, e)| matches!(e, Event::Error { code, .. } | Event::Reply { result: ReplyResult::Error { code }, .. } if code == "invalid_profile_query")
        ));
    }
    let checkpoint = serde_json::to_value(core.export_backup()).unwrap();
    assert!(checkpoint["state"]["users"]
        .as_array()
        .unwrap()
        .iter()
        .all(|user| user.get("version").is_none()));
    let metadata: piik_core::backup::DomainMetadata =
        serde_json::from_value(checkpoint).unwrap();
    let mut restored = metadata.into_authority(vec![]).unwrap();
    let connection = Uuid::new_v4();
    let joined = apply(
        &mut restored,
        connection,
        json!({"type":"join","credential":retained[0].1,"name":"Old display"}),
        1,
    );
    let (self_profile, state) = joined
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::Welcome {
                self_profile,
                state,
                ..
            } => Some((self_profile, state)),
            _ => None,
        })
        .unwrap();
    assert_eq!(self_profile.version, original_version);
    assert_eq!(self_profile.avatar.as_deref(), Some(image));
    assert_eq!(state.channel.user_count, 76);
    assert_eq!(state.users.len(), 2); // current endpoint and the offline site owner
    assert!(serde_json::to_value(&state.users)
        .unwrap()
        .as_array()
        .unwrap()
        .iter()
        .all(|user| user.get("avatar").is_none()));
    apply(
        &mut restored,
        connection,
        json!({"type":"set_profile","name":"New name","avatar":null}),
        2,
    );
    let changed = profiles(&mut restored, connection, vec![self_profile.id], 2).remove(0);
    assert_ne!(changed.version, original_version);
    assert!(changed.avatar.is_none());
    let (_, _, state) = join(&mut restored, Uuid::new_v4(), false, 3);
    assert_eq!(state.channel.user_count, 77);
    for name in ["Caf\u{e9}", "Cafe\u{301}"] {
        apply(
            &mut restored,
            connection,
            json!({"type":"set_profile","name":name,"avatar":null}),
            4,
        );
        for query in ["CAF\u{c9}", "CAFE\u{301}"] {
            let found = apply(
                &mut restored,
                connection,
                json!({"type":"profiles","requestId":"normalized","query":query}),
                4,
            );
            assert!(
                found.events.iter().any(
                    |(_, event)| matches!(event, Event::Reply { result: ReplyResult::Profiles { profiles, total:1, .. }, .. }
                if profiles.len()==1 && profiles[0].id==self_profile.id && profiles[0].name==name)
                ),
                "name {name:?} must match query {query:?}"
            );
        }
    }
    let name = "\u{e9}".repeat(piik_core::MEMBER_NAME_UTF16_LIMIT);
    apply(
        &mut restored,
        connection,
        json!({"type":"set_profile","name":name,"avatar":null}),
        5,
    );
    let found = apply(
        &mut restored,
        connection,
        json!({"type":"profiles","requestId":"normalized-limit","query":"e\u{301}".repeat(piik_core::MEMBER_NAME_UTF16_LIMIT)}),
        5,
    );
    assert!(found.events.iter().any(
        |(_, event)| matches!(event, Event::Reply { result: ReplyResult::Profiles { profiles, total:1, .. }, .. }
        if profiles.len()==1 && profiles[0].id==self_profile.id && profiles[0].name==name)
    ));
}

#[test]
fn join_version_is_checked_before_admission_and_tracks_the_resumed_session() {
    use piik_core::PRODUCT_VERSION;

    let mut core = Authority::new("owner".into(), vec![]).unwrap();
    let connection = Uuid::new_v4();
    let incompatible = PRODUCT_VERSION.major ^ 1;
    let refusal = json!({"type":"incompatible_version","major":PRODUCT_VERSION.major,"minor":PRODUCT_VERSION.minor});
    let mut command = json!({"type":"join","major":incompatible,"minor":0,"name":false});
    let event = Request::parse_first(&command.to_string()).err().unwrap();
    assert_eq!(serde_json::to_value(event).unwrap(), refusal);

    command["major"] = json!(PRODUCT_VERSION.major);
    command["requestId"] = json!("join");
    let invalid = Request::parse_first(&command.to_string()).err().unwrap();
    assert!(matches!(*invalid, Event::Reply { request_id, result: ReplyResult::Error { code }, .. } if request_id == "join" && code == "invalid_request"));
    let effects = apply(&mut core, connection, json!({"type":"join","major":incompatible,"minor":0,"name":"Friend"}), 0);
    assert_eq!(effects.close, [connection]);
    assert_eq!(effects.events.len(), 1);
    assert_eq!(serde_json::to_value(&effects.events[0].1).unwrap(), refusal);

    let minor = PRODUCT_VERSION.minor ^ 1;
    let join = json!({"type":"join","name":"Friend","major":PRODUCT_VERSION.major,"minor":minor});
    let effects = apply(&mut core, connection, join, 0);
    let Event::Welcome { version, state, session_id, credential, .. } = &effects.events[0].1 else { panic!("expected welcome") };
    let mut welcome = serde_json::to_value(&effects.events[0].1).unwrap();
    assert_eq!(welcome.as_object_mut().unwrap().remove("answersEveryRequest"), Some(json!(true)));
    assert!(matches!(serde_json::from_value::<Event>(welcome).unwrap(),
        Event::Welcome { answers_every_request: false, .. }));
    assert_eq!(*version, PRODUCT_VERSION);
    assert_eq!(state.sessions.len(), 1);
    assert_eq!(state.sessions[0].version.minor, minor);
    let resume = json!({"type":"join","major":PRODUCT_VERSION.major,"minor":PRODUCT_VERSION.minor,
        "snapshotForm":"conversation","name":"Friend","sessionId":session_id,"credential":credential});
    let resumed = core.handle(Uuid::new_v4(), Request::parse_first(&resume.to_string()).ok().unwrap(), 1);
    assert_eq!(resumed.close, [connection]);
    let Event::ConversationWelcome { version, state, .. } = &resumed.events[0].1 else { panic!("expected resumed welcome") };
    assert_eq!(*version, PRODUCT_VERSION);
    assert_eq!(state.sessions.len(), 1);
    assert_eq!(state.sessions[0].id, *session_id);
    assert_eq!(state.sessions[0].version, PRODUCT_VERSION);
}

#[test]
fn open_site_preserves_personal_identity_and_reserves_metadata_for_its_operator() {
    let mut core = Authority::new("owner".into(), vec![]).unwrap();
    let operator = Uuid::new_v4();
    let (_, operator_credential, _) = join(&mut core, operator, true, 0);
    let visitor = Uuid::new_v4();
    let (session, credential, initial) = join(&mut core, visitor, false, 0);
    let user = initial
        .sessions
        .iter()
        .find(|value| value.id == session)
        .unwrap()
        .user_id;
    let channel = serde_json::to_value(initial.channel).unwrap();
    for removed in ["access", "hasPassword", "inviteHash"] {
        assert!(channel.get(removed).is_none());
    }
    let change = json!({"type":"update_domain","name":"Friends","icon":"couch","access":"private"});
    assert!(apply(&mut core, visitor, change.clone(), 1)
        .events
        .iter()
        .any(|(_, event)| matches!(event, Event::Error { code, .. } | Event::Reply { result: ReplyResult::Error { code }, .. } if code=="forbidden")));
    assert_eq!(
        state(&apply(&mut core, operator, change, 1), visitor)
            .channel
            .name,
        "Friends"
    );
    assert!(core.is_owner_credential(&operator_credential));
    assert!(!core.is_owner_credential(&credential));
    core.disconnect(visitor, 2);
    let next = Uuid::new_v4();
    let (resumed, same_credential, current) = welcome(
        apply(
            &mut core,
            next,
            json!({"type":"join","name":"Visitor","credential":credential,"sessionId":session}),
            3,
        ),
        next,
    );
    assert_eq!(resumed, session);
    assert_eq!(same_credential, credential);
    assert_eq!(
        current
            .sessions
            .iter()
            .find(|value| value.id == resumed)
            .unwrap()
            .user_id,
        user
    );
    assert!(Request::parse(r#"{"type":"domain_invite"}"#).is_err());
}

fn state(effects: &Effects, connection: Uuid) -> &Snapshot {
    effects
        .events
        .iter()
        .find_map(|(target, event)| match event {
            Event::State { state } if *target == connection => Some(state),
            _ => None,
        })
        .expect("personalized state")
}

#[test]
fn a_lobby_pair_stays_quiet_on_dual_confirmation_until_leave() {
    let mut core = Authority::new("owner".into(), vec![]).unwrap();
    let [first, second] = [(); 2].map(|_| Uuid::new_v4());
    let (session, _, _) = join(&mut core, first, false, 0);
    let (_, _, joined) = join(&mut core, second, false, 1);
    let pair = joined.pairs.iter().find(|p| p.peer_id == session).unwrap().id;
    let connected = json!({"type":"link_state","state":"connected","pairId":pair});
    assert!(apply(&mut core, first, connected.clone(), 2).events.is_empty());
    assert!(apply(&mut core, second, connected.clone(), 3).events.is_empty());
    assert!(apply(&mut core, first, connected.clone(), 4).events.is_empty());
    assert!(apply(&mut core, second, connected, 4).events.is_empty());
    let left = apply(&mut core, second, json!({"type":"leave"}), 5);
    assert!(state(&left, first).pairs.is_empty());
}

#[cfg(feature = "sqlite")]
mod support;

#[cfg(feature = "sqlite")]
#[test]
fn replacement_fences_old_commands_and_close_without_retiring_healthy_sources() {
    use piik_core::wire::RoomAccess;
    let mut core = support::RoomNetwork::new();
    let owner = Uuid::new_v4();
    let old = Uuid::new_v4();
    let current = Uuid::new_v4();
    let watcher = Uuid::new_v4();
    let (owner_session, _, _) = welcome(
        core.command_at(
            owner,
            json!({"type":"join","ownerKey":"owner","name":"Owner"}),
            0,
        ),
        owner,
    );
    let (session, credential, _) = welcome(
        core.command_at(old, json!({"type":"join","name":"Source"}), 0),
        old,
    );
    core.command_at(watcher, json!({"type":"join","name":"Watcher"}), 0);
    let room = core.create(owner, RoomAccess::Public, false);
    let own_source = Uuid::new_v4();
    let other_source = Uuid::new_v4();
    for (connection, source) in [(owner, own_source), (old, other_source)] {
        core.command_at(connection, json!({"type":"publish","publication":{"id":source,"roomId":room,"kind":"screen","source":{"kind":"screen","name":null},"videoSettings":{"ceiling":{"resolution":{"width":1280,"height":720},"maxFramerate":29.97,"maxBitrate":2500000},"degradationPreference":"balanced"}}}), 100);
    }
    core.command_at(
        watcher,
        json!({"type":"subscribe","publicationId":own_source,"enabled":true}),
        100,
    );
    let pair = core
        .state(watcher)
        .pairs
        .iter()
        .find(|pair| pair.peer_id == owner_session)
        .unwrap()
        .id;
    for connection in [owner, watcher] {
        let effects = core.command_at(
            connection,
            json!({"type":"link_state","pairId":pair,"state":"connected"}),
            100,
        );
        assert!(!effects
            .events
            .iter()
            .any(|(_, event)| matches!(event, Event::Error { .. } | Event::Reply { result: ReplyResult::Error { .. }, .. })));
    }
    let flow = core
        .state(watcher)
        .pairs
        .iter()
        .filter(|candidate| candidate.id == pair)
        .flat_map(|pair| &pair.incoming)
        .find(|flow| flow.publication_id == own_source)
        .unwrap()
        .id;
    core.command_at(
        watcher,
        json!({"type":"flow_state","flowId":flow,"pairId":pair,"state":"decoded"}),
        100,
    );
    let resumed = core.command_at(
        current,
        json!({"type":"join","name":"Source","credential":credential,"sessionId":session}),
        150,
    );
    assert_eq!(resumed.close, vec![old]);
    assert_eq!(welcome(resumed, current).0, session);
    let stale = core.command_at(
        old,
        json!({"type":"unpublish","publicationId":other_source}),
        160,
    );
    assert_eq!(stale.close, vec![old]);
    assert!(core.authority.disconnect(old, 170).events.is_empty());
    core.command_at(
        owner,
        json!({"type":"set_profile","avatar":null,"name":"Owner"}),
        180,
    );
    assert!(core
        .state(current)
        .publications
        .iter()
        .any(|source| source.id == other_source));
    let disconnected = core.authority.disconnect(current, 200);
    core.deliver(disconnected);
    assert!(core.authority.disconnect(current, 15_000).events.is_empty());
    assert!(core.authority.expire(20_199).events.is_empty());
    let expired = core.authority.expire(20_200);
    core.deliver(expired);
    let remaining = core.state(watcher);
    assert!(!remaining
        .publications
        .iter()
        .any(|source| source.id == other_source));
    assert!(remaining
        .publications
        .iter()
        .any(|source| source.id == own_source));
    assert!(remaining.pairs.iter().any(|candidate| candidate.id == pair));
    assert!(!remaining
        .sessions
        .iter()
        .any(|endpoint| endpoint.id == session));
}

#[cfg(feature = "sqlite")]
#[test]
fn hosted_history_uses_authenticated_peer_author_and_the_original_confirmation() {
    use piik_core::{
        conversation::{ConversationCommand, ConversationResult},
        history::HistoryResult,
        wire::RoomAccess,
    };
    let mut core = support::RoomNetwork::new();
    let owner = Uuid::new_v4();
    let author = Uuid::new_v4();
    core.command(
        owner,
        json!({"type":"join","name":"Owner","ownerKey":"owner"}),
    );
    let (session, _, joined) = welcome(
        core.command(author, json!({"type":"join","name":"Writer"})),
        author,
    );
    let user = joined
        .sessions
        .iter()
        .find(|entry| entry.id == session)
        .unwrap()
        .user_id;
    let room = core.create(owner, RoomAccess::Public, false);
    core.command(author, json!({"type":"browse","active":true,"roomId":room}));
    let send = |text: &str| ConversationCommand::Chat {
        mentions: vec![],
        reply: None,
        inline_images: Default::default(),
        text: text.into(),
        nonce: "send-once".into(),
        attachments: vec![],
    };
    let ConversationResult::History(HistoryResult::Sent(first)) = core
        .peer_request(author, &room, send("  Hello  "))
        .result
        .unwrap()
    else {
        panic!("confirmed send")
    };
    assert!(first.inserted);
    assert_eq!(first.message.message.user_id, user);
    assert_eq!(first.message.message.text, "  Hello  ");
    assert_eq!(first.message.message.seq, 1);
    let ConversationResult::History(HistoryResult::Sent(retry)) = core
        .peer_request(author, &room, send("Changed retry"))
        .result
        .unwrap()
    else {
        panic!("original confirmation")
    };
    assert!(!retry.inserted);
    assert_eq!(
        serde_json::to_value(first.message).unwrap(),
        serde_json::to_value(retry.message).unwrap()
    );
    assert!(
        matches!(core.peer_request(author, &room, ConversationCommand::History { before:Some(12), parts: vec!["inlineImages".into()] }).result,
        Ok(ConversationResult::History(HistoryResult::Page { messages, .. })) if messages.len() == 1)
    );
}

#[test]
fn public_dispatch_owns_authorization_state_before_ack_and_explicit_leave() {
    assert!(matches!(
        Authority::new("".into(), vec![]),
        Err("invalid_owner_key")
    ));
    let mut core = Authority::new("owner".into(), vec![]).unwrap();
    let owner = Uuid::new_v4();
    let guest = Uuid::new_v4();
    join(&mut core, owner, true, 0);
    let (guest_session, _, joined) = join(&mut core, guest, false, 0);
    let guest_user = joined
        .sessions
        .iter()
        .find(|endpoint| endpoint.id == guest_session)
        .unwrap()
        .user_id;
    let claimed = Uuid::new_v4();
    let created = apply(
        &mut core,
        guest,
        json!({"type":"create_room", "room":{"id":"claimed", "creatorId":claimed, "name":"Friends",
            "icon":"couch", "access":"public", "hidden":false}, "requestId":"create"}),
        2,
    );
    assert!(created.close.is_empty());
    assert!(
        matches!(created.events.last(), Some((target, Event::Reply { request_id, result: ReplyResult::RoomCreated { room }, .. }))
        if *target == guest && room.creator_id == guest_user && room.creator_id != claimed && room.id != "claimed"
            && room.voice_bitrate == piik_core::DEFAULT_VOICE_BITRATE
            && room.relay_capacity == piik_core::DEFAULT_RELAY_CAPACITY && request_id == "create")
    );
    let left = apply(
        &mut core,
        guest,
        json!({"type":"leave", "requestId":"leave"}),
        3,
    );
    assert_eq!(left.close, vec![guest]);
    assert!(
        matches!(left.events.last(), Some((target, Event::Reply { request_id, result: ReplyResult::Done, .. })) if *target == guest && request_id == "leave")
    );
    assert!(!state(&left, owner)
        .sessions
        .iter()
        .any(|endpoint| endpoint.id == guest_session));
    assert!(core.disconnect(guest, 4).events.is_empty());
}

#[test]
fn admission_expires_old_endpoint_without_requiring_a_transport_timer() {
    let mut core = Authority::new("owner".into(), vec![]).unwrap();
    let owner = Uuid::new_v4();
    join(&mut core, owner, true, 0);
    let old = Uuid::new_v4();
    let (old_session, credential, _) = join(&mut core, old, false, 0);
    core.disconnect(old, 100);
    let current = Uuid::new_v4();
    let renewed = apply(
        &mut core,
        current,
        json!({"type":"join", "credential":credential, "sessionId":old_session, "name":"Friend"}),
        20_100,
    );
    assert!(renewed.checkpoint.is_none(), "a personal credential rejoin needs no rollback copy");
    let (new_session, _, state) = welcome(renewed, current);
    assert_ne!(old_session, new_session);
    assert_eq!(state.sessions.len(), 2);
    assert!(!state
        .sessions
        .iter()
        .any(|session| session.id == old_session));
}

#[test]
fn failed_profile_save_preserves_expiry_and_discards_the_unconfirmed_change() {
    let mut core = Authority::new("owner".into(), vec![]).unwrap();
    let owner = Uuid::new_v4();
    join(&mut core, owner, true, 0);
    let guest = Uuid::new_v4();
    let (expired, _, _) = join(&mut core, guest, false, 0);
    core.disconnect(guest, 0);

    let mut effects = apply(&mut core, owner,
        json!({"type":"set_profile","name":"Unconfirmed","requestId":"edit"}), 20_000);
    let Some(piik_core::Checkpoint::User(_, rollback)) = effects.checkpoint.take() else {
        panic!("a profile change must be saved")
    };
    rollback.restore(&mut core, &mut effects, 20_000);
    assert_eq!(core.owner_name(), Some("Friend"));
    assert!(effects.events.iter().any(|(to, event)| *to == owner &&
        matches!(event, Event::State { state } if !state.sessions.iter().any(|s| s.id == expired))));
    let replies: Vec<_> = effects.events.iter().filter_map(|(to, event)| match event {
        Event::Reply { request_id, result, .. } if *to == owner && request_id == "edit" => Some(result),
        _ => None,
    }).collect();
    assert!(matches!(replies.as_slice(), [ReplyResult::Error { code }] if code == "storage_failed"));
}

#[test]
fn domain_checkpoint_and_backup_preserve_profile_across_endpoint_admission() {
    let mut core = Authority::new("owner".into(), vec![]).unwrap();
    assert_eq!(core.owner_name(), None);
    // A fresh persistent checkpoint may reserve an owner who has not joined yet.
    let fresh = core.export_backup();
    assert!(fresh.clone().into_authority(vec![]).is_ok());
    assert!(fresh.archive_metadata().is_err());
    let guest = Uuid::new_v4();
    join(&mut core, guest, false, 0);
    assert!(core.export_backup().into_authority(vec![]).is_ok());
    apply(&mut core, guest, json!({"type":"leave"}), 0);
    let owner = Uuid::new_v4();
    let (_, credential, initial) = join(&mut core, owner, true, 0);
    assert!(initial.channel.rooms.is_empty());
    let avatar = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==";
    apply(
        &mut core,
        owner,
        json!({"type":"set_profile","avatar":avatar,"name":"Saved owner"}),
        1,
    );
    let checkpoint = serde_json::to_value(core.export_state()).unwrap();
    assert_eq!(checkpoint["version"], 7);
    assert!(checkpoint.get("rooms").is_none());
    assert_eq!(checkpoint["hostedRooms"], json!({}));
    let mut restored = Authority::new("owner".into(), vec![]).unwrap();
    restored
        .import_state(serde_json::from_value(checkpoint.clone()).unwrap())
        .unwrap();
    assert_eq!(restored.owner_name(), Some("Saved owner"));
    let backup = serde_json::to_value(restored.export_backup()).unwrap();
    assert_eq!(backup["version"], 3);
    let backup: piik_core::backup::DomainMetadata = serde_json::from_value(backup).unwrap();
    restored = backup.into_authority(vec![]).unwrap();
    for admission in [
        json!({"type":"join","ownerKey":"owner","name":"Old owner page"}),
        json!({"type":"join","credential":credential,"name":"Piik Native"}),
    ] {
        let connection = Uuid::new_v4();
        let (_, _, state) = welcome(apply(&mut restored, connection, admission, 2), connection);
        assert_eq!(state.users[0].name, "Saved owner");
        assert_eq!(
            profiles(&mut restored, connection, vec![state.users[0].id], 2)[0]
                .avatar
                .as_deref(),
            Some(avatar)
        );
        assert_eq!(restored.owner_name(), Some("Saved owner"));
    }
    for field in ["id", "ownerId"] {
        let mut invalid = checkpoint.clone();
        invalid[field] = json!(Uuid::nil());
        assert_eq!(
            restored.import_state(serde_json::from_value(invalid).unwrap()),
            Err("invalid_state")
        );
        assert_eq!(restored.owner_name(), Some("Saved owner"));
    }
    let mut old = checkpoint;
    old["version"] = json!(6);
    assert_eq!(
        restored.import_state(serde_json::from_value(old).unwrap()),
        Err("invalid_state")
    );
    assert_eq!(restored.owner_name(), Some("Saved owner"));
}

#[test]
fn profile_update_and_clear_follow_the_user_across_live_endpoints() {
    let mut core = Authority::new("owner".into(), vec![]).unwrap();
    let first = Uuid::new_v4();
    let (first_session, credential, _) = join(&mut core, first, false, 0);
    let second = Uuid::new_v4();
    let (_, _, initial) = welcome(
        apply(
            &mut core,
            second,
            json!({"type":"join", "credential":credential, "name":"Old device name"}),
            1,
        ),
        second,
    );
    let user_id = initial
        .sessions
        .iter()
        .find(|session| session.id == first_session)
        .unwrap()
        .user_id;
    let stranger = Uuid::new_v4();
    join(&mut core, stranger, true, 2);
    let avatar = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==";
    let updated = apply(
        &mut core,
        first,
        json!({"type":"set_profile", "name":" Same friend ", "avatar":avatar, "requestId":"profile"}),
        3,
    );
    for connection in [first, second, stranger] {
        let snapshot = state(&updated, connection);
        let user = snapshot
            .users
            .iter()
            .find(|user| user.id == user_id)
            .unwrap();
        assert_eq!(user.name, "Same friend");
        let profile = profiles(&mut core, connection, vec![user_id], 3).remove(0);
        assert_eq!(profile.avatar.as_deref(), Some(avatar));
        assert_eq!(user.version, profile.version);
    }
    assert!(updated.events.iter().any(|(target, event)| *target == first
        && matches!(event, Event::Reply { request_id, result: ReplyResult::Done, .. } if request_id == "profile")));
    let repeated = apply(
        &mut core,
        second,
        json!({"type":"set_profile", "name":" Same friend ", "avatar":avatar, "requestId":"repeat"}),
        3,
    );
    assert!(matches!(repeated.events.as_slice(), [(target, Event::Reply { request_id, result: ReplyResult::Done, .. })]
        if *target == second && request_id == "repeat"));
    core.disconnect(first, 4);
    let resumed = Uuid::new_v4();
    let (_, _, snapshot) = welcome(
        apply(
            &mut core,
            resumed,
            json!({"type":"join", "credential":credential, "sessionId":first_session, "name":"Stale startup name"}),
            5,
        ),
        resumed,
    );
    assert_eq!(
        profiles(&mut core, resumed, vec![user_id], 5)[0]
            .avatar
            .as_deref(),
        Some(avatar)
    );
    let previous_version = snapshot
        .users
        .iter()
        .find(|user| user.id == user_id)
        .unwrap()
        .version
        .clone();
    let cleared = apply(
        &mut core,
        second,
        json!({"type":"set_profile", "name":"Same friend", "avatar":null}),
        6,
    );
    assert!(profiles(&mut core, resumed, vec![user_id], 6)[0]
        .avatar
        .is_none());
    assert_ne!(
        state(&cleared, resumed)
            .users
            .iter()
            .find(|user| user.id == user_id)
            .unwrap()
            .version,
        previous_version
    );
    assert!(serde_json::to_value(core.export_state()).unwrap()["users"]
        .as_array()
        .unwrap()
        .iter()
        .find(|user| user["id"] == user_id.to_string())
        .unwrap()["avatar"]
        .is_null());
}

#[test]
fn offline_member_cleanup_hides_from_directory_retains_identity_and_relists_on_return() {
    use piik_core::backup::{DomainArchiveCheck, DomainMetadata};

    let mut core = Authority::new("owner".into(), vec![]).unwrap();
    let owner_conn = Uuid::new_v4();
    let guest_conn = Uuid::new_v4();
    let (owner_session, _, owner_snap) = join(&mut core, owner_conn, true, 0);
    let owner_id = owner_snap.sessions.iter().find(|s| s.id == owner_session).unwrap().user_id;
    let (guest_session, guest_cred, guest_snap) = join(&mut core, guest_conn, false, 0);
    let guest_id = guest_snap.sessions.iter().find(|s| s.id == guest_session).unwrap().user_id;
    apply(
        &mut core,
        guest_conn,
        json!({"type":"set_profile","name":"ReturningFriend","requestId":"name"}),
        1,
    );

    let profile_query = |core: &mut Authority, conn: Uuid, query: Option<&str>, now: u64| {
        apply(
            core,
            conn,
            json!({"type":"profiles","requestId":"q","query":query}),
            now,
        )
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::Reply { result: ReplyResult::Profiles { profiles, total, next_cursor, .. }, .. } => {
                Some((profiles, total, next_cursor))
            }
            _ => None,
        })
        .unwrap()
    };

    let reply_error = |effects: &piik_core::Effects, conn: Uuid, req: &str| -> Option<String> {
        effects.events.iter().find_map(|(to, event)| match event {
            Event::Reply { request_id, result: ReplyResult::Error { code }, .. }
                if *to == conn && request_id == req => Some(code.clone()),
            _ => None,
        })
    };

    // Non-manager cannot hide anyone.
    let denied = apply(&mut core, guest_conn, json!({"type":"hide_offline_member","userId":owner_id,"requestId":"deny"}), 2);
    assert_eq!(reply_error(&denied, guest_conn, "deny").as_deref(), Some("forbidden"));
    // Owner cannot hide self or unknown user.
    let self_hide = apply(&mut core, owner_conn, json!({"type":"hide_offline_member","userId":owner_id,"requestId":"self"}), 2);
    assert_eq!(reply_error(&self_hide, owner_conn, "self").as_deref(), Some("forbidden"));
    let unknown = apply(&mut core, owner_conn, json!({"type":"hide_offline_member","userId":Uuid::new_v4(),"requestId":"missing"}), 2);
    assert_eq!(reply_error(&unknown, owner_conn, "missing").as_deref(), Some("unknown_user"));
    // Online user, linked Native helper session, and recovering user (within 20 s) cannot be hidden.
    let helper_conn = Uuid::new_v4();
    let (helper_session, _, _) = welcome(
        apply(
            &mut core,
            helper_conn,
            json!({"type":"join","canUsePeerTransport":true,"credential":guest_cred,"name":"","appForwardingLimit":null}),
            2,
        ),
        helper_conn,
    );
    apply(&mut core, guest_conn, json!({"type":"set_helper","helperSessionId":helper_session}), 2);
    let online = apply(&mut core, owner_conn, json!({"type":"hide_offline_member","userId":guest_id,"requestId":"online"}), 2);
    assert_eq!(reply_error(&online, owner_conn, "online").as_deref(), Some("user_online"));
    core.disconnect(guest_conn, 100);
    let recovering = apply(&mut core, owner_conn, json!({"type":"hide_offline_member","userId":guest_id,"requestId":"recovering"}), 10_000);
    assert_eq!(reply_error(&recovering, owner_conn, "recovering").as_deref(), Some("user_online"));
    // Even after the Browser session expires at 25_000, the surviving linked Native session still blocks hide.
    let linked_alive = apply(&mut core, owner_conn, json!({"type":"hide_offline_member","userId":guest_id,"requestId":"linked"}), 25_000);
    assert_eq!(reply_error(&linked_alive, owner_conn, "linked").as_deref(), Some("user_online"));
    core.disconnect(helper_conn, 25_000);
    let helper_recovering = apply(&mut core, owner_conn, json!({"type":"hide_offline_member","userId":guest_id,"requestId":"helper_rec"}), 35_000);
    assert_eq!(reply_error(&helper_recovering, owner_conn, "helper_rec").as_deref(), Some("user_online"));

    // After all sessions expire (50_000), owner hides the offline member; verify rollback first.
    let mut rolled = apply(&mut core, owner_conn, json!({"type":"hide_offline_member","userId":guest_id,"requestId":"rollback"}), 50_000);
    let Some(piik_core::Checkpoint::User(saved_id, rollback)) = rolled.checkpoint.take() else {
        panic!("hide_offline_member must checkpoint the target user");
    };
    assert_eq!(saved_id, guest_id);
    rollback.restore(&mut core, &mut rolled, 50_000);
    assert_eq!(reply_error(&rolled, owner_conn, "rollback").as_deref(), Some("storage_failed"));
    assert_eq!(profile_query(&mut core, owner_conn, None, 50_000).1, 2);

    // Commit hide_offline_member for real.
    let mut hidden = apply(&mut core, owner_conn, json!({"type":"hide_offline_member","userId":guest_id,"requestId":"hide"}), 50_001);
    let Some(piik_core::Checkpoint::User(saved_id, _)) = hidden.checkpoint.take() else {
        panic!("hide_offline_member must checkpoint the target user");
    };
    assert_eq!(saved_id, guest_id);
    let snap = state(&hidden, owner_conn);
    assert_eq!(snap.channel.user_count, 1);
    assert_eq!(snap.channel.directory_version, 1);

    // Repeat hide is an idempotent no-op without extra checkpoint.
    let repeat = apply(&mut core, owner_conn, json!({"type":"hide_offline_member","userId":guest_id,"requestId":"repeat"}), 50_002);
    assert!(repeat.checkpoint.is_none());

    // Only a known ID can still resolve the hidden member.
    let (listed, listed_total, _) = profile_query(&mut core, owner_conn, None, 50_003);
    assert_eq!(listed_total, 1);
    assert!(listed.iter().all(|user| user.id != guest_id));
    let by_id = profiles(&mut core, owner_conn, vec![guest_id], 50_003);
    assert_eq!(by_id.len(), 1);
    assert_eq!(by_id[0].name, "ReturningFriend");
    let query = Some("  rEtUrNiNg ");
    let (matches, total, next) = profile_query(&mut core, owner_conn, query, 50_003);
    assert!(matches.is_empty());
    assert_eq!((total, next), (0, None));

    // Backup archive preserves unlisted state and refuses unlisted channel owner.
    let metadata = DomainMetadata { version: 3, state: core.export_state(), owner_key: "owner".into() };
    let archive = metadata.archive_metadata().unwrap();
    let restored = archive.clone().into_metadata(metadata.users().to_vec()).unwrap().into_authority(vec![]).unwrap();
    let restored_meta = DomainMetadata { version: 3, state: restored.export_state(), owner_key: "owner".into() };
    assert!(restored_meta.users().iter().find(|u| u.id == guest_id).unwrap().unlisted);
    let mut bad_owner = metadata.users().to_vec();
    bad_owner.iter_mut().find(|u| u.id == owner_id).unwrap().unlisted = true;
    let mut check = DomainArchiveCheck::new(&archive).unwrap();
    assert_eq!(bad_owner.iter().try_for_each(|u| check.accept(u)), Err("invalid_state"));

    // Fresh credential with the same nickname creates a distinct member.
    let impostor_conn = Uuid::new_v4();
    let impostor = apply(&mut core, impostor_conn, json!({"type":"join","name":"ReturningFriend"}), 50_004);
    let impostor_id = impostor.events.iter().find_map(|(to, event)| match event {
        Event::Welcome { self_profile, .. } if *to == impostor_conn => Some(self_profile.id),
        _ => None,
    }).unwrap();
    assert_ne!(impostor_id, guest_id);
    let (matches, total, _) = profile_query(&mut core, owner_conn, query, 50_004);
    assert_eq!(total, 1);
    assert_eq!(matches[0].id, impostor_id);

    // Authenticated return with the original credential relists and checkpoints the returning user.
    let returning_conn = Uuid::new_v4();
    let mut returned = apply(&mut core, returning_conn, json!({"type":"join","name":"Ignored","credential":guest_cred}), 50_005);
    let Some(piik_core::Checkpoint::User(relisted_id, _)) = returned.checkpoint.take() else {
        panic!("returning unlisted member must checkpoint relisting");
    };
    assert_eq!(relisted_id, guest_id);
    let returned_snap = state(&returned, owner_conn);
    assert_eq!(returned_snap.channel.user_count, 3);
    let (after_return, total_after_return, _) = profile_query(&mut core, owner_conn, None, 50_006);
    assert_eq!(total_after_return, 3);
    assert!(after_return.iter().any(|u| u.id == guest_id && u.name == "ReturningFriend"));
    let (matches, total, _) = profile_query(&mut core, owner_conn, query, 50_006);
    assert_eq!(total, 2);
    assert!(matches.iter().any(|u| u.id == guest_id));
}
