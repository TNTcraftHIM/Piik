//! RFC 6902 operations are relative to the last visible state on this socket.
use super::{Event, Snapshot, Value, CHANNEL_MESSAGE_BYTES};
use serde::Serialize;

#[derive(Default)]
pub(super) struct Baseline(Option<Box<Snapshot>>);

#[derive(Serialize)]
#[serde(tag = "op", rename_all = "lowercase")]
enum Op<'a, T = Value> {
    Add { path: String, value: &'a T },
    Remove { path: String },
    Replace { path: String, value: &'a T },
}

#[derive(Serialize)]
#[serde(tag = "type", rename = "state_patch")]
struct Patch<T> {
    patch: T,
}

impl Baseline {
    pub(super) fn encode(&mut self, mut event: Event) -> serde_json::Result<Option<String>> {
        let (Event::Welcome { state, .. } | Event::State { state }) = &mut event else {
            return serde_json::to_string(&event).map(Some);
        };
        for room in &mut state.channel.rooms {
            if !room.shows_picture() {
                room.picture = None;
            }
        }
        match event {
            Event::State { mut state } => {
                let text = frame(self.0.take(), &mut state)?;
                self.0 = Some(Box::new(state));
                Ok(text)
            }
            Event::Welcome { .. } => {
                let text = serde_json::to_string(&event)?;
                if let Event::Welcome { state, .. } = event {
                    self.0 = Some(Box::new(state));
                }
                Ok(Some(text))
            }
            _ => unreachable!(),
        }
    }
}

// Only materialize JSON trees for the parts that can differ. The wire types
// still own every field name, omission rule and future addition.
fn changed_fields(
    mut old: Box<Snapshot>,
    next: &mut Snapshot,
) -> serde_json::Result<(Value, Value)> {
    // Don't deep-copy unchanged directories, members and media into the scratch snapshot.
    // Restore the complete baseline before any fallible serialization.
    fn take_same<T: PartialEq + Default>(a: &mut T, b: &mut T) -> Option<T> {
        (a == b).then(|| {
            *a = T::default();
            std::mem::take(b)
        })
    }
    let rooms = take_same(&mut old.channel.rooms, &mut next.channel.rooms);
    let managed = take_same(
        &mut old.channel.managed_room_ids,
        &mut next.channel.managed_room_ids,
    );
    let removable = take_same(
        &mut old.channel.removable_rooms,
        &mut next.channel.removable_rooms,
    );
    let icon = take_same(&mut old.channel.icon, &mut next.channel.icon);
    let users = take_same(&mut old.users, &mut next.users);
    let sessions = take_same(&mut old.sessions, &mut next.sessions);
    let publications = take_same(&mut old.publications, &mut next.publications);
    let pairs = take_same(&mut old.pairs, &mut next.pairs);
    let voice = take_same(&mut old.voice, &mut next.voice);
    let mut new = next.clone();
    if let Some(rooms) = rooms {
        next.channel.rooms = rooms;
    }
    if let Some(ids) = managed {
        next.channel.managed_room_ids = ids;
    }
    if let Some(rows) = removable {
        next.channel.removable_rooms = rows;
    }
    if let Some(icon) = icon {
        next.channel.icon = icon;
    }
    if let Some(users) = users {
        next.users = users;
    }
    if let Some(sessions) = sessions {
        next.sessions = sessions;
    }
    if let Some(publications) = publications {
        next.publications = publications;
    }
    if let Some(pairs) = pairs {
        next.pairs = pairs;
    }
    if let Some(voice) = voice {
        next.voice = voice;
    }

    // Skip the common room suffix before materializing JSON. Keep the original
    // indices and let diff handle insertions and removals on complete lists.
    if old.channel.rooms.len() == new.channel.rooms.len() {
        while !old.channel.rooms.is_empty() && old.channel.rooms.last() == new.channel.rooms.last() {
            old.channel.rooms.pop();
            new.channel.rooms.pop();
        }
    }

    // Pausing one screen need not walk every viewer of every screen as JSON.
    // Only compare corresponding slots. A resized list may have a shifted tail.
    if old.publications.len() == new.publications.len() {
        for (a, b) in old.publications.iter_mut().zip(&mut new.publications) {
            take_same(&mut a.audience, &mut b.audience);
        }
    }
    Ok((serde_json::to_value(old)?, serde_json::to_value(new)?))
}

// On reconnect, only the changed session needs to become a JSON tree.
// Prove the rest of the snapshot is identical before narrowing the diff.
fn single_session_change(previous: &mut Snapshot, state: &Snapshot) -> Option<(usize, crate::wire::SessionInfo)> {
    if previous.sessions.len() != state.sessions.len() {
        return None;
    }
    let index = previous.sessions.iter().zip(&state.sessions).position(|(a, b)| a != b)?;
    let old = std::mem::replace(&mut previous.sessions[index], state.sessions[index].clone());
    if previous == state {
        return Some((index, old));
    }
    previous.sessions[index] = old;
    None
}

fn frame(last: Option<Box<Snapshot>>, state: &mut Snapshot) -> serde_json::Result<Option<String>> {
    let previous = last.filter(|s| s.channel.id == state.channel.id);
    if previous.as_deref() == Some(state) {
        return Ok(None);
    }
    let full = serde_json::to_string(&Patch {
        patch: [Op::Replace {
            path: String::new(),
            value: &*state,
        }],
    })?;
    // Even a tiny change can grow the reconstructed snapshot past the wire limit.
    if full.len() > CHANNEL_MESSAGE_BYTES
        && serde_json::to_vec(state)?.len() > CHANNEL_MESSAGE_BYTES
    {
        return Err(serde::ser::Error::custom(
            "expanded channel state too large",
        ));
    }
    let Some(mut previous) = previous else {
        return Ok(Some(full));
    };
    let (old, new, path) = if let Some((i, old)) = single_session_change(&mut previous, state) {
        (serde_json::to_value(old)?, serde_json::to_value(&state.sessions[i])?, format!("/sessions/{i}"))
    } else {
        let (old, new) = changed_fields(previous, state)?;
        (old, new, String::new())
    };
    let mut ops = Vec::new();
    diff(&old, &new, &path, &mut ops);
    if ops.is_empty() {
        return Ok(None);
    }
    let delta = serde_json::to_string(&Patch { patch: ops })?;
    Ok(Some(if delta.len() < full.len() {
        delta
    } else {
        full
    }))
}

fn diff<'a>(old: &Value, new: &'a Value, path: &str, ops: &mut Vec<Op<'a>>) {
    match (old, new) {
        (Value::Object(a), Value::Object(b)) => {
            // Never ask a browser to traverse a prototype property.
            if ["__proto__", "prototype", "constructor"]
                .iter()
                .any(|k| a.get(*k) != b.get(*k))
            {
                ops.push(Op::Replace {
                    path: path.to_owned(),
                    value: new,
                });
                return;
            }
            let child = |key: &str| format!("{path}/{}", key.replace('~', "~0").replace('/', "~1"));
            for key in a.keys().filter(|key| !b.contains_key(*key)) {
                ops.push(Op::Remove { path: child(key) });
            }
            for (key, value) in b {
                match a.get(key) {
                    None => ops.push(Op::Add {
                        path: child(key),
                        value,
                    }),
                    Some(previous) if previous != value => diff(previous, value, &child(key), ops),
                    _ => {}
                }
            }
        }
        (Value::Array(a), Value::Array(b)) => {
            // Skip a common tail as well as the prefix. Inserting or removing one
            // member should not rewrite the rest of the directory.
            let prefix = a.iter().zip(b).take_while(|(x, y)| x == y).count();
            let suffix = a[prefix..]
                .iter()
                .rev()
                .zip(b[prefix..].iter().rev())
                .take_while(|(x, y)| x == y)
                .count();
            let end = a.len().min(b.len()) - suffix;
            for i in prefix..end {
                if a[i] != b[i] {
                    diff(&a[i], &b[i], &format!("{path}/{i}"), ops);
                }
            }
            for i in (end..a.len() - suffix).rev() {
                ops.push(Op::Remove {
                    path: format!("{path}/{i}"),
                });
            }
            for i in end..b.len() - suffix {
                ops.push(Op::Add {
                    path: format!("{path}/{i}"),
                    value: &b[i],
                });
            }
        }
        _ => ops.push(Op::Replace {
            path: path.to_owned(),
            value: new,
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn management_lists_are_skipped_only_when_their_projections_match() {
        let mut owner =
            crate::channel::Channel::new("owner".into(), vec![]).snapshot(uuid::Uuid::nil());
        owner.channel.managed_room_ids = vec!["a".into(), "b".into()];
        owner
            .channel
            .removable_rooms
            .push(crate::wire::RemovableRoom {
                id: "b".into(),
                name: Some("Offline".into()),
                icon: None,
            });
        let mut renamed = owner.clone();
        renamed.channel.name = "Renamed".into();
        let (old, new) = changed_fields(Box::new(owner.clone()), &mut renamed).unwrap();
        for channel in [&old["channel"], &new["channel"]] {
            assert!(channel.get("managedRoomIds").is_none());
            assert!(channel.get("removableRooms").is_none());
        }

        let mut changed = renamed.clone();
        changed.channel.managed_room_ids.remove(0);
        changed.channel.removable_rooms[0].name = None;
        let mut hidden = changed.clone();
        hidden.channel.managed_room_ids.clear();
        hidden.channel.removable_rooms.clear();
        for (before, after) in [
            (&owner, &renamed),
            (&renamed, &changed),
            (&changed, &hidden),
            (&hidden, &owner),
        ] {
            let mut ops = Vec::new();
            let full = serde_json::to_value(after).unwrap();
            diff(&serde_json::to_value(before).unwrap(), &full, "", &mut ops);
            let expected = serde_json::to_string(&Patch { patch: ops }).unwrap();
            let mut next = after.clone();
            assert_eq!(
                frame(Some(Box::new(before.clone())), &mut next).unwrap(),
                Some(expected)
            );
            assert!(
                &next == after,
                "a patch must preserve the complete next baseline"
            );
        }
    }

    #[test]
    fn unrelated_edits_preserve_the_next_member_and_media_baseline() {
        use crate::wire::{Kind, PairInfo, PublicationInfo, SessionInfo, UserSummary, VoiceInfo};
        use uuid::Uuid;
        let id = Uuid::from_u128;
        let mut original = crate::channel::Channel::new("owner".into(), vec![]).snapshot(Uuid::nil());
        original.users.push(UserSummary {
            id: id(1), name: "Friend".into(), version: "1".into(), unlisted: false,
        });
        original.sessions.push(SessionInfo {
            id: id(2), user_id: id(1), online: true, helper_session_id: None, version: crate::PRODUCT_VERSION,
        });
        original.pairs.push(PairInfo {
            id: id(3), peer_id: id(2), rooms: vec!["room".into()], incoming: vec![], outgoing: vec![],
            udp_preparation: None, can_receive_video_layers: false, can_receive_large_h264: false,
        });
        original.publications.push(PublicationInfo {
            id: id(4), session_id: id(2), user_id: id(1), room_id: "room".into(),
            screen: None, kind: Kind::Voice, audience: vec![], paused: false, video_settings: None,
        });
        original.voice.push(VoiceInfo {
            session_id: id(2), room_id: "room".into(), muted: false, deafened: false,
        });
        let mut renamed = original.clone();
        renamed.channel.name = "Renamed".into();
        let mut changed = renamed.clone();
        changed.users.last_mut().unwrap().name = "Changed".into();
        changed.sessions.last_mut().unwrap().online = false;
        changed.pairs.clear();
        changed.publications.clear();
        changed.voice.clear();
        let mut last = original.clone();
        for expected in [&renamed, &changed, &original] {
            let mut actual = expected.clone();
            let (old, new) = changed_fields(Box::new(last.clone()), &mut actual).unwrap();
            let operations = |a: &Value, b: &Value| {
                let mut ops = Vec::new();
                diff(a, b, "", &mut ops);
                serde_json::to_value(ops).unwrap()
            };
            assert_eq!(operations(&old, &new), operations(
                &serde_json::to_value(&last).unwrap(), &serde_json::to_value(expected).unwrap()));
            assert!(&actual == expected);
            last = actual;
        }
    }

    #[test]
    fn room_tail_is_skipped_only_in_the_scratch_snapshots() {
        use uuid::Uuid;
        let user = Uuid::from_u128(1);
        let mut base = crate::channel::Channel::new("owner".into(), vec![]).snapshot(Uuid::nil());
        let policy = crate::RoomState::new("room".into(), "Room".into(), Default::default(), user,
            crate::wire::RoomAccess::Public, false, None).unwrap();
        let room = crate::RoomRuntime::new(policy)
            .snapshot(crate::identity::Member { user_id: user }, user).unwrap().room;
        base.channel.rooms = (0..3).map(|i| {
            let mut row = room.clone();
            row.id = format!("room-{i}");
            row
        }).collect();

        let mut first = base.clone();
        first.channel.rooms[0].members = Some(vec![user]);
        let mut next = first.clone();
        let (old, new) = changed_fields(Box::new(base.clone()), &mut next).unwrap();
        for view in [&old, &new] {
            assert_eq!(view["channel"]["rooms"].as_array().unwrap().len(), 1);
        }
        assert!(next == first);

        let mut last = first.clone();
        last.channel.rooms[2].name.push('!');
        let mut swapped = last.clone();
        swapped.channel.rooms.swap(0, 1);
        let mut shorter = swapped.clone();
        shorter.channel.rooms.remove(0);
        let mut empty = shorter.clone();
        empty.channel.rooms.clear();
        for (before, after) in [
            (&base, &first), (&first, &last), (&last, &swapped),
            (&swapped, &shorter), (&shorter, &empty), (&empty, &empty),
        ] {
            for (a, b) in [(before, after), (after, before)] {
                let old = serde_json::to_value(a).unwrap();
                let new = serde_json::to_value(b).unwrap();
                let mut ops = Vec::new();
                diff(&old, &new, "", &mut ops);
                let expected = (!ops.is_empty()).then(|| serde_json::to_string(&Patch { patch: ops }).unwrap());
                let mut next = b.clone();
                assert_eq!(frame(Some(Box::new(a.clone())), &mut next).unwrap(), expected);
                assert!(&next == b);
            }
        }
    }

    #[test]
    fn paths_are_escaped_and_splices_preserve_a_common_tail() {
        let before = json!({"a~/b":[0,1,2,3]});
        let after = json!({"a~/b":[0,3]});
        let changes = |a: &Value, b: &Value| {
            let mut ops = Vec::new();
            diff(a, b, "", &mut ops);
            serde_json::to_value(ops).unwrap()
        };
        assert_eq!(
            changes(&before, &after),
            json!([
                {"op":"remove","path":"/a~0~1b/2"},{"op":"remove","path":"/a~0~1b/1"}
            ])
        );
        assert_eq!(
            changes(&after, &before),
            json!([
                {"op":"add","path":"/a~0~1b/1","value":1},{"op":"add","path":"/a~0~1b/2","value":2}
            ])
        );
        assert_eq!(
            changes(&json!([{}]), &json!([{"constructor":"x"}])),
            json!([{"op":"replace","path":"/0","value":{"constructor":"x"}}])
        );
    }

    #[test]
    fn session_edits_match_legacy_and_full_tree_diff_across_updates() {
        use crate::wire_images::SocketEncoder;
        use uuid::Uuid;

        let mut base = crate::channel::Channel::new("owner".into(), vec![]).snapshot(Uuid::nil());
        base.ice_servers.push(json!({"a~/b": "initial"}));
        for i in 1..=12 {
            base.sessions.push(crate::wire::SessionInfo {
                id: Uuid::from_u128(i), user_id: Uuid::from_u128(i + 20),
                online: false, helper_session_id: None, version: crate::PRODUCT_VERSION,
            });
        }
        let mut legacy = SocketEncoder::default();
        let mut modern = SocketEncoder { patch: Some(Baseline::default()), ..Default::default() };
        let mut prior = serde_json::to_value(&base).unwrap();
        let initial = Event::State { state: base.clone() };
        assert_eq!(legacy.encode(initial.clone()).unwrap(), Some(serde_json::to_string(&initial).unwrap()));
        let first = modern.encode(initial).unwrap().unwrap();
        assert_eq!(serde_json::from_str::<Value>(&first).unwrap()["patch"][0]["value"], prior);

        for i in [0, 5, 11] {
            for case in 0..9 {
                let mut changed = base.clone();
                changed.sessions[i].online = true;
                let other = (i + 1) % 12;
                match case {
                    0 => {}
                    1 => changed.sessions[i].helper_session_id = Some(base.sessions[other].id),
                    2 => changed.sessions[i].version.minor += 1,
                    3 => changed.sessions[other].online = true,
                    4 => changed.sessions.swap(i, other),
                    5 => changed.channel.name.push_str("漢字\n\"\\/~"),
                    6 => changed.ice_servers[0]["a~/b"] = json!("\t\"\\"),
                    7 => changed.invitation_origin = Some("https://example.invalid".into()),
                    _ => { changed.sessions.remove(other); }
                }
                for next in [&changed, &base] {
                    let event = Event::State { state: next.clone() };
                    assert_eq!(legacy.encode(event.clone()).unwrap(), Some(serde_json::to_string(&event).unwrap()));
                    let full = serde_json::to_value(next).unwrap();
                    let mut ops = Vec::new();
                    diff(&prior, &full, "", &mut ops);
                    let delta = serde_json::to_string(&Patch { patch: ops }).unwrap();
                    if case == 6 {
                        assert!(delta.contains("/iceServers/0/a~0~1b"));
                    }
                    // Removing the first row can make a root replacement smaller than an edit at every index.
                    let replacement = serde_json::to_string(&Patch {
                        patch: [Op::Replace { path: String::new(), value: next }],
                    }).unwrap();
                    let reference = if delta.len() < replacement.len() { delta } else { replacement };
                    assert_eq!(modern.encode(event.clone()).unwrap(), Some(reference), "row {i}, case {case}");
                    assert!(modern.encode(event).unwrap().is_none());
                    prior = full;
                }
            }
        }
    }
}
