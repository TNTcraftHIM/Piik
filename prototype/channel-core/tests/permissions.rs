#![cfg(feature = "sqlite")]

mod support;

use piik_channel_core::{
    conversation::ConversationCommand,
    wire::{Permission, Room, RoomAccess},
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

#[test]
fn each_authority_says_what_its_viewer_may_ask_for() {
    use Permission::*;
    let mut site = RoomNetwork::new();
    let [owner, guest, friend] = std::array::from_fn(|_| Uuid::new_v4());
    site.command(owner, json!({"type":"join","name":"Operator","ownerKey":"owner"}));
    site.command(guest, json!({"type":"join","name":"Guest"}));
    site.command(friend, json!({"type":"join","name":"Friend"}));

    assert_eq!(site.state(owner).channel.can, [CreateRoom, ManageSite]);
    assert_eq!(site.state(guest).channel.can, [CreateRoom]);

    let public = site.create(guest, RoomAccess::Public, false);
    let hidden = site.create(guest, RoomAccess::Private, true);
    // The writer's names come first, the site's after them.
    assert_eq!(can(&site, guest, &public), [Read, Manage, Moderate, Remove]);
    assert_eq!(can(&site, friend, &public), [Read]);
    assert_eq!(can(&site, owner, &public), [Read, Moderate, Remove]);
    assert_eq!(can(&site, guest, &hidden), [Read, Manage, Moderate, Remove]);

    // The site's owner sees that the hidden room exists and may remove it.
    // The row admits nobody: its writer still refuses the owner, and a member sees no row.
    assert!(site.only_removable(owner, &hidden));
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
fn a_name_this_build_does_not_know_stays_inert() {
    let mut site = RoomNetwork::new();
    let owner = Uuid::new_v4();
    site.command(owner, json!({"type":"join","name":"Operator","ownerKey":"owner"}));
    let room = site.create(owner, RoomAccess::Public, false);
    let mut row = serde_json::to_value(&site.state(owner).channel.rooms[0]).unwrap();
    assert_eq!(row["id"], room);
    assert_eq!(row["can"], json!(["read", "manage", "moderate", "remove"]));

    row["can"] = json!(["pin_message", "read"]);
    let read: Room = serde_json::from_value(row.clone()).unwrap();
    assert_eq!(read.can, [Permission::Other("pin_message".into()), Permission::Read]);
    assert!(!read.can.contains(&Permission::Manage));

    row.as_object_mut().unwrap().remove("can");
    assert!(serde_json::from_value::<Room>(row.clone()).unwrap().can.is_empty());
    for malformed in [json!(["not a key"]), json!([""]), json!([{"read": true}])] {
        row["can"] = malformed;
        assert!(serde_json::from_value::<Room>(row.clone()).is_err());
    }
}
