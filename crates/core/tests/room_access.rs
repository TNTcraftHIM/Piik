#![cfg(feature = "sqlite")]

use piik_core::wire::{OfflineReason, ReplyResult};
use piik_core::{

    wire::{Event, Snapshot},
    Effects,
};
use serde_json::{json, Value};
use uuid::Uuid;
mod support;
use support::RoomNetwork;

#[test]
fn writer_leave_withdraws_the_binding_before_settling_pending_voice() {
    use piik_core::{host::HostAction, wire::{Command, Request}};
    let mut net = RoomNetwork::new();
    let writer = Uuid::new_v4();
    let reader = Uuid::new_v4();
    admit(&mut net, writer, json!({"type":"join","name":"Writer","ownerKey":"owner"}));
    let (session, _, _) = admit(&mut net, reader, json!({"type":"join","name":"Reader"}));
    let id = room(&mut net, writer, "public", false);
    command(&mut net, reader, json!({"type":"browse","roomId":id,"active":true}));
    let row = net.state(reader).channel.rooms.iter().find(|r| r.id == id).unwrap();
    assert!(row.available && row.reads());
    let binding = row.delivery.as_ref().unwrap().binding_id;

    // Keep the real writer input in flight instead of dispatching its reply.
    let voice = json!({"type":"voice","roomId":id,"joined":true,"muted":true,"deafened":false,"requestId":"voice"});
    let pending = net.authority.handle(reader, Request::parse(&voice.to_string()).unwrap(), 101);
    assert!(pending.events.iter().any(|(to, event)| matches!(event,
        Event::HostInput { room_id, input } if *to == writer && room_id == &id && input.binding_id == binding
            && matches!(&input.action, HostAction::Command { context, command: Command::Voice { .. } }
                if context.connection == reader && context.session_id == session && context.request_id.as_deref() == Some("voice"))
    )));
    assert!(!pending.events.iter().any(|(_, event)| matches!(event, Event::Reply { .. })));

    let left = net.authority.handle(writer, Request { request_id: None, command: Command::Leave }, 102);
    assert!(left.close.contains(&writer) && !left.close.contains(&reader));
    let mut withdrawn = false;
    let mut replies = 0;
    for (to, event) in &left.events {
        match event {
            Event::State { state } if *to == reader => {
                withdrawn = state.channel.rooms.iter().any(|r| r.id == id && !r.available && r.delivery.is_none());
            }
            Event::Reply { request_id, room_id, result } if request_id == "voice" => {
                assert_eq!(*to, reader);
                assert_eq!(room_id.as_ref(), Some(&id));
                assert!(matches!(result, ReplyResult::Unknown));
                assert!(withdrawn, "the reader must see the retired binding before unknown_outcome");
                replies += 1;
            }
            _ => {}
        }
    }
    assert_eq!(replies, 1);
}

#[test]
fn deletion_withdraws_directory_authority_across_restart_without_recreating_the_room() {
    let mut network = RoomNetwork::new();
    let owner = Uuid::new_v4();
    let creator = Uuid::new_v4();
    let stranger = Uuid::new_v4();
    admit(
        &mut network,
        owner,
        json!({"type":"join","name":"Domain owner","ownerKey":"owner"}),
    );
    let (_, credential, _) = admit(
        &mut network,
        creator,
        json!({"type":"join","name":"Creator"}),
    );
    admit(
        &mut network,
        stranger,
        json!({"type":"join","name":"Stranger"}),
    );
    let deleted = room(&mut network, creator, "private", true);
    let sibling = room(&mut network, owner, "public", false);
    let installation = network.installation(&deleted);
    let policy = network.policy(&deleted);
    let summary = piik_core::host::RoomSummary::from_policy(&policy);
    let forbidden = command(
        &mut network,
        stranger,
        json!({"type":"delete_room","deleteData":true,"roomId":deleted,"requestId":"deny"}),
    );
    assert!(forbidden
        .events
        .iter()
        .any(|(_, event)| matches!(event, Event::Error { code, .. } | Event::Reply { result: ReplyResult::Error { code }, .. } if code == "forbidden")));
    let requester = Uuid::new_v4();
    admit(
        &mut network,
        requester,
        json!({"type":"join","name":"Other creator page","credential":credential}),
    );
    let pending = network.authority.handle(
        requester,
        piik_core::wire::Request::parse(
            &json!({"type":"delete_room","deleteData":true,"roomId":deleted,"requestId":"delete"})
                .to_string(),
        )
        .unwrap(),
        100,
    );
    assert!(pending.checkpoint.is_none(), "forwarding deletion only queues a live host request");
    let input = pending
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::HostInput { input, .. } => Some(input),
            _ => None,
        })
        .unwrap();
    let output = network.host_turn(&deleted, input);
    let mut slow = network.authority.clone();
    let expired = slow.expire(100 + piik_core::ROOM_REQUEST_WAIT_MS);
    assert_eq!(expired.events.iter().filter(|(target, event)| *target == requester && matches!(event,
        Event::Reply { request_id, result: piik_core::wire::ReplyResult::Unknown, .. } if request_id == "delete"
    )).count(), 1);
    let retry = slow.handle(requester, piik_core::wire::Request::parse(
        &json!({"type":"delete_room","deleteData":true,"roomId":deleted,"requestId":"retry"}).to_string()
    ).unwrap(), 101 + piik_core::ROOM_REQUEST_WAIT_MS);
    assert!(retry.events.iter().any(|(_, event)| matches!(event, Event::Reply {
        request_id, result: piik_core::wire::ReplyResult::Error { code }, ..
    } if request_id == "retry" && code == "room_busy")));
    let mut late = slow.handle(creator, piik_core::wire::Request::parse(
        &json!({"type":"host_output","requestId":"output","roomId":deleted,"output":output}).to_string()
    ).unwrap(), 101 + piik_core::ROOM_REQUEST_WAIT_MS);
    assert!(late.checkpoint.is_some(), "the late deletion still commits");
    assert!(!late.events.iter().any(|(target, event)| *target == requester && matches!(event, Event::Reply { .. })));
    assert!(matches!(late.events.last(), Some((target, Event::Reply { request_id,
        result: piik_core::wire::ReplyResult::Done, .. })) if *target == creator && request_id == "output"));
    let Some(piik_core::Checkpoint::Header(rollback)) = late.checkpoint.take() else { panic!("missing header") };
    rollback.restore(&mut slow, &mut late, 102 + piik_core::ROOM_REQUEST_WAIT_MS);
    assert!(!late.events.iter().any(|(target, event)| *target == requester && matches!(event, Event::Reply { .. })));
    assert!(matches!(late.events.last(), Some((target, Event::Reply { request_id,
        result: piik_core::wire::ReplyResult::Error { code }, .. }))
        if *target == creator && request_id == "output" && code == "storage_failed"));
    network.authority.disconnect(requester, 100);
    let removed = command(
        &mut network,
        creator,
        json!({"type":"host_output","roomId":deleted,"output":output}),
    );
    assert!(
        !removed
            .events
            .iter()
            .any(|(target, event)| *target == requester && matches!(event, Event::Reply { room_id: Some(_), .. })),
        "a closed requester receives no completion"
    );
    assert!(!network
        .state(creator)
        .channel
        .rooms
        .iter()
        .any(|room| room.id == deleted));
    assert!(network
        .state(creator)
        .channel
        .rooms
        .iter()
        .any(|room| room.id == sibling));

    // A host output already in flight when the room disappears belongs to that room.
    let late = json!({"type":"host_output","roomId":deleted,"output":output});
    let rejected_output = command(&mut network, creator, late.clone());
    assert!(matches!(rejected_output.events.as_slice(), [(target, Event::Error { room_id: Some(id), code })]
        if *target == creator && id == &deleted && code == "room_unavailable"));
    let mut tracked = late;
    tracked["requestId"] = json!("tracked");
    let rejected_output = command(&mut network, creator, tracked);
    assert!(matches!(rejected_output.events.as_slice(), [(target, Event::Reply {
        request_id, result: ReplyResult::Error { code }, ..
    })] if *target == creator && request_id == "tracked" && code == "room_unavailable"));

    let checkpoint = network.authority.export_state();
    let mut reopened = RoomNetwork::new();
    reopened.authority.import_state(checkpoint).unwrap();
    let returning = Uuid::new_v4();
    admit(
        &mut reopened,
        returning,
        json!({"type":"join","name":"Creator","credential":credential}),
    );
    for value in [json!({"type":"host_register","installation":installation,"room":summary})] {
        let result = command(&mut reopened, returning, value);
        assert!(result
            .events
            .iter()
            .any(|(_, event)| matches!(event, Event::Error { .. } | Event::Reply { result: ReplyResult::Error { .. }, .. })));
    }
    let created = command(
        &mut reopened,
        returning,
        json!({"type":"create_room","room":summary.creation_settings()}),
    );
    assert!(created.events.iter().any(|(_, event)| matches!(event, Event::Reply { result: ReplyResult::RoomCreated { room }, .. } | Event::Deferred { result: ReplyResult::RoomCreated { room }, .. } if room.id != deleted && room.creator_id == policy.creator_id)));
    let administrator = Uuid::new_v4();
    admit(
        &mut reopened,
        administrator,
        json!({"type":"join","name":"Domain owner","ownerKey":"owner","canPageRoomRemovals":true}),
    );
    rejected(command(
        &mut reopened,
        administrator,
        json!({"type":"admit_room","room":summary}),
    ));
    // The owner opens the confirmation while only a restore grant exists.
    let page = reopened.command(administrator, json!({"type":"removable_rooms","requestId":"list"}));
    assert!(page.events.iter().any(|(_, event)| matches!(event, Event::Reply {
        result: ReplyResult::RemovableRooms { rooms, .. }, ..
    } if rooms.iter().any(|entry| entry.id == deleted && entry.name.is_none()))));
    let confirmation = piik_core::wire::Request::parse(&json!({
        "type":"revoke_room_restore","roomId":deleted,"requestId":"confirm"
    }).to_string()).unwrap();
    let admitted = command(
        &mut reopened,
        returning,
        json!({"type":"admit_room","room":summary,"requestId":"restore"}),
    );
    assert!(admitted
        .events
        .iter()
        .any(|(_, event)| matches!(event, Event::Reply { request_id, result: ReplyResult::Done, .. } if request_id == "restore")));
    reopened.restore_room(returning, policy);
    let live = reopened.state(returning).channel.rooms.iter().find(|room| room.id == deleted).unwrap();
    let binding = live.delivery.as_ref().unwrap().binding_id;
    let denied = reopened.authority.handle(administrator, confirmation, 100);
    assert!(denied.checkpoint.is_none());
    assert!(matches!(denied.events.as_slice(), [(to, Event::Reply {
        request_id, result: ReplyResult::Error { code }, ..
    })] if *to == administrator && request_id == "confirm" && code == "room_not_in_domain"));
    let fresh = state(reopened.authority.announce(), returning);
    assert!(fresh.channel.rooms.iter().any(|room| room.id == deleted && room.available && room.reads()
        && room.delivery.as_ref().is_some_and(|delivery| delivery.binding_id == binding)));
}

#[test]
fn only_the_site_owner_can_retire_a_creators_restore_grant_before_switching_hosts() {
    use piik_core::{host::ServiceEndpoint, wire::{HostingMode, HostingModeChange}};
    let mut site = RoomNetwork::new();
    let [writer, owner, creator] = std::array::from_fn(|_| Uuid::new_v4());
    let (session_id, _, _) = admit(&mut site, writer, json!({"type":"join","name":"Writer","ownerKey":"owner"}));
    site.authority.set_room_writer(ServiceEndpoint { session_id, connection_id: writer }).unwrap();
    admit(&mut site, owner, json!({"type":"join","name":"Owner","ownerKey":"owner","canPageRoomRemovals":true}));
    admit(&mut site, creator, json!({"type":"join","name":"Creator"}));
    let id = room(&mut site, creator, "private", true);
    let summary = piik_core::host::RoomSummary::from_policy(&site.policy(&id));
    let deleted = site.command(creator, json!({"type":"delete_room","roomId":id,"deleteData":true,"requestId":"delete"}));
    assert!(deleted.events.iter().any(|(to, event)| *to == creator && matches!(event,
        Event::Reply { result: ReplyResult::Deleted { data_removed: true }, .. }
        | Event::Deferred { result: ReplyResult::Deleted { data_removed: true }, .. })));
    let switch = json!({"type":"set_hosting_mode","mode":"hosted","requestId":"switch"});
    let list = json!({"type":"removable_rooms","requestId":"list"});
    let retire = json!({"type":"delete_room","roomId":id,"deleteData":false,"requestId":"remove"});
    assert_eq!(site.state(owner).channel.hosting_mode_change, Some(HostingModeChange::RoomStorage));
    rejected(site.command(owner, switch.clone()));
    rejected(site.command(creator, list.clone()));
    rejected(site.command(creator, retire.clone()));
    let revoke = json!({"type":"revoke_room_restore","roomId":id,"requestId":"revoke"});
    let denied = site.command(creator, revoke.clone());
    assert!(matches!(denied.events.as_slice(), [(to, Event::Reply {
        request_id, result: ReplyResult::Error { code }, ..
    })] if *to == creator && request_id == "revoke" && code == "forbidden"));
    assert_eq!(site.state(owner).channel.removable_room_count, Some(1));
    let page = site.command(owner, list.clone());
    assert!(page.events.iter().any(|(_, event)| matches!(event, Event::Reply {
        result: ReplyResult::RemovableRooms { rooms, next_cursor: None }, ..
    } if rooms.len() == 1 && rooms[0].id == id && rooms[0].name.is_none())));

    // A released page still uses delete_room and expects its original reply.
    let legacy = piik_core::wire::Request::parse(&retire.to_string()).unwrap();
    let removed = site.authority.clone().handle(owner, legacy, 100);
    assert!(removed.events.iter().any(|(to, event)| *to == owner && matches!(event,
        Event::Reply { result: ReplyResult::Deleted { data_removed: false }, .. }
        | Event::Deferred { result: ReplyResult::Deleted { data_removed: false }, .. })));
    let removed = site.command(owner, revoke);
    assert!(removed.events.iter().any(|(to, event)| *to == owner && matches!(event,
        Event::Reply { request_id, result: ReplyResult::Done, .. } if request_id == "revoke")));
    assert_eq!(site.state(owner).channel.removable_room_count, Some(0));
    assert_eq!(site.state(owner).channel.hosting_mode_change, Some(HostingModeChange::Available));
    assert!(site.command(owner, list).events.iter().any(|(_, event)| matches!(event,
        Event::Reply { result: ReplyResult::RemovableRooms { rooms, next_cursor: None }, .. } if rooms.is_empty())));
    rejected(site.command(creator, json!({"type":"admit_room","room":summary,"requestId":"restore"})));
    rejected(site.command(creator, switch.clone()));
    site.command(owner, switch);
    assert_eq!(site.authority.hosting_mode(), HostingMode::Hosted);
}

#[test]
fn channel_owner_removal_retires_an_offline_rooms_invite_and_creator_restore() {
    let mut network = RoomNetwork::new();
    let owner = Uuid::new_v4();
    let creator = Uuid::new_v4();
    let reader = Uuid::new_v4();
    admit(
        &mut network,
        owner,
        json!({"type":"join","name":"Owner","ownerKey":"owner"}),
    );
    let (_, creator_credential, _) = admit(
        &mut network,
        creator,
        json!({"type":"join","name":"Creator"}),
    );
    let (_, reader_credential, _) =
        admit(&mut network, reader, json!({"type":"join","name":"Reader"}));
    let id = room(&mut network, creator, "private", true);
    let key = invite(&mut network, creator, &id);
    let entry = json!({"type":"enter_room","roomId":id,"inviteKey":key});
    command(&mut network, reader, entry.clone());
    assert!(network
        .state(reader)
        .channel
        .rooms
        .iter()
        .any(|room| room.id == id && room.reads()));
    let installation = network.installation(&id);
    let summary = piik_core::host::RoomSummary::from_policy(&network.policy(&id));

    let disconnected = network.authority.disconnect(creator, 200);
    network.deliver(disconnected);
    let removal = command(
        &mut network,
        owner,
        json!({"type":"delete_room","roomId":id,"deleteData":true}),
    );
    assert!(removal.events.iter().any(|(_, event)| matches!(
        event,
        Event::Reply { room_id: Some(_), result: ReplyResult::Deleted { data_removed: false }, .. } | Event::Deferred { result: ReplyResult::Deleted { data_removed: false }, .. }
    )));
    assert!(network
        .state(reader)
        .channel
        .rooms
        .iter()
        .all(|room| room.id != id));

    let saved = serde_json::to_vec(&network.authority.export_backup()).unwrap();
    let checkpoint: piik_core::backup::DomainMetadata =
        serde_json::from_slice(&saved).unwrap();
    let mut reopened = RoomNetwork::new();
    reopened.authority = checkpoint.into_authority(vec![]).unwrap();
    let returning_reader = Uuid::new_v4();
    let (_, _, state) = admit(
        &mut reopened,
        returning_reader,
        json!({
            "type":"join","name":"Reader","credential":reader_credential
        }),
    );
    assert!(state.channel.rooms.iter().all(|room| room.id != id));
    let returning_creator = Uuid::new_v4();
    admit(
        &mut reopened,
        returning_creator,
        json!({
            "type":"join","name":"Creator","credential":creator_credential
        }),
    );
    for request in [
        json!({"type":"host_register","installation":installation,"room":summary}),
        json!({"type":"admit_room","room":summary,"requestId":"restore"}),
    ] {
        let denied = command(&mut reopened, returning_creator, request);
        assert!(denied.events.iter().any(|(_, event)| matches!(event,
            Event::Error { code, .. } | Event::Reply { result: ReplyResult::Error { code }, .. } if code == "room_not_in_domain"
        )));
        assert!(!denied
            .events
            .iter()
            .any(|(_, event)| matches!(event, Event::HostInput { .. })));
    }
    let denied = command(&mut reopened, returning_reader, entry);
    assert!(denied.events.iter().any(|(_, event)| matches!(event,
        Event::Error { code, .. } | Event::Reply { result: ReplyResult::Error { code }, .. } if code == "room_unavailable"
    )));
    assert!(reopened
        .state(returning_reader)
        .channel
        .rooms
        .iter()
        .all(|room| room.id != id));
}

#[test]
fn offline_removal_and_correlated_online_deletion_keep_room_scopes_separate() {
    use piik_core::wire::Request;
    let mut network = RoomNetwork::new();
    let owner = Uuid::new_v4();
    admit(
        &mut network,
        owner,
        json!({"type":"join","name":"Owner","ownerKey":"owner"}),
    );
    let first = room(&mut network, owner, "public", false);
    let second = room(&mut network, owner, "public", false);
    let directory_only = room(&mut network, owner, "public", false);
    let removal = network.authority.handle(owner, Request::parse(&json!({"type":"delete_room","deleteData":false,"roomId":directory_only,"requestId":"no-data-consent"}).to_string()).unwrap(), 100);
    assert!(
        !removal
            .events
            .iter()
            .any(|(_, event)| matches!(event, Event::HostInput { .. })),
        "an online host must never receive a storage deletion without consent"
    );
    let removal = network.deliver(removal);
    assert!(removal.events.iter().any(|(_, event)| matches!(
        event,
        Event::Reply { room_id: Some(_), result: ReplyResult::Deleted { data_removed: false }, .. } | Event::Deferred { result: ReplyResult::Deleted { data_removed: false }, .. }
    )));
    let binding = network
        .state(owner)
        .channel
        .rooms
        .iter()
        .find(|room| room.id == second)
        .unwrap()
        .delivery
        .as_ref()
        .unwrap()
        .binding_id;
    let effects = network.authority.handle(
        owner,
        Request::parse(
            &json!({"type":"delete_room","deleteData":true,"roomId":first,"requestId":"scoped"})
                .to_string(),
        )
        .unwrap(),
        100,
    );
    let input = effects
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::HostInput { input, .. } => Some(input),
            _ => None,
        })
        .unwrap();
    let output = network.host_turn(&first, input);
    let wrong = command(
        &mut network,
        owner,
        json!({"type":"host_output","roomId":second,"output":output}),
    );
    assert!(wrong
        .events
        .iter()
        .any(|(_, event)| matches!(event, Event::Error { .. } | Event::Reply { result: ReplyResult::Error { .. }, .. })));
    let valid = command(
        &mut network,
        owner,
        json!({"type":"host_output","roomId":first,"output":output}),
    );
    assert!(valid.events.iter().any(|(_, event)| matches!(
        event,
        Event::Reply { room_id: Some(_), result: ReplyResult::Deleted { data_removed: true }, .. } | Event::Deferred { result: ReplyResult::Deleted { data_removed: true }, .. }
    )));
    command(
        &mut network,
        owner,
        json!({"type":"host_stop","roomId":second,"bindingId":binding}),
    );
    let removed = command(
        &mut network,
        owner,
        json!({"type":"delete_room","deleteData":true,"roomId":second,"requestId":"offline"}),
    );
    assert!(removed.events.iter().any(|(_, event)| matches!(
        event,
        Event::Reply { room_id: Some(_), result: ReplyResult::Deleted { data_removed: false }, .. } | Event::Deferred { result: ReplyResult::Deleted { data_removed: false }, .. }
    )));
    assert!(network.state(owner).channel.rooms.is_empty());
}

#[test]
fn public_discovery_ends_with_host_presence_while_known_sessions_keep_scoped_status() {
    let mut network = RoomNetwork::new();
    let creator = Uuid::new_v4();
    let visitor = Uuid::new_v4();
    let reader = Uuid::new_v4();
    for connection in [creator, visitor, reader] {
        admit(
            &mut network,
            connection,
            json!({"type":"join","name":"Member"}),
        );
    }
    let id = room(&mut network, creator, "public", false);
    assert!(network
        .state(visitor)
        .channel
        .rooms
        .iter()
        .any(|room| room.id == id && room.available));
    command(
        &mut network,
        reader,
        json!({"type":"browse","roomId":id,"active":true}),
    );
    let effects = network.authority.disconnect(creator, 200);
    network.deliver(effects);
    assert!(network.state(visitor).channel.rooms.is_empty());
    let offline = &network.state(reader).channel.rooms[0];
    assert_eq!(offline.id, id);
    assert_eq!(json!(offline)["offlineReason"], "disconnected");
    assert!(!offline.available && offline.delivery.is_some() && offline.members.is_none());
    let direct = command(
        &mut network,
        visitor,
        json!({"type":"enter_room","roomId":id}),
    );
    assert!(direct.events.iter().any(
        |(_, event)| matches!(event, Event::Error { code, .. } | Event::Reply { result: ReplyResult::Error { code }, .. } if code == "room_host_offline")
    ));
    let late = Uuid::new_v4();
    let (_, _, state) = admit(&mut network, late, json!({"type":"join","name":"Later"}));
    assert!(state.channel.rooms.is_empty());
    let expired = network
        .authority
        .expire(200 + piik_core::RECOVERY_MS);
    network.deliver(expired);
    assert!(network.state(reader).channel.rooms[0].delivery.is_none());
    assert_eq!(json!(network.state(reader).channel.rooms[0])["offlineReason"], "expired");
}

#[test]
fn offline_reason_tracks_leave_policy_and_committed_replacement() {
    use piik_core::{Checkpoint, wire::{Request, Room}};
    let mut net = RoomNetwork::new();
    let [owner, writer, other] = [(); 3].map(|_| Uuid::new_v4());
    admit(&mut net, owner, json!({"type":"join","name":"Owner","ownerKey":"owner"}));
    let (_, credential, _) = admit(&mut net, writer, json!({"type":"join","name":"Writer"}));
    let id = room(&mut net, writer, "public", false);
    let mut row = json!(net.state(writer).channel.rooms[0]);
    assert!(row.get("offlineReason").is_none());
    row["offlineReason"] = json!("future");
    let decoded: Room = serde_json::from_value(row).unwrap();
    assert!(json!(decoded).get("offlineReason").is_none());

    command(&mut net, writer, json!({"type":"leave"}));
    let join = json!({"type":"join","name":"Writer","credential":credential});
    let (_, _, state) = admit(&mut net, other, join.clone());
    assert_eq!(json!(state.channel.rooms[0])["offlineReason"], "stopped");
    for (policy, reason) in [("owner_only", "paused"), ("ordinary", "stopped")] {
        command(&mut net, owner, json!({"type":"set_room_creation_policy","policy":policy}));
        assert_eq!(json!(net.state(other).channel.rooms[0])["offlineReason"], reason);
    }

    let backup = piik_core::StoredRoomHost::create(std::path::Path::new(":memory:"), net.policy(&id)).unwrap();
    let replace = json!({"type":"accept_room_installation","roomId":id,"installation":backup.installation()});
    let mut effects = net.authority.handle(other, Request::parse(&replace.to_string()).unwrap(), 101);
    let Some(Checkpoint::Header(before)) = effects.checkpoint.take() else { panic!("missing checkpoint") };
    before.restore(&mut net.authority, &mut effects, 101);
    assert!(!effects.events.iter().any(|(_, e)| matches!(e, Event::State { .. })));
    let (_, _, restored) = admit(&mut net, Uuid::new_v4(), join);
    assert_eq!(restored.channel.rooms[0].offline_reason, OfflineReason::Stopped);

    // The creator can explicitly reopen the saved copy once the policy allows it.
    let original = net.take_copy(&id);
    net.register_room(other, original);
    assert_eq!(net.state(other).channel.rooms[0].offline_reason, OfflineReason::Unknown);

    command(&mut net, other, replace);
    let replaced = &net.state(other).channel.rooms[0];
    assert!(!replaced.available && replaced.delivery.is_none());
    assert_eq!(json!(replaced)["offlineReason"], "replaced");

    // After an interrupted restore only the accepted copy may finish registration.
    let stale = json!({"type":"host_register","installation":net.installation(&id),
        "room":piik_core::host::RoomSummary::from_policy(&net.policy(&id))});
    installation_refused(command(&mut net, other, stale));
    net.register_room(other, backup);
    assert_eq!(net.state(other).channel.rooms[0].offline_reason, OfflineReason::Unknown);
}

#[test]
fn listed_private_rooms_are_unanswered_at_fresh_welcome_until_each_writer_replies() {
    let mut net = RoomNetwork::new();
    let [writer, reader, returning] = [(); 3].map(|_| Uuid::new_v4());
    admit(&mut net, writer, json!({"type":"join","name":"Writer"}));
    let (old, credential, _) = admit(&mut net, reader, json!({"type":"join","name":"Reader"}));
    let granted = room(&mut net, writer, "private", false);
    let denied = room(&mut net, writer, "private", false);
    let hidden = room(&mut net, writer, "private", true);
    let key = invite(&mut net, writer, &granted);
    command(&mut net, reader, json!({"type":"enter_room","roomId":granted,"inviteKey":key}));
    assert!(net.state(reader).channel.rooms.iter().any(|r| r.id == granted && r.reads()));

    let offline = net.authority.disconnect(reader, 200);
    net.deliver(offline);
    let due = 200 + piik_core::RECOVERY_MS;
    let expired = net.authority.expire(due);
    net.deliver(expired);

    // The Welcome is built before the writers handle this endpoint. RoomNetwork
    // then delivers their real outputs, retaining the last state separately.
    let effects = net.command_at(returning, json!({
        "type":"join", "name":"Reader", "credential":credential, "sessionId":old
    }), due + 1);
    let (fresh, welcome) = effects.events.iter().find_map(|(to, event)| match event {
        Event::Welcome { session_id, state, .. } if *to == returning => Some((*session_id, state)),
        _ => None,
    }).expect("returning reader");
    assert_ne!(fresh, old);
    for (to, event) in &effects.events {
        if *to != returning { continue; }
        if let Event::Welcome { state, .. } | Event::State { state } = event {
            assert!(state.channel.rooms.iter().all(|r| r.id != hidden));
        }
    }
    let answered = net.state(returning);
    for id in [&granted, &denied] {
        let before = welcome.channel.rooms.iter().find(|r| &r.id == id).unwrap();
        assert!(before.available && !before.reads() && before.delivery.is_none());
        assert!(before.history_lineage.is_none());
        assert_eq!(json!(before)["unanswered"], true);
        let after = answered.channel.rooms.iter().find(|r| &r.id == id).unwrap();
        assert!(after.available);
        assert!(json!(after).get("unanswered").is_none());
        assert_eq!(after.reads(), id == &granted);
        assert_eq!(after.history_lineage.is_some(), id == &granted);
        assert_eq!(after.delivery.is_some(), id == &granted);
    }
}

#[test]
fn writer_rebind_keeps_known_rows_without_authority_until_the_new_projection() {
    use piik_core::host::RoomSummary;
    use piik_core::wire::{Request, RoomCreationPolicy};

    for (access, scoped) in [("public", false), ("private", false), ("private", true)] {
        let mut network = RoomNetwork::new();
        if scoped {
            network.authority.set_room_creation_policy(RoomCreationPolicy::InviteOnly);
            network.authority.set_room_scoped_presence(true);
        }
        let [writer, reader, visitor] = [(); 3].map(|_| Uuid::new_v4());
        admit(&mut network, writer, json!({"type":"join","name":"Writer"}));
        let (reader_session, _, reader_state) =
            admit(&mut network, reader, json!({"type":"join","name":"Reader"}));
        admit(
            &mut network,
            visitor,
            json!({"type":"join","name":"Visitor"}),
        );
        let id = room(&mut network, writer, access, access == "private");
        let request = |value: Value| Request::parse(&value.to_string()).unwrap();
        let host_input = |effects: &Effects| {
            effects
                .events
                .iter()
                .find_map(|(_, event)| match event {
                    Event::HostInput { room_id, input } if *room_id == id => Some(input.clone()),
                    _ => None,
                })
                .expect("host input for this room")
        };
        if access == "private" {
            let key = invite(&mut network, writer, &id);
            command(
                &mut network,
                reader,
                json!({"type":"enter_room","roomId":id,"inviteKey":key}),
            );
        }
        command(
            &mut network,
            reader,
            json!({"type":"browse","roomId":id,"active":true}),
        );
        let before = &network.state(reader).channel.rooms[0];
        assert!(before.reads() && before.available && before.reading);
        let old_binding = before.delivery.as_ref().unwrap().binding_id;

        if access == "private" {
            let user = reader_state
                .sessions
                .iter()
                .find(|session| session.id == reader_session)
                .unwrap()
                .user_id;
            let effects = network.authority.handle(
                writer,
                request(json!({
                    "type":"revoke_room_access","roomId":id,"userId":user,"requestId":"revoke"
                })),
                100,
            );
            // The old writer saves the revocation, but its output has not reached the channel.
            network.host_turn(&id, host_input(&effects));
        }

        let installation = network.installation(&id);
        let summary = RoomSummary::from_policy(&network.policy(&id));
        let register = || {
            request(json!({
                "type":"host_register","installation":installation,"room":summary
            }))
        };
        let registration = network.authority.handle(writer, register(), 101);
        let snapshot = |connection| {
            registration
                .events
                .iter()
                .find_map(|(to, event)| match event {
                    Event::State { state } if *to == connection => Some(state),
                    _ => None,
                })
                .expect("immediate directory broadcast")
        };
        let pending = snapshot(reader);
        let row = pending
            .channel
            .rooms
            .iter()
            .find(|room| room.id == id)
            .unwrap();
        assert_eq!(row.name, summary.name);
        assert!(!row.available && !row.reading && row.can.is_empty());
        assert!(json!(row).get("offlineReason").is_none());
        assert!(row.delivery.is_none() && row.history_lineage.is_none() && row.members.is_none());
        assert!(row.participant_session_ids.is_empty() && !row.capabilities.attachments);
        assert!(pending.publications.is_empty() && pending.subscriptions.is_empty());
        if scoped {
            assert!(!registration.events.iter().any(|(to, e)| *to == visitor && matches!(e, Event::State { .. })));
            assert!(network.state(visitor).channel.rooms.is_empty());
        } else {
            assert!(snapshot(visitor).channel.rooms.is_empty());
        }
        rejected(command(
            &mut network,
            reader,
            json!({"type":"room_topology","roomId":id,"requestId":"pending"}),
        ));
        let stale = command(
            &mut network,
            writer,
            json!({
                "type":"host_stop","roomId":id,"bindingId":old_binding,"requestId":"stale"
            }),
        );
        assert!(stale.events.iter().any(|(to, event)| *to == writer
            && matches!(event, Event::Reply { result: ReplyResult::Error { code }, .. } if code == "stale_room_host")));

        // Private policy already revoked this reader. The replacement writer stops
        // before its first projection, so the site has no new confirmation.
        let registration = if access == "private" {
            let binding = host_input(&registration).binding_id;
            command(&mut network, writer, json!({"type":"host_stop","roomId":id,"bindingId":binding}));
            assert!(network.state(reader).channel.rooms.iter().all(|row| row.id != id),
                "an unconfirmed rebind kept a revoked hidden directory entry after stop");
            assert!(network.state(visitor).channel.rooms.is_empty());
            network.authority.handle(writer, register(), 101)
        } else { registration };
        let output = network.host_turn(&id, host_input(&registration));
        command(
            &mut network,
            writer,
            json!({"type":"host_output","roomId":id,"output":output}),
        );
        let after = &network.state(reader).channel.rooms;
        if access == "public" {
            let row = after.iter().find(|room| room.id == id).unwrap();
            assert!(row.available && row.reads());
            assert_ne!(row.delivery.as_ref().unwrap().binding_id, old_binding);
            command(
                &mut network,
                reader,
                json!({"type":"browse","roomId":id,"active":true}),
            );
            network
                .authority
                .set_room_creation_policy(RoomCreationPolicy::OwnerOnly);
            rejected(network.authority.handle(writer, register(), 102));
            network
                .authority
                .set_room_creation_policy(RoomCreationPolicy::Ordinary);
        } else {
            assert!(after.iter().all(|room| room.id != id));
        }
        let reopened = network.authority.handle(writer, register(), 103);
        assert!(reopened.events.iter().any(|(to, e)| *to == writer && matches!(e, Event::State { state }
            if state.channel.rooms[0].offline_reason == OfflineReason::Unknown)));
        if scoped {
            assert!(!reopened.events.iter().any(|(to, e)| *to == reader && matches!(e, Event::State { .. })));
            assert!(network.state(reader).channel.rooms.is_empty());
        } else {
            assert!(state(reopened, reader).channel.rooms.is_empty());
        }
    }
}

#[test]
fn room_picture_only_reaches_an_admitted_reader_while_the_room_is_online() {
    let mut network = RoomNetwork::new();
    let owner = Uuid::new_v4();
    let writer = Uuid::new_v4();
    let reader = Uuid::new_v4();
    admit(
        &mut network,
        owner,
        json!({"type":"join","name":"Site owner","ownerKey":"owner"}),
    );
    let (_, writer_key, _) = admit(&mut network, writer, json!({"type":"join","name":"Writer"}));
    let (reader_session, _, reader_state) =
        admit(&mut network, reader, json!({"type":"join","name":"Reader"}));
    let reader_user = reader_state
        .sessions
        .iter()
        .find(|s| s.id == reader_session)
        .unwrap()
        .user_id;
    let id = room(&mut network, writer, "public", false);
    let picture = "data:image/png;base64,iVBORw0KGgo=";
    let edit = |access| json!({"type":"update_room","roomId":id,"name":"Studio","icon":"star","picture":picture,"access":access,"hidden":false});
    let row = |net: &RoomNetwork, connection| {
        let room = net
            .state(connection)
            .channel
            .rooms
            .iter()
            .find(|r| r.id == id)
            .unwrap();
        serde_json::to_value(room).unwrap()
    };
    let browse = |active| json!({"type":"browse","roomId":id,"active":active});
    command(&mut network, writer, edit("public"));
    for visitor in [owner, reader] {
        assert_eq!(row(&network, visitor)["icon"], "star");
        assert!(row(&network, visitor).get("picture").is_none());
    }
    command(&mut network, reader, browse(true));
    assert_eq!(row(&network, reader)["picture"], picture);
    command(&mut network, reader, browse(false));
    assert!(row(&network, reader).get("picture").is_none());

    command(&mut network, writer, edit("private"));
    let key = invite(&mut network, writer, &id);
    let enter = json!({"type":"enter_room","roomId":id,"inviteKey":key});
    command(&mut network, reader, enter.clone());
    assert!(row(&network, reader).get("picture").is_none());
    command(&mut network, reader, browse(true));
    assert_eq!(row(&network, reader)["picture"], picture);
    command(
        &mut network,
        writer,
        json!({"type":"revoke_room_access","roomId":id,"userId":reader_user}),
    );
    assert!(row(&network, reader).get("picture").is_none());
    assert!(row(&network, owner).get("picture").is_none());
    command(&mut network, reader, enter);
    command(&mut network, reader, browse(true));
    assert_eq!(row(&network, reader)["picture"], picture);
    let effects = network.authority.disconnect(writer, 200);
    network.deliver(effects);
    assert_eq!(row(&network, reader)["available"], false);
    assert!(row(&network, reader).get("picture").is_none());

    let metadata = network.authority.export_backup();
    let archive = serde_json::to_value(metadata.archive_metadata().unwrap()).unwrap();
    let summary = &archive["state"]["hostedRooms"][&id]["summary"];
    assert_eq!(summary["icon"], "star");
    assert!(summary.get("picture").is_none());
    let mut reopened = RoomNetwork::new();
    reopened.authority = metadata.into_authority(vec![]).unwrap();
    admit(
        &mut reopened,
        writer,
        json!({"type":"join","name":"Writer","credential":writer_key}),
    );
    let offline = row(&reopened, writer);
    assert_eq!(offline["icon"], "star");
    assert_eq!(offline["available"], false);
    assert!(offline.get("picture").is_none());
    assert!(!serde_json::to_string(&reopened.authority.export_backup())
        .unwrap()
        .contains(picture));
}

#[test]
fn rooms_rebind_after_restoring_a_directory_of_65_room_writers() {
    let mut site = RoomNetwork::new();
    let creator = Uuid::new_v4();
    let (_, credential, _) = admit(&mut site, creator, json!({"type":"join","name":"Creator"}));
    let rooms: Vec<_> = (0..65).map(|_| site.create(creator, piik_core::wire::RoomAccess::Public, false)).collect();
    assert_eq!(site.state(creator).channel.rooms.len(), rooms.len());
    let last = rooms.last().unwrap();
    let policy = site.policy(last);
    let settings = piik_core::host::RoomSummary::from_policy(&policy).creation_settings();
    let pending = command(&mut site, creator, json!({"type":"create_room","room":settings,"requestId":"reserved"}))
        .events.into_iter().find_map(|(_, e)| match e {
            Event::Reply { result: ReplyResult::RoomCreated { room }, .. } => Some(room.id),
            _ => None,
        }).unwrap();
    let saved = site.authority.export_state();
    assert_eq!(serde_json::to_value(&saved).unwrap()["hostedRooms"].as_object().unwrap().len(), rooms.len());
    let binding = site.state(creator).channel.rooms.iter().find(|r| &r.id == last)
        .unwrap().delivery.as_ref().unwrap().binding_id;
    command(&mut site, creator, json!({"type":"host_stop","roomId":last,"bindingId":binding}));
    assert!(site.state(creator).channel.rooms.iter().any(|r| &r.id == last && !r.available));
    command(&mut site, creator, json!({"type":"leave"}));
    let returning = Uuid::new_v4();
    admit(&mut site, returning, json!({"type":"join","name":"Creator","credential":credential}));
    assert!(site.state(returning).channel.rooms.iter().all(|room| room.id != pending));

    let mut restored = RoomNetwork::new();
    restored.authority.import_state(saved).unwrap();
    let next = Uuid::new_v4();
    admit(&mut restored, next, json!({"type":"join","name":"Creator","credential":credential}));
    restored.restore_room(next, policy);
    assert!(restored.state(next).channel.rooms.iter().any(|r| &r.id == last && r.available));
}

fn installation_refused(effects: Effects) {
    assert!(effects.events.iter().any(|(_, event)| matches!(event,
        Event::Error { code, .. } | Event::Reply { result: ReplyResult::Error { code }, .. } if code == "room_installation_mismatch")));
}

#[test]
fn a_room_owner_can_revoke_a_grant_that_outlived_the_channel_account() {
    let mut site = RoomNetwork::new();
    let creator = Uuid::new_v4();
    admit(&mut site, creator, json!({"type":"join","name":"Creator"}));
    let id = room(&mut site, creator, "private", true);
    let mut policy = site.policy(&id);
    let former = Uuid::new_v4();
    policy.grants.insert(former);
    site.restore_room(creator, policy);
    assert!(site.policy(&id).reads(former));
    command(&mut site, creator, json!({"type":"revoke_room_access","roomId":id,"userId":former}));
    assert!(!site.policy(&id).reads(former));
}

#[test]
fn a_superseded_copy_stays_refused_while_the_accepted_one_reopens_across_a_restart() {
    let mut site = RoomNetwork::new();
    let creator = Uuid::new_v4();
    let (_, credential, _) = admit(&mut site, creator, json!({"type":"join","name":"Creator"}));
    let id = room(&mut site, creator, "public", false);
    let policy = site.policy(&id);
    let summary = piik_core::host::RoomSummary::from_policy(&policy);
    let superseded = site.installation(&id);
    site.restore_room(creator, policy);
    let accepted = site.installation(&id);
    assert_ne!(superseded, accepted);
    let register = |installation: Uuid| json!({"type":"host_register","installation":installation,"room":summary});
    installation_refused(command(&mut site, creator, register(superseded)));

    let saved = site.authority.export_state();
    assert_eq!(serde_json::to_value(&saved).unwrap()["hostedRooms"][&id]["installation"], json!(accepted));
    let copy = site.take_copy(&id);
    let mut restarted = RoomNetwork::new();
    restarted.authority.import_state(saved).unwrap();
    let returning = Uuid::new_v4();
    admit(&mut restarted, returning, json!({"type":"join","name":"Creator","credential":credential}));
    installation_refused(command(&mut restarted, returning, register(superseded)));
    restarted.register_room(returning, copy);
    assert!(restarted.state(returning).channel.rooms.iter().any(|room| room.id == id && room.available));
}

/// With the App attached the creator's page reserves a room and the App's session, another
/// session of the same person, installs it: by registering a new room, or by a copy's acceptance.
#[test]
fn the_creators_other_session_completes_a_creation_its_page_reserved() {
    for copy in [false, true] {
        let mut site = RoomNetwork::new();
        let (page, app) = (Uuid::new_v4(), Uuid::new_v4());
        let (_, credential, _) = admit(&mut site, page, json!({"type":"join","name":"Creator"}));
        let (app_session, _, state) = admit(&mut site, app, json!({"type":"join","name":"Creator","credential":credential}));
        let creator = state.sessions.iter().find(|session| session.id == app_session).unwrap().user_id;
        let settings = json!({"name":"Room","icon":"couch","access":"public","hidden":false});
        let reserved = command(&mut site, page, json!({"type":"create_room","room":settings,"requestId":"create"}))
            .events.into_iter().find_map(|(_, event)| match event {
                Event::Reply { result: ReplyResult::RoomCreated { room }, .. } => Some(room),
                _ => None,
            }).unwrap();
        let policy = reserved.new_policy(None, None, None).unwrap();
        assert_eq!(policy.creator_id, creator);
        if copy {
            let host = piik_core::StoredRoomHost::create(std::path::Path::new(":memory:"), policy).unwrap();
            let accepted = command(&mut site, app, json!({"type":"accept_room_installation",
                "roomId":reserved.id, "installation":host.installation(), "requestId":"copy"}));
            assert!(accepted.events.iter().any(|(_, event)| matches!(event,
                Event::Reply { result: ReplyResult::Done, request_id, .. } if request_id == "copy")));
            let saved = serde_json::to_value(site.authority.export_state()).unwrap();
            assert!(saved["hostedRooms"].get(&reserved.id).is_none());
            site.register_room(app, host);
        } else {
            site.open_room(app, policy);
        }
        assert!(site.state(page).channel.rooms.iter().any(|room| room.id == reserved.id && room.available));
        let saved = serde_json::to_value(site.authority.export_state()).unwrap();
        assert_eq!(saved["hostedRooms"][&reserved.id]["installation"], json!(site.installation(&reserved.id)));
    }
}

#[test]
fn live_browser_ownership_and_grants_survive_other_session_restore_before_and_after_first_output() {
    // Phase A: Browser registers a private room, BEFORE Browser's first HostOutput(rev=1) arrives.
    {
        let mut site = RoomNetwork::new();
        let (browser, app) = (Uuid::new_v4(), Uuid::new_v4());
        let (browser_session, credential, _) = admit(&mut site, browser, json!({"type":"join","name":"Creator"}));
        let (_, _, _) = admit(&mut site, app, json!({"type":"join","name":"Creator","credential":credential}));

        let settings = json!({"name":"Owned","icon":"couch","access":"private","hidden":true});
        let reserved = command(&mut site, browser, json!({"type":"create_room","room":settings,"requestId":"create"}))
            .events.into_iter().find_map(|(_, event)| match event {
                Event::Reply { result: ReplyResult::RoomCreated { room }, .. } => Some(room),
                _ => None,
            }).unwrap();
        let policy = reserved.new_policy(None, None, None).unwrap();
        let mut host = piik_core::StoredRoomHost::create(std::path::Path::new(":memory:"), policy).unwrap();
        let original_installation = host.installation();
        let summary = host.summary();

        // Send raw HostRegister directly to Authority so we hold Browser's first HostOutput(rev=1).
        let registered = site.authority.handle(
            browser,
            piik_core::wire::Request::parse(&json!({
                "type": "host_register",
                "installation": original_installation,
                "room": summary,
                "requestId": "reg"
            }).to_string()).unwrap(),
            10,
        );
        let mut first_input = None;
        let mut app_saw_unavailable = false;
        for (recipient, event) in registered.events {
            if recipient == browser {
                if let Event::HostInput { input, .. } = event {
                    first_input = Some(input);
                }
            } else if recipient == app {
                if let Event::State { state } = event {
                    app_saw_unavailable = state.channel.rooms.iter().any(|r| r.id == reserved.id && !r.available);
                }
            }
        }
        let first_input = first_input.expect("initial Sync HostInput");
        assert!(app_saw_unavailable, "room appears unavailable before first writer output");

        // Another online session of the same creator must not admit or replace installation over the bound Browser.
        for (req_id, payload) in [
            ("admit-pre", json!({"type":"admit_room","room":summary,"requestId":"admit-pre"})),
            ("accept-pre", json!({"type":"accept_room_installation","roomId":reserved.id,"installation":Uuid::new_v4(),"requestId":"accept-pre"})),
        ] {
            let effects = site.authority.handle(app, piik_core::wire::Request::parse(&payload.to_string()).unwrap(), 11);
            assert!(
                effects.events.iter().any(|(c, e)| *c == app && matches!(
                    e,
                    Event::Reply { request_id, result: ReplyResult::Error { code }, .. }
                        if request_id == req_id && code == "room_host_conflict"
                )),
                "expected room_host_conflict for {req_id}"
            );
        }

        // Browser's first HostOutput(rev=1) still succeeds and establishes Browser as the live host.
        let first_output = host.dispatch(first_input).unwrap();
        let applied = site.authority.handle(
            browser,
            piik_core::wire::Request::parse(&json!({
                "type": "host_output",
                "roomId": reserved.id,
                "output": first_output
            }).to_string()).unwrap(),
            12,
        );
        assert!(
            applied.events.iter().any(|(_, e)| matches!(
                e,
                Event::State { state } if state.channel.rooms.iter().any(|r| {
                    r.id == reserved.id
                        && r.available
                        && r.delivery.as_ref().is_some_and(|d| d.host_session_id == browser_session)
                })
            )),
            "Browser first writer output must stand"
        );
    }

    // Phase B: After first writer output AND private room grant to Guest, App still cannot displace Browser or wipe grants.
    {
        let mut site = RoomNetwork::new();
        let (browser, app, guest) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        let (browser_session, credential, _) = admit(&mut site, browser, json!({"type":"join","name":"Creator"}));
        let (_, _, _) = admit(&mut site, app, json!({"type":"join","name":"Creator","credential":credential}));
        let (_, _, _) = admit(&mut site, guest, json!({"type":"join","name":"Guest"}));

        let id = room(&mut site, browser, "private", true);
        let original_installation = site.installation(&id);
        let room_entry = site.state(browser).channel.rooms.iter().find(|r| r.id == id).unwrap().clone();
        let summary = piik_core::host::RoomSummary {
            id: room_entry.id,
            name: room_entry.name,
            icon: room_entry.icon,
            creator_id: room_entry.creator_id,
            access: room_entry.access,
            hidden: room_entry.hidden,
            has_password: room_entry.has_password,
            voice_bitrate: room_entry.voice_bitrate,
            relay_capacity: room_entry.relay_capacity,
        };

        let key = invite(&mut site, browser, &id);
        let entered = command(&mut site, guest, json!({"type":"enter_room","roomId":id,"inviteKey":key,"requestId":"enter"}));
        assert!(entered.events.iter().any(|(c, e)| *c == guest && matches!(
            e, Event::Reply { request_id, result: ReplyResult::Done, .. } if request_id == "enter"
        )));
        assert!(site.state(guest).channel.rooms.iter().any(|r| r.id == id && r.reads()));

        for (req_id, payload) in [
            ("admit-post", json!({"type":"admit_room","room":summary,"requestId":"admit-post"})),
            ("accept-post", json!({"type":"accept_room_installation","roomId":id,"installation":Uuid::new_v4(),"requestId":"accept-post"})),
        ] {
            let effects = command(&mut site, app, payload);
            assert!(
                effects.events.iter().any(|(c, e)| *c == app && matches!(
                    e,
                    Event::Reply { request_id, result: ReplyResult::Error { code }, .. }
                        if request_id == req_id && code == "room_host_conflict"
                )),
                "expected room_host_conflict for {req_id}"
            );
        }

        // Legitimate Browser ownership, installation, and existing Guest grant remain untouched.
        assert_eq!(site.installation(&id), original_installation);
        assert!(site.state(browser).channel.rooms.iter().any(|r| {
            r.id == id
                && r.available
                && r.delivery.as_ref().is_some_and(|d| d.host_session_id == browser_session)
        }));
        assert!(site.state(guest).channel.rooms.iter().any(|r| r.id == id && r.reads() && r.available));
    }
}

fn command(core: &mut RoomNetwork, connection: Uuid, value: Value) -> Effects {
    core.command(connection, value)
}
fn connect_pair(core: &mut RoomNetwork, endpoints: [Uuid; 2], pair_id: Uuid) {
    for connection in endpoints {
        let effects = command(
            core,
            connection,
            json!({"type":"link_state","pairId":pair_id,"state":"connected"}),
        );
        assert!(!effects
            .events
            .iter()
            .any(|(_, event)| matches!(event, Event::Error { .. } | Event::Reply { result: ReplyResult::Error { .. }, .. })));
    }
}

fn admit(core: &mut RoomNetwork, connection: Uuid, value: Value) -> (Uuid, String, Snapshot) {
    command(core, connection, value)
        .events
        .into_iter()
        .find_map(|(_, e)| match e {
            Event::Welcome {
                session_id,
                credential,
                state,
                ..
            } => Some((session_id, credential, state)),
            _ => None,
        })
        .expect("admission")
}
fn state(effects: Effects, connection: Uuid) -> Snapshot {
    effects
        .events
        .into_iter()
        .rev()
        .find_map(|(c, e)| match e {
            Event::State { state } if c == connection => Some(state),
            _ => None,
        })
        .unwrap()
}
fn room(core: &mut RoomNetwork, connection: Uuid, access: &str, hidden: bool) -> String {
    core.create(
        connection,
        serde_json::from_value(json!(access)).unwrap(),
        hidden,
    )
}
fn invite(core: &mut RoomNetwork, connection: Uuid, room: &str) -> String {
    command(
        core,
        connection,
        json!({"type":"room_invite","roomId":room,"requestId":"invite"}),
    )
    .events
    .into_iter()
    .find_map(|(_, e)| match e {
        Event::Reply { room_id: Some(_), request_id, result: ReplyResult::Invite { key } } => {
            assert_eq!(request_id, "invite");
            Some(key)
        }
        _ => None,
    })
    .unwrap()
}
fn rejected(effects: Effects) {
    assert!(effects.events.iter().any(|(_, e)| matches!(
        e,
        Event::Error { .. } | Event::Reply { result: ReplyResult::Error { .. }, .. }
    )));
}
fn core() -> RoomNetwork {
    RoomNetwork::new()
}

fn issued_code(net: &mut RoomNetwork, creator: Uuid, id: &str, protected: bool, now: u64) -> String {
    let request = json!({"type":"issue_room_code","roomId":id,"requirePassword":protected,"requestId":"issue"});
    let reply = net.authority.handle(creator, piik_core::wire::Request::parse(&request.to_string()).unwrap(), now);
    assert!(reply.checkpoint.is_none());
    reply.events.into_iter().find_map(|(to, e)| match e {
        Event::Reply { room_id: Some(room), result: ReplyResult::RoomCode { code }, .. }
            if to == creator && room == id => Some(code),
        _ => None,
    }).unwrap()
}

#[test]
fn one_member_cannot_spend_the_last_room_code_slot_across_sessions() {
    let mut net = core();
    let [owner, visitor, sibling, friend] = [(); 4].map(|_| Uuid::new_v4());
    admit(&mut net, owner, json!({"type":"join","name":"Host"}));
    let id = room(&mut net, owner, "private", true);
    let link = invite(&mut net, owner, &id);
    let code = issued_code(&mut net, owner, &id, false, 100);
    let (_, key, _) = admit(&mut net, visitor, json!({"type":"join","name":"Visitor"}));
    admit(&mut net, sibling, json!({"type":"join","credential":key,"name":"Other tab"}));
    admit(&mut net, friend, json!({"type":"join","name":"Friend"}));
    let enter = |value: &str| json!({"type":"enter_room_code","code":value,"requestId":"entry"});
    let miss = if code == "000000" { "000001" } else { "000000" };
    let limited = |effects: Effects| assert!(effects.events.iter().any(|(_, event)| matches!(event,
        Event::Reply { result: ReplyResult::Error { code }, .. } if code == "rate_limited")));
    for who in [visitor, sibling].into_iter().cycle().take(10) {
        net.command_at(who, enter(miss), 100);
    }
    // A different member can still enter the hidden room immediately.
    net.command_at(friend, enter(&code), 101);
    assert!(net.state(friend).channel.rooms.iter().any(|room| room.id == id && room.reads()));
    limited(net.command_at(sibling, enter(&code), 102));
    limited(net.command_at(visitor, enter(miss), 6_099));
    assert!(!net.state(sibling).channel.rooms.iter().any(|room| room.id == id));
    // Each refill lets this member spend one more slot, without taking the last.
    for now in [6_100, 12_100] {
        let attempt = net.command_at(visitor, enter(miss), now);
        assert!(attempt.events.iter().any(|(_, event)| matches!(event,
            Event::Reply { result: ReplyResult::Error { code }, .. } if code == "room_access_required")));
        limited(net.command_at(sibling, enter(&code), now));
    }
    net.command_at(visitor, json!({"type":"enter_room","roomId":id,"inviteKey":link}), 12_101);
    assert!(net.state(visitor).channel.rooms.iter().any(|room| room.id == id && room.reads()));
}

#[test]
fn room_code_misses_share_one_channel_limit_and_do_not_block_invitation_links() {
    let mut net = core();
    let [owner, visitor, second, resumed] = [(); 4].map(|_| Uuid::new_v4());
    admit(&mut net, owner, json!({"type":"join","name":"Host"}));
    let id = room(&mut net, owner, "private", true);
    let link = invite(&mut net, owner, &id);
    let code = issued_code(&mut net, owner, &id, false, 100);
    let (session, key, _) = admit(&mut net, visitor, json!({"type":"join","name":"Visitor"}));
    admit(&mut net, second, json!({"type":"join","name":"Second"}));
    let enter = |value: &str| json!({"type":"enter_room_code","code":value,"requestId":"entry"});
    let miss = if code == "000000" { "000001" } else { "000000" };
    let check = |effects: Effects, expected: &str| {
        assert!(effects.events.iter().any(|(_, event)| matches!(event, Event::Reply {
            result: ReplyResult::Error { code }, request_id, ..
        } if request_id == "entry" && code == expected)));
    };
    let admitted = |effects: Effects| effects.events.iter().any(|(_, event)| matches!(event,
        Event::Reply { room_id: Some(room), result: ReplyResult::Done, .. } if room == &id));
    for who in [visitor, second].into_iter().cycle().take(10) {
        check(net.command_at(who, enter(miss), 100), "room_access_required");
    }
    let newcomer = Uuid::new_v4();
    admit(&mut net, newcomer, json!({"type":"join","name":"New"}));
    check(net.command_at(newcomer, enter(&code), 101), "rate_limited");
    let linked = net.command_at(second, json!({"type":"enter_room","roomId":id,
        "inviteKey":link,"requestId":"link"}), 101);
    assert!(admitted(linked));
    assert!(net.state(second).channel.rooms.iter().any(|room| room.id == id && room.reads()));
    net.authority.disconnect(visitor, 102);
    net.command_at(resumed, json!({"type":"join","name":"Visitor","credential":key,"sessionId":session}), 103);
    check(net.command_at(resumed, enter(&code), 6_099), "rate_limited");
    assert!(admitted(net.command_at(resumed, enter(&code), 6_100)));
    // Successful uses leave the newly refilled slot available for the group.
    assert!(admitted(net.command_at(newcomer, enter(&code), 6_100)));
    check(net.command_at(newcomer, enter(miss), 6_100), "room_access_required");
    check(net.command_at(second, enter(miss), 6_101), "rate_limited");
}

#[test]
fn invite_code_reply_preserves_leading_zeros_and_ignores_legacy_expiry() {
    let reply: ReplyResult = serde_json::from_value(json!({
        "type":"room_code","code":"012345","validForMs":60_000
    })).unwrap();
    assert_eq!(json!(reply), json!({"type":"room_code","code":"012345"}));
}

#[test]
fn invite_code_tracks_the_private_invitation_and_rechecks_queued_entries() {
    use piik_core::wire::Request;
    let mut net = core();
    let [creator, visitor] = [(); 2].map(|_| Uuid::new_v4());
    let (_, _, initial) = admit(&mut net, creator, json!({"type":"join","name":"Host"}));
    assert!(initial.channel.room_invite_codes);
    admit(&mut net, visitor, json!({"type":"join","name":"Visitor"}));
    let id = room(&mut net, creator, "private", true);
    let request = json!({"type":"issue_room_code","roomId":id,"requirePassword":false,"requestId":"issue"});
    rejected(command(&mut net, creator, request.clone()));
    invite(&mut net, creator, &id);
    rejected(command(&mut net, visitor, request));
    let old = issued_code(&mut net, creator, &id, false, 100);
    assert!(old.len() == 6 && old.bytes().all(|b| b.is_ascii_digit()));
    let entry = |code: &str| json!({"type":"enter_room_code","code":code,"requestId":"entry"});
    let issue = |net: &mut RoomNetwork, connection, value: Value| {
        net.authority.handle(connection, Request::parse(&value.to_string()).unwrap(), 100)
            .events.into_iter().find_map(|(_, event)| match event {
                Event::HostInput { input, .. } => Some(input),
                _ => None,
            }).unwrap()
    };
    let reset = issue(&mut net, creator, json!({"type":"room_invite","roomId":id,"requestId":"reset"}));
    let queued = issue(&mut net, visitor, entry(&old));
    let reset = net.host_turn(&id, reset);
    let rejected_entry = net.host_turn(&id, queued);
    assert!(matches!(rejected_entry.reply.as_ref().map(|r| &r.result),
        Some(piik_core::host::RoomResult::Error { code }) if code == "room_access_required"));
    for output in [reset, rejected_entry] {
        command(&mut net, creator, json!({"type":"host_output","roomId":id,"output":output}));
    }
    rejected(command(&mut net, visitor, entry(&old)));
    let current = issued_code(&mut net, creator, &id, false, 100);
    assert!(old != current);
    let granted = net.command_at(visitor, entry(&current), 4_100);
    assert!(granted.events.iter().any(|(target, e)| *target == visitor && matches!(e, Event::Reply {
        room_id: Some(room), result: ReplyResult::Done, request_id
    } if room == &id && request_id == "entry")));
    assert!(net.state(visitor).channel.rooms.iter().any(|room| room.id == id && room.reads()));
    net.command_at(creator, json!({"type":"update_room","roomId":id,"name":"Public",
        "icon":"couch","access":"public","hidden":false}), 4_101);
    rejected(net.command_at(visitor, entry(&current), 4_102));
}

#[test]
fn invite_code_follows_the_password_regardless_of_issue_mode_or_invite_reset() {
    let mut net = core();
    let [owner, visitor, guest, other] = [(); 4].map(|_| Uuid::new_v4());
    for (socket, name) in [(owner, "Host"), (visitor, "Visitor"), (guest, "Guest"), (other, "Other")] {
        admit(&mut net, socket, json!({"type":"join","name":name}));
    }
    let id = room(&mut net, owner, "private", true);
    let update = |password: &str| json!({"type":"update_room","roomId":id,"name":"Private",
        "icon":"couch","access":"private","hidden":true,"password":password});
    command(&mut net, owner, update("example"));
    invite(&mut net, owner, &id);
    let protected = issued_code(&mut net, owner, &id, false, 100);
    assert_eq!(issued_code(&mut net, owner, &id, true, 100), protected);
    let link = invite(&mut net, owner, &id);
    assert_eq!(issued_code(&mut net, owner, &id, false, 100), protected);
    let enter = |code: &str, password: Option<&str>| json!({"type":"enter_room_code","code":code,
        "password":password,"requestId":"entry"});
    let challenge = command(&mut net, visitor, enter(&protected, None));
    assert!(challenge.events.iter().any(|(_, e)| matches!(e, Event::Reply { room_id: None,
        result: ReplyResult::Error { code }, .. } if code == "room_password_required")));
    command(&mut net, visitor, enter(&protected, Some("example")));
    assert!(net.state(visitor).channel.rooms.iter().any(|room| room.id == id && room.reads()));
    rejected(command(&mut net, guest, enter(&protected, Some("wrong"))));
    rejected(command(&mut net, guest, enter(&protected, Some("example"))));
    command(&mut net, owner, update("changed"));
    rejected(net.command_at(guest, enter(&protected, Some("changed")), 3_100));
    let changed = issued_code(&mut net, owner, &id, true, 3_100);
    assert_ne!(changed, protected);
    assert_eq!(issued_code(&mut net, owner, &id, false, 3_100), changed);
    rejected(net.command_at(other, enter(&changed, Some("example")), 3_100));
    net.command_at(guest, json!({"type":"enter_room","roomId":id,"inviteKey":link}), 3_100);
    net.command_at(other, enter(&changed, Some("changed")), 6_100);
    for socket in [guest, other] {
        assert!(net.state(socket).channel.rooms.iter().any(|room| room.id == id && room.reads()));
    }
}

#[test]
fn public_invite_code_never_grants_private_access() {
    let mut net = core();
    let [owner, visitor] = [(); 2].map(|_| Uuid::new_v4());
    admit(&mut net, owner, json!({"type":"join","name":"Host"}));
    admit(&mut net, visitor, json!({"type":"join","name":"Visitor"}));
    let id = room(&mut net, owner, "public", false);
    let issue = json!({"type":"issue_room_code","roomId":id,"requirePassword":false,"requestId":"issue"});
    rejected(command(&mut net, visitor, issue));
    let enter = |code: &str| json!({"type":"enter_room_code","code":code,"requestId":"entry"});
    let code = issued_code(&mut net, owner, &id, false, 100);
    let entered = command(&mut net, visitor, enter(&code));
    assert!(entered.events.iter().any(|(to, event)| *to == visitor && matches!(event,
        Event::Reply { room_id: Some(room), result: ReplyResult::Done, .. } if room == &id)));
    command(&mut net, owner, json!({"type":"update_room","roomId":id,"name":"Private",
        "icon":"couch","access":"private","hidden":true}));
    rejected(command(&mut net, visitor, enter(&code)));
    assert!(!net.state(visitor).channel.rooms.iter().any(|room| room.id == id && room.reads()));
}

#[test]
fn invite_code_survives_rebinding_and_restart_with_the_same_installation() {
    let mut net = core();
    let [creator, visitor] = [(); 2].map(|_| Uuid::new_v4());
    let (_, credential, _) = admit(&mut net, creator, json!({"type":"join","name":"Host"}));
    admit(&mut net, visitor, json!({"type":"join","name":"Visitor"}));
    let id = room(&mut net, creator, "public", false);
    let saved = net.authority.export_state();
    let old = issued_code(&mut net, creator, &id, false, 100);
    let binding = net.state(creator).channel.rooms.iter().find(|r| r.id == id)
        .unwrap().delivery.as_ref().unwrap().binding_id;
    command(&mut net, creator, json!({"type":"host_stop","roomId":id,"bindingId":binding}));
    let enter = json!({"type":"enter_room_code","code":old,"requestId":"entry"});
    rejected(command(&mut net, visitor, enter.clone()));
    let register = json!({"type":"host_register","room":piik_core::host::RoomSummary::from_policy(&net.policy(&id)),
        "installation":net.installation(&id)});
    command(&mut net, creator, register);
    assert_eq!(issued_code(&mut net, creator, &id, false, 100), old);
    let mut restarted = core();
    restarted.authority.import_state(saved).unwrap();
    let returning = Uuid::new_v4();
    admit(&mut restarted, returning, json!({"type":"join","name":"Host","credential":credential}));
    restarted.register_room(returning, net.take_copy(&id));
    let guest = Uuid::new_v4();
    admit(&mut restarted, guest, json!({"type":"join","name":"Guest"}));
    let entered = command(&mut restarted, guest, enter);
    assert!(entered.events.iter().any(|(to, event)| *to == guest && matches!(event,
        Event::Reply { room_id: Some(room), result: ReplyResult::Done, .. } if room == &id)));
    assert_eq!(issued_code(&mut restarted, returning, &id, false, 100), old);
}

#[test]
fn invite_code_missing_from_an_older_writer_leaves_link_entry_available() {
    use piik_core::wire::Request;
    let mut net = core();
    let [creator, visitor] = [(); 2].map(|_| Uuid::new_v4());
    admit(&mut net, creator, json!({"type":"join","name":"Host"}));
    admit(&mut net, visitor, json!({"type":"join","name":"Visitor"}));
    let id = room(&mut net, creator, "private", true);
    let key = invite(&mut net, creator, &id);
    let get = json!({"type":"get_room_invite","roomId":id,"requestId":"get"});
    let input = net.authority.handle(creator, Request::parse(&get.to_string()).unwrap(), 100)
        .events.into_iter().find_map(|(_, event)| match event {
            Event::HostInput { input, .. } => Some(input),
            _ => None,
        }).unwrap();
    let mut output = serde_json::to_value(net.host_turn(&id, input)).unwrap();
    let projection = output["projection"].as_object_mut().unwrap();
    assert!(projection.remove("invitationDigest").is_some());
    projection.get_mut("capabilities").unwrap().as_object_mut().unwrap().remove("inviteCode");
    projection.insert("futureField".into(), json!(true));
    command(&mut net, creator, json!({"type":"host_output","roomId":id,"output":output}));
    rejected(command(&mut net, creator, json!({"type":"issue_room_code","roomId":id,
        "requirePassword":false,"requestId":"issue"})));
    command(&mut net, visitor, json!({"type":"enter_room","roomId":id,"inviteKey":key}));
    assert!(net.state(visitor).channel.rooms.iter().any(|room| room.id == id && room.reads()));
}

#[test]
fn room_invitation_reads_are_manager_only_and_never_rotate_the_current_link() {
    use piik_core::wire::RoomInvitation;
    let mut network = core();
    let owner = Uuid::new_v4();
    let creator = Uuid::new_v4();
    let reader = Uuid::new_v4();
    for (connection, key) in [(owner, "owner"), (creator, "invite"), (reader, "invite")] {
        admit(
            &mut network,
            connection,
            json!({"type":"join","name":"User","ownerKey":(key=="owner").then_some(key)}),
        );
    }
    let room = room(&mut network, creator, "private", false);
    let read = |network: &mut RoomNetwork, connection| {
        command(
            network,
            connection,
            json!({"type":"get_room_invite","roomId":room,"requestId":"read-invite"}),
        )
        .events
        .into_iter()
        .find_map(|(recipient, event)| match event {
            Event::Reply { room_id: Some(room_id), request_id, result: ReplyResult::InviteState { invitation } } => {
                assert_eq!(recipient, connection);
                assert_eq!(room_id, room);
                assert_eq!(request_id, "read-invite");
                Some(invitation)
            }
            _ => None,
        })
        .unwrap()
    };
    let query = json!({"type":"get_room_invite","roomId":room,"requestId":"future-invite"});
    let effects = network.authority.handle(creator, piik_core::wire::Request::parse(&query.to_string()).unwrap(), 1);
    let input = effects.events.into_iter().find_map(|(_, event)| match event {
        Event::HostInput { input, .. } => Some(input),
        _ => None,
    }).unwrap();
    let mut output = serde_json::to_value(network.host_turn(&room, input)).unwrap();
    output["reply"]["result"]["invitation"] = json!({"state":"later", "key":"unusable"});
    let reply = command(&mut network, creator, json!({"type":"host_output","roomId":room,"output":output}));
    assert!(reply.events.iter().any(|(recipient, event)| matches!(event, Event::Reply {
        request_id, room_id: Some(scope), result: ReplyResult::Unknown,
    } if *recipient == creator && scope == &room && request_id == "future-invite")));
    assert_eq!(read(&mut network, creator), RoomInvitation::Missing);
    rejected(command(
        &mut network,
        owner,
        json!({"type":"get_room_invite","roomId":room}),
    ));
    let key = invite(&mut network, creator, &room);
    let saved = serde_json::to_value(network.policy(&room)).unwrap();
    for manager in [creator, creator] {
        assert_eq!(
            read(&mut network, manager),
            RoomInvitation::Available { key: key.clone() }
        );
        assert_eq!(serde_json::to_value(network.policy(&room)).unwrap(), saved);
    }
    command(
        &mut network,
        reader,
        json!({"type":"enter_room","roomId":room,"inviteKey":key}),
    );
    let denied = command(
        &mut network,
        reader,
        json!({"type":"get_room_invite","roomId":room}),
    );
    assert!(!denied
        .events
        .iter()
        .any(|(_, event)| matches!(event, Event::Reply { room_id: Some(_), result: ReplyResult::InviteState { .. }, .. } | Event::Deferred { result: ReplyResult::InviteState { .. }, .. })));
    rejected(denied);
    for connection in [owner, creator, reader] {
        let snapshot = serde_json::to_string(network.state(connection)).unwrap();
        assert!(!snapshot.contains(&key));
    }
    let replacement = invite(&mut network, creator, &room);
    assert_ne!(key, replacement);
    assert_eq!(
        read(&mut network, creator),
        RoomInvitation::Available {
            key: replacement.clone(),
        }
    );
    assert!(network
        .state(reader)
        .channel
        .rooms
        .iter()
        .any(|value| value.id == room && value.reads()));
    command(
        &mut network,
        creator,
        json!({"type":"update_room","roomId":room,"name":"Public","icon":"couch","access":"public","hidden":false}),
    );
    assert_eq!(
        read(&mut network, creator),
        RoomInvitation::Available { key: replacement }
    );
    let public_key = invite(&mut network, creator, &room);
    assert_eq!(
        read(&mut network, creator),
        RoomInvitation::Available { key: public_key }
    );
    network.policy(&room).validate().unwrap();
}

#[test]
fn open_site_visitors_enter_public_rooms_without_future_private_grants() {
    let mut network = core();
    let creator = Uuid::new_v4();
    admit(
        &mut network,
        creator,
        json!({"type":"join","name":"Creator"}),
    );
    let public = room(&mut network, creator, "public", false);
    let private = room(&mut network, creator, "private", true);
    let key = invite(&mut network, creator, &private);
    let guest = Uuid::new_v4();
    let (session, _, initial) = admit(&mut network, guest, json!({"type":"join","name":"Guest"}));
    let user = initial
        .sessions
        .iter()
        .find(|s| s.id == session)
        .unwrap()
        .user_id;
    assert!(initial
        .channel
        .rooms
        .iter()
        .any(|r| r.id == public && r.reads()));
    assert!(!initial.channel.rooms.iter().any(|r| r.id == private));
    assert!(!network.policy(&public).grants.contains(&user));
    command(
        &mut network,
        guest,
        json!({"type":"enter_room","roomId":private,"inviteKey":key}),
    );
    assert!(network.policy(&private).grants.contains(&user));
    command(
        &mut network,
        creator,
        json!({"type":"update_room","roomId":private,"name":"Public now","icon":"couch","access":"public","hidden":false}),
    );
    assert!(network.policy(&private).accepts_invite(&key));
    command(
        &mut network,
        creator,
        json!({"type":"update_room","roomId":private,"name":"Private again","icon":"couch","access":"private","hidden":true}),
    );
    let another = Uuid::new_v4();
    admit(
        &mut network,
        another,
        json!({"type":"join","name":"Another"}),
    );
    command(
        &mut network,
        another,
        json!({"type":"enter_room","roomId":private,"inviteKey":key}),
    );
    assert!(network
        .state(another)
        .channel
        .rooms
        .iter()
        .any(|r| r.id == private && r.reads()));
    let replacement = invite(&mut network, creator, &private);
    assert!(!network.policy(&private).accepts_invite(&key));
    assert!(network.policy(&private).accepts_invite(&replacement));
    assert!(network.policy(&private).grants.contains(&user));
}

#[test]
fn leaving_private_room_revokes_only_the_members_grant_across_sessions() {
    use piik_core::wire::{Permission, Request};

    let mut site = core();
    let [owner, reader, other, second] = std::array::from_fn(|_| Uuid::new_v4());
    admit(&mut site, owner, json!({"type":"join","name":"Creator","ownerKey":"owner"}));
    let (session, credential, state) = admit(&mut site, reader, json!({"type":"join","name":"Reader"}));
    let user = state.sessions.iter().find(|s| s.id == session).unwrap().user_id;
    let (friend, _, state) = admit(&mut site, other, json!({"type":"join","name":"Friend"}));
    let friend = state.sessions.iter().find(|s| s.id == friend).unwrap().user_id;
    admit(&mut site, second, json!({"type":"join","credential":credential,"name":"Reader"}));
    let public = room(&mut site, owner, "public", false);
    let id = room(&mut site, owner, "private", false);
    let key = invite(&mut site, owner, &id);
    let enter = json!({"type":"enter_room","roomId":id,"inviteKey":key});
    let leave = json!({"type":"revoke_room_access","roomId":id,"userId":user,"requestId":"leave"});
    let may_leave = |site: &RoomNetwork, connection, room: &str| site.state(connection).channel.rooms
        .iter().any(|r| r.id == room && r.can.contains(&Permission::Leave));
    assert!(!may_leave(&site, owner, &id));
    assert!(!may_leave(&site, reader, &public));
    assert!(!may_leave(&site, reader, &id));
    rejected(command(&mut site, reader, leave.clone()));
    rejected(command(&mut site, reader, json!({"type":"revoke_room_access","roomId":public,"userId":user,"requestId":"public"})));
    command(&mut site, reader, enter.clone());
    command(&mut site, other, enter.clone());
    assert!(may_leave(&site, reader, &id));
    assert!(may_leave(&site, second, &id));
    rejected(command(&mut site, reader, json!({"type":"revoke_room_access","roomId":id,"userId":friend,"requestId":"other"})));

    let pending = site.authority.handle(reader, Request::parse(&leave.to_string()).unwrap(), 100);
    let inspect = json!({"type":"room_topology","roomId":id,"requestId":"inspect"});
    let blocked = command(&mut site, second, inspect);
    assert!(blocked.events.iter().any(|(to, event)| *to == second && matches!(event,
        Event::Reply { result: ReplyResult::Error { code }, .. } if code == "room_unavailable")));
    site.deliver(pending);
    assert!(!site.policy(&id).grants.contains(&user));
    assert!(site.policy(&id).grants.contains(&friend));
    assert!(may_leave(&site, other, &id));
    for connection in [reader, second] {
        assert!(!site.state(connection).channel.rooms.iter().any(|r| r.id == id && r.reads()));
    }
    let duplicate = site.authority.handle(reader, Request::parse(&leave.to_string()).unwrap(), 101);
    assert!(!duplicate.events.iter().any(|(_, event)| matches!(event, Event::HostInput { .. })));
    rejected(duplicate);
    let inspect = command(&mut site, other, json!({"type":"room_topology","roomId":id,"requestId":"still-reading"}));
    assert!(inspect.events.iter().any(|(to, event)| *to == other && matches!(event,
        Event::Reply { result: ReplyResult::Topology { .. }, .. })));
    command(&mut site, second, enter);
    assert!(may_leave(&site, reader, &id));
}

#[test]
fn topology_waits_for_pending_read_policy_and_resumes_after_the_writer_reply() {
    use piik_core::wire::Request;

    let mut network = core();
    let owner = Uuid::new_v4();
    let reader = Uuid::new_v4();
    let (owner_session, _, _) = admit(&mut network, owner,
        json!({"type":"join","name":"Owner","ownerKey":"owner"}));
    let (reader_session, _, snapshot) = admit(&mut network, reader,
        json!({"type":"join","name":"Reader"}));
    let owner_user = snapshot.sessions.iter().find(|entry| entry.id == owner_session).unwrap().user_id;
    let reader_user = snapshot.sessions.iter().find(|entry| entry.id == reader_session).unwrap().user_id;
    let id = room(&mut network, owner, "private", false);
    let key = invite(&mut network, owner, &id);
    command(&mut network, reader, json!({"type":"enter_room","roomId":id,"inviteKey":key}));
    let screen = Uuid::new_v4();
    command(&mut network, owner, json!({"type":"publish","publication":{
        "id":screen,"roomId":id,"kind":"screen","source":{"kind":"screen","name":null},
        "videoSettings":{"ceiling":{"resolution":{"width":1280,"height":720},"maxFramerate":30,"maxBitrate":2500000},"degradationPreference":"balanced"}
    }}));
    let query = |publication: Option<Uuid>| json!({"type":"room_topology","roomId":id,"publicationId":publication,"requestId":"inspect-policy"});
    let has_topology = |effects: &Effects| effects.events.iter().any(|(recipient, event)|
        *recipient == reader && matches!(event, Event::Reply { request_id, result: ReplyResult::Topology { .. }, .. }
            if request_id == "inspect-policy"));
    let has_error = |effects: &Effects, code: &str| effects.events.iter().any(|(recipient, event)|
        *recipient == reader && matches!(event, Event::Reply { request_id, result: ReplyResult::Error { code: actual }, .. }
            if request_id == "inspect-policy" && actual == code));
    for publication in [None, Some(screen)] {
        assert!(has_topology(&command(&mut network, reader, query(publication))));
    }

    // A pending name edit leaves the previously applied read policy valid.
    let pending = network.authority.handle(owner, Request::parse(&json!({
        "type":"update_room","roomId":id,"name":"Renamed","requestId":"rename"
    }).to_string()).unwrap(), 100);
    assert!(pending.events.iter().any(|(_, event)| matches!(event, Event::HostInput { .. })));
    for publication in [None, Some(screen)] {
        assert!(has_topology(&command(&mut network, reader, query(publication))));
    }
    network.deliver(pending);

    // The room writer refuses removing its owner, so reads resume unchanged.
    let refused = network.authority.handle(owner, Request::parse(&json!({
        "type":"revoke_room_access","roomId":id,"userId":owner_user,"requestId":"refused-revoke"
    }).to_string()).unwrap(), 100);
    assert!(refused.events.iter().any(|(_, event)| matches!(event, Event::HostInput { .. })));
    for publication in [None, Some(screen)] {
        assert!(has_error(&command(&mut network, reader, query(publication)), "room_unavailable"));
    }
    let reply = network.deliver(refused);
    assert!(reply.events.iter().any(|(recipient, event)| *recipient == owner && matches!(event,
        Event::Reply { request_id, result: ReplyResult::Error { .. }, .. } if request_id == "refused-revoke")));
    for publication in [None, Some(screen)] {
        assert!(has_topology(&command(&mut network, reader, query(publication))));
    }

    let revoked = network.authority.handle(owner, Request::parse(&json!({
        "type":"revoke_room_access","roomId":id,"userId":reader_user,"requestId":"revoke"
    }).to_string()).unwrap(), 100);
    assert!(revoked.events.iter().any(|(_, event)| matches!(event, Event::HostInput { .. })));
    for publication in [None, Some(screen)] {
        assert!(has_error(&command(&mut network, reader, query(publication)), "room_unavailable"));
    }
    network.deliver(revoked);
    for publication in [None, Some(screen)] {
        assert!(has_error(&command(&mut network, reader, query(publication)), "room_access_required"));
    }
}

#[test]
fn topology_read_uses_current_room_admission_and_binding_without_host_turns() {
    let mut core = core();
    let owner = Uuid::new_v4();
    let reader = Uuid::new_v4();
    admit(
        &mut core,
        owner,
        json!({"type":"join","name":"Owner","ownerKey":"owner"}),
    );
    let (reader_session, _, _) = admit(&mut core, reader, json!({"type":"join","name":"Reader"}));
    let reader_user = core
        .state(reader)
        .sessions
        .iter()
        .find(|session| session.id == reader_session)
        .unwrap()
        .user_id;
    let private = room(&mut core, owner, "private", false);
    let query = |room: &str, publication: Option<Uuid>| {
        json!({"type":"room_topology", "roomId":room,
        "publicationId":publication,"requestId":"inspect"})
    };
    rejected(command(&mut core, reader, query(&private, None)));
    let key = invite(&mut core, owner, &private);
    command(
        &mut core,
        reader,
        json!({"type":"enter_room","roomId":private,"inviteKey":key}),
    );
    let before = serde_json::to_value(core.authority.export_backup()).unwrap();
    let effects = command(&mut core, reader, query(&private, None));
    assert_eq!(effects.events.len(), 1);
    assert_eq!(
        serde_json::to_value(core.authority.export_backup()).unwrap(),
        before
    );
    let old_binding = match &effects.events[0] {
        (
            connection,
            Event::Reply { room_id: Some(_), result: ReplyResult::Topology { topology }, .. } | Event::Deferred { result: ReplyResult::Topology { topology }, .. },
        ) if *connection == reader => topology.binding_id,
        _ => panic!("admitted reader receives its scoped reply"),
    };
    let other = room(&mut core, owner, "public", false);
    let outside = Uuid::new_v4();
    let voice = Uuid::new_v4();
    for (id, room, kind) in [(outside, &other, "screen"), (voice, &private, "voice")] {
        command(
            &mut core,
            owner,
            json!({"type":"publish","publication":{"id":id,"roomId":room,"kind":kind,"source":if kind == "screen" { Some(json!({"kind":"screen","name":null})) } else { None },"videoSettings":if kind == "screen" { Some(json!({"ceiling":{"resolution":{"width":1280,"height":720},"maxFramerate":29.97,"maxBitrate":2500000},"degradationPreference":"balanced"})) } else { None }}}),
        );
    }
    rejected(command(&mut core, reader, query(&private, Some(outside))));
    rejected(command(&mut core, reader, query(&private, Some(voice))));
    rejected(command(&mut core, reader, query("not-a-room", None)));
    command(
        &mut core,
        owner,
        json!({"type":"revoke_room_access","roomId":private,"userId":reader_user}),
    );
    rejected(command(&mut core, reader, query(&private, None)));
    let installation = core.installation(&private);
    let summary = core
        .state(owner)
        .channel
        .rooms
        .iter()
        .find(|room| room.id == private)
        .unwrap()
        .clone();
    command(
        &mut core,
        owner,
        json!({"type":"host_stop","roomId":private,"bindingId":old_binding}),
    );
    rejected(command(&mut core, owner, query(&private, None)));
    command(
        &mut core,
        owner,
        json!({"type":"host_register","installation":installation,"room":summary}),
    );
    let effects = command(&mut core, owner, query(&private, None));
    assert!(effects.events.iter().any(|(_, event)| matches!(event,
        Event::Reply { room_id: Some(_), result: ReplyResult::Topology { topology }, .. } | Event::Deferred { result: ReplyResult::Topology { topology }, .. } if topology.binding_id != old_binding)));
    rejected(command(&mut core, reader, query(&private, None)));
}

#[test]
fn cross_room_publication_conflict_before_writer_reply() {
    cross_room_publication_conflict(true);
}

#[test]
fn cross_room_publication_conflict_after_writer_reply() {
    cross_room_publication_conflict(false);
}

fn cross_room_publication_conflict(pending: bool) {
    use piik_core::wire::Request;

    let mut net = core();
    let (owner, reader) = (Uuid::new_v4(), Uuid::new_v4());
    admit(&mut net, owner, json!({"type":"join","name":"Owner","ownerKey":"owner"}));
    admit(&mut net, reader, json!({"type":"join","name":"Reader"}));
    let a = room(&mut net, owner, "public", false);
    let b = room(&mut net, owner, "public", false);
    let id = Uuid::new_v4();
    let publish = |room: &str| Request::parse(&json!({
        "type":"publish","requestId":room,
        "publication":{"id":id,"roomId":room,"kind":"screen","source":{"kind":"screen","name":"Desktop"}}
    }).to_string()).unwrap();
    let first = net.authority.handle(owner, publish(&a), 100);
    let second = pending.then(|| net.authority.handle(owner, publish(&b), 100));
    let done = |effects: Effects, who, request: &str| effects.events.iter().any(|(to, event)|
        *to == who && matches!(event, Event::Reply { request_id, result: ReplyResult::Done, .. } if request_id == request));
    assert!(done(net.deliver(first), owner, &a));
    let second = second.unwrap_or_else(|| net.authority.handle(owner, publish(&b), 100));
    let refused = net.deliver(second).events.iter().any(|(to, event)|
        *to == owner && matches!(event, Event::Reply { request_id, result: ReplyResult::Error { code }, .. }
            if request_id == &b && code == "publication_identity_conflict"));
    let browse = net.command(reader, json!({"type":"browse","roomId":b,"active":true,"requestId":"read"}));
    assert_eq!((refused, done(browse, reader, "read")), (true, true));
    let update = net.authority.handle(owner, publish(&a), 101);
    assert!(done(net.deliver(update), owner, &a));
    net.command(owner, json!({"type":"unpublish","publicationId":id}));
    let next = net.authority.handle(owner, publish(&b), 102);
    assert!(done(net.deliver(next), owner, &b));
}

#[test]
fn cross_room_publication_waits_for_the_rebinding_writers_first_projection() {
    use piik_core::wire::Request;

    for (projected, delivered, resume) in [(true, true, false), (false, true, true), (false, false, true)] {
        let mut net = core();
        let [host, publisher, replacement, id] = [(); 4].map(|_| Uuid::new_v4());
        let (session, credential, _) = admit(&mut net, host, json!({"type":"join","name":"Host","ownerKey":"owner"}));
        admit(&mut net, publisher, json!({"type":"join","name":"Publisher"}));
        let a = room(&mut net, host, "public", false);
        let b = room(&mut net, publisher, "public", false);
        let binding = |net: &RoomNetwork| net.state(publisher).channel.rooms.iter()
            .find(|r| r.id == a).unwrap().delivery.as_ref().unwrap().binding_id;
        let previous = binding(&net);
        let publish = |room: &str| json!({"type":"publish","requestId":room,
            "publication":{"id":id,"roomId":room,"kind":"screen","source":{"kind":"screen","name":"Desktop"}}});
        let first = net.authority.handle(publisher, Request::parse(&publish(&a).to_string()).unwrap(), 101);
        let input = first.events.into_iter().find_map(|(_, event)| match event {
            Event::HostInput { input, .. } => Some(input), _ => None,
        }).unwrap();
        if delivered {
            let output = net.host_turn(&a, input);
            assert!(output.projection.publications.iter().any(|p| p.id == id));
            if projected {
                net.command_at(host, json!({"type":"host_output","roomId":a,"output":output}), 101);
            }
        }
        let lost = net.authority.disconnect(host, 102);
        net.deliver(lost);
        net.command_at(replacement, json!({"type":"join","name":"Host","sessionId":session,"credential":credential}), 103);
        net.host_connection(&a, replacement);
        let register = json!({"type":"host_register","installation":net.installation(&a),
            "room":piik_core::host::RoomSummary::from_policy(&net.policy(&a)),"resumeBinding":resume.then_some(previous)});
        let sync = net.authority.handle(replacement, Request::parse(&register.to_string()).unwrap(), 104);
        assert!(sync.events.iter().any(|(_, e)| matches!(e, Event::HostInput { .. })));
        let other = net.command_at(publisher, publish(&b), 105);
        assert!(other.events.iter().any(|(to, e)| *to == publisher && matches!(e,
            Event::Reply { request_id, result: ReplyResult::Error { code }, .. }
                if request_id == &b && code == "publication_identity_conflict")));
        net.deliver(sync);
        assert_eq!(net.state(publisher).publications.iter().any(|p| p.id == id), delivered);
        if delivered {
            let current = binding(&net);
            net.command_at(replacement, json!({"type":"host_stop","roomId":a,"bindingId":current}), 106);
        }
        let next = net.command_at(publisher, publish(&b), 107);
        assert!(next.events.iter().any(|(to, e)| *to == publisher && matches!(e,
            Event::Reply { request_id, result: ReplyResult::Done, .. } if request_id == &b)));
    }
}

#[test]
fn hosted_room_catalogs_allow_independent_screens_and_one_voice_per_session() {
    let mut core = core();
    let peers: Vec<_> = (0..20).map(|index| {
        let connection = Uuid::new_v4();
        admit(&mut core, connection, json!({"type":"join","name":"Participant","ownerKey":(index==0).then_some("owner")}));
        connection
    }).collect();
    let rooms: Vec<_> = (0..3)
        .map(|_| room(&mut core, peers[0], "public", false))
        .collect();
    for room in &rooms {
        for connection in &peers {
            command(
                &mut core,
                *connection,
                json!({"type":"voice","roomId":room,"joined":true,"muted":false,"deafened":false}),
            );
            for kind in ["screen", "voice"] {
                command(
                    &mut core,
                    *connection,
                    json!({"type":"publish","publication":{"id":Uuid::new_v4(),"roomId":room,"kind":kind,"source":if kind == "screen" { Some(json!({"kind":"screen","name":null})) } else { None },"videoSettings":if kind == "screen" { Some(json!({"ceiling":{"resolution":{"width":1280,"height":720},"maxFramerate":29.97,"maxBitrate":2500000},"degradationPreference":"balanced"})) } else { None }}}),
                );
            }
        }
        let screen = Uuid::new_v4();
        let second_screen = || json!({"type":"publish","publication":{"id":screen,"roomId":room,"kind":"screen","source":{"kind":"window","name":"Another share"}}});
        command(&mut core, peers[0], second_screen());
        let duplicate = command(
            &mut core,
            peers[0],
            json!({"type":"publish","publication":{"id":Uuid::new_v4(),"roomId":room,"kind":"voice"}}),
        );
        assert!(duplicate.events.iter().any(|(_, event)| matches!(event,
            Event::Error { room_id: Some(_), code } if code == "source_already_published")));
        for (peer, request) in [
            (peers[1], second_screen()),
            (peers[0], json!({"type":"publish","publication":{"id":screen,"roomId":room,"kind":"voice"}})),
        ] {
            let effects = command(&mut core, peer, request);
            assert!(effects.events.iter().any(|(_, event)| matches!(event,
                Event::Error { room_id: Some(_), code } if code == "publication_identity_conflict")));
        }
        let state = core.state(peers[0]);
        assert!(state.publications.iter().any(|publication| publication.id == screen
            && publication.kind == piik_core::wire::Kind::Screen));
        assert_eq!(
            state.publications
                .iter()
                .filter(|publication| &publication.room_id == room)
                .count(),
            41
        );
    }
    assert_eq!(core.state(peers[0]).publications.len(), 123);
}

#[test]
fn independent_rooms_share_transport_without_sharing_activity_lifetimes() {
    let mut core = core();
    let a = Uuid::new_v4();
    let b = Uuid::new_v4();
    admit(
        &mut core,
        a,
        json!({"type":"join","name":"A","ownerKey":"owner"}),
    );
    let (b_session, _, _) = admit(&mut core, b, json!({"type":"join","name":"B"}));
    let living = room(&mut core, a, "public", false);
    let studio = room(&mut core, a, "public", false);
    let quiet = room(&mut core, a, "public", false);
    let mut voices = Vec::new();
    for room in [&living, &studio] {
        for connection in [a, b] {
            command(
                &mut core,
                connection,
                json!({"type":"voice","roomId":room,"joined":true,"muted":false,"deafened":false}),
            );
            let id = Uuid::new_v4();
            voices.push(id);
            command(
                &mut core,
                connection,
                json!({"type":"publish","publication":{"id":id,"roomId":room,"kind":"voice"}}),
            );
        }
    }
    let shared_pair = core.state(b).pairs[0].id;
    assert!(core.state(b).pairs[0].incoming.is_empty());
    connect_pair(&mut core, [a, b], shared_pair);
    let picture = Uuid::new_v4();
    command(
        &mut core,
        a,
        json!({"type":"publish","publication":{"id":picture,"roomId":studio,"kind":"screen","source":{"kind":"screen","name":null},"videoSettings":{"ceiling":{"resolution":{"width":1280,"height":720},"maxFramerate":29.97,"maxBitrate":2500000},"degradationPreference":"balanced"}}}),
    );
    let before = state(
        command(
            &mut core,
            b,
            json!({"type":"subscribe","publicationId":picture,"enabled":true}),
        ),
        b,
    );
    assert_eq!(before.pairs.len(), 1);
    assert_eq!(before.pairs[0].incoming.len(), 3);
    assert_eq!(before.pairs[0].outgoing.len(), 2);
    let pair = before.pairs[0].id;

    let browsing = command(
        &mut core,
        b,
        json!({"type":"browse","active":true,"roomId":quiet}),
    );
    assert!(!browsing
        .events
        .iter()
        .any(|(_, event)| matches!(event, Event::Error { .. } | Event::Reply { result: ReplyResult::Error { .. }, .. })));
    assert!(
        matches!(core.peer_request(b, &quiet, piik_core::conversation::ConversationCommand::History { before: None, parts: vec!["inlineImages".into()] }).result,
        Ok(piik_core::conversation::ConversationResult::History(piik_core::history::HistoryResult::Page { messages, .. })) if messages.is_empty())
    );
    let after = state(
        command(
            &mut core,
            b,
            json!({"type":"voice","roomId":studio,"joined":false,"muted":true,"deafened":false}),
        ),
        b,
    );
    assert_eq!(after.pairs[0].id, pair);
    assert_eq!(after.pairs[0].incoming.len(), 2);
    assert!(after.pairs[0]
        .incoming
        .iter()
        .any(|flow| flow.publication_id == picture));
    assert!(after.pairs[0]
        .incoming
        .iter()
        .any(|flow| flow.publication_id == voices[0]));
    assert_eq!(
        after.pairs[0]
            .outgoing
            .iter()
            .map(|flow| flow.publication_id)
            .collect::<Vec<_>>(),
        vec![voices[1]]
    );
    assert!(after
        .voice
        .iter()
        .any(|voice| voice.session_id == b_session && voice.room_id == living));
    assert!(!after
        .voice
        .iter()
        .any(|voice| voice.session_id == b_session && voice.room_id == studio));
    assert!(after
        .publications
        .iter()
        .any(|publication| publication.id == voices[2]));
    assert!(!after
        .publications
        .iter()
        .any(|publication| publication.id == voices[3]));

    let picture_stopped = state(
        command(
            &mut core,
            a,
            json!({"type":"unpublish","publicationId":picture}),
        ),
        b,
    );
    assert_eq!(picture_stopped.pairs[0].id, pair);
    assert_eq!(
        picture_stopped.pairs[0]
            .incoming
            .iter()
            .map(|flow| flow.publication_id)
            .collect::<Vec<_>>(),
        vec![voices[0]]
    );
    assert_eq!(
        picture_stopped.pairs[0]
            .outgoing
            .iter()
            .map(|flow| flow.publication_id)
            .collect::<Vec<_>>(),
        vec![voices[1]]
    );
}

#[test]
fn private_room_entry_and_revoke_preserve_site_identity_and_other_activity() {
    let mut core = core();
    let owner = Uuid::new_v4();
    let creator = Uuid::new_v4();
    let outsider = Uuid::new_v4();
    admit(
        &mut core,
        owner,
        json!({"type":"join","name":"Owner","ownerKey":"owner"}),
    );
    let (creator_session, _, creator_state) =
        admit(&mut core, creator, json!({"type":"join","name":"Creator"}));
    assert!(creator_state
        .channel
        .rooms
        .iter()
        .all(|room| room.access == piik_core::wire::RoomAccess::Public));
    let public_room = room(&mut core, creator, "public", false);
    let room = room(&mut core, creator, "private", true);
    let key = invite(&mut core, creator, &room);
    let (_, _, initial) = admit(
        &mut core,
        outsider,
        json!({"type":"join","name":"Outsider"}),
    );
    assert!(!initial.channel.rooms.iter().any(|r| r.id == room));
    rejected(command(
        &mut core,
        outsider,
        json!({"type":"browse","active":true,"roomId":room}),
    ));
    rejected(command(
        &mut core,
        outsider,
        json!({"type":"enter_room","roomId":room,"inviteKey":"wrong"}),
    ));
    let guest = Uuid::new_v4();
    let (guest_session, _, _) = admit(&mut core, guest, json!({"type":"join","name":"Guest"}));
    command(
        &mut core,
        guest,
        json!({"type":"enter_room","roomId":room,"inviteKey":key}),
    );
    let initial = core.state(guest).clone();
    assert!(initial
        .channel
        .rooms
        .iter()
        .any(|r| r.id == room && r.reads()));
    let guest_user = initial
        .sessions
        .iter()
        .find(|entry| entry.id == guest_session)
        .unwrap()
        .user_id;
    let private_pub = Uuid::new_v4();
    let public_pub = Uuid::new_v4();
    command(
        &mut core,
        creator,
        json!({"type":"publish","publication":{"id":private_pub,"roomId":room,"kind":"screen","source":{"kind":"screen","name":null},"videoSettings":{"ceiling":{"resolution":{"width":1280,"height":720},"maxFramerate":29.97,"maxBitrate":2500000},"degradationPreference":"balanced"}}}),
    );
    command(
        &mut core,
        creator,
        json!({"type":"publish","publication":{"id":public_pub,"roomId":public_room,"kind":"screen","source":{"kind":"screen","name":null},"videoSettings":{"ceiling":{"resolution":{"width":1280,"height":720},"maxFramerate":29.97,"maxBitrate":2500000},"degradationPreference":"balanced"}}}),
    );
    command(
        &mut core,
        guest,
        json!({"type":"subscribe","publicationId":public_pub,"enabled":true}),
    );
    let shared = state(
        command(
            &mut core,
            guest,
            json!({"type":"subscribe","publicationId":private_pub,"enabled":true}),
        ),
        guest,
    );
    let requested = shared
        .pairs
        .iter()
        .find(|p| p.peer_id == creator_session)
        .unwrap();
    assert!(requested.incoming.is_empty());
    let pair = requested.id;
    connect_pair(&mut core, [creator, guest], pair);
    let shared = core.state(guest);
    assert_eq!(
        shared
            .pairs
            .iter()
            .find(|p| p.id == pair)
            .unwrap()
            .incoming
            .len(),
        2
    );
    rejected(command(
        &mut core,
        outsider,
        json!({"type":"subscribe","publicationId":private_pub,"enabled":true}),
    ));
    let revoked = command(
        &mut core,
        creator,
        json!({"type":"revoke_room_access","roomId":room,"userId":guest_user}),
    );
    let guest_state = state(revoked, guest);
    assert!(!guest_state.channel.rooms.iter().any(|r| r.id == room));
    assert!(!guest_state.publications.iter().any(|p| p.id == private_pub));
    let retained = guest_state.pairs.iter().find(|p| p.id == pair).unwrap();
    assert_eq!(
        retained
            .incoming
            .iter()
            .map(|flow| flow.publication_id)
            .collect::<Vec<_>>(),
        vec![public_pub]
    );
    assert_eq!(
        guest_state
            .sessions
            .iter()
            .find(|s| s.id == guest_session)
            .unwrap()
            .user_id,
        guest_user
    );
    assert!(!core
        .state(guest)
        .channel
        .rooms
        .iter()
        .any(|entry| entry.id == room));
    for request in [
        piik_core::conversation::ConversationCommand::History { before: None, parts: vec!["inlineImages".into()] },
        piik_core::conversation::ConversationCommand::Chat {
            mentions: vec![],
            reply: None,
            inline_images: Default::default(),
            text: "Revoked".into(),
            nonce: "revoked".into(),
            attachments: vec![],
        },
    ] {
        assert_eq!(
            core.peer_request(guest, &room, request).result.err(),
            Some("room_unavailable")
        );
    }
    rejected(command(
        &mut core,
        outsider,
        json!({"type":"room_invite","roomId":room}),
    ));
    // Site maintenance does not grant access to another user's private room.
    let updated = command(
        &mut core,
        owner,
        json!({"type":"update_room","icon":"couch","roomId":room,"name":"Renamed","access":"private","hidden":true}),
    );
    rejected(updated);
    assert!(core.only_removable(owner, &room));
    assert!(!core.state(outsider).channel.rooms.iter().any(|r| r.id == room));
}

#[test]
fn public_to_private_requires_explicit_grant_and_password_rotation_keeps_existing_grants() {
    let mut core = core();
    let creator = Uuid::new_v4();
    let guest = Uuid::new_v4();
    admit(&mut core, creator, json!({"type":"join","name":"Creator"}));
    let (_, credential, _) = admit(&mut core, guest, json!({"type":"join","name":"Guest"}));
    let room = room(&mut core, creator, "public", false);
    let unicode_password = "密".repeat(128);
    command(
        &mut core,
        guest,
        json!({"type":"browse","active":true,"roomId":room}),
    );
    let locked = state(
        command(
            &mut core,
            creator,
            json!({"type":"update_room","icon":"couch","roomId":room,"name":"Private","access":"private","hidden":false,"password":unicode_password}),
        ),
        guest,
    );
    assert!(
        !locked
            .channel
            .rooms
            .iter()
            .find(|r| r.id == room)
            .unwrap()
            .reads()
    );
    assert_eq!(
        core.peer_request(
            guest,
            &room,
            piik_core::conversation::ConversationCommand::Chat {
                mentions: vec![],
                reply: None,
                inline_images: Default::default(),
                text: "blocked".into(),
                nonce: "1".into(),
                attachments: vec![]
            }
        )
        .result
        .err(),
        Some("room_access_required")
    );
    command(
        &mut core,
        guest,
        json!({"type":"enter_room","roomId":room,"password":unicode_password}),
    );
    assert!(core
        .state(guest)
        .channel
        .rooms
        .iter()
        .any(|entry| entry.id == room && entry.reads()));
    let first = invite(&mut core, creator, &room);
    let second = invite(&mut core, creator, &room);
    assert_ne!(first, second);
    let returning = Uuid::new_v4();
    admit(
        &mut core,
        returning,
        json!({"type":"join","name":"Guest","credential":credential}),
    );
    let reconnected = core.state(returning);
    assert!(reconnected
        .channel
        .rooms
        .iter()
        .any(|candidate| candidate.id == room && candidate.reads()));
    command(
        &mut core,
        creator,
        json!({"type":"update_room","icon":"couch","roomId":room,"name":"Private","access":"private","hidden":false,"password":"second"}),
    );
    assert!(core
        .state(guest)
        .channel
        .rooms
        .iter()
        .any(|entry| entry.id == room && entry.reads()));
    let another = Uuid::new_v4();
    admit(&mut core, another, json!({"type":"join","name":"Another"}));
    rejected(command(
        &mut core,
        another,
        json!({"type":"enter_room","roomId":room,"password":"first"}),
    ));
    rejected(command(
        &mut core,
        another,
        json!({"type":"enter_room","roomId":room,"inviteKey":first}),
    ));
    command(
        &mut core,
        another,
        json!({"type":"enter_room","roomId":room,"inviteKey":second}),
    );
}

#[test]
fn separate_domain_and_room_checkpoints_restore_identity_without_reviving_media() {
    let mut original = core();
    let creator = Uuid::new_v4();
    let owner = Uuid::new_v4();
    let (_, owner_credential, _) = admit(
        &mut original,
        owner,
        json!({"type":"join","name":"Owner","ownerKey":"owner"}),
    );
    let (_, credential, _) = admit(
        &mut original,
        creator,
        json!({"type":"join","name":"Creator"}),
    );
    let room = room(&mut original, creator, "private", true);
    let key = invite(&mut original, creator, &room);
    command(
        &mut original,
        creator,
        json!({"type":"publish","publication":{"id":Uuid::new_v4(),"roomId":room,"kind":"screen","source":{"kind":"screen","name":null},"videoSettings":{"ceiling":{"resolution":{"width":1280,"height":720},"maxFramerate":29.97,"maxBitrate":2500000},"degradationPreference":"balanced"}}}),
    );
    let active = state(
        command(
            &mut original,
            creator,
            json!({"type":"voice","roomId":room,"joined":true,"muted":false,"deafened":false}),
        ),
        creator,
    );
    assert_eq!(active.publications.len(), 1);
    assert_eq!(active.voice.len(), 1);
    let policy = original.policy(&room);
    let checkpoint = serde_json::to_string(&original.authority.export_backup()).unwrap();
    assert!(!checkpoint.contains(&credential));
    assert!(!checkpoint.contains(&owner_credential));
    assert!(!checkpoint.contains(&key));
    let room_policy = serde_json::to_value(&policy).unwrap();
    assert_eq!(room_policy["inviteKey"], key);
    assert!(room_policy.get("inviteHash").is_none());
    let mut restored = core();
    let backup: piik_core::backup::DomainMetadata =
        serde_json::from_str(&checkpoint).unwrap();
    restored.authority = backup.into_authority(vec![]).unwrap();
    let new_page = Uuid::new_v4();
    let (_, _, initial) = admit(
        &mut restored,
        new_page,
        json!({"type":"join","name":"Creator","credential":credential}),
    );
    assert_eq!(initial.sessions.len(), 1);
    assert!(initial.publications.is_empty());
    assert!(initial.pairs.is_empty());
    assert!(initial.voice.is_empty());
    assert!(initial
        .channel
        .rooms
        .iter()
        .all(|room| room.participant_session_ids.is_empty()));
    assert!(!initial
        .channel
        .rooms
        .iter()
        .any(|candidate| candidate.id == room && candidate.available));
    restored.restore_room(new_page, policy);
    assert!(restored
        .state(new_page)
        .channel
        .rooms
        .iter()
        .any(|candidate| candidate.id == room
            && candidate.reads()
            && candidate.manages()
            && candidate.available));
    let browsing = command(
        &mut restored,
        new_page,
        json!({"type":"browse","active":true,"roomId":room}),
    );
    assert!(!browsing
        .events
        .iter()
        .any(|(_, event)| matches!(event, Event::Error { .. } | Event::Reply { result: ReplyResult::Error { .. }, .. })));
    assert!(restored
        .state(new_page)
        .channel
        .rooms
        .iter()
        .any(|entry| entry.id == room && entry.reading));
    let history = restored.peer_request(
        new_page,
        &room,
        piik_core::conversation::ConversationCommand::History { before: None, parts: vec!["inlineImages".into()] },
    );
    assert!(
        matches!(history.result, Ok(piik_core::conversation::ConversationResult::History(piik_core::history::HistoryResult::Page { messages, .. })) if messages.is_empty())
    );
    let sent = restored.peer_request(
        new_page,
        &room,
        piik_core::conversation::ConversationCommand::Chat {
            mentions: vec![],
            reply: None,
            inline_images: Default::default(),
            text: "Still admitted".into(),
            nonce: "after-legacy-restore".into(),
            attachments: vec![],
        },
    );
    assert!(
        sent.result.is_ok(),
        "a previously empty role list is no longer a participation restriction"
    );
    let created = self::room(&mut restored, new_page, "public", false);
    assert_eq!(
        restored.policy(&created).creator_id,
        original.policy(&room).creator_id
    );
    let (_, again, _) = admit(
        &mut restored,
        Uuid::new_v4(),
        json!({"type":"join","name":"Owner","ownerKey":"owner"}),
    );
    assert_eq!(again, owner_credential);
    assert!(restored.state(new_page).publications.is_empty());
    assert!(restored.state(new_page).voice.is_empty());
}

#[test]
fn late_room_results_ignore_unrelated_profile_changes_and_departures() {
    use piik_core::{host::HostAction, wire::Request};
    let mut network = core();
    let owner = Uuid::new_v4();
    let actor = Uuid::new_v4();
    let unrelated = Uuid::new_v4();
    admit(
        &mut network,
        owner,
        json!({"type":"join","name":"Owner","ownerKey":"owner"}),
    );
    let (_, credential, _) = admit(&mut network, actor, json!({"type":"join","name":"Actor"}));
    admit(
        &mut network,
        unrelated,
        json!({"type":"join","name":"Unrelated"}),
    );
    let public = room(&mut network, owner, "public", false);
    let private = room(&mut network, owner, "private", true);
    let invitation = invite(&mut network, owner, &private);

    let effects = network.authority.handle(
        actor,
        Request::parse(
            &json!({"type":"browse","roomId":public,"active":true,"requestId":"before-revoke"})
                .to_string(),
        )
        .unwrap(),
        100,
    );
    let input = effects
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::HostInput { input, .. } => Some(input),
            _ => None,
        })
        .unwrap();
    let earlier = network.host_turn(&public, input);
    command(
        &mut network,
        owner,
        json!({"type":"set_profile","avatar":null,"name":"Renamed owner"}),
    );
    let late = command(
        &mut network,
        owner,
        json!({"type":"host_output","roomId":public,"output":earlier}),
    );
    let result = late
        .events
        .iter()
        .find_map(|(recipient, event)| match event {
            Event::Reply { room_id: Some(_), request_id: id, result } if *recipient == actor && id == "before-revoke" => Some(result),
            _ => None,
        })
        .expect("the original request receives its scoped result");
    assert!(matches!(result, ReplyResult::Done));
    for (name, credential, departure) in [
        ("Returning", Some(credential.as_str()), false),
        ("Newcomer", None, true),
    ] {
        let connection = Uuid::new_v4();
        admit(
            &mut network,
            connection,
            json!({"type":"join","name":name,"credential":credential}),
        );
        let effects = network.authority.handle(
            connection,
            Request::parse(
                &json!({
                    "type":"enter_room","roomId":private,"inviteKey":invitation,"requestId":"entry"
                })
                .to_string(),
            )
            .unwrap(),
            100,
        );
        let input = effects
            .events
            .into_iter()
            .find_map(|(_, event)| match event {
                Event::HostInput { input, .. } => Some(input),
                _ => None,
            })
            .unwrap();
        assert!(matches!(input.action, HostAction::Command { .. }));
        let entered = network.host_turn(&private, input);
        if departure {
            command(&mut network, unrelated, json!({"type":"leave"}));
        } else {
            command(
                &mut network,
                owner,
                json!({"type":"set_profile","avatar":null,"name":"Still owner"}),
            );
        }
        let accepted = command(
            &mut network,
            owner,
            json!({"type":"host_output","roomId":private,"output":entered}),
        );
        assert!(!accepted.close.contains(&connection));
        assert!(accepted
            .events
            .iter()
            .any(|(recipient, event)| *recipient == connection
                && matches!(event,
            Event::Reply { room_id: Some(_), request_id: id, result: ReplyResult::Done } if id=="entry")));
    }
}

#[test]
fn resumed_writer_can_release_a_binding_lost_before_its_first_projection() {
    for retained in [false, true] {
        use piik_core::{host::RoomSummary, wire::Request};
        let mut net = RoomNetwork::new();
        let [old, other, resumed] = [(); 3].map(|_| Uuid::new_v4());
        let (host, credential, _) = admit(&mut net, old, json!({"type":"join","name":"Writer"}));
        let (sibling, _, _) = admit(&mut net, other, json!({"type":"join","name":"Other","credential":credential}));
        let id = room(&mut net, old, "private", true);
        let reader = Uuid::new_v4();
        let (reader_id, _, reader_state) = admit(&mut net, reader, json!({"type":"join","name":"Reader"}));
        let user = reader_state.sessions.iter().find(|s| s.id == reader_id).unwrap().user_id;
        let key = invite(&mut net, old, &id);
        assert!(net.state(reader).channel.rooms.iter().all(|r| r.id != id));
        let mut register = json!({"type":"host_register","room":RoomSummary::from_policy(&net.policy(&id)),
            "installation":net.installation(&id),"requestId":"register"});
        // A fresh binding replaces the prior one but no first output reaches the Domain.
        let pending = net.authority.handle(old, Request::parse(&register.to_string()).unwrap(), 101);
        let binding = pending.events.into_iter().find_map(|(_, event)| match event {
            Event::HostInput { input, .. } => Some(input.binding_id),
            _ => None,
        }).unwrap();
        let lost = net.authority.disconnect(old, 102);
        net.deliver(lost);
        let deadline = 102 + piik_core::RECOVERY_MS;
        let welcome = net.command_at(resumed, json!({"type":"join","name":"Writer",
            "credential":credential,"sessionId":host}), deadline - 1);
        let state = welcome.events.into_iter().find_map(|(_, event)| match event {
            Event::Welcome { session_id, state, .. } if session_id == host => Some(state),
            _ => None,
        }).unwrap();
        let row = state.channel.rooms.iter().find(|r| r.id == id).unwrap();
        assert!(!row.available && row.history_lineage.is_none() && row.members.is_none());
        assert!(net.state(other).channel.rooms.iter().all(|r| r.id != id || r.delivery.is_none()));
        let conflict = net.command_at(other, register.clone(), deadline + 1);
        assert!(conflict.events.iter().any(|(_, event)| matches!(event,
            Event::Reply { result: ReplyResult::Error { code }, .. } if code == "room_already_hosted")));
        let cleanup = row.delivery.as_ref().expect("a resumed writer must be able to retire its missing copy");
        assert_eq!((cleanup.host_session_id, cleanup.binding_id), (host, binding));
        assert!(net.state(reader).channel.rooms.iter().all(|r| r.id != id));
        let (owner, writer) = if retained {
            register["resumeBinding"] = json!(binding);
            (resumed, host)
        } else {
            net.command_at(resumed, json!({"type":"host_stop","roomId":id,"bindingId":cleanup.binding_id}), deadline + 2);
            (other, sibling)
        };
        net.host_connection(&id, owner);
        net.command_at(owner, register, deadline + 3);
        assert!(net.state(owner).channel.rooms.iter().any(|r| r.id == id && r.available
            && r.delivery.as_ref().is_some_and(|d| d.host_session_id == writer && (d.binding_id == binding) == retained)));
        assert!(net.state(reader).channel.rooms.iter().all(|r| r.id != id));
        net.command_at(reader, json!({"type":"enter_room","roomId":id,"inviteKey":key}), deadline + 4);
        assert!(net.state(reader).channel.rooms.iter().any(|r| r.id == id && r.reads()));
        net.command_at(owner, json!({"type":"revoke_room_access","roomId":id,"userId":user}), deadline + 5);
        assert!(net.state(reader).channel.rooms.iter().all(|r| r.id != id));
    }
}

#[test]
fn resumed_host_can_retire_its_current_binding_before_registering_again() {
    let mut network = RoomNetwork::new();
    let old = Uuid::new_v4();
    let (session, credential, _) = admit(
        &mut network,
        old,
        json!({"type":"join","name":"Host","ownerKey":"owner"}),
    );
    let other = Uuid::new_v4();
    admit(
        &mut network,
        other,
        json!({"type":"join","name":"Second session","credential":credential}),
    );
    let id = room(&mut network, old, "public", false);
    let binding = network
        .state(old)
        .channel
        .rooms
        .iter()
        .find(|room| room.id == id)
        .unwrap()
        .delivery
        .as_ref()
        .unwrap()
        .binding_id;

    let query = piik_core::wire::Request::parse(
        &json!({
            "type":"delete_room", "deleteData":true, "roomId":id, "requestId":"prior"
        })
        .to_string(),
    )
    .unwrap();
    let input = network
        .authority
        .handle(old, query, 100)
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::HostInput { input, .. } => Some(input),
            _ => None,
        })
        .unwrap();
    let late_output = network.host_turn(&id, input);
    network.authority.disconnect(old, 100);
    let resumed = Uuid::new_v4();
    network.host_connection(&id, resumed);
    let (current, _, _) = admit(
        &mut network,
        resumed,
        json!({
            "type":"join","name":"Host","credential":credential,"sessionId":session
        }),
    );
    assert_eq!(current, session);

    assert_eq!(network.state(resumed).channel.rooms[0].offline_reason, OfflineReason::Disconnected);
    let early_output = network.command(
        resumed,
        json!({"type":"host_output","roomId":id,"output":late_output}),
    );
    assert!(early_output.events.iter().any(|(to, event)| *to == resumed
        && matches!(event, Event::Error { code, .. } | Event::Reply { result: ReplyResult::Error { code }, .. } if code == "stale_room_host")));

    let stop = |binding: Uuid| json!({"type":"host_stop","roomId":id,"bindingId":binding,"requestId":"stop"});
    for (connection, candidate, expected) in [
        (old, binding, "join_required"),
        (other, binding, "stale_room_host"),
        (resumed, Uuid::new_v4(), "stale_room_host"),
    ] {
        let rejected = network.command(connection, stop(candidate));
        assert!(rejected.events.iter().any(|(to, event)| *to == connection
            && matches!(event, Event::Error { code, .. } | Event::Reply { result: ReplyResult::Error { code }, .. } if code == expected)));
    }
    let stopped = network.command(resumed, stop(binding));
    assert!(stopped.events.iter().any(|(to, event)| *to == resumed
        && matches!(event, Event::Reply { request_id, result: ReplyResult::Done, .. } if request_id == "stop")));
    let room = network
        .state(resumed)
        .channel
        .rooms
        .iter()
        .find(|room| room.id == id)
        .unwrap();
    assert!(room.delivery.is_none() && !room.available);
    assert_eq!(room.offline_reason, OfflineReason::Stopped);
}

#[test]
#[deny(unreachable_patterns)]
fn domain_snapshot_forms_preserve_baseline_authority() {
    use piik_core::{
        host::ServiceEndpoint,
        wire::{HostingMode, RoomAccess, RoomCreationPolicy},
        wire_images::StateImageEncoder,
    };

    let hosting_name = |mode| match mode {
        HostingMode::Lightweight => "lightweight",
        HostingMode::Hosted => "hosted",
    };
    let policy_name = |policy| match policy {
        RoomCreationPolicy::Ordinary => "ordinary",
        RoomCreationPolicy::InviteOnly => "invite_only",
        RoomCreationPolicy::OwnerOnly => "owner_only",
    };
    let access_name = |access| match access {
        RoomAccess::Public => "public",
        RoomAccess::Private => "private",
    };

    use RoomCreationPolicy::{InviteOnly, Ordinary, OwnerOnly};
    for (mode, initial, updated, access) in [
        (HostingMode::Lightweight, Ordinary, InviteOnly, RoomAccess::Public),
        (HostingMode::Hosted, InviteOnly, OwnerOnly, RoomAccess::Private),
        (HostingMode::Lightweight, OwnerOnly, Ordinary, RoomAccess::Private),
    ] {
        let mut network = core();
        network.authority.set_hosting_mode(mode);
        network.authority.set_room_creation_policy(initial);
        let writer = Uuid::new_v4();
        let (session_id, _, _) = admit(
            &mut network, writer, json!({"type":"join","name":"Owner","ownerKey":"owner"}),
        );
        if mode == HostingMode::Hosted {
            network.authority.set_room_writer(ServiceEndpoint { session_id, connection_id: writer }).unwrap();
        }
        let room = network.create(writer, access, false);
        let full = Uuid::new_v4();
        let text = Uuid::new_v4();
        let full_join = network.command(full, json!({"type":"join","name":"Owner","ownerKey":"owner"}));
        let text_join = network.command(text, json!({
            "type":"join","name":"Owner","ownerKey":"owner","snapshotForm":"conversation",
        }));
        let update = network.command(writer, json!({"type":"set_room_creation_policy","policy":policy_name(updated)}));

        for (target, join) in [(full, &full_join), (text, &text_join)] {
            let mut encoder = StateImageEncoder::default();
            for (kind, effects, policy) in [("welcome", join, initial), ("state", &update, updated)] {
                let event = effects.events.iter().find_map(|(recipient, event)| {
                    let expected = matches!((kind, target == full, event),
                        ("welcome", true, Event::Welcome { .. }) | ("welcome", false, Event::ConversationWelcome { .. })
                        | ("state", true, Event::State { .. }) | ("state", false, Event::ConversationState { .. }));
                    (*recipient == target && expected).then_some(event)
                }).expect("snapshot for the selected reader");
                let frame: Value = serde_json::from_str(&encoder.encode(event).unwrap()).unwrap();
                assert_eq!(frame["type"], kind);
                let channel = &frame["state"]["channel"];
                assert_eq!(channel["hostingMode"], hosting_name(mode));
                let row = channel["rooms"].as_array().unwrap().iter()
                    .find(|row| row["id"].as_str() == Some(room.as_str())).expect("creator sees the room");
                assert!(row["can"].as_array().unwrap().iter().any(|name| name == "read"));
                if target == full {
                    assert_eq!(channel["roomCreationPolicy"], policy_name(policy));
                    assert_eq!(row["access"], access_name(access));
                } else {
                    assert!(channel.get("roomCreationPolicy").is_none());
                    assert!(row.get("access").is_none());
                }
            }
        }
    }
}

#[test]
fn conversation_snapshot_follows_current_connection_and_room_authority() {
    use piik_core::wire_images::{StateImageDecoder, StateImageEncoder};

    let mut network = core();
    let [writer, disconnected, full, text, restored, final_text] =
        [(); 6].map(|_| Uuid::new_v4());
    admit(
        &mut network,
        writer,
        json!({"type":"join","name":"Writer","ownerKey":"owner"}),
    );
    let (disconnected_session, _, _) = admit(
        &mut network,
        disconnected,
        json!({"type":"join","name":"Recovering"}),
    );
    let effects = network.authority.disconnect(disconnected, 100);
    network.deliver(effects);
    let public = room(&mut network, writer, "public", false);
    let listed = room(&mut network, writer, "private", false);
    let hidden = room(&mut network, writer, "private", true);
    let (session, credential, _) = admit(
        &mut network,
        full,
        json!({"type":"join","name":"Reader","canUsePeerTransport":false}),
    );
    let effects = command(
        &mut network,
        full,
        json!({"type":"browse","roomId":public,"active":true,"requestId":"browse"}),
    );
    let baseline = state(effects, full);
    assert_eq!(baseline.channel.rooms.len(), 2);
    assert!(baseline.channel.rooms.iter().any(|room| room.id == public && room.reading));
    assert!(baseline.channel.rooms.iter().any(|room| room.id == listed && !room.reads()));
    assert!(!baseline.channel.rooms.iter().any(|room| room.id == hidden));

    let reopen = |form| json!({
        "type":"join","name":"Reader","credential":credential,"sessionId":session,
        "snapshotForm":form,"canUsePeerTransport":false,
    });
    let project = |state: &Snapshot| json!({
        "channel":{"hostingMode":state.channel.hosting_mode,
          "rooms":state.channel.rooms.iter().map(|room| {
            let mut fields = json!({"id":room.id,"available":room.available,"reading":room.reading});
            if !room.can.is_empty() {
                fields["can"] = json!(room.can);
            }
            if let Some(delivery) = &room.delivery {
                fields["delivery"] = json!(delivery);
            }
            fields
          }).collect::<Vec<_>>()},
        "sessions":state.sessions.iter().map(|session| json!({
            "id":session.id,"major":session.version.major,"minor":session.version.minor
        })).collect::<Vec<_>>(),
    });
    let effects = command(&mut network, text, reopen("conversation"));
    assert_eq!(effects.close, [full]);
    let welcome = effects.events.iter().find_map(|(target, event)| {
        (*target == text && matches!(event, Event::ConversationWelcome { .. })).then_some(event)
    }).unwrap();
    let encoded = StateImageEncoder::default().encode(welcome).unwrap();
    let welcome: Value = serde_json::from_str(&encoded).unwrap();
    assert_eq!(welcome["type"], "welcome");
    assert_eq!(welcome["sessionId"], json!(session));
    assert_eq!(welcome["connectionId"], json!(text));
    assert_eq!(welcome["selfProfile"].as_object().unwrap().len(), 1);
    assert_eq!(welcome["state"], project(&baseline));
    assert!(welcome["state"]["sessions"].as_array().unwrap().iter()
        .any(|value| value["id"] == json!(disconnected_session)));
    assert!(StateImageDecoder::default().decode(&encoded).is_err());

    let effects = network.authority.disconnect(full, 100);
    assert!(effects.events.is_empty());
    let effects = command(
        &mut network,
        writer,
        json!({"type":"update_room","roomId":public,"access":"private","requestId":"private"}),
    );
    let revoked = effects.events.iter().rev().find_map(|(target, event)| {
        (*target == text && matches!(event, Event::ConversationState { .. })).then_some(event)
    }).unwrap();
    let revoked: Value = serde_json::to_value(revoked).unwrap();
    assert_eq!(revoked["type"], "state");
    assert!(revoked["state"]["channel"]["rooms"].as_array().unwrap().iter()
        .any(|room| room["id"] == public && room.get("can").is_none() && room.get("delivery").is_none()));

    let effects = command(&mut network, restored, reopen("future-form"));
    assert_eq!(effects.close, [text]);
    let restored_state = effects.events.iter().find_map(|(target, event)| match event {
        Event::Welcome { session_id, state, .. } if *target == restored && *session_id == session => Some(state),
        _ => None,
    }).unwrap();
    assert_eq!(revoked["state"], project(restored_state));

    let effects = command(&mut network, final_text, reopen("conversation"));
    assert_eq!(effects.close, [restored]);
    let effects = command(
        &mut network,
        final_text,
        json!({"type":"leave","requestId":"leave"}),
    );
    assert_eq!(effects.close, [final_text]);
    let frames: Vec<_> = effects.events.iter().filter(|(target, _)| *target == final_text)
        .map(|(_, event)| serde_json::to_value(event).unwrap()).collect();
    assert_eq!(frames.len(), 2);
    assert_eq!(frames[0]["type"], "state");
    assert_eq!(frames[0]["state"]["channel"]["rooms"], json!([]));
    assert!(frames[0]["state"]["sessions"].as_array().unwrap().iter()
        .all(|value| value["id"] != json!(session)));
    assert_eq!(frames[1], json!({"type":"reply","requestId":"leave","result":{"type":"done"}}));
    assert!(effects.events.iter().any(|(target, event)| *target == writer && matches!(event, Event::State { .. })));
}

#[test]
fn presence_follows_current_read_access_across_devices_and_directory_queries() {
    use piik_core::{wire::RoomCreationPolicy, StandbyScope};
    let mut site = core();
    site.authority.set_room_creation_policy(RoomCreationPolicy::InviteOnly);
    site.authority.set_standby_scope(StandbyScope::Room);
    let [writer, reader, app, stranger, text] = std::array::from_fn(|_| Uuid::new_v4());
    let (writer_id, _, _) = admit(&mut site, writer, json!({"type":"join","name":"Writer"}));
    let (reader_id, credential, initial) = admit(&mut site, reader, json!({"type":"join","name":"Reader"}));
    assert_eq!(initial.sessions.len(), 2, "ordinary deployments retain channel presence");
    site.authority.set_room_scoped_presence(true);
    let (_, _, outside) = admit(&mut site, stranger, json!({"type":"join","name":"Stranger"}));
    assert_eq!(outside.sessions.len(), 1);
    let (app_id, _, paired) = admit(&mut site, app, json!({"type":"join","name":"Reader","credential":credential}));
    assert_eq!(paired.sessions.len(), 2);
    let user = paired.users[0].id;
    command(&mut site, reader, json!({"type":"set_helper","helperSessionId":app_id}));
    assert!(site.state(reader).sessions.iter().any(|s| s.id == reader_id && s.helper_session_id == Some(app_id)));
    let compact = command(&mut site, text, json!({
        "type":"join","name":"Reader","credential":credential,"snapshotForm":"conversation","canUsePeerTransport":false
    }));
    assert!(compact.events.iter().any(|(_, event)| matches!(event,
        Event::ConversationWelcome { state, .. } if state.sessions.len() == 3)));
    let id = room(&mut site, writer, "private", true);
    let key = invite(&mut site, writer, &id);
    let entered = command(&mut site, reader, json!({"type":"enter_room","roomId":id,"inviteKey":key}));
    assert!(entered.events.iter().any(|(to, event)| *to == text && matches!(event,
        Event::ConversationState { state } if state.sessions.iter().any(|s| s.id == writer_id))));
    let before = site.state(reader);
    assert_eq!(before.channel.user_count, 2);
    assert!(before.sessions.iter().any(|s| s.id == app_id));
    assert!(before.sessions.iter().any(|s| s.id == reader_id));
    let version = before.channel.directory_version;
    assert_eq!(site.state(stranger).channel.directory_version, outside.channel.directory_version);

    let profiles = |site: &mut RoomNetwork, mut query: Value| {
        query["type"] = json!("profiles");
        query["requestId"] = json!("lookup");
        site.command(writer, query).events.into_iter().find_map(|(_, event)| match event {
            Event::Reply { result: ReplyResult::Profiles { profiles, total, next_cursor, .. }, .. } =>
                Some((profiles.len(), total, next_cursor)),
            _ => None,
        }).unwrap()
    };
    assert_eq!(profiles(&mut site, json!({})), (2, 2, None));
    assert_eq!(profiles(&mut site, json!({"query":"stranger"})), (0, 0, None));
    let revoked = command(&mut site, writer, json!({"type":"revoke_room_access","roomId":id,"userId":user}));
    assert!(revoked.events.iter().any(|(to, event)| *to == text && matches!(event,
        Event::ConversationState { state } if state.sessions.len() == 3)));
    assert_ne!(site.state(reader).channel.directory_version, version);
    assert_eq!(site.state(reader).channel.user_count, 1);
    assert_eq!(site.state(writer).sessions.len(), 1);
    assert_eq!(profiles(&mut site, json!({"query":"reader"})), (0, 0, None));
    assert_eq!(profiles(&mut site, json!({"ids":[user]})), (1, 1, None), "history keeps its author");

    // Restore the manager's offline grants. Cursors and totals must use only that directory.
    let mut policy = site.policy(&id);
    for _ in 0..32 {
        let client = Uuid::new_v4();
        let (_, _, joined) = admit(&mut site, client, json!({"type":"join","name":"Former reader"}));
        policy.grants.insert(joined.users[0].id);
        command(&mut site, client, json!({"type":"leave"}));
    }
    site.restore_room(writer, policy);
    assert_eq!(site.state(writer).sessions.len(), 1);
    assert_eq!(site.state(writer).channel.user_count, 33);
    let (count, total, cursor) = profiles(&mut site, json!({}));
    assert_eq!((count, total), (32, 33));
    assert_eq!(profiles(&mut site, json!({"after":cursor.unwrap()})), (1, 33, None));
    assert_eq!(profiles(&mut site, json!({"query":"reader"})), (32, 32, None));
}

#[test]
fn hidden_grant_reentry_and_joint_device_expiry_keep_the_bystanders_directory_unchanged() {
    use piik_core::{wire::RoomCreationPolicy, StandbyScope};
    let mut net = core();
    net.authority.set_room_creation_policy(RoomCreationPolicy::InviteOnly);
    net.authority.set_room_scoped_presence(true);
    net.authority.set_standby_scope(StandbyScope::Room);
    let [writer, page, app, outside] = std::array::from_fn(|_| Uuid::new_v4());
    admit(&mut net, writer, json!({"type":"join","name":"Writer"}));
    let (_, credential, initial) = admit(&mut net, page, json!({"type":"join","name":"Reader"}));
    let user = initial.users[0].id;
    let (helper, _, _) = admit(&mut net, app, json!({"type":"join","name":"App","credential":credential}));
    let (_, _, baseline) = admit(&mut net, outside, json!({"type":"join","name":"Outside"}));
    let id = room(&mut net, writer, "private", true);
    let entry = json!({"type":"enter_room","roomId":id,"inviteKey":invite(&mut net, writer, &id)});
    let isolated = |net: &mut RoomNetwork| {
        // Force a fresh projection even if the bystander was skipped by the broadcast.
        let actual = state(net.authority.announce(), outside);
        assert_eq!(actual.channel.user_count, baseline.channel.user_count);
        assert_eq!(actual.channel.directory_version, baseline.channel.directory_version);
        assert!(actual.sessions == baseline.sessions);
        assert!(actual.channel.rooms.is_empty() && actual.voice.is_empty() && actual.pairs.is_empty());
    };
    command(&mut net, page, entry.clone());
    command(&mut net, page, json!({"type":"set_helper","helperSessionId":helper}));
    command(&mut net, page, json!({"type":"voice","roomId":id,"joined":true,"muted":true,"deafened":false}));
    assert_eq!(net.state(writer).voice.len(), 1);
    isolated(&mut net);
    command(&mut net, app, json!({"type":"revoke_room_access","roomId":id,"userId":user}));
    for socket in [page, app] {
        let view = net.state(socket);
        assert!(view.channel.rooms.is_empty() && view.voice.is_empty());
        assert_eq!(view.channel.user_count, 1);
    }
    isolated(&mut net);
    command(&mut net, page, entry);
    for socket in [page, app] {
        assert!(net.state(socket).channel.rooms.iter().any(|room| room.id == id && room.reads()));
        assert!(net.state(socket).voice.is_empty());
        let lost = net.authority.disconnect(socket, 101);
        net.deliver(lost);
    }
    let expired = net.authority.expire(101 + piik_core::RECOVERY_MS);
    net.deliver(expired);
    assert_eq!(net.state(writer).sessions.len(), 1);
    assert!(net.policy(&id).grants.contains(&user));
    isolated(&mut net);
}

#[test]
fn scoped_presence_limits_guest_reconnect_updates() {
    use piik_core::{wire::RoomCreationPolicy, StandbyScope};

    for scoped in [false, true] {
        let mut net = core();
        net.authority.set_room_creation_policy(RoomCreationPolicy::InviteOnly);
        net.authority.set_standby_scope(StandbyScope::Room);
        net.authority.set_room_scoped_presence(scoped);
        let [writer, text, guest, app, resumed] = [(); 5].map(|_| Uuid::new_v4());
        admit(&mut net, writer, json!({"type":"join","name":"Writer"}));
        room(&mut net, writer, "private", true);
        command(&mut net, text, json!({"type":"join","name":"Text",
            "snapshotForm":"conversation","canUsePeerTransport":false}));

        let check_outsiders = |effects: &Effects| {
            for target in [writer, text] {
                assert_eq!(effects.events.iter().any(|(to, event)| *to == target && matches!(event,
                    Event::State { .. } | Event::ConversationState { .. })), !scoped);
            }
        };
        let joined = command(&mut net, guest, json!({"type":"join","name":"Guest"}));
        check_outsiders(&joined);
        let (session, credential) = joined.events.into_iter().find_map(|(_, event)| match event {
            Event::Welcome { session_id, credential, .. } => Some((session_id, credential)),
            _ => None,
        }).unwrap();
        let paired = command(&mut net, app, json!({"type":"join","name":"Guest","credential":credential}));
        check_outsiders(&paired);
        let app_session = paired.events.iter().find_map(|(to, event)| match event {
            Event::Welcome { session_id, state, .. } if *to == app => {
                assert!(state.sessions.iter().any(|s| s.id == session && s.online));
                Some(*session_id)
            }
            _ => None,
        }).unwrap();
        assert!(state(paired, guest).sessions.iter().any(|s| s.id == app_session && s.online));

        let lost = net.authority.disconnect(guest, 101);
        let restored = net.command_at(resumed, json!({"type":"join","name":"Guest",
            "sessionId":session,"credential":credential}), 102);
        assert!(restored.events.iter().any(|(to, event)| *to == resumed && matches!(event,
            Event::Welcome { session_id, .. } if *session_id == session)));
        for (effects, online) in [(lost, false), (restored, true)] {
            check_outsiders(&effects);
            assert!(state(effects, app).sessions.iter().any(|s| s.id == session && s.online == online));
        }

        let left = net.command_at(resumed, json!({"type":"leave"}), 103);
        check_outsiders(&left);
        assert_eq!(left.close, [resumed]);
        assert!(!state(left, app).sessions.iter().any(|s| s.id == session));

        let extra = Uuid::new_v4();
        let (stale, _, _) = admit(&mut net, extra, json!({"type":"join","name":"Guest","credential":credential}));
        for socket in [app, extra] {
            net.authority.disconnect(socket, 104);
        }
        let fresh = Uuid::new_v4();
        net.command_at(fresh, json!({"type":"join","name":"Guest","credential":credential}), 105);
        let expired = net.authority.expire(104 + piik_core::RECOVERY_MS);
        check_outsiders(&expired);
        assert!(state(expired, fresh).sessions.iter().all(|s| ![app_session, stale].contains(&s.id)));
    }
}

#[test]
fn hidden_room_departure_updates_former_readers_and_skips_other_rooms() {
    use piik_core::{wire::{Request, RoomCreationPolicy}, StandbyScope};

    for (host_leaves, expires) in [(false, false), (false, true), (true, false), (true, true)] {
        let mut net = core();
        net.authority.set_room_creation_policy(RoomCreationPolicy::InviteOnly);
        net.authority.set_standby_scope(StandbyScope::Room);
        net.authority.set_room_scoped_presence(true);
        let [writer, reader, neighbour, text] = [(); 4].map(|_| Uuid::new_v4());
        let (host_id, _, _) = admit(&mut net, writer, json!({"type":"join","name":"Host"}));
        let (reader_id, _, _) = admit(&mut net, reader, json!({"type":"join","name":"Reader"}));
        admit(&mut net, neighbour, json!({"type":"join","name":"Neighbour"}));
        command(&mut net, text, json!({"type":"join","name":"Text",
            "snapshotForm":"conversation","canUsePeerTransport":false}));
        room(&mut net, neighbour, "private", true);
        let id = room(&mut net, writer, "private", true);
        let key = invite(&mut net, writer, &id);
        command(&mut net, reader, json!({"type":"enter_room","roomId":id,"inviteKey":key}));
        for socket in [writer, reader] {
            command(&mut net, socket, json!({"type":"browse","roomId":id,"active":true}));
        }
        let (leaving, remaining, retired) = if host_leaves {
            (writer, reader, host_id)
        } else {
            (reader, writer, reader_id)
        };
        assert!(net.state(remaining).sessions.iter().any(|s| s.id == retired));
        let effects = if expires {
            net.authority.disconnect(leaving, 101);
            net.authority.expire(101 + piik_core::RECOVERY_MS)
        } else {
            net.authority.handle(leaving, Request::parse(r#"{"type":"leave"}"#).unwrap(), 101)
        };
        for (to, event) in &effects.events {
            if matches!(event, Event::State { .. } | Event::ConversationState { .. }) {
                assert!(![neighbour, text].contains(to), "unrelated update at leave={host_leaves}, expiry={expires}");
            }
        }
        let state = state(effects, remaining);
        assert!(!state.sessions.iter().any(|s| s.id == retired));
        assert!(state.channel.rooms.iter().any(|r| r.id == id && r.available != host_leaves));
    }
}

#[test]
fn linking_an_unlimited_app_skips_unrelated_private_rooms() {
    use piik_core::{wire::{Request, RoomCreationPolicy}, StandbyScope};

    let mut net = core();
    net.authority.set_room_creation_policy(RoomCreationPolicy::InviteOnly);
    net.authority.set_standby_scope(StandbyScope::Room);
    net.authority.set_room_scoped_presence(true);
    let [writer, reader, neighbour, app] = [(); 4].map(|_| Uuid::new_v4());
    admit(&mut net, writer, json!({"type":"join","name":"Host"}));
    let (page, credential, _) = admit(&mut net, reader, json!({"type":"join","name":"Reader","canUsePeerTransport":true}));
    admit(&mut net, neighbour, json!({"type":"join","name":"Neighbour"}));
    room(&mut net, neighbour, "private", true);
    let id = room(&mut net, writer, "private", true);
    let key = invite(&mut net, writer, &id);
    command(&mut net, reader, json!({"type":"enter_room","roomId":id,"inviteKey":key}));
    // Link the helper before the writer has projected the new endpoint.
    let request = |value: Value| Request::parse(&value.to_string()).unwrap();
    let joined = net.authority.handle(app, request(json!({"type":"join","name":"App","credential":credential,"appForwardingLimit":null,
        "major":piik_core::PRODUCT_VERSION.major,"minor":piik_core::PRODUCT_VERSION.minor,"canUsePeerTransport":true})), 101);
    let helper = joined.events.iter().find_map(|(_, event)| match event {
        Event::Welcome { session_id, .. } => Some(*session_id),
        _ => None,
    }).unwrap();
    let linked = net.authority.handle(reader, request(json!({"type":"set_helper","helperSessionId":helper})), 102);
    let shared = linked.events.iter().find_map(|(to, event)| match event {
        Event::State { state } if *to == reader => state.linked_forwarding.as_ref(),
        _ => None,
    }).expect("linked Browser state");
    assert_eq!((shared.app_session_id, shared.limit), (helper, None));
    let unrelated = linked.events.iter().any(|(to, event)| *to == neighbour && matches!(event, Event::State { .. }));
    let before = state(linked, writer);
    assert!(before.sessions.iter().any(|s| s.id == page && s.helper_session_id == Some(helper)));
    assert!(!before.sessions.iter().any(|s| s.id == helper));
    assert!(!unrelated, "linking the App sent State to an unrelated private room");
}

#[test]
fn retiring_a_forwarding_helper_skips_unrelated_rooms_and_preserves_revocation() {
    use piik_core::{wire::RoomCreationPolicy, StandbyScope};

    for expires in [false, true] {
        let mut net = core();
        net.authority.set_room_creation_policy(RoomCreationPolicy::InviteOnly);
        net.authority.set_standby_scope(StandbyScope::Room);
        net.authority.set_room_scoped_presence(true);
        let [writer, reader, app, neighbour, text] = [(); 5].map(|_| Uuid::new_v4());
        admit(&mut net, writer, json!({"type":"join","name":"Host"}));
        let (page, credential, _) = admit(&mut net, reader, json!({"type":"join","name":"Reader"}));
        admit(&mut net, neighbour, json!({"type":"join","name":"Neighbour"}));
        command(&mut net, text, json!({"type":"join","name":"Text","snapshotForm":"conversation","canUsePeerTransport":false}));
        room(&mut net, neighbour, "private", true);
        let id = room(&mut net, writer, "private", true);
        let key = invite(&mut net, writer, &id);
        command(&mut net, reader, json!({"type":"enter_room","roomId":id,"inviteKey":key}));
        let (helper, _, _) = admit(&mut net, app, json!({
            "type":"join","name":"App","credential":credential,"appForwardingLimit":null
        }));
        command(&mut net, reader, json!({"type":"set_helper","helperSessionId":helper}));
        assert_eq!(net.state(reader).linked_forwarding.as_ref().unwrap().app_session_id, helper);
        let user = net.state(reader).sessions.iter().find(|s| s.id == page).unwrap().user_id;
        assert!(net.state(writer).sessions.iter().any(|s| s.id == page && s.helper_session_id == Some(helper)));

        let now = 101 + piik_core::RECOVERY_MS;
        let retired = if expires {
            let disconnected = net.authority.disconnect(app, 101);
            net.deliver(disconnected);
            let expired = net.authority.expire(now);
            net.deliver(expired)
        } else {
            net.command_at(app, json!({"type":"leave"}), now)
        };
        assert!(!retired.events.iter().any(|(to, event)| [neighbour, text].contains(to)
            && matches!(event, Event::State { .. } | Event::ConversationState { .. })), "expires={expires}");
        assert!(net.state(reader).linked_forwarding.is_none());
        assert!(net.state(writer).sessions.iter().any(|s| s.id == page && s.helper_session_id.is_none()));
        assert!(net.state(reader).channel.rooms.iter().any(|r| r.id == id && r.reads()));
        let revoked = net.command_at(writer, json!({"type":"revoke_room_access","roomId":id,"userId":user}), now + 1);
        assert!(!state(revoked, reader).channel.rooms.iter().any(|r| r.id == id && r.reads()));
        assert!(!net.state(writer).sessions.iter().any(|s| s.id == page || s.id == helper));
    }
}

#[test]
fn retiring_an_unprojected_app_updates_the_linked_page_in_its_private_room() {
    use piik_core::{wire::{Request, RoomCreationPolicy}, StandbyScope};

    let mut net = core();
    net.authority.set_room_creation_policy(RoomCreationPolicy::InviteOnly);
    net.authority.set_standby_scope(StandbyScope::Room);
    net.authority.set_room_scoped_presence(true);
    let [writer, reader, neighbour, app] = [(); 4].map(|_| Uuid::new_v4());
    admit(&mut net, writer, json!({"type":"join","name":"Host"}));
    let (page, credential, _) = admit(&mut net, reader, json!({"type":"join","name":"Reader"}));
    admit(&mut net, neighbour, json!({"type":"join","name":"Neighbour"}));
    room(&mut net, neighbour, "private", true);
    let id = room(&mut net, writer, "private", true);
    let key = invite(&mut net, writer, &id);
    command(&mut net, reader, json!({"type":"enter_room","roomId":id,"inviteKey":key}));
    // Link and retire the helper before the writer has projected the new endpoint.
    let request = |value: Value| Request::parse(&value.to_string()).unwrap();
    let joined = net.authority.handle(app, request(json!({"type":"join","name":"App","credential":credential,
        "major":piik_core::PRODUCT_VERSION.major,"minor":piik_core::PRODUCT_VERSION.minor,"canUsePeerTransport":true})), 101);
    let helper = joined.events.iter().find_map(|(_, event)| match event {
        Event::Welcome { session_id, .. } => Some(*session_id),
        _ => None,
    }).unwrap();
    let linked = net.authority.handle(reader, request(json!({"type":"set_helper","helperSessionId":helper})), 102);
    let before = state(linked, writer);
    assert!(before.sessions.iter().any(|s| s.id == page && s.helper_session_id == Some(helper)));
    assert!(!before.sessions.iter().any(|s| s.id == helper));
    let effects = net.authority.handle(app, request(json!({"type":"leave"})), 103);
    assert!(!effects.events.iter().any(|(to, _)| *to == neighbour));
    assert!(state(effects, writer).sessions.iter().any(|s| s.id == page && s.helper_session_id.is_none()));
}

#[test]
fn hidden_room_reconnect_updates_its_readers_and_their_other_devices() {
    use piik_core::{wire::RoomCreationPolicy, StandbyScope};

    let mut net = core();
    net.authority.set_room_creation_policy(RoomCreationPolicy::InviteOnly);
    net.authority.set_standby_scope(StandbyScope::Room);
    net.authority.set_room_scoped_presence(true);
    let [writer, reader, other, text, sibling, outsider, rejoined] = [(); 7].map(|_| Uuid::new_v4());
    let (host, _, _) = admit(&mut net, writer, json!({"type":"join","name":"Host"}));
    let (session, credential, _) = admit(&mut net, reader, json!({"type":"join","name":"Reader"}));
    let (app, _, _) = admit(&mut net, other, json!({"type":"join","name":"Reader","credential":credential}));
    command(&mut net, text, json!({"type":"join","name":"Reader","credential":credential,
        "snapshotForm":"conversation","canUsePeerTransport":false}));
    admit(&mut net, sibling, json!({"type":"join","name":"Neighbour"}));
    command(&mut net, outsider, json!({"type":"join","name":"Visitor",
        "snapshotForm":"conversation","canUsePeerTransport":false}));
    room(&mut net, sibling, "private", true);
    let id = room(&mut net, writer, "private", true);
    let key = invite(&mut net, writer, &id);
    command(&mut net, reader, json!({"type":"enter_room","roomId":id,"inviteKey":key}));
    for client in [writer, reader] {
        command(&mut net, client, json!({"type":"browse","roomId":id,"active":true}));
    }
    let check = |effects: &Effects, online: bool| {
        for (to, event) in &effects.events {
            if matches!(event, Event::State { .. } | Event::ConversationState { .. }) {
                assert!(![sibling, outsider].contains(to), "unrelated room received presence");
            }
        }
        for target in [writer, other] {
            assert!(effects.events.iter().any(|(to, event)| *to == target && matches!(event,
                Event::State { state } if state.sessions.iter().any(|s| s.id == session && s.online == online))));
        }
        assert!(effects.events.iter().any(|(to, event)| *to == text && matches!(event,
            Event::ConversationState { state } if state.sessions.iter().any(|s| s.id == session))));
    };
    check(&net.authority.disconnect(reader, 101), false);
    let resumed = net.command_at(rejoined, json!({"type":"join","name":"Reader",
        "credential":credential,"sessionId":session}), 102);
    check(&resumed, true);
    let replacement = Uuid::new_v4();
    assert!(net.state(writer).pairs.iter().any(|p| p.peer_id == session && !p.can_receive_video_layers));
    let changed = net.command_at(replacement, json!({"type":"join","name":"Reader",
        "credential":credential,"sessionId":session,"canReceiveVideoLayers":true}), 103);
    check(&changed, true);
    assert!(net.state(writer).pairs.iter().any(|p| p.peer_id == session && p.can_receive_video_layers));
    let lost = net.authority.disconnect(writer, 104);
    assert!(lost.events.iter().all(|(to, _)| ![sibling, outsider].contains(to)));
    let offline = state(lost, replacement);
    assert!(offline.channel.rooms.iter().any(|r| r.id == id && !r.available));
    assert!(offline.sessions.iter().any(|s| s.id == host && !s.online));
    net.command_at(replacement, json!({"type":"set_helper","helperSessionId":app}), 105);
    let helper = |net: &RoomNetwork| net.state(replacement).sessions.iter().find(|s| s.id == session).unwrap().helper_session_id;
    assert_eq!(helper(&net), Some(app));
    net.command_at(Uuid::new_v4(), json!({"type":"join","name":"Reader","credential":credential,
        "sessionId":app,"canUsePeerTransport":false}), 106);
    assert_eq!(helper(&net), None);
}

#[test]
fn browsing_updates_room_readers_and_only_the_text_session_that_switched() {
    use piik_core::{wire::RoomCreationPolicy, StandbyScope};
    use std::collections::BTreeSet;

    let mut net = core();
    net.authority.set_room_creation_policy(RoomCreationPolicy::InviteOnly);
    net.authority.set_room_scoped_presence(true);
    net.authority.set_standby_scope(StandbyScope::Room);
    let [writer, reader, outsider, text, other_text] = [(); 5].map(|_| Uuid::new_v4());
    admit(&mut net, writer, json!({"type":"join","name":"Writer"}));
    let (_, credential, _) = admit(&mut net, reader, json!({"type":"join","name":"Reader"}));
    admit(&mut net, outsider, json!({"type":"join","name":"Visitor"}));
    for client in [text, other_text] {
        command(&mut net, client, json!({"type":"join","name":"Text","credential":credential,
            "snapshotForm":"conversation","canUsePeerTransport":false}));
    }
    let id = room(&mut net, writer, "private", true);
    let key = invite(&mut net, writer, &id);
    command(&mut net, reader, json!({"type":"enter_room","roomId":id,"inviteKey":key}));
    for (client, active, count) in [(reader, true, 1), (text, true, 2), (text, false, 1), (reader, false, 0)] {
        let update = command(&mut net, client, json!({"type":"browse","roomId":id,"active":active,"requestId":"read"}));
        let mut recipients = BTreeSet::new();
        let mut replied = false;
        for (to, event) in update.events {
            match event {
                Event::State { state } => {
                    assert!(!replied);
                    let row = state.channel.rooms.iter().find(|r| r.id == id).expect("only readers");
                    assert_eq!(row.participant_session_ids.len(), count);
                    assert_eq!(state.pairs.len(), usize::from(count > 0));
                    recipients.insert(to);
                }
                Event::ConversationState { state } => {
                    assert_eq!(to, text);
                    assert!(!replied);
                    assert_eq!(state.channel.rooms.iter().find(|r| r.id == id).unwrap().reading, active);
                    recipients.insert(to);
                }
                Event::Reply { request_id, result: ReplyResult::Done, .. } if request_id == "read" => {
                    assert_eq!(to, client);
                    assert!(!replied);
                    replied = true;
                }
                _ => {}
            }
        }
        assert!(replied);
        let mut expected = BTreeSet::from([writer, reader]);
        if client == text { expected.insert(text); }
        assert_eq!(recipients, expected);
    }
}

#[test]
fn voice_updates_reach_every_reader_without_rebuilding_unrelated_snapshots() {
    use piik_core::{wire::RoomCreationPolicy, StandbyScope};
    use std::collections::BTreeSet;

    let mut net = core();
    net.authority.set_room_creation_policy(RoomCreationPolicy::InviteOnly);
    net.authority.set_room_scoped_presence(true);
    net.authority.set_standby_scope(StandbyScope::Room);
    let [writer, reader, outsider, text] = [(); 4].map(|_| Uuid::new_v4());
    admit(&mut net, writer, json!({"type":"join","name":"Writer"}));
    let (_, credential, _) = admit(&mut net, reader, json!({"type":"join","name":"Reader"}));
    admit(&mut net, outsider, json!({"type":"join","name":"Visitor"}));
    command(&mut net, text, json!({"type":"join","name":"Text","credential":credential,
        "snapshotForm":"conversation","canUsePeerTransport":false}));
    let id = room(&mut net, writer, "private", true);
    let key = invite(&mut net, writer, &id);
    command(&mut net, reader, json!({"type":"enter_room","roomId":id,"inviteKey":key}));
    command(&mut net, writer, json!({"type":"browse","roomId":id,"active":true}));
    let mut voice = |joined, muted| command(&mut net, writer, json!({
        "type":"voice","roomId":id,"joined":joined,"muted":muted,"deafened":false,"requestId":"voice"
    }));
    voice(true, false);
    for joined in [true, false] {
        let update = voice(joined, true);
        let mut recipients = BTreeSet::new();
        for (to, event) in &update.events {
            match event {
                Event::State { state } => {
                    assert_eq!(state.voice.len(), usize::from(joined));
                    assert!(state.voice.iter().all(|v| v.muted));
                    recipients.insert(*to);
                }
                Event::ConversationState { .. } => panic!("conversation snapshots carry no voice"),
                _ => {}
            }
        }
        assert_eq!(recipients, BTreeSet::from([writer, reader]));
        assert_eq!(update.events.iter().filter(|(to, event)| *to == writer && matches!(event,
            Event::Reply { request_id, result: ReplyResult::Done, .. } if request_id == "voice")).count(), 1);
    }
}

#[test]
fn only_losing_a_confirmed_pair_delays_a_pending_voice_publication() {
    use piik_core::wire::Request;
    for (participating, confirmed, replace, fail) in [
        (false, true, false, false), (true, true, false, false),
        (false, true, true, false), (true, true, true, false),
        (true, false, false, false), (false, true, false, true), (true, true, false, true),
    ] {
        let mut net = core();
        let [writer, listener, visitor] = [(); 3].map(|_| Uuid::new_v4());
        admit(&mut net, writer, json!({"type":"join","name":"Writer"}));
        let listener_account = admit(&mut net, listener, json!({"type":"join","name":"Listener"}));
        let room = room(&mut net, writer, "public", false);
        for client in [writer, listener] {
            net.command(client, json!({"type":"voice","roomId":room,"joined":true,"muted":false,"deafened":false}));
        }
        let pair = net.state(writer).pairs[0].id;
        if confirmed { connect_pair(&mut net, [writer, listener], pair); }
        let visitor_account = admit(&mut net, visitor, json!({"type":"join","name":"Visitor"}));

        let publication = Uuid::new_v4();
        let publish = json!({"type":"publish","requestId":"publish",
            "publication":{"id":publication,"roomId":room,"kind":"voice"}});
        let issued = net.authority.handle(writer, Request::parse(&publish.to_string()).unwrap(), 101);
        let input = issued.events.into_iter().find_map(|(_, event)| match event {
            Event::HostInput { input, .. } => Some(input), _ => None,
        }).unwrap();
        let output = net.host_turn(&room, input);
        assert_eq!(output.projection.flows.len(), usize::from(confirmed));
        let (socket, (session, credential, _)) = if participating { (listener, listener_account) } else { (visitor, visitor_account) };
        let mut covering = if replace {
            let resume = json!({"type":"join","name":"Member","sessionId":session,"credential":credential,
                "major":piik_core::PRODUCT_VERSION.major,"minor":piik_core::PRODUCT_VERSION.minor,"canUsePeerTransport":true});
            let replacement = Uuid::new_v4();
            let effects = net.authority.handle(replacement, Request::parse(&resume.to_string()).unwrap(), 102);
            assert_eq!(effects.close, [socket]);
            assert_eq!(net.authority.current_connection(session), Some(replacement));
            effects
        } else {
            net.authority.disconnect(socket, 102)
        };
        if fail {
            let failed = json!({"type":"link_state","pairId":pair,"state":"failed"});
            let loss = net.authority.handle(writer, Request::parse(&failed.to_string()).unwrap(), 102);
            assert!(!loss.events.iter().any(|(_, event)| matches!(event, Event::Error { .. })));
            covering.events.extend(loss.events);
        }
        // Only the writer's next turn is pending. Deliver the connection state in order.
        let (inputs, events) = covering.events.into_iter().partition(|(_, event)| matches!(event, Event::HostInput { .. }));
        net.deliver(Effects { events, ..Default::default() });
        covering.events = inputs;
        let early = net.command_at(writer, json!({"type":"host_output","roomId":room,"output":output}), 103);
        let settled = net.deliver(covering);
        let answers = |effects: &Effects| effects.events.iter().filter(|(to, event)| {
            *to == writer && matches!(event, Event::Reply { request_id, result: ReplyResult::Done, .. } if request_id == "publish")
        }).count();
        assert!(!early.events.iter().any(|(_, e)| matches!(e, Event::Error { .. })),
            "participating={participating} confirmed={confirmed} replace={replace} fail={fail}");
        assert_eq!((answers(&early), answers(&settled)), if participating && confirmed { (0, 1) } else { (1, 0) },
            "participating={participating} confirmed={confirmed} replace={replace}");
        let state = net.state(writer);
        assert!(state.publications.iter().any(|p| p.id == publication));
        assert_eq!(state.pairs.iter().any(|pair| !pair.outgoing.is_empty()), confirmed && !participating && !fail);
    }
}

#[test]
fn losing_host_signaling_settles_the_request_once_and_preserves_confirmed_voice() {
    use piik_core::{wire::Request, RECOVERY_MS};

    for replace in [false, true] {
        let mut net = core();
        let [host, listener, resumed, voice] = [(); 4].map(|_| Uuid::new_v4());
        let (session, credential, _) = admit(&mut net, host, json!({"type":"join","name":"Host","ownerKey":"owner"}));
        admit(&mut net, listener, json!({"type":"join","name":"Listener"}));
        let id = room(&mut net, host, "public", false);
        for client in [host, listener] {
            net.command(client, json!({"type":"voice","roomId":id,"joined":true,"muted":false,"deafened":false}));
        }
        net.command(host, json!({"type":"publish","publication":{"id":voice,"roomId":id,"kind":"voice"}}));
        let pair = net.state(listener).pairs[0].id;
        connect_pair(&mut net, [host, listener], pair);
        let live = |net: &RoomNetwork| net.state(listener).pairs.iter().any(|p|
            p.id == pair && p.incoming.iter().any(|flow| flow.publication_id == voice));
        assert!(live(&net));
        let binding = net.state(listener).channel.rooms[0].delivery.as_ref().unwrap().binding_id;

        // Hold the writer's answer until the original binding has resumed.
        let request = json!({"type":"browse","roomId":id,"active":true,"requestId":"pending"});
        let issued = net.authority.handle(listener, Request::parse(&request.to_string()).unwrap(), 101);
        let input = issued.events.into_iter().find_map(|(_, event)| match event {
            Event::HostInput { input, .. } => Some(input), _ => None,
        }).unwrap();
        let delayed = net.host_turn(&id, input);
        let replies = |effects: Effects| effects.events.into_iter().filter_map(|(to, event)| match event {
            Event::Reply { request_id, room_id, result } if request_id == "pending" => {
                assert_eq!((to, room_id.as_deref()), (listener, Some(id.as_str())));
                assert!(matches!(result, ReplyResult::Unknown));
                Some(())
            }
            _ => None,
        }).count();
        let mut now = 102;
        if !replace {
            let lost = net.authority.disconnect(host, now);
            assert_eq!(replies(net.deliver(lost)), 1);
            now += RECOVERY_MS * 2;
            let expired = net.authority.expire(now);
            assert_eq!(replies(net.deliver(expired)), 0);
            assert!(live(&net));
        }
        let join = json!({"type":"join","name":"Host","credential":credential,"sessionId":session});
        let joined = net.command_at(resumed, join, now);
        assert_eq!(replies(joined), usize::from(replace));
        assert!(net.authority.disconnect(host, now).events.is_empty());
        assert!(live(&net));
        let confirmed = net.command_at(resumed, json!({"type":"link_state","pairId":pair,"state":"connected"}), now);
        assert_eq!(replies(confirmed), 0);
        net.host_connection(&id, resumed);
        let register = json!({"type":"host_register","installation":net.installation(&id),
            "room":piik_core::host::RoomSummary::from_policy(&net.policy(&id)),"resumeBinding":binding});
        assert_eq!(replies(net.command_at(resumed, register, now)), 0);
        let restored = &net.state(listener).channel.rooms[0];
        assert!(restored.available && restored.delivery.as_ref().unwrap().binding_id == binding);
        let late = json!({"type":"host_output","roomId":id,"output":delayed});
        assert_eq!(replies(net.command_at(resumed, late, now)), 0);
        assert!(live(&net));
    }
}

#[test]
fn disconnect_while_the_writer_plans_voice_on_a_newly_confirmed_link() {
    use piik_core::wire::Request;
    let mut net = core();
    let [writer, listener] = [(); 2].map(|_| Uuid::new_v4());
    for client in [writer, listener] {
        admit(&mut net, client, json!({"type":"join","name":"Member"}));
    }
    let room = room(&mut net, writer, "public", false);
    for client in [writer, listener] {
        net.command(client, json!({"type":"voice","roomId":room,"joined":true,"muted":false,"deafened":false}));
    }
    let publication = Uuid::new_v4();
    net.command(writer, json!({"type":"publish","publication":{"id":publication,"roomId":room,"kind":"voice"}}));
    let pair = net.state(writer).pairs[0].id;
    let connected = json!({"type":"link_state","pairId":pair,"state":"connected"});
    net.command(writer, connected.clone());
    let issued = net.authority.handle(listener, Request::parse(&connected.to_string()).unwrap(), 101);
    let input = issued.events.into_iter().find_map(|(_, event)| match event {
        Event::HostInput { input, .. } => Some(input), _ => None,
    }).unwrap();
    assert_eq!(input.confirmed_pairs.len(), 1);
    let output = net.host_turn(&room, input);
    assert!(output.reply.is_none());
    assert_eq!(output.projection.flows.len(), 1);
    let covering = net.authority.disconnect(listener, 102);
    let early = net.command_at(writer, json!({"type":"host_output","roomId":room,"output":output}), 103);
    for (_, event) in early.events {
        if let Event::Error { code, .. } = event { panic!("late Sync: {code}"); }
    }
    net.deliver(covering);
    assert!(net.state(writer).pairs.iter().all(|p| p.outgoing.is_empty()));
}

#[test]
fn retiring_a_native_session_only_syncs_the_private_writer_that_tracked_it() {
    use piik_core::{host::HostAction, wire::{Request, RoomCreationPolicy}, StandbyScope};

    let mut net = core();
    net.authority.set_room_creation_policy(RoomCreationPolicy::InviteOnly);
    net.authority.set_room_scoped_presence(true);
    net.authority.set_standby_scope(StandbyScope::Room);
    let [other, writer, app, reader] = [(); 4].map(|_| Uuid::new_v4());
    admit(&mut net, other, json!({"type":"join","name":"Other"}));
    let (_, credential, _) = admit(&mut net, writer, json!({"type":"join","name":"Writer"}));
    let (native, _, _) = admit(&mut net, app, json!({
        "type":"join","name":"App","credential":credential,"appForwardingLimit":null
    }));
    let (page, _, initial) = admit(&mut net, reader, json!({"type":"join","name":"Reader"}));
    let user = initial.sessions.iter().find(|s| s.id == page).unwrap().user_id;
    let quiet = room(&mut net, other, "private", true);
    let active = room(&mut net, writer, "private", true);
    let key = invite(&mut net, writer, &active);
    command(&mut net, reader, json!({"type":"enter_room","roomId":active,"inviteKey":key}));
    assert!(net.state(reader).channel.rooms.iter().any(|r| r.id == active && r.reads()));

    // Hold both writer inputs until the App leaves. Only one contains its session.
    let parse = |value: Value| Request::parse(&value.to_string()).unwrap();
    let lookup = net.authority.handle(other, parse(json!({
        "type":"get_room_invite","roomId":quiet,"requestId":"lookup"
    })), 101);
    let revoke = net.authority.handle(writer, parse(json!({
        "type":"revoke_room_access","roomId":active,"userId":user,"requestId":"revoke"
    })), 102);
    for (pending, expected) in [(&lookup, false), (&revoke, true)] {
        assert!(pending.events.iter().any(|(_, event)| matches!(event,
            Event::HostInput { input, .. } if input.endpoints.contains_key(&native) == expected)));
    }
    let left = net.authority.handle(app, parse(json!({"type":"leave"})), 103);
    let syncs: Vec<_> = left.events.iter().filter_map(|(to, event)| match event {
        Event::HostInput { room_id, input } if matches!(&input.action, HostAction::Sync) => {
            assert!(!input.endpoints.contains_key(&native));
            Some((*to, room_id.clone()))
        }
        _ => None,
    }).collect();
    assert!(net.deliver(lookup).events.iter().any(|(to, e)| *to == other && matches!(e,
        Event::Reply { request_id, result: ReplyResult::InviteState { .. }, .. } if request_id == "lookup")));
    let mut replies = net.deliver(revoke).events;
    replies.extend(net.deliver(left).events);
    assert_eq!(replies.iter().filter(|(to, e)| *to == writer && matches!(e,
        Event::Reply { request_id, result: ReplyResult::Done, .. } if request_id == "revoke")).count(), 1);
    assert!(!state(net.authority.announce(), reader).channel.rooms.iter().any(|r| r.id == active && r.reads()));
    assert_eq!(syncs, [(writer, active)], "an unrelated pending lookup needs no covering Sync");
}

#[test]
fn hidden_room_replies_wait_only_for_departures_in_their_projection() {
    use piik_core::{wire::Request, RECOVERY_MS};

    for departure in ["outsider", "joining", "member"] {
        let mut network = core();
        let creator = Uuid::new_v4();
        let guest = Uuid::new_v4();
        let other = Uuid::new_v4();
        for connection in [creator, guest, other] {
            admit(&mut network, connection, json!({"type":"join","name":"Guest"}));
        }
        let id = room(&mut network, creator, "private", true);
        let key = invite(&mut network, creator, &id);
        if departure == "member" {
            command(&mut network, other, json!({"type":"enter_room","roomId":id,"inviteKey":key}));
        }
        let enter = json!({"type":"enter_room","roomId":id,"inviteKey":key,"requestId":"enter"});
        if departure == "joining" {
            // Access was granted by the host but has not yet been projected at the domain.
            let effects = network.authority.handle(other, Request::parse(&enter.to_string()).unwrap(), 100);
            for (_, event) in effects.events {
                if let Event::HostInput { input, .. } = event {
                    network.host_turn(&id, input);
                }
            }
        }
        let disconnected = network.authority.disconnect(other, 101);
        for (_, event) in disconnected.events {
            if let Event::HostInput { input, .. } = event {
                network.host_turn(&id, input);
            }
        }

        let mut pending = Vec::new();
        for (connection, request) in [
            (guest, enter),
            (creator, json!({"type":"get_room_invite","roomId":id,"requestId":"lookup"})),
        ] {
            let effects = network.authority.handle(connection, Request::parse(&request.to_string()).unwrap(), RECOVERY_MS);
            let input = effects.events.into_iter().find_map(|(_, event)| match event {
                Event::HostInput { input, .. } => Some(input),
                _ => None,
            }).unwrap();
            pending.push(network.host_turn(&id, input));
        }
        let expired = network.authority.expire(RECOVERY_MS + 101);
        let mut replies = Vec::new();
        for output in pending {
            let effects = network.command_at(creator,
                json!({"type":"host_output","roomId":id,"output":output}), RECOVERY_MS + 101);
            assert!(!effects.events.iter().any(|(_, event)| matches!(event, Event::Error { .. })), "{departure}");
            replies.extend(effects.events);
        }
        let matched = |events: &[(Uuid, Event)]| events.iter().filter(|(target, event)| match event {
            Event::Reply { room_id: Some(room), request_id, result } if room == &id => match result {
                ReplyResult::InviteState { .. } => *target == creator && request_id == "lookup",
                ReplyResult::Done => *target == guest && request_id == "enter",
                _ => false,
            },
            _ => false,
        }).count();
        assert_eq!(matched(&replies), if departure == "outsider" { 2 } else { 0 }, "{departure}");
        replies.extend(network.deliver(expired).events);
        assert_eq!(matched(&replies), 2, "{departure}");
    }
}

#[test]
fn retiring_an_unprojected_entrant_still_covers_the_writer_after_reply_removal() {
    pending_private_entry_retirement(false);
}

#[test]
fn retiring_a_hidden_app_covers_its_pending_pages_forwarding_limit() {
    pending_private_entry_retirement(true);
}

fn pending_private_entry_retirement(retire_app: bool) {
    use piik_core::{host::HostAction, wire::{Command, Request, RoomCreationPolicy}, StandbyScope};

    let mut net = core();
    net.authority.set_room_creation_policy(RoomCreationPolicy::InviteOnly);
    net.authority.set_room_scoped_presence(true);
    net.authority.set_standby_scope(StandbyScope::Room);
    let [creator, visitor, app, outsider, observer] = [(); 5].map(|_| Uuid::new_v4());
    let (host, _, _) = admit(&mut net, creator, json!({"type":"join","name":"Host"}));
    let (page, credential, _) = admit(&mut net, visitor, json!({"type":"join","name":"Reader"}));
    for socket in [outsider, observer] {
        admit(&mut net, socket, json!({"type":"join","name":"Other"}));
    }
    if retire_app {
        let (helper, _, _) = admit(&mut net, app, json!({
            "type":"join","name":"App","credential":credential,"appForwardingLimit":1
        }));
        command(&mut net, visitor, json!({"type":"set_helper","helperSessionId":helper}));
    }
    let id = room(&mut net, creator, "private", true);
    let key = invite(&mut net, creator, &id);
    let enter = json!({"type":"enter_room","roomId":id,"inviteKey":key,"requestId":"entry"});
    let issued = net.authority.handle(visitor, Request::parse(&enter.to_string()).unwrap(), 101);
    let input = issued.events.into_iter().find_map(|(_, event)| match event {
        Event::HostInput { input, .. } => Some(input),
        _ => None,
    }).unwrap();
    assert_eq!(input.endpoints.len(), 2);
    assert!(input.endpoints.contains_key(&host));
    assert!(input.endpoints[&page].helper_session_id.is_none());
    if retire_app {
        let limit = input.endpoints[&page].linked_forwarding_limit.unwrap();
        assert_eq!((limit.owner, limit.limit), (page, Some(1)));
    }
    // The writer has committed the grant, but the channel has never seen the entrant.
    let output = net.host_turn(&id, input);
    assert!(output.projection.views[&page].reads());
    let leave = || Request { request_id: None, command: Command::Leave };
    let retired = if retire_app { app } else { visitor };
    let mut cover = net.authority.handle(retired, leave(), 102);
    assert!(cover.close.contains(&retired));
    // Leave itself returns a final state. Check later deliveries separately.
    cover.events.retain(|(to, _)| *to != retired);
    let mut syncs = cover.events.iter().filter_map(|(to, event)| match event {
        Event::HostInput { room_id, input } if *to == creator && room_id == &id
            && matches!(&input.action, HostAction::Sync) => Some(input),
        _ => None,
    });
    let sync = syncs.next().expect("the pending entry needs a covering projection");
    assert!(syncs.next().is_none());
    assert!(sync.revision > output.revision);
    assert_eq!(sync.endpoints.contains_key(&page), retire_app);
    if retire_app {
        assert!(sync.endpoints[&page].linked_forwarding_limit.is_none());
    }
    let unrelated = net.authority.handle(outsider, leave(), 103);
    assert!(!unrelated.events.iter().any(|(_, e)| matches!(e, Event::HostInput { .. })),
        "an unrelated departure must not repeat the outstanding Sync");

    let late = net.authority.handle(creator, Request { request_id: None,
        command: Command::HostOutput { room_id: id.clone(), output } }, 104);
    assert!(!late.events.iter().any(|(to, _)| *to == visitor));
    let delivered = net.deliver(cover);
    assert_eq!(delivered.events.iter().filter(|(to, e)| *to == visitor && matches!(e,
        Event::Reply { request_id, result: ReplyResult::Done, .. } if request_id == "entry"
    )).count(), usize::from(retire_app));
    assert!(!delivered.events.iter().any(|(to, _)| *to == retired));
    let current = net.authority.announce();
    assert!(state(current, observer).channel.rooms.iter().all(|r| r.id != id));
    let writer = state(net.authority.announce(), creator);
    assert_eq!(writer.sessions.iter().any(|s| s.id == page), retire_app);
    if retire_app {
        assert!(state(net.authority.announce(), visitor).channel.rooms.iter().any(|r| r.id == id && r.reads()));
    }
}

#[test]
fn retiring_a_replacement_helper_covers_the_limit_sent_after_socket_recovery() {
    use piik_core::{host::HostAction, wire::{Command, Request, RoomCreationPolicy}, StandbyScope};

    let mut net = core();
    net.authority.set_room_creation_policy(RoomCreationPolicy::InviteOnly);
    net.authority.set_room_scoped_presence(true);
    net.authority.set_standby_scope(StandbyScope::Room);
    let [writer, old, new, first, second, outsider] = [(); 6].map(|_| Uuid::new_v4());
    admit(&mut net, writer, json!({"type":"join","name":"Host"}));
    let (page, credential, _) = admit(&mut net, old, json!({"type":"join","name":"Reader"}));
    let [a, b] = [(first, 1), (second, 2)].map(|(socket, limit)| admit(&mut net, socket, json!({
        "type":"join","name":"App","credential":credential,"appForwardingLimit":limit
    })).0);
    admit(&mut net, outsider, json!({"type":"join","name":"Other"}));
    command(&mut net, old, json!({"type":"set_helper","helperSessionId":a}));
    let id = room(&mut net, writer, "private", true);
    let key = invite(&mut net, writer, &id);
    let parse = |body: Value| Request::parse(&body.to_string()).unwrap();
    let input = |effects: Effects| effects.events.into_iter().find_map(|(to, e)| match e {
        Event::HostInput { room_id, input } if to == writer && room_id == id => Some(input),
        _ => None,
    }).expect("writer input");
    let request = parse(json!({"type":"enter_room","roomId":id,"inviteKey":key,"requestId":"old-entry"}));
    let entry = input(net.authority.handle(old, request, 101));
    assert_eq!(entry.endpoints[&page].linked_forwarding_limit.unwrap().limit, Some(1));
    let grant = net.host_turn(&id, entry);
    assert!(grant.projection.views[&page].reads());

    // Keep all writer outputs in order but withhold them until after the second link is sent.
    let resume = parse(json!({"type":"join","name":"Reader","credential":credential,"sessionId":page,
        "major":piik_core::PRODUCT_VERSION.major,"minor":piik_core::PRODUCT_VERSION.minor,"canUsePeerTransport":true}));
    let joined = net.authority.handle(new, resume, 102);
    assert!(joined.close.contains(&old));
    assert_eq!(net.authority.session_for_connection(new), Some(page));
    let resumed = net.host_turn(&id, input(joined));
    let link = parse(json!({"type":"set_helper","helperSessionId":b}));
    let changed = input(net.authority.handle(new, link, 103));
    assert!(matches!(&changed.action, HostAction::Sync));
    assert!(grant.revision < resumed.revision && resumed.revision < changed.revision);
    assert!(!changed.endpoints.contains_key(&b));
    let limit = changed.endpoints[&page].linked_forwarding_limit.unwrap();
    assert_eq!((limit.owner, limit.limit), (page, Some(2)));
    let stale = net.host_turn(&id, changed);
    let reply = |output| Request { request_id: None, command: Command::HostOutput { room_id: id.clone(), output } };
    let no_old_reply = |fx: &Effects| assert!(!fx.events.iter().any(|(_, e)| matches!(e,
        Event::Reply { request_id, .. } if request_id == "old-entry")));
    for output in [grant, resumed] {
        let fx = net.authority.handle(writer, reply(output), 104);
        no_old_reply(&fx);
        assert!(!fx.events.iter().any(|(_, e)| matches!(e, Event::Error { .. })));
    }
    let can_read = |net: &mut RoomNetwork, socket| state(net.authority.announce(), socket)
        .channel.rooms.iter().any(|r| r.id == id && r.reads());
    assert!(!can_read(&mut net, new));
    let left = net.authority.handle(second, parse(json!({"type":"leave"})), 105);
    assert!(left.close.contains(&second));
    assert!(left.events.iter().any(|(to, e)| *to == writer && matches!(e, Event::HostInput { .. })),
        "the writer still has the replacement App's limit after the old connection lost its reply");
    let cover = input(left);
    assert!(matches!(&cover.action, HostAction::Sync) && cover.revision > stale.revision);
    assert!(!cover.endpoints.contains_key(&b));
    assert!(cover.endpoints.get(&page).is_none_or(|p| p.linked_forwarding_limit.is_none()));
    no_old_reply(&net.authority.handle(writer, reply(stale), 106));
    assert!(!can_read(&mut net, new), "the superseded helper input cannot publish the grant");
    let current = net.host_turn(&id, cover);
    let accepted = net.authority.handle(writer, reply(current), 107);
    no_old_reply(&accepted);
    no_old_reply(&net.deliver(accepted));
    assert!(can_read(&mut net, new));
    assert!(!can_read(&mut net, outsider));
}

#[test]
fn scoped_writer_recovers_private_grants_and_tracks_queued_entry_and_revocation() {
    use piik_core::wire::{Request, RoomCreationPolicy};
    use std::collections::BTreeSet;

    let mut net = core();
    net.authority.set_room_scoped_presence(true);
    net.authority.set_room_creation_policy(RoomCreationPolicy::InviteOnly);
    let [creator, visitor, app, outsider] = [(); 4].map(|_| Uuid::new_v4());
    let (host, _, _) = admit(&mut net, creator, json!({"type":"join","name":"Host"}));
    let (page, credential, initial) = admit(&mut net, visitor, json!({"type":"join","name":"Reader"}));
    let user = initial.sessions.iter().find(|s| s.id == page).unwrap().user_id;
    let (helper, _, _) = admit(&mut net, app, json!({"type":"join","name":"App","credential":credential,"appForwardingLimit":1}));
    admit(&mut net, outsider, json!({"type":"join","name":"Other"}));
    command(&mut net, visitor, json!({"type":"set_helper","helperSessionId":helper}));
    let id = room(&mut net, creator, "private", true);
    let key = invite(&mut net, creator, &id);
    let issue = |net: &mut RoomNetwork, connection, value: Value| {
        let effects = net.authority.handle(connection, Request::parse(&value.to_string()).unwrap(), 100);
        effects.events.into_iter().find_map(|(_, event)| match event {
            Event::HostInput { input, .. } => Some(input),
            _ => None,
        }).unwrap()
    };
    let lookup = json!({"type":"get_room_invite","roomId":id,"requestId":"read"});
    let entry = issue(&mut net, visitor, json!({"type":"enter_room","roomId":id,"inviteKey":key,"requestId":"entry"}));
    let queued = issue(&mut net, creator, lookup.clone());
    for input in [&entry, &queued] {
        assert_eq!(input.endpoints.keys().copied().collect::<BTreeSet<_>>(), [host, page].into());
        assert!(input.endpoints[&page].helper_session_id.is_none());
        let limit = input.endpoints[&page].linked_forwarding_limit.unwrap();
        assert_eq!((limit.owner, limit.limit), (page, Some(1)));
    }
    let entry = net.host_turn(&id, entry);
    let queued = net.host_turn(&id, queued);
    for (output, waiting, request) in [(entry, visitor, "entry"), (queued, creator, "read")] {
        let result = command(&mut net, creator, json!({"type":"host_output","roomId":id,"output":output}));
        assert!(result.events.iter().any(|(to, e)| *to == waiting && matches!(e, Event::Reply {
            request_id, result: ReplyResult::Done | ReplyResult::InviteState { .. }, ..
        } if request_id == request)));
    }
    let has_room = |net: &RoomNetwork, socket| net.state(socket).channel.rooms.iter()
        .any(|r| r.id == id && r.available && r.reads());
    assert!(has_room(&net, visitor) && has_room(&net, app));
    assert!(!has_room(&net, outsider));
    let room_views = |net: &RoomNetwork| [creator, visitor, app, outsider].map(|socket| {
        let mut row = serde_json::to_value(net.state(socket).channel.rooms.iter().find(|room| room.id == id)).unwrap();
        if let Some(object) = row.as_object_mut() { object.remove("delivery"); }
        row
    });
    let admitted = room_views(&net);
    let binding = net.state(creator).channel.rooms.iter().find(|r| r.id == id).unwrap().delivery.as_ref().unwrap().binding_id;
    command(&mut net, creator, json!({"type":"host_stop","roomId":id,"bindingId":binding}));
    let register = json!({"type":"host_register","room":piik_core::host::RoomSummary::from_policy(&net.policy(&id)),
        "installation":net.installation(&id)});
    let restore = net.authority.handle(creator, Request::parse(&register.to_string()).unwrap(), 102);
    let recipients = |effects: &Effects| effects.events.iter().filter_map(|(to, event)|
        matches!(event, Event::State { .. }).then_some(*to)).collect::<BTreeSet<_>>();
    assert_eq!(recipients(&restore), [creator, visitor, app].into());
    // Stop between the creator-only projection and the writer's per-session views.
    let first = restore.events.into_iter().find_map(|(_, event)| match event {
        Event::HostInput { input, .. } => Some(input),
        _ => None,
    }).unwrap();
    assert!(first.endpoints.keys().copied().eq([host]));
    let output = net.host_turn(&id, first);
    let partial = net.authority.handle(creator, Request {
        request_id: None, command: piik_core::wire::Command::HostOutput { room_id: id.clone(), output },
    }, 103);
    assert_eq!(recipients(&partial), [creator, visitor, app].into());
    for socket in [visitor, app] {
        let pending = state(net.authority.announce(), socket);
        let row = pending.channel.rooms.iter().find(|room| room.id == id).expect("known row during rebind");
        assert!(!row.available && row.can.is_empty() && row.delivery.is_none() && row.history_lineage.is_none());
        assert!(!pending.sessions.iter().any(|s| s.id == host));
    }
    assert!(!state(net.authority.announce(), outsider).channel.rooms.iter().any(|room| room.id == id));
    rejected(command(&mut net, visitor, json!({"type":"room_topology","roomId":id,"requestId":"pending"})));
    let recovered = net.deliver(partial);
    // The helper's shared forwarding group also changes on recovery, so
    // compare all views. The unrelated visitor still sees no private row.
    assert_eq!(recipients(&recovered), [creator, visitor, app, outsider].into());
    assert!(!has_room(&net, outsider));
    assert!(has_room(&net, visitor) && has_room(&net, app));
    assert_eq!(room_views(&net), admitted);
    // Compare the same writer and grants against a full-input registration.
    net.authority.set_room_scoped_presence(false);
    assert!(recipients(&command(&mut net, creator, register)).contains(&outsider));
    assert_eq!(room_views(&net), admitted);
    net.authority.set_room_scoped_presence(true);
    let returning = Uuid::new_v4();
    admit(&mut net, returning, json!({"type":"join","name":"New page","credential":credential}));
    assert!(has_room(&net, returning));
    command(&mut net, returning, json!({"type":"leave"}));
    let linked = issue(&mut net, creator, lookup.clone());
    assert_eq!(linked.endpoints.len(), 3);
    assert_eq!(linked.endpoints[&page].helper_session_id, Some(helper));
    assert_eq!(linked.endpoints[&page].linked_forwarding_limit.unwrap().owner, helper);
    let output = net.host_turn(&id, linked);
    command(&mut net, creator, json!({"type":"host_output","roomId":id,"output":output}));
    let revoked = command(&mut net, creator, json!({"type":"revoke_room_access","roomId":id,"userId":user}));
    assert!(recipients(&revoked).is_superset(&[visitor, app].into()));
    assert!(!has_room(&net, visitor) && !has_room(&net, app));
    assert!(issue(&mut net, creator, lookup).endpoints.keys().copied().eq([host]));
}

#[test]
fn concurrent_private_leaves_do_not_refresh_unrelated_sessions() {
    use piik_core::{wire::{Request, RoomCreationPolicy}, StandbyScope};

    let mut net = core();
    net.authority.set_room_creation_policy(RoomCreationPolicy::InviteOnly);
    net.authority.set_room_scoped_presence(true);
    net.authority.set_standby_scope(StandbyScope::Room);
    let outsider = Uuid::new_v4();
    admit(&mut net, outsider, json!({"type":"join","name":"Other","canUsePeerTransport":false}));
    let other_device = Uuid::new_v4();
    let rooms = ["A", "B"].map(|name| {
        let writer = Uuid::new_v4();
        let reader = Uuid::new_v4();
        admit(&mut net, writer, json!({"type":"join","name":name,"canUsePeerTransport":false}));
        let (session, credential, initial) = admit(&mut net, reader, json!({"type":"join","name":"Reader","canUsePeerTransport":false}));
        let user = initial.sessions.iter().find(|s| s.id == session).unwrap().user_id;
        let id = room(&mut net, writer, "private", true);
        let key = invite(&mut net, writer, &id);
        command(&mut net, reader, json!({"type":"enter_room","roomId":id,"inviteKey":key}));
        assert!(net.state(reader).channel.rooms.iter().any(|r| r.id == id && r.reads()));
        assert!(net.state(writer).sessions.iter().any(|s| s.id == session));
        if name == "B" {
            let (second, _, _) = admit(&mut net, other_device, json!({
                "type":"join","name":"Reader","credential":credential,"canUsePeerTransport":false,
            }));
            assert_ne!(second, session);
            assert!(net.state(other_device).channel.rooms.iter().any(|r| r.id == id && r.reads()));
        }
        (id, reader, user, writer, session)
    });
    // Both inputs reach the authority before either writer returns its projection.
    let pending = rooms.each_ref().map(|(id, reader, user, ..)| {
        let leave = json!({"type":"revoke_room_access","roomId":id,"userId":user,"requestId":"leave"});
        let effects = net.authority.handle(*reader, Request::parse(&leave.to_string()).unwrap(), 101);
        assert!(effects.events.iter().any(|(_, e)| matches!(e, Event::HostInput { room_id, .. } if room_id == id)));
        effects
    });
    let blocked = |net: &mut RoomNetwork, index: usize| {
        let (id, reader, ..) = &rooms[index];
        let inspect = json!({"type":"room_topology","roomId":id,"requestId":"inspect"});
        let effects = net.authority.handle(*reader, Request::parse(&inspect.to_string()).unwrap(), 101);
        assert!(effects.events.iter().any(|(to, event)| *to == *reader && matches!(event,
            Event::Reply { result: ReplyResult::Error { code }, .. } if code == "room_unavailable")));
    };
    blocked(&mut net, 0);
    blocked(&mut net, 1);
    let mut unrelated = 0;
    for (index, input) in pending.into_iter().enumerate() {
        let delivered = net.deliver(input);
        let (id, reader, user, ..) = &rooms[index];
        assert!(!net.policy(id).grants.contains(user));
        assert!(!net.state(*reader).channel.rooms.iter().any(|r| &r.id == id));
        if index == 0 {
            blocked(&mut net, 1);
            assert!(delivered.events.iter().any(|(to, event)| *to == other_device && matches!(event,
                Event::State { state } if !state.channel.rooms.iter().any(|r| r.id == rooms[1].0 && r.reads()))));
            // The other writer must see its reader leave before its own acknowledgement.
            let (_, _, _, writer, session) = rooms[1];
            assert!(delivered.events.iter().any(|(to, event)| *to == writer && matches!(event,
                Event::State { state } if !state.sessions.iter().any(|s| s.id == session))));
        }
        for (to, event) in delivered.events {
            if let Event::State { state } = event {
                if to == outsider { unrelated += 1; }
                for (room_id, guest, ..) in &rooms {
                    if to == *guest {
                        assert!(!state.channel.rooms.iter().any(|r| &r.id == room_id && r.reads()));
                    }
                }
            }
        }
    }
    for (id, reader, user, ..) in &rooms {
        assert!(!net.policy(id).grants.contains(user));
        assert!(!state(net.authority.announce(), *reader).channel.rooms.iter().any(|r| &r.id == id));
    }
    assert_eq!(unrelated, 0, "a pending leave in another hidden room widened the broadcast");
}

#[test]
fn resuming_a_private_writer_refreshes_its_readers_and_site_owner() {
    use piik_core::{wire::RoomCreationPolicy, StandbyScope};

    let mut net = core();
    net.authority.set_room_creation_policy(RoomCreationPolicy::InviteOnly);
    net.authority.set_room_scoped_presence(true);
    net.authority.set_standby_scope(StandbyScope::Room);
    let [host, first, second, owner, outsider, resumed] = [(); 6].map(|_| Uuid::new_v4());
    let (session, credential, _) = admit(&mut net, host, json!({"type":"join","name":"Host"}));
    admit(&mut net, owner, json!({"type":"join","name":"Owner","ownerKey":"owner"}));
    command(&mut net, outsider, json!({"type":"join","name":"Other","snapshotForm":"conversation","canUsePeerTransport":false}));
    let id = room(&mut net, host, "private", true);
    let readers = [first, second].map(|socket| {
        let (reader, _, _) = admit(&mut net, socket, json!({"type":"join","name":"Reader"}));
        let key = invite(&mut net, host, &id);
        command(&mut net, socket, json!({"type":"enter_room","roomId":id,"inviteKey":key}));
        reader
    });
    let binding = net.state(first).channel.rooms[0].delivery.as_ref().unwrap().binding_id;
    let lost = net.authority.disconnect(host, 101);
    net.deliver(lost);
    for socket in [first, second] {
        let state = net.state(socket);
        assert!(readers.iter().all(|id| state.sessions.iter().any(|s| s.id == *id && s.online)));
        assert!(state.sessions.iter().any(|s| s.id == session && !s.online));
        assert_eq!(state.channel.rooms[0].offline_reason, OfflineReason::Disconnected);
    }
    net.host_connection(&id, resumed);
    net.command_at(resumed, json!({"type":"join","name":"Host","sessionId":session,"credential":credential}), 102);
    let register = json!({"type":"host_register","installation":net.installation(&id),
        "room":piik_core::host::RoomSummary::from_policy(&net.policy(&id)),"resumeBinding":binding});
    let restored = net.command_at(resumed, register, 103);
    assert!(!restored.events.iter().any(|(to, _)| *to == outsider));
    for socket in [first, second, owner] {
        assert!(restored.events.iter().any(|(to, event)| *to == socket && matches!(event, Event::State { .. })));
    }
    for socket in [first, second] {
        let state = net.state(socket);
        assert!(state.sessions.iter().any(|s| s.id == session && s.online));
        assert_eq!(state.channel.rooms[0].offline_reason, OfflineReason::Unknown);
        assert_eq!(state.channel.rooms[0].delivery.as_ref().unwrap().binding_id, binding);
    }
}

#[test]
fn only_scoped_invite_only_writers_skip_outsider_presence() {
    use piik_core::{wire::{Request, RoomCreationPolicy}, RECOVERY_MS};
    for (enabled, invite_only) in [(false, true), (true, false), (true, true)] {
        let mut net = core();
        net.authority.set_room_scoped_presence(enabled);
        if invite_only { net.authority.set_room_creation_policy(RoomCreationPolicy::InviteOnly); }
        let [creator, outsider] = [(); 2].map(|_| Uuid::new_v4());
        admit(&mut net, creator, json!({"type":"join","name":"Host"}));
        room(&mut net, creator, "private", true);
        let version = piik_core::PRODUCT_VERSION;
        let join = json!({"type":"join","name":"Guest","major":version.major,"minor":version.minor,"canUsePeerTransport":true});
        let joined = net.authority.handle(outsider, Request::parse(&join.to_string()).unwrap(), 101);
        let disconnected = net.authority.disconnect(outsider, 102);
        let expired = net.authority.expire(102 + RECOVERY_MS);
        for events in [joined, disconnected, expired] {
            assert_eq!(events.events.iter().any(|(_, e)| matches!(e, Event::HostInput { .. })), !(enabled && invite_only));
        }
    }
}

#[test]
fn a_late_full_scope_projection_repairs_only_the_writer_that_needs_it() {
    check_late_full_scope_projection(false);
    check_late_full_scope_projection(true);
}

fn check_late_full_scope_projection(unsupported: bool) {
    use piik_core::{host::RoomSummary, wire::{Command, Request}};

    let mut net = core();
    net.authority.set_room_scoped_presence(true);
    let [owner, reader] = [(); 2].map(|_| Uuid::new_v4());
    admit(&mut net, owner, json!({"type":"join","name":"Owner","ownerKey":"owner"}));
    let (peer, _, _) = admit(&mut net, reader, json!({"type":"join","name":"Reader"}));
    let id = room(&mut net, owner, "private", true);
    let key = invite(&mut net, owner, &id);
    command(&mut net, reader, json!({"type":"enter_room","roomId":id,"inviteKey":key}));
    let binding = net.state(reader).channel.rooms.iter().find(|r| r.id == id).unwrap()
        .delivery.as_ref().unwrap().binding_id;
    command(&mut net, owner, json!({"type":"host_stop","roomId":id,"bindingId":binding}));
    let register = json!({"type":"host_register","installation":net.installation(&id),
        "room":RoomSummary::from_policy(&net.policy(&id))});
    let effects = net.authority.handle(owner, Request::parse(&register.to_string()).unwrap(), 101);
    let first = effects.events.into_iter().find_map(|(_, e)| match e {
        Event::HostInput { input, .. } => Some(input),
        _ => None,
    }).unwrap();
    assert!(first.endpoints.contains_key(&peer));
    let output = net.host_turn(&id, first);
    assert!(output.projection.views[&peer].reads());
    // Only the writer has the grant when the channel switches to scoped presence.
    command(&mut net, owner, json!({"type":"set_room_creation_policy","policy":"invite_only"}));
    let left = net.authority.handle(reader, Request { request_id: None, command: Command::Leave }, 102);
    assert!(!left.events.iter().any(|(_, e)| matches!(e, Event::HostInput { .. })));
    if unsupported {
        // A newer command can be rejected by an older writer without projecting anything.
        let next = json!({"type":"get_room_invite","roomId":id,"requestId":"newer"});
        let pending = net.authority.handle(owner, Request::parse(&next.to_string()).unwrap(), 103);
        let input = pending.events.into_iter().find_map(|(_, event)| match event {
            Event::HostInput { input, .. } => Some(input),
            _ => None,
        }).unwrap();
        let rejected = net.authority.handle(owner, Request { request_id: None,
            command: Command::HostUnsupported {
                room_id: id.clone(), binding_id: input.binding_id, revision: input.revision,
            } }, 104);
        assert!(matches!(rejected.events.as_slice(),
            [(_, Event::Reply { request_id, result: ReplyResult::Error { code }, .. })]
            if request_id == "newer" && code == "unsupported"));
    }
    let stale = net.authority.handle(owner, Request { request_id: None,
        command: Command::HostOutput { room_id: id.clone(), output: output.clone() } }, 105);
    assert_eq!(stale.events.iter().filter(|(_, e)| matches!(e, Event::HostInput { .. })).count(), 1);
    assert!(stale.events.iter().any(|(to, e)| *to == owner && matches!(e,
        Event::HostInput { room_id, input } if room_id == &id && !input.endpoints.contains_key(&peer))));
    let duplicate = net.authority.handle(owner, Request { request_id: None,
        command: Command::HostOutput { room_id: id.clone(), output } }, 106);
    assert!(!duplicate.events.iter().any(|(_, e)| matches!(e, Event::HostInput { .. })));
    net.deliver(stale);
    let current = net.state(owner);
    assert!(current.channel.rooms.iter().any(|r| r.id == id && r.available));
    assert!(!current.sessions.iter().any(|s| s.id == peer));
}

#[test]
fn a_rebinding_private_room_recovers_its_grants_across_a_policy_change() {
    use piik_core::wire::{Command, Request, RoomCreationPolicy};

    for next in ["ordinary", "owner_only"] {
        let mut net = core();
        net.authority.set_room_scoped_presence(true);
        net.authority.set_room_creation_policy(RoomCreationPolicy::InviteOnly);
        let [owner, guest] = [(); 2].map(|_| Uuid::new_v4());
        let (host, _, _) = admit(&mut net, owner, json!({"type":"join","name":"Owner","ownerKey":"owner"}));
        let (reader, _, state_before) = admit(&mut net, guest, json!({"type":"join","name":"Guest"}));
        let user = state_before.sessions.iter().find(|s| s.id == reader).unwrap().user_id;
        let id = room(&mut net, owner, "private", true);
        let other = room(&mut net, owner, "private", true);
        let key = invite(&mut net, owner, &id);
        command(&mut net, guest, json!({"type":"enter_room","roomId":id,"inviteKey":key}));
        let binding = net.state(guest).channel.rooms.iter().find(|r| r.id == id).unwrap()
            .delivery.as_ref().unwrap().binding_id;
        command(&mut net, owner, json!({"type":"host_stop","roomId":id,"bindingId":binding}));

        let request = |value: Value| Request::parse(&value.to_string()).unwrap();
        let issue = |net: &mut RoomNetwork, value| {
            net.authority.handle(owner, request(value), 102).events.into_iter().find_map(|(_, event)| match event {
                Event::HostInput { input, .. } => Some(input),
                _ => None,
            }).unwrap()
        };
        let finish = |net: &mut RoomNetwork, output| net.authority.handle(owner, Request {
            request_id: None, command: Command::HostOutput { room_id: id.clone(), output },
        }, 104);
        let register = json!({"type":"host_register","installation":net.installation(&id),
            "room":piik_core::host::RoomSummary::from_policy(&net.policy(&id))});
        let first = issue(&mut net, register);
        assert!(first.endpoints.keys().copied().eq([host]));
        let output = net.host_turn(&id, first);
        let change = request(json!({"type":"set_room_creation_policy","policy":next,"requestId":"policy"}));
        let switch = net.authority.handle(owner, change, 103);
        assert!(switch.events.iter().any(|(_, e)| matches!(e,
            Event::Reply { request_id, result: ReplyResult::Done, .. } if request_id == "policy")));
        assert!(!switch.events.iter().any(|(_, e)| matches!(e, Event::HostInput { room_id, .. } if room_id == &other)));
        net.deliver(switch);
        let partial = finish(&mut net, output);
        let pending = state(net.authority.announce(), guest);
        let row = pending.channel.rooms.iter().find(|r| r.id == id).expect("known room");
        assert!(!row.available && row.can.is_empty() && row.delivery.is_none());
        net.deliver(partial);
        assert!(net.state(guest).channel.rooms.iter().any(|r| r.id == id && r.available && r.reads()));

        let revoke = issue(&mut net, json!({"type":"revoke_room_access","roomId":id,"userId":user,"requestId":"rev"}));
        let output = net.host_turn(&id, revoke);
        let revoked = finish(&mut net, output);
        assert!(!revoked.events.iter().any(|(_, e)| matches!(e, Event::HostInput { .. })));
        assert!(!state(net.authority.announce(), guest).channel.rooms.iter().any(|r| r.id == id));
    }
}

#[test]
fn a_full_writer_view_needs_no_extra_sync_when_a_hidden_room_opens() {
    use piik_core::wire::{Command, Request};
    for (hidden, access) in [(false, "private"), (true, "public"), (false, "public")] {
        let mut net = core();
        let [owner, outsider] = [(); 2].map(|_| Uuid::new_v4());
        admit(&mut net, owner, json!({"type":"join","name":"Owner","ownerKey":"owner"}));
        admit(&mut net, outsider, json!({"type":"join","name":"Outsider"}));
        let id = room(&mut net, owner, "private", true);
        let update = json!({"type":"update_room","roomId":id,"hidden":hidden,"access":access,"requestId":"update"});
        let effects = net.authority.handle(owner, Request::parse(&update.to_string()).unwrap(), 101);
        let input = effects.events.into_iter().find_map(|(_, e)| match e {
            Event::HostInput { input, .. } => Some(input),
            _ => None,
        }).unwrap();
        let output = net.host_turn(&id, input);
        let applied = net.authority.handle(owner, Request {
            request_id: None, command: Command::HostOutput { room_id: id.clone(), output },
        }, 102);
        assert!(!applied.events.iter().any(|(_, e)| matches!(e, Event::HostInput { .. })));
        net.deliver(applied);
        assert!(net.state(outsider).channel.rooms.iter().any(|r| r.id == id));
    }
}
