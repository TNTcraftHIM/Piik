#![cfg(feature = "sqlite")]

mod support;

use piik_core::wire::ReplyResult;
use piik_core::{
    host::RoomSummary,
    wire::{Event, Request, RoomAccess, RoomCreationPolicy},
    Effects,
};
use serde_json::json;
use support::RoomNetwork;
use uuid::Uuid;

fn denied(effects: Effects, code: &str) {
    assert!(effects
        .events
        .iter()
        .any(|(_, event)| matches!(event, Event::Error { code: actual, .. } | Event::Reply { result: ReplyResult::Error { code: actual }, .. } if actual == code)));
}

#[test]
fn creation_chooses_defaults_but_stored_policy_and_summary_state_them() {
    let mut site = RoomNetwork::new();
    let creator = Uuid::new_v4();
    site.command(creator, json!({"type":"join","name":"Creator"}));
    let settings = json!({"name":"Room","icon":"couch","access":"public","hidden":false});
    let create = |site: &mut RoomNetwork, settings| site.command(
        creator, json!({"type":"create_room","room":settings,"requestId":"create"}),
    );
    let assigned = |effects: Effects| effects.events.into_iter().find_map(|(_, event)| match event {
        Event::Reply { result: ReplyResult::RoomCreated { room }, .. } => Some(room),
        _ => None,
    }).unwrap();
    let summary = assigned(create(&mut site, settings.clone()));
    let policy = summary.new_policy(None, None, None).unwrap();
    assert_eq!(summary.voice_bitrate, piik_core::DEFAULT_VOICE_BITRATE);
    assert_eq!(summary.relay_capacity, piik_core::DEFAULT_RELAY_CAPACITY);
    assert_eq!(summary.voice_bitrate, policy.voice_bitrate);
    assert_eq!(summary.relay_capacity, policy.relay_capacity);

    let mut custom = settings;
    custom["voiceBitrate"] = json!(96_000);
    custom["relayCapacity"] = json!(4);
    let selected = assigned(create(&mut site, custom.clone()));
    assert_eq!((selected.voice_bitrate, selected.relay_capacity), (96_000, Some(4)));
    let writer = selected.new_policy(None, None, None).unwrap();
    assert_eq!((writer.voice_bitrate, writer.relay_capacity), (96_000, Some(4)));
    for (field, code) in [("voiceBitrate", "invalid_audio_bitrate"), ("relayCapacity", "invalid_relay_capacity")] {
        let mut invalid = custom.clone();
        invalid[field] = json!(0);
        let pending = assigned(create(&mut site, invalid));
        assert_eq!(pending.new_policy(None, None, None).err(), Some(code));
        site.command(creator, json!({"type":"cancel_room_creation","roomId":pending.id}));
    }
    let stored = serde_json::to_value(&policy).unwrap();
    let summary = serde_json::to_value(summary).unwrap();
    for field in ["voiceBitrate", "relayCapacity"] {
        let mut incomplete = stored.clone();
        incomplete.as_object_mut().unwrap().remove(field);
        assert!(serde_json::from_value::<piik_core::RoomState>(incomplete).is_err());
        let mut incomplete = summary.clone();
        incomplete.as_object_mut().unwrap().remove(field);
        assert!(serde_json::from_value::<RoomSummary>(incomplete).is_err());
    }
}

#[test]
fn directory_keeps_settings_from_a_writer_that_supports_wider_values() {
    let mut site = RoomNetwork::new();
    let connection = Uuid::new_v4();
    site.command(connection, json!({"type":"join","name":"Operator","ownerKey":"owner"}));
    let room_id = site.create(connection, RoomAccess::Public, false);
    let policy = site.policy(&room_id);
    let mut advertised = RoomSummary::from_policy(&policy);
    advertised.name = "x".repeat(piik_core::wire::NAME_UTF16_LIMIT + 1);
    advertised.voice_bitrate = piik_core::MAX_AUDIO_SEND_BITRATE + 1;
    advertised.relay_capacity = Some(256);
    assert_eq!(advertised.new_policy(None, None, None).err(), Some("invalid_room_name"));

    let installation = site.installation(&room_id);
    let registered = site.authority.handle(
        connection,
        Request::parse(&json!({"type":"host_register","installation":installation,"room":advertised}).to_string()).unwrap(),
        100,
    );
    let input = registered
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::HostInput { input, .. } => Some(input),
            _ => None,
        })
        .expect("registered writer receives a sync");
    let mut output = site.host_turn(&room_id, input);
    // Keep the real writer's binding and scope while emulating newer settings.
    advertised.name.push('!');
    output.projection.summary = advertised.clone();
    let session = output.projection.views.keys().copied().next().unwrap();
    let mut output = serde_json::to_value(output).unwrap();
    let projection = &mut output["projection"];
    let view = &mut projection["views"][session.to_string()];
    view["relayOverride"] = json!(advertised.relay_capacity);
    view["reading"] = json!(true);
    let available = vec![true; 401];
    view["fileAvailability"] = json!({"observationId":Uuid::new_v4(),"available":available});
    let filename = "f".repeat(241);
    let files: Vec<_> = (1..=1001).map(|seq| json!({
        "roomId":room_id, "messageSeq":seq, "authorId":advertised.creator_id,
        "attachment":{"id":Uuid::new_v4(),"name":filename,"size":1,"sha256":"a".repeat(64),"mediaType":"text/plain"},
        "sourceId":session,"upstream":null,"downstream":[],"receiving":false
    })).collect();
    view["files"] = files.into();
    projection["publications"] = json!([{
        "id":Uuid::new_v4(),"roomId":room_id,"userId":advertised.creator_id,"sessionId":session,
        "kind":"screen","paused":false,"audience":[],"directLimit":advertised.relay_capacity,
        "source":{"kind":"screen","name":advertised.name},"title":advertised.name
    }]);
    let url = format!("https://example.test/{}", "x".repeat(piik_core::wire::WATCH_URL_BYTES));
    projection["watchActivities"] = json!([{
        "id":Uuid::new_v4(),"roomId":room_id,"userId":advertised.creator_id,"sessionId":session,
        "source":{"kind":"media","url":url},"viewers":[],
        "playback":{"timeline":"media","position":0,"paused":false,"rate":17,"anchorTime":100}
    }]);
    site.command(connection, json!({"type":"host_output","roomId":room_id,"output":output}));
    let frame = json!({"type":"state","state":site.state(connection)}).to_string();
    let Event::State { state } = piik_core::wire_images::StateImageDecoder::default().decode(&frame).unwrap() else {
        panic!("expected a room state");
    };
    assert_eq!(state.files.len(), 1001);
    assert_eq!(state.files[0].attachment.name, filename);
    let screen = state.publications[0].screen.as_ref().unwrap();
    assert_eq!(screen.title.as_ref(), Some(&advertised.name));
    assert_eq!(screen.source.name, screen.title);
    assert_eq!(screen.direct_limit, advertised.relay_capacity);
    assert_eq!(state.watch_activities[0].playback.rate, 17.0);
    let shown = state.channel
        .rooms
        .iter()
        .find(|room| room.id == room_id)
        .unwrap();
    assert!(shown.available);
    assert_eq!(shown.relay_override, advertised.relay_capacity);
    assert_eq!(shown.file_availability.as_ref().unwrap().available, available);
    assert_eq!(shown.name, advertised.name);
    assert_eq!(shown.voice_bitrate, advertised.voice_bitrate);
    assert_eq!(shown.relay_capacity, advertised.relay_capacity);

    let checkpoint = serde_json::to_string(&site.authority.export_state()).unwrap();
    let mut restored = RoomNetwork::new();
    restored.authority.import_state(serde_json::from_str(&checkpoint).unwrap()).unwrap();
    assert_eq!(serde_json::to_string(&restored.authority.export_state()).unwrap(), checkpoint);
}

#[test]
fn restore_checks_the_replacement_settings_instead_of_the_superseded_summary() {
    let mut site = RoomNetwork::new();
    let (owner, guest) = (Uuid::new_v4(), Uuid::new_v4());
    site.command(owner, json!({"type":"join","name":"Owner","ownerKey":"owner"}));
    site.command(guest, json!({"type":"join","name":"Creator"}));
    let room = site.create(guest, RoomAccess::Public, false);
    let mut policy = site.policy(&room);
    site.command(owner, json!({"type":"set_room_creation_policy","policy":"invite_only"}));
    policy.access = RoomAccess::Private;
    policy.hidden = true;
    let summary = RoomSummary::from_policy(&policy);
    let admission = site.command(guest, json!({"type":"admit_room","room":summary,"requestId":"restore"}));
    assert!(admission.events.iter().any(|(_, event)| matches!(event, Event::Reply { result: ReplyResult::Done, .. })));
    site.restore_room(guest, policy);
    assert!(site.state(guest).channel.rooms.iter().any(|r| r.id == room && r.available && r.hidden));
}

#[test]
fn guest_policy_applies_at_every_directory_write_and_survives_restart() {
    let mut site = RoomNetwork::new();
    let owner = Uuid::new_v4();
    let guest = Uuid::new_v4();
    let stranger = Uuid::new_v4();
    site.command(
        owner,
        json!({"type":"join","name":"Operator","ownerKey":"owner"}),
    );
    let credential = site
        .command(guest, json!({"type":"join","name":"Guest"}))
        .events
        .into_iter()
        .find_map(|(_, e)| match e {
            Event::Welcome { credential, .. } => Some(credential),
            _ => None,
        })
        .unwrap();
    site.command(stranger, json!({"type":"join","name":"Visitor"}));
    let guest_public = site.create(guest, RoomAccess::Public, false);
    let guest_installation = site.installation(&guest_public);
    let guest_summary = RoomSummary::from_policy(&site.policy(&guest_public));
    let public = site.create(owner, RoomAccess::Public, false);
    let restrict = json!({"type":"set_room_creation_policy","policy":"invite_only"});
    denied(site.command(guest, restrict.clone()), "forbidden");
    site.command(owner, restrict);
    // A paused room leaves the directory, except for whoever the site lets remove it.
    assert!(site.only_removable(owner, &guest_public));
    assert!(!site.state(stranger).channel.rooms.iter().any(|room| room.id == guest_public));
    for connection in [owner, stranger] {
        assert!(site.state(connection).channel.rooms.iter().any(|room| room.id == public));
    }
    assert!(site
        .state(owner)
        .channel
        .managed_room_ids
        .contains(&guest_public));
    assert!(site.state(stranger).channel.managed_room_ids.is_empty());
    denied(site.command(guest, json!({"type":"create_room", "room":guest_summary.creation_settings()})), "room_creation_restricted");
    for action in ["admit_room", "host_register"] {
        denied(
            site.command(guest, json!({"type":action, "room":guest_summary, "installation":guest_installation})),
            "room_creation_restricted",
        );
    }
    let private = site.create(guest, RoomAccess::Private, true);
    let private_installation = site.installation(&private);
    let private_summary = RoomSummary::from_policy(&site.policy(&private));
    denied(site.command(guest, json!({"type":"create_room", "room":private_summary.creation_settings(), "hasPassword":true})), "room_creation_restricted");
    let turn = site.authority.handle(
        guest,
        Request::parse(&json!({"type":"browse","roomId":private,"active":true}).to_string())
            .unwrap(),
        100,
    );
    let input = turn
        .events
        .into_iter()
        .find_map(|(_, e)| match e {
            Event::HostInput { input, .. } => Some(input),
            _ => None,
        })
        .unwrap();
    let valid = site.host_turn(&private, input);
    let mut forged = valid.clone();
    forged.projection.summary.hidden = false;
    denied(
        site.command(
            guest,
            json!({"type":"host_output","roomId":private,"output":forged}),
        ),
        "room_creation_restricted",
    );
    site.command(
        guest,
        json!({"type":"host_output","roomId":private,"output":valid}),
    );
    for (hidden, password) in [(false, None), (true, Some("guest-pass"))] {
        denied(site.command(guest, json!({"type":"update_room","roomId":private,"name":"Guest secret","access":"private","hidden":hidden,"icon":"couch","password":password})), "room_creation_restricted");
    }
    site.command(guest, json!({"type":"update_room","roomId":private,"name":"Guest secret","access":"private","hidden":true,"icon":"couch"}));
    assert!(site
        .state(guest)
        .channel
        .rooms
        .iter()
        .any(|room| room.name == "Guest secret"));
    assert!(site.only_removable(owner, &private));
    assert!(site
        .state(stranger)
        .channel
        .rooms
        .iter()
        .all(|room| room.id != private));
    let key = site
        .command(guest, json!({"type":"room_invite","roomId":private,"requestId":"invite"}))
        .events
        .into_iter()
        .find_map(|(_, e)| match e {
            Event::Reply { room_id: Some(_), result: ReplyResult::Invite { key }, .. } => Some(key),
            _ => None,
        })
        .unwrap();
    site.command(
        stranger,
        json!({"type":"enter_room","roomId":private,"inviteKey":key}),
    );
    assert!(site
        .state(stranger)
        .channel
        .rooms
        .iter()
        .any(|room| room.id == private && room.reads()));
    let binding = site
        .state(guest)
        .channel
        .rooms
        .iter()
        .find(|room| room.id == private)
        .unwrap()
        .delivery
        .as_ref()
        .unwrap()
        .binding_id;
    site.command(
        guest,
        json!({"type":"host_stop","roomId":private,"bindingId":binding}),
    );
    let removed = site.command(
        owner,
        json!({"type":"delete_room","roomId":private,"deleteData":true}),
    );
    assert!(removed.events.iter().any(|(_, event)| matches!(
        event,
        Event::Reply { room_id: Some(_), result: ReplyResult::Deleted { data_removed: false }, .. } | Event::Deferred { result: ReplyResult::Deleted { data_removed: false }, .. }
    )));
    let checkpoint = site.authority.export_state();
    let mut restored = RoomNetwork::new();
    restored.authority.import_state(checkpoint).unwrap();
    restored.command(
        guest,
        json!({"type":"join","name":"Guest","credential":credential}),
    );
    assert_eq!(
        restored.state(guest).channel.room_creation_policy,
        RoomCreationPolicy::InviteOnly
    );
    for action in ["admit_room", "host_register"] {
        denied(
            restored.command(guest, json!({"type":action,"room":private_summary,"installation":private_installation})),
            "room_not_in_domain",
        );
    }
    restored.command(
        owner,
        json!({"type":"join","name":"Operator","ownerKey":"owner"}),
    );
    restored.command(
        owner,
        json!({"type":"set_room_creation_policy","policy":"owner_only"}),
    );
    denied(
        restored.command(guest, json!({"type":"create_room","room":private_summary.creation_settings()})),
        "room_creation_restricted",
    );
    restored.create(owner, RoomAccess::Public, false);
}

#[test]
fn invite_only_settles_an_in_flight_public_update_and_followup() {
    let mut site = RoomNetwork::new();
    let owner = Uuid::new_v4();
    let guest = Uuid::new_v4();
    let visitor = Uuid::new_v4();
    site.command(owner, json!({"type":"join","name":"Operator","ownerKey":"owner"}));
    site.command(guest, json!({"type":"join","name":"Guest"}));
    site.command(visitor, json!({"type":"join","name":"Visitor"}));
    let room = site.create(guest, RoomAccess::Private, true);
    let update = json!({"type":"update_room","roomId":room,"name":"Guest room","icon":"couch",
        "access":"public","hidden":false,"requestId":"update"});
    let turn = site.authority.handle(guest, Request::parse(&update.to_string()).unwrap(), 100);
    let input = turn.events.into_iter().find_map(|(_, event)| match event {
        Event::HostInput { input, .. } => Some(input),
        _ => None,
    }).unwrap();
    let output = site.host_turn(&room, input);
    assert!(output.projection.summary.access == RoomAccess::Public);
    assert!(!output.projection.summary.hidden);

    site.command(owner, json!({"type":"set_room_creation_policy","policy":"invite_only"}));
    let update = site.command(guest, json!({"type":"host_output","roomId":room,"output":output}));
    assert!(!site.state(visitor).channel.rooms.iter().any(|r| r.id == room));
    let browse = site.command(guest, json!({"type":"browse","roomId":room,"active":true,"requestId":"browse"}));
    for (effects, id) in [(update, "update"), (browse, "browse")] {
        assert_eq!(effects.events.iter().filter(|(recipient, event)| *recipient == guest
            && matches!(event, Event::Reply { request_id, result: ReplyResult::Error { code }, .. }
                if request_id == id && code == "room_creation_restricted")).count(), 1, "{id}");
    }
    assert!(!site.state(visitor).channel.rooms.iter().any(|r| r.id == room));
}

#[test]
fn only_creating_session_can_cancel_an_unbound_room() {
    let mut site = RoomNetwork::new();
    let [creator, sibling, stranger] = [(); 3].map(|_| Uuid::new_v4());
    let credential = site
        .command(creator, json!({"type":"join","name":"Creator"}))
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::Welcome { credential, .. } => Some(credential),
            _ => None,
        })
        .unwrap();
    site.command(
        sibling,
        json!({"type":"join","name":"Sibling","credential":credential}),
    );
    site.command(stranger, json!({"type":"join","name":"Other","ownerKey":"owner"}));
    let bound = site.create(creator, RoomAccess::Public, false);
    let summary = RoomSummary::from_policy(&site.policy(&bound));
    let create = json!({"type":"create_room","room":summary.creation_settings(),"requestId":"create"});
    let pending = site.command(creator, create).events.into_iter().find_map(|(_, event)| match event {
        Event::Reply { result: ReplyResult::RoomCreated { room }, .. } => Some(room.id),
        _ => None,
    }).unwrap();
    let cancel = |site: &mut RoomNetwork, connection, id: &str| {
        let effects = site.command(
            connection,
            json!({"type":"cancel_room_creation","roomId":id,"requestId":"cancel"}),
        );
        assert!(effects.events.iter().any(|(to, event)| *to == connection
            && matches!(event, Event::Reply { request_id, result: ReplyResult::Done, .. } if request_id=="cancel")));
    };
    for connection in [sibling, stranger] {
        cancel(&mut site, connection, &pending);
    }
    cancel(&mut site, creator, &bound);
    assert!(site
        .state(creator)
        .channel
        .rooms
        .iter()
        .any(|room| room.id == bound));
    for connection in [creator, sibling, stranger] {
        let channel = &site.state(connection).channel;
        assert!(!channel.rooms.iter().any(|room| room.id == pending));
        assert!(!channel.removable_rooms.iter().any(|room| room.id == pending));
    }
    assert!(site.state(stranger).channel.managed_room_ids.contains(&pending));
    cancel(&mut site, creator, &pending);
    assert!(!site.state(stranger).channel.managed_room_ids.contains(&pending));
    cancel(&mut site, creator, &pending);
}
