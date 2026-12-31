#![cfg(feature = "sqlite")]

mod support;

use piik_core::{
    conversation::ConversationCommand,
    wire::{Event, Permission, ReplyResult, Request, Room, RoomAccess},
    Effects,
};
use serde_json::json;
use support::RoomNetwork;
use uuid::Uuid;

fn can(site: &RoomNetwork, connection: Uuid, room: &str) -> Vec<Permission> {
    site.state(connection)
        .channel
        .rooms
        .iter()
        .find(|row| row.id == room)
        .map(|row| row.can.clone())
        .unwrap_or_default()
}

fn denied(effects: Effects, code: &str) {
    assert!(effects
        .events
        .iter()
        .any(|(_, event)| matches!(event, Event::Error { code: actual, .. } | Event::Reply { result: ReplyResult::Error { code: actual }, .. } if actual == code)));
}

fn site() -> (RoomNetwork, [Uuid; 3]) {
    let mut site = RoomNetwork::new();
    let [owner, guest, friend] = std::array::from_fn(|_| Uuid::new_v4());
    site.command(owner, json!({"type":"join","name":"Operator","ownerKey":"owner"}));
    site.command(guest, json!({"type":"join","name":"Guest"}));
    site.command(friend, json!({"type":"join","name":"Friend"}));
    (site, [owner, guest, friend])
}

#[test]
fn each_authority_says_what_its_viewer_may_ask_for() {
    use Permission::*;
    let (mut site, [owner, guest, friend]) = site();
    assert_eq!(site.state(owner).channel.can, [CreateRoom, ManageSite]);
    assert_eq!(site.state(guest).channel.can, [CreateRoom]);

    let public = site.create(guest, RoomAccess::Public, false);
    let hidden = site.create(guest, RoomAccess::Private, true);
    // The writer's names come first, the site's after them.
    assert_eq!(can(&site, guest, &public), [Read, Manage, Moderate, Remove]);
    assert_eq!(can(&site, friend, &public), [Read]);
    assert_eq!(can(&site, owner, &public), [Read, Moderate, Remove]);
    assert_eq!(can(&site, guest, &hidden), [Read, Manage, Moderate, Remove]);
    for connection in [owner, guest, friend] {
        // A room with a row is not listed a second time.
        assert!(site.state(connection).channel.removable_rooms.iter().all(|entry| entry.id != public));
    }

    // The site's owner is told the hidden room exists and may remove it: its name and icon, and no row.
    // That admits nobody: the room's writer still refuses the owner, and another member is told nothing.
    assert!(site.only_removable(owner, &hidden));
    let told = serde_json::to_value(&site.state(owner).channel.removable_rooms).unwrap();
    assert_eq!(told, json!([{"id": hidden, "name": site.policy(&hidden).name, "icon": "couch"}]));
    assert!(site.state(friend).channel.removable_rooms.is_empty());
    assert!(!site.state(friend).channel.rooms.iter().any(|row| row.id == hidden));
    assert_eq!(
        site.peer_request(owner, &hidden, ConversationCommand::History { before: None, parts: vec![] })
            .result
            .err(),
        Some("room_unavailable")
    );

    site.command(owner, json!({"type":"set_room_creation_policy","policy":"owner_only"}));
    assert_eq!(site.state(owner).channel.can, [CreateRoom, ManageSite]);
    assert!(site.state(guest).channel.can.is_empty());
}

#[test]
fn only_a_negotiated_site_owner_pages_the_unlisted_rooms() {
    let (mut site, [legacy, maker, _]) = site();
    let [owner, guest] = std::array::from_fn(|_| Uuid::new_v4());
    site.command(owner, json!({"type":"join","name":"Operator","ownerKey":"owner","canPageRoomRemovals":true}));
    site.command(guest, json!({"type":"join","name":"Visitor","canPageRoomRemovals":true}));
    let directory = |site: &RoomNetwork, total: usize| {
        let channel = &site.state(owner).channel;
        assert!(channel.removable_rooms.is_empty());
        assert_eq!(channel.removable_room_count, Some(total));
    };
    let page = |site: &mut RoomNetwork, after: Option<&str>| {
        let mut request = json!({"type":"removable_rooms","requestId":"page"});
        if let Some(id) = after { request["after"] = json!(id); }
        site.command(owner, request).events.into_iter().find_map(|(to, event)| match event {
            Event::Reply { request_id, result: ReplyResult::RemovableRooms { rooms, next_cursor }, .. }
                if to == owner && request_id == "page" => Some((rooms, next_cursor)),
            _ => None,
        }).unwrap()
    };
    directory(&site, 0);
    assert_eq!(serde_json::to_value(&site.state(owner).channel).unwrap()["removableRoomCount"], 0);
    let (empty, cursor) = page(&mut site, None);
    assert!(empty.is_empty() && cursor.is_none());
    for _ in 0..33 {
        site.create(maker, RoomAccess::Private, true);
    }
    directory(&site, 33);
    let old = &site.state(legacy).channel;
    assert!(old.removable_room_count.is_none());
    assert_eq!(old.managed_room_ids, site.state(owner).channel.managed_room_ids);
    let mut expected = old.removable_rooms.iter().map(|room| room.id.clone()).collect::<Vec<_>>();
    expected.sort();
    assert_eq!(expected.len(), 33);
    assert!(site.state(guest).channel.removable_room_count.is_none());
    for reader in [guest, legacy] {
        denied(site.command(reader, json!({"type":"removable_rooms","requestId":"page"})), "forbidden");
    }
    denied(site.command(owner, json!({"type":"removable_rooms"})), "invalid_request_id");
    denied(site.command(owner, json!({"type":"removable_rooms","requestId":"cursor","after":""})), "invalid_room_id");

    let (first, cursor) = page(&mut site, None);
    let cursor = cursor.unwrap();
    assert_eq!(first.len(), 32);
    assert_eq!(cursor, expected[31]);
    let (last, end) = page(&mut site, Some(&cursor));
    assert!(end.is_none());
    let ids = first.iter().chain(&last).map(|r| r.id.as_str()).collect::<Vec<_>>();
    assert_eq!(ids, expected);

    // A rename changes the row, not its position or the count.
    site.command(maker, json!({"type":"update_room","roomId":expected[0],"name":"Studio"}));
    directory(&site, 33);
    assert_eq!(serde_json::to_value(&page(&mut site, None).0[0]).unwrap(),
        json!({"id":expected[0],"name":"Studio","icon":"couch"}));

    // The cursor remains an exclusive lower bound after its row disappears.
    site.command(owner, json!({"type":"delete_room","roomId":cursor,"deleteData":true}));
    directory(&site, 32);
    assert!(page(&mut site, None).1.is_none());
    expected.remove(31);
    expected.push(site.create(maker, RoomAccess::Private, true));
    expected.sort();
    directory(&site, 33);
    let (next, end) = page(&mut site, Some(&cursor));
    assert!(end.is_none());
    assert!(next.iter().map(|r| &r.id).eq(expected.iter().filter(|id| *id > &cursor)));
    site.command(maker, json!({"type":"update_room","roomId":expected[0],"access":"public","hidden":false}));
    directory(&site, 32);
    let (remaining, end) = page(&mut site, None);
    assert!(end.is_none());
    assert!(remaining.iter().map(|r| &r.id).eq(&expected[1..]));
}

#[test]
fn a_room_its_maker_took_out_of_the_directory_is_an_identifier_for_the_owner_alone() {
    let (mut site, [owner, guest, friend]) = site();
    let room = site.create(guest, RoomAccess::Public, false);
    site.command(guest, json!({"type":"delete_room","roomId":room,"deleteData":false}));
    for connection in [owner, guest, friend] {
        assert!(site.state(connection).channel.rooms.iter().all(|row| row.id != room));
    }
    // The site keeps who may bring the room back and nothing else about it.
    let told = serde_json::to_value(&site.state(owner).channel.removable_rooms).unwrap();
    assert_eq!(told, json!([{"id": room}]));
    assert!(site.state(guest).channel.removable_rooms.is_empty());
    assert!(site.state(friend).channel.removable_rooms.is_empty());
    site.command(owner, json!({"type":"delete_room","roomId":room,"deleteData":false}));
    assert!(site.state(owner).channel.removable_rooms.is_empty());
    assert!(!site.state(owner).channel.managed_room_ids.contains(&room));
}

#[test]
fn a_writer_says_only_the_rooms_own_names_and_only_where_they_hold() {
    use Permission::*;
    let (mut site, [owner, guest, friend]) = site();
    let room = site.create(guest, RoomAccess::Public, false);
    let turn = site.authority.handle(
        guest,
        Request::parse(&json!({"type":"browse","roomId":room,"active":true}).to_string()).unwrap(),
        100,
    );
    let input = turn
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::HostInput { input, .. } => Some(input),
            _ => None,
        })
        .unwrap();
    let valid = site.host_turn(&room, input);
    let session = |connection: Uuid| {
        let user = site.state(connection).sessions.iter().map(|session| session.id).collect::<Vec<_>>();
        *valid.projection.views.keys().find(|id| user.contains(id) && site.authority.current_connection(**id) == Some(connection)).unwrap()
    };
    let (friend_session, owner_session) = (session(friend), session(owner));
    // Removal is the site's to give; managing is the maker's; moderating is the maker's and the site owner's.
    for (target, name) in [(friend_session, Leave), (friend_session, Remove), (friend_session, ManageSite), (friend_session, Manage), (friend_session, Moderate), (owner_session, Manage)] {
        let mut forged = valid.clone();
        forged.projection.views.get_mut(&target).unwrap().can.push(name);
        denied(
            site.command(guest, json!({"type":"host_output","roomId":room,"output":forged})),
            "invalid_room_projection",
        );
    }
    // A name this build does not know is accepted from a newer writer and not passed on.
    let mut newer = valid.clone();
    newer.projection.views.get_mut(&friend_session).unwrap().can.push(Other("pin_message".into()));
    site.command(guest, json!({"type":"host_output","roomId":room,"output":newer}));
    assert_eq!(can(&site, friend, &room), [Read]);
    assert_eq!(can(&site, owner, &room), [Read, Moderate, Remove]);
}

#[test]
fn a_name_this_build_does_not_know_stays_inert() {
    let (mut site, [owner, ..]) = site();
    let room = site.create(owner, RoomAccess::Public, false);
    let mut row = serde_json::to_value(&site.state(owner).channel.rooms[0]).unwrap();
    assert_eq!(row["id"], room);
    assert_eq!(row["can"], json!(["read", "manage", "moderate", "remove"]));
    assert!(row.get("authorized").is_none() && row.get("canManage").is_none());

    row["can"] = json!(["pin_message", "read"]);
    let read: Room = serde_json::from_value(row.clone()).unwrap();
    assert_eq!(read.can, [Permission::Other("pin_message".into()), Permission::Read]);
    assert!(read.reads() && !read.manages());

    row.as_object_mut().unwrap().remove("can");
    assert!(!serde_json::from_value::<Room>(row.clone()).unwrap().reads());
    for malformed in [json!(["not a key"]), json!([""]), json!([{"read": true}])] {
        row["can"] = malformed;
        assert!(serde_json::from_value::<Room>(row.clone()).is_err());
    }
}
