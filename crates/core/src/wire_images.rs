//! Per-WebSocket snapshot encoding. Domain state remains a complete Snapshot.
use crate::wire::{Command, Event, Snapshot, SnapshotForm, CHANNEL_MESSAGE_BYTES};
use serde::Deserialize;
use serde_json::{Map, Value};
use std::collections::BTreeMap;

mod patch;

#[derive(Default)]
struct Images {
    channel: Option<uuid::Uuid>,
    site: Option<Value>,
    rooms: BTreeMap<String, Value>,
}

impl Images {
    fn from_snapshot(state: &Snapshot) -> Self {
        Self {
            channel: Some(state.channel.id),
            site: Some(serde_json::to_value(&state.channel.icon).unwrap()),
            rooms: state
                .channel
                .rooms
                .iter()
                .filter(|room| room.shows_picture())
                .filter_map(|room| {
                    let picture = room.picture.as_ref()?;
                    Some((room.id.clone(), Value::String(picture.clone())))
                })
                .collect(),
        }
    }

    fn transform(&self, state: &mut Value, decode: bool) -> Result<(), &'static str> {
        let channel = state
            .get_mut("channel")
            .and_then(Value::as_object_mut)
            .ok_or("invalid_channel_event")?;
        field(
            channel,
            "icon",
            self.site.as_ref(),
            decode,
        )?;
        for room in channel
            .get_mut("rooms")
            .and_then(Value::as_array_mut)
            .ok_or("invalid_channel_event")?
        {
            let room = room.as_object_mut().ok_or("invalid_channel_event")?;
            let previous = room
                .get("id")
                .and_then(Value::as_str)
                .and_then(|id| self.rooms.get(id));
            let reads = room
                .get("can")
                .and_then(Value::as_array)
                .is_some_and(|names| names.iter().any(|name| name == "read"));
            let reading = reads
                && ["available", "reading"]
                    .iter()
                    .all(|flag| room.get(*flag).and_then(Value::as_bool) == Some(true));
            if !reading {
                room.remove("picture");
            }
            if decode {
                if reading && !room.contains_key("picture") {
                    if let Some(previous) = previous {
                        room.insert("picture".into(), previous.clone());
                    }
                }
            } else if let Some(previous) = previous {
                match room.get("picture") {
                    Some(picture) if picture == previous => {
                        room.remove("picture");
                    }
                    None => {
                        room.insert("picture".into(), Value::Null);
                    }
                    _ => {}
                }
            }
        }
        Ok(())
    }
}

fn field(
    object: &mut Map<String, Value>,
    name: &str,
    previous: Option<&Value>,
    decode: bool,
) -> Result<(), &'static str> {
    if decode {
        if !object.contains_key(name) {
            object.insert(
                name.into(),
                previous.ok_or("missing_identity_image")?.clone(),
            );
        }
    } else if object.get(name).is_some_and(|value| {
        Some(value) == previous && value.as_str().is_some_and(|s| s.starts_with("data:"))
    }) {
        object.remove(name);
    }
    Ok(())
}

fn snapshot(event: &Event) -> Option<&Snapshot> {
    match event {
        Event::Welcome { state, .. } | Event::State { state } => Some(state),
        _ => None,
    }
}

/// Each physical sender owns the baseline for its negotiated encoding.
#[derive(Default)]
pub struct SocketEncoder {
    patch: Option<patch::Baseline>,
    images: StateImageEncoder,
}

impl SocketEncoder {
    pub fn for_join(command: &Command) -> Self {
        let Command::Join { snapshot_form: SnapshotForm::Full, can_patch_state, .. } = command else {
            return Self::default();
        };
        Self {
            patch: can_patch_state.then(patch::Baseline::default),
            ..Self::default()
        }
    }

    pub fn patches_state(&self) -> bool {
        self.patch.is_some()
    }

    /// None means the visible view did not change. Close the socket after
    /// any encode or delivery failure, since the next update depends on it.
    pub fn encode(&mut self, event: Event) -> Result<Option<String>, serde_json::Error> {
        if let Some(patch) = &mut self.patch {
            return patch.encode(event);
        }
        self.images.encode(&event).map(Some)
    }
}

#[derive(Default)]
pub struct StateImageEncoder(Images);

impl StateImageEncoder {
    /// The caller must close the socket after a failed write; the next socket starts fresh.
    pub fn encode(&mut self, event: &Event) -> Result<String, serde_json::Error> {
        let Some(state) = snapshot(event) else {
            return serde_json::to_string(event);
        };
        let previous = match event {
            Event::State { .. } if self.0.channel == Some(state.channel.id) => &self.0,
            _ => &Images::default(),
        };
        // A previous room picture can require an explicit null even on an image-free frame.
        if previous.rooms.is_empty()
            && !state.channel.icon.starts_with("data:")
            && state.channel.rooms.iter().all(|room| room.picture.is_none())
        {
            self.0 = Images::default();
            return serde_json::to_string(event);
        }
        let mut value = serde_json::to_value(event)?;
        previous
            .transform(&mut value["state"], false)
            .expect("typed complete snapshot");
        self.0 = Images::from_snapshot(state);
        serde_json::to_string(&value)
    }
}

#[derive(Default)]
pub struct StateImageDecoder(Images);

impl StateImageDecoder {
    pub fn decode(&mut self, text: &str) -> Result<Event, &'static str> {
        let mut value: Value = serde_json::from_str(text).map_err(|_| "invalid_channel_event")?;
        match value.get("type").and_then(Value::as_str) {
            Some("welcome") => {
                let version = crate::ProductVersion::deserialize(&value)
                    .map_err(|_| "invalid_channel_event")?;
                if !version.is_compatible() {
                    return Ok(Event::IncompatibleVersion { version });
                }
                Images::default().transform(&mut value["state"], true)?;
            }
            Some("state") => {
                self.0.transform(&mut value["state"], true)?;
                if serde_json::to_vec(&value)
                    .map_err(|_| "invalid_channel_event")?
                    .len()
                    > CHANNEL_MESSAGE_BYTES
                {
                    return Err("message_too_large");
                }
            }
            _ => {}
        }
        let event: Event = serde_json::from_value(value).map_err(|_| "invalid_channel_event")?;
        // Never re-interpret a future picture handshake as ordinary SDP.
        if let Event::Signal { payload, .. } = &event {
            if payload.picture.as_ref().is_some_and(|p| p.state == crate::wire::PictureState::Unknown) {
                return Ok(Event::Unknown);
            }
        }
        if let Some(state) = snapshot(&event) {
            self.0 = Images::from_snapshot(state);
        }
        Ok(event)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        wire::Request, PRODUCT_VERSION,
        Authority,
    };
    use serde_json::json;
    use uuid::Uuid;

    fn welcome() -> Event {
        let mut core = Authority::new("owner".into(), vec![]).unwrap();
        core.handle(Uuid::new_v4(), Request::parse(&json!({"type":"join","major":PRODUCT_VERSION.major,"minor":PRODUCT_VERSION.minor,"canUsePeerTransport":false,"name":"Owner","ownerKey":"owner"}).to_string()).unwrap(), 0)
            .events.into_iter().find_map(|(_, event)| matches!(event, Event::Welcome { .. }).then_some(event)).unwrap()
    }

    fn frame(encoder: &mut SocketEncoder, event: Event) -> Value {
        serde_json::from_str(&encoder.encode(event).unwrap().unwrap()).unwrap()
    }

    fn patch_socket(form: &str) -> SocketEncoder {
        let join = json!({"type":"join", "major":PRODUCT_VERSION.major, "minor":0, "name":"Friend",
            "canPatchState":true, "snapshotForm":form});
        SocketEncoder::for_join(&Request::parse_first(&join.to_string()).ok().unwrap().command)
    }

    #[test]
    fn patches_follow_each_socket_and_restart_with_a_complete_visible_state() {
        let mut greeting = welcome();
        let Event::Welcome { state, .. } = &mut greeting else { panic!() };
        let user = state.users[0].id;
        let policy = crate::RoomState::new("room".into(), "Room".into(), Default::default(), user,
            crate::wire::RoomAccess::Public, false, None).unwrap();
        let mut room = crate::RoomRuntime::new(policy)
            .snapshot(crate::identity::Member { user_id: user }, user).unwrap().room;
        room.picture = Some("data:image/png;base64,QUJD".into());
        room.reading = false;
        state.channel.rooms.push(room);
        let mut state = state.clone();
        let mut a = patch_socket("full");
        let mut b = patch_socket("full");
        assert!(a.patches_state() && !patch_socket("conversation").patches_state());
        let update = |s: &Snapshot| Event::State { state: s.clone() };
        for encoder in [&mut a, &mut b] {
            let initial = frame(encoder, greeting.clone());
            assert!(initial["state"]["channel"]["rooms"][0].get("picture").is_none());
            assert!(initial["state"]["users"].is_array());
            assert!(encoder.encode(update(&state)).unwrap().is_none());
        }
        state.channel.rooms[0].reading = true;
        let picture = "/channel/rooms/0/picture";
        let first = frame(&mut a, update(&state));
        assert_eq!(first["type"], "state_patch");
        assert!(first["patch"].as_array().unwrap().contains(
            &json!({"op":"add","path":picture,"value":state.channel.rooms[0].picture})));
        state.channel.rooms[0].available = false;
        let denied = frame(&mut a, update(&state));
        assert!(denied["patch"].as_array().unwrap().contains(&json!({"op":"remove","path":picture})));
        assert!(!denied.to_string().contains("base64"));
        state.channel.rooms[0].available = true;
        assert_eq!(first, frame(&mut b, update(&state)));
        state.channel.rooms[0].picture = None;
        assert_eq!(frame(&mut b, update(&state))["patch"], json!([{"op":"remove","path":picture}]));
        state.users[0].name = "Renamed".into();
        assert_eq!(frame(&mut b, update(&state))["patch"], json!([{"op":"replace","path":"/users/0/name","value":"Renamed"}]));
        // The nonempty room directory skipped by the rename stays in this socket's baseline.
        assert!(b.encode(update(&state)).unwrap().is_none());
        state.channel.rooms.clear();
        assert_eq!(frame(&mut b, update(&state))["patch"], json!([{"op":"remove","path":"/channel/rooms/0"}]));
        state.channel.id = Uuid::new_v4();
        assert_eq!(frame(&mut b, update(&state))["patch"], json!([{"op":"replace","path":"","value":state}]));
        assert!(b.encode(update(&state)).unwrap().is_none());
        assert_eq!(frame(&mut b, greeting)["type"], "welcome");
    }

    #[test]
    fn a_large_patch_is_replaced_at_the_root_and_an_oversized_state_is_rejected() {
        let greeting = welcome();
        let mut state = snapshot(&greeting).unwrap().clone();
        let mut sender = patch_socket("full");
        frame(&mut sender, greeting);
        state.subscriptions = vec![Uuid::nil(); 128];
        let full = frame(&mut sender, Event::State { state: state.clone() });
        assert_eq!(full["patch"], json!([{"op":"replace","path":"","value":state}]));
        state.channel.icon = "x".repeat(CHANNEL_MESSAGE_BYTES);
        assert!(sender.encode(Event::State { state }).is_err());
    }

    #[test]
    fn full_frames_keep_members_and_scope_images_to_the_socket_and_channel() {
        let mut greeting = welcome();
        let Event::Welcome { state, .. } = &mut greeting else { panic!() };
        state.channel.icon = "data:image/png;base64,QUJD".to_owned();
        let mut state = state.clone();
        let mut first = SocketEncoder::default();
        let mut second = SocketEncoder::default();
        frame(&mut first, greeting.clone());
        frame(&mut second, greeting);
        let same = frame(&mut first, Event::State { state: state.clone() });
        assert_eq!(same["state"]["users"], json!(state.users));
        assert_eq!(same["state"]["sessions"], json!(state.sessions));
        assert!(same["state"]["channel"].get("icon").is_none());
        state.channel.icon = "data:image/png;base64,REVG".to_owned();
        let changed = frame(&mut first, Event::State { state: state.clone() });
        assert_eq!(changed["state"]["channel"]["icon"], state.channel.icon);
        state.channel.id = Uuid::new_v4();
        let different_channel = frame(&mut first, Event::State { state: state.clone() });
        assert_eq!(different_channel["state"]["channel"]["icon"], state.channel.icon);
        let independent = frame(&mut second, Event::State { state: state.clone() });
        assert_eq!(independent["state"]["channel"]["icon"], state.channel.icon);
        state.users[0].name = "Renamed".into();
        for encoder in [&mut first, &mut second] {
            let full = frame(encoder, Event::State { state: state.clone() });
            assert_eq!(full["state"]["users"][0]["name"], "Renamed");
            assert!(full["state"]["channel"].get("icon").is_none());
        }
    }

    #[test]
    fn unfamiliar_tasks_preserve_grants_and_never_start_an_ordinary_picture_exchange() {
        let id = Uuid::new_v4();
        let mut snapshot = serde_json::to_value(welcome()).unwrap();
        snapshot["state"]["linkedForwarding"] = json!({
            "appSessionId":id, "admitted":[], "wake":{},
            "screen":{"granted":[id], "checking":{"role":"future"}}
        });
        let mut decoder = StateImageDecoder::default();
        let Event::Welcome { state, .. } = decoder.decode(&snapshot.to_string()).unwrap() else { panic!() };
        let screen = state.linked_forwarding.unwrap().screen.unwrap();
        assert!(screen.granted.contains(&id));
        assert!(matches!(screen.checking, Some(crate::wire::ScreenCopyCheck::Unknown)));
        let signal = json!({"type":"signal","pairId":id,"payload":{
            "picture":{"flowId":id,"streamId":"screen","exchangeId":id,"state":"future"},
            "exchangeId":id,"description":{"type":"offer","sdp":"opaque"}
        }});
        assert!(matches!(decoder.decode(&signal.to_string()), Ok(Event::Unknown)));
        for request in [signal, json!({"type":"screen_copy_checked","checkId":id,"answer":{"kind":"future"}})] {
            assert_eq!(Request::parse(&request.to_string()).err(), Some((None, "unsupported")));
        }
        snapshot["state"]["linkedForwarding"]["screen"]["checking"] = json!({"role":"candidate"});
        assert!(decoder.decode(&snapshot.to_string()).is_err());
    }

    #[test]
    fn unfamiliar_udp_preparation_keeps_the_pair_without_granting_preparation() {
        use crate::wire::UdpPreparation;

        let mut frame = serde_json::to_value(welcome()).unwrap();
        let pair_id = Uuid::from_u128(1);
        frame["state"]["pairs"] = json!([{
            "id": pair_id, "peerId": Uuid::from_u128(2), "canReceiveVideoLayers": false, "rooms": ["friends"],
            "outgoing": [], "incoming": [],
        }]);
        let mut decoder = StateImageDecoder::default();
        for (preparation, expected) in [
            (json!(pair_id), Some(UdpPreparation(pair_id))),
            (json!("available"), None),
            (json!("future_method"), None),
            (Value::Null, None),
        ] {
            frame["state"]["pairs"][0]["udpPreparation"] = preparation;
            let event = decoder.decode(&frame.to_string()).unwrap();
            let pair = &snapshot(&event).unwrap().pairs[0];
            assert_eq!(pair.id, pair_id);
            assert_eq!(pair.rooms, ["friends"]);
            assert_eq!(pair.udp_preparation, expected);
            frame["type"] = json!("state");
        }
        for malformed in [json!(""), json!({"available": true})] {
            frame["state"]["pairs"][0]["udpPreparation"] = malformed;
            assert_eq!(decoder.decode(&frame.to_string()).err(), Some("invalid_channel_event"));
        }
    }

    #[test]
    fn incompatible_welcome_is_rejected_before_reading_its_state() {
        let full = serde_json::to_value(welcome()).unwrap();
        let mut previous = full.clone();
        previous["major"] = json!(PRODUCT_VERSION.major ^ 1);
        previous.as_object_mut().unwrap().remove("state");
        let mut missing = full;
        missing.as_object_mut().unwrap().remove("minor");
        missing.as_object_mut().unwrap().remove("state");
        assert!(matches!(
            StateImageDecoder::default().decode(&previous.to_string()),
            Ok(Event::IncompatibleVersion { version }) if version.major == (PRODUCT_VERSION.major ^ 1)
        ));
        assert_eq!(
            StateImageDecoder::default().decode(&missing.to_string()).err(),
            Some("invalid_channel_event")
        );
    }

    #[test]
    fn images_follow_frame_scope_and_subject_lifetime_without_changing_full_state() {
        use base64ct::{Base64, Encoding};

        let mut greeting = welcome();
        let Event::Welcome { state, self_profile, .. } = &mut greeting else {
            unreachable!()
        };
        let mut bytes = Base64::decode_vec("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==").unwrap();
        bytes.resize(crate::wire::IDENTITY_IMAGE_URL_BYTES, 0);
        let image = format!("data:image/png;base64,{}", Base64::encode_string(&bytes));
        assert!(Request::parse(&json!({"type":"update_domain", "icon":image}).to_string()).is_err());
        assert!(Request::parse(&json!({"type":"set_profile", "avatar":image}).to_string()).is_err());
        assert!(Request::parse(&json!({"type":"update_room", "roomId":"room", "picture":image}).to_string()).is_err());
        self_profile.avatar = Some(image.clone());
        let user = state.users[0].id;
        state.channel.icon = image.clone();
        let policy = crate::RoomState::new(
            "room".into(),
            "Room".into(),
            crate::wire::RoomIcon::default(),
            user,
            crate::wire::RoomAccess::Public,
            false,
            None,
        )
        .unwrap();
        let member = crate::identity::Member { user_id: user };
        let runtime = crate::RoomRuntime::new(policy);
        let mut projection = serde_json::to_value(runtime.projection(&Default::default(), user)).unwrap();
        projection["picture"] = json!(image);
        let projection: crate::host::RoomProjection = serde_json::from_value(projection).unwrap();
        let room = runtime.snapshot(member, user).unwrap().room;
        state.channel.rooms.push(room);
        state.channel.rooms[0].reading = true;
        state.channel.rooms[0].picture = projection.picture;
        let mut state = state.clone();
        let mut encoder = StateImageEncoder::default();
        let mut decoder = StateImageDecoder::default();
        let full = encoder.encode(&greeting).unwrap();
        decoder.decode(&full).unwrap();
        let mut invalid: Value = serde_json::from_str(&full).unwrap();
        invalid["state"]["channel"]["icon"] = json!("data:image/png;base64,PHN2Zz4=");
        assert_eq!(decoder.decode(&invalid.to_string()).err(), Some("invalid_channel_event"));
        let compact = encoder
            .encode(&Event::State {
                state: state.clone(),
            })
            .unwrap();
        let value: Value = serde_json::from_str(&compact).unwrap();
        assert!(value["state"]["users"][0].get("avatar").is_none());
        assert!(value["state"]["channel"].get("icon").is_none());
        assert_eq!(value["state"]["channel"]["rooms"][0]["icon"], "couch");
        assert!(value["state"]["channel"]["rooms"][0]
            .get("picture")
            .is_none());
        assert_eq!(
            serde_json::to_value(decoder.decode(&compact).unwrap()).unwrap()["state"],
            serde_json::to_value(&state).unwrap()
        );
        assert_eq!(
            StateImageDecoder::default().decode(&compact).err(),
            Some("missing_identity_image")
        );
        let mut new_subject = value.clone();
        new_subject["state"]["channel"]["rooms"][0]["id"] = json!(Uuid::new_v4());
        let new_subject = decoder.decode(&new_subject.to_string()).unwrap();
        assert!(snapshot(&new_subject).unwrap().channel.rooms[0]
            .picture
            .is_none());
        decoder.decode(&full).unwrap();
        assert!(decoder.decode(&compact).is_ok());
        let replacement = image.replace("HwAFgAI", "HwAFgAJ");
        state.channel.rooms[0].picture = Some(replacement);
        state.channel.icon = "star".to_owned();
        let changed = encoder
            .encode(&Event::State {
                state: state.clone(),
            })
            .unwrap();
        let changed_value: Value = serde_json::from_str(&changed).unwrap();
        assert!(changed_value["state"]["channel"]["rooms"][0]
            .get("picture")
            .is_some());
        assert_eq!(changed_value["state"]["channel"]["icon"], "star");
        decoder.decode(&changed).unwrap();
        for flag in ["reading", "authorized", "available", "picture"] {
            let mut without_access = state.clone();
            let room = &mut without_access.channel.rooms[0];
            match flag {
                "reading" => room.reading = false,
                "authorized" => room.can.clear(),
                "available" => room.available = false,
                _ => room.picture = None,
            }
            let without_access = Event::State {
                state: without_access,
            };
            let cleared = encoder.encode(&without_access).unwrap();
            let cleared_wire: Value = serde_json::from_str(&cleared).unwrap();
            assert_eq!(
                cleared_wire["state"]["channel"]["rooms"][0].get("picture"),
                Some(&Value::Null)
            );
            let event = decoder.decode(&cleared).unwrap();
            assert!(snapshot(&event).unwrap().channel.rooms[0].picture.is_none());

            let repeat = encoder.encode(&without_access).unwrap();
            let repeat_wire: Value = serde_json::from_str(&repeat).unwrap();
            assert!(repeat_wire["state"]["channel"]["rooms"][0]
                .get("picture")
                .is_none());
            decoder.decode(&repeat).unwrap();

            let restored = encoder
                .encode(&Event::State {
                    state: state.clone(),
                })
                .unwrap();
            let restored_wire: Value = serde_json::from_str(&restored).unwrap();
            assert!(restored_wire["state"]["channel"]["rooms"][0]["picture"].is_string());
            decoder.decode(&restored).unwrap();
        }
        state.users.clear();
        state.channel.rooms.clear();
        decoder
            .decode(&encoder.encode(&Event::State { state: state.clone() }).unwrap())
            .unwrap();
        assert!(decoder.0.rooms.is_empty());
        let returned = decoder.decode(&compact).unwrap();
        assert!(snapshot(&returned).unwrap().channel.rooms[0]
            .picture
            .is_none());
        // Reusing a site image after a built-in icon must send the image again.
        for icon in [image.as_str(), "star", image.as_str()] {
            state.channel.icon = icon.to_owned();
            let frame = encoder.encode(&Event::State { state: state.clone() }).unwrap();
            let restored = decoder.decode(&frame).unwrap();
            assert_eq!(snapshot(&restored).unwrap().channel.icon, icon);
        }
        // A new Welcome is complete even when sender and receiver objects are reused.
        decoder.decode(&encoder.encode(&greeting).unwrap()).unwrap();
        let mut invalid_welcome: Value = serde_json::from_str(&compact).unwrap();
        invalid_welcome["type"] = json!("welcome");
        invalid_welcome["major"] = json!(PRODUCT_VERSION.major);
        invalid_welcome["minor"] = json!(PRODUCT_VERSION.minor);
        assert_eq!(
            decoder.decode(&invalid_welcome.to_string()).err(),
            Some("missing_identity_image")
        );
    }
}
