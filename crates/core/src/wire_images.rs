//! Physical WebSocket image transfer. Domain state remains a complete Snapshot.
use crate::wire::{Event, Snapshot, CHANNEL_MESSAGE_BYTES};
use serde::Deserialize;
use serde_json::{Map, Value};
use std::collections::BTreeMap;

#[derive(Default)]
struct Images {
    site: Option<Value>,
    rooms: BTreeMap<String, Value>,
}

impl Images {
    fn from_snapshot(state: &Snapshot) -> Self {
        Self {
            site: Some(serde_json::to_value(&state.channel.icon).unwrap()),
            rooms: state
                .channel
                .rooms
                .iter()
                .filter(|room| room.available && room.reads() && room.reading)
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

#[derive(Default)]
pub struct StateImageEncoder(Images);

impl StateImageEncoder {
    /// The caller must close the socket after a failed write; the next socket starts fresh.
    pub fn encode(&mut self, event: &Event) -> Result<String, serde_json::Error> {
        let Some(state) = snapshot(event) else {
            return serde_json::to_string(event);
        };
        let previous = match event {
            Event::Welcome { .. } => &Images::default(),
            _ => &self.0,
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
