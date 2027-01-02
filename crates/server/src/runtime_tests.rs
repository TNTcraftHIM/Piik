use super::*;
use crate::serve_server as serve;
use piik_core::RoomState;
use serde_json::{json, Value};

struct Endpoint {
    images: piik_core::wire_images::StateImageDecoder,
    id: Uuid,
    user: Uuid,
    session: Uuid,
    credential: String,
    events: mpsc::UnboundedReceiver<EventBatch>,
}

impl Endpoint {
    fn connect(hub: &mut Hub) -> Self {
        let id = Uuid::new_v4();
        let (events, queue) = mpsc::unbounded_channel();
        let (close, _) = watch::channel(false);
        hub.clients.insert(id, Client::new(events, close));
        Self {
            images: Default::default(),
            id,
            user: Uuid::nil(),
            session: Uuid::nil(),
            credential: String::new(),
            events: queue,
        }
    }

    fn join(hub: &mut Hub, key: &str) -> Self {
        let mut endpoint = Self::connect(hub);
        endpoint.request(
            hub,
            json!({"type":"join", "ownerKey":(key!="invite").then_some(key), "name":"Friend"}),
        );
        let welcome = endpoint
            .drain()
            .into_iter()
            .find(|event| event["type"] == "welcome")
            .unwrap();
        endpoint.user = Uuid::parse_str(
            welcome["state"]["sessions"]
                .as_array()
                .unwrap()
                .iter()
                .find(|session| session["id"] == welcome["sessionId"])
                .unwrap()["userId"]
                .as_str()
                .unwrap(),
        )
        .unwrap();
        endpoint.session = Uuid::parse_str(welcome["sessionId"].as_str().unwrap()).unwrap();
        endpoint.credential = welcome["credential"].as_str().unwrap().to_owned();
        endpoint
    }

    fn request(&self, hub: &mut Hub, mut command: Value) {
        if command["type"] == "join" {
            command["canUsePeerTransport"] = json!(true);
            command["major"] = json!(PRODUCT_VERSION.major);
            command["minor"] = json!(PRODUCT_VERSION.minor);
        }
        hub.request(self.id, Request::parse(&command.to_string()).unwrap());
    }

    fn take_events(&mut self) -> Vec<Event> {
        std::iter::from_fn(|| self.events.try_recv().ok()).flat_map(|batch| {
            batch.decode(&mut self.images)
        }).collect()
    }

    async fn until_request(&mut self, request: &str) -> Vec<Value> {
        let mut events = Vec::new();
        while !events.iter().any(|event: &Value| event["requestId"] == request) {
            let batch = tokio::time::timeout(Duration::from_secs(5), self.events.recv()).await.unwrap().unwrap();
            events.extend(batch.decode(&mut self.images).into_iter().map(|event| serde_json::to_value(event).unwrap()));
        }
        events
    }

    fn drain(&mut self) -> Vec<Value> {
        self.take_events().into_iter()
            .map(|event| serde_json::to_value(event).unwrap())
            .collect()
    }
}

#[test]
fn domain_keys_belong_to_its_data_and_old_checkpoints_remain_untouched() {
    let folder = tempfile::tempdir().unwrap();
    let open = |owner| Domain::open(folder.path(), Some(owner), "http://localhost".into(), None, vec![]);
    assert!(open("").err().unwrap().to_string().contains("PIIK_OWNER_KEY"));
    let domain = open("saved-owner").unwrap();
    let identity = domain.identity();
    drop(domain);
    let domain = open("different-owner").unwrap();
    assert_eq!(domain.identity(), identity);
    let old_checkpoint;
    {
        let mut hub = domain.hub.lock().unwrap();
        let owner = Endpoint::join(&mut hub, "saved-owner");
        assert_eq!(owner.user, identity.1);
        old_checkpoint = serde_json::to_value(hub.authority.export_state()).unwrap();
    }
    let in_flight = domain.hub.clone();
    drop(domain);
    let contender = Domain::open_with_options(
        folder.path(),
        Some("saved-owner"),
        "http://localhost".into(),
        None,
        vec![],
        RoomCreationPolicy::Ordinary,
        Some(HostingMode::Lightweight),
    );
    assert!(
        matches!(contender, Err(error) if error.to_string() == "This channel data directory is already in use")
    );
    drop(in_flight);
    for owner_seed in ["different-owner", ""] {
        let reopened = open(owner_seed).unwrap();
        assert_eq!(reopened.identity(), identity);
        assert_eq!(reopened.owner_key(), "saved-owner");
        let state =
            serde_json::to_value(reopened.hub.lock().unwrap().authority.export_state()).unwrap();
        assert!(state.get("access").is_none());
        assert!(state.get("passwordHash").is_none());
        let mut hub = reopened.hub.lock().unwrap();
        let owner = Endpoint::join(&mut hub, "saved-owner");
        assert_eq!(owner.user, identity.1);
        let mut rejected = Endpoint::connect(&mut hub);
        rejected.request(
            &mut hub,
            json!({"type":"join", "name":"Wrong seed", "ownerKey":"different-owner"}),
        );
        assert!(rejected
            .drain()
            .iter()
            .any(|event| event["type"] == "error"));
    }
    let path = folder.path().join("channel.sqlite");
    let db = rusqlite::Connection::open(&path).unwrap();
    let body: String = db.query_row("SELECT body FROM checkpoint", [], |row| row.get(0)).unwrap();
    let mut checkpoint: Value = serde_json::from_str(&body).unwrap();
    checkpoint["state"]["hostedRooms"]["studio"] = json!({"installation":null,"summary":{
        "id":"studio","name":"Studio","icon":"data:image/png;base64,iVBORw0KGgo=",
        "creatorId":identity.1,"access":"private","hidden":true,"hasPassword":false
    }});
    for unsupported in [old_checkpoint, checkpoint] {
        db.execute("UPDATE checkpoint SET body=?1", [unsupported.to_string()]).unwrap();
        let original = std::fs::read(&path).unwrap();
        assert!(open("saved-owner")
            .err()
            .unwrap()
            .to_string()
            .contains("unsupported_domain_checkpoint"));
        assert_eq!(std::fs::read(&path).unwrap(), original);
    }
    db.execute("DELETE FROM checkpoint", []).unwrap();
    assert!(open("saved-owner").err().unwrap().to_string().contains("invalid_storage_schema"));
    drop(db);
    folder.close().unwrap();
}

#[test]
fn app_rejects_a_hosted_channel_before_the_directory_upgrade() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("channel.sqlite");
    let mut authority = Authority::new("saved-owner".into(), vec![]).unwrap();
    authority.set_hosting_mode(HostingMode::Hosted);
    let db = rusqlite::Connection::open(&path).unwrap();
    db.execute_batch("CREATE TABLE checkpoint(id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL);
        CREATE TABLE domain_user(body TEXT NOT NULL, id TEXT AS (json_extract(body,'$.id')) UNIQUE NOT NULL);
        PRAGMA user_version=2;").unwrap();
    db.execute("INSERT INTO checkpoint VALUES(1,?1)", [serde_json::to_string(&authority.export_backup()).unwrap()]).unwrap();
    drop(db);
    let original = std::fs::read(&path).unwrap();
    let app = || Domain::open(folder.path(), Some("other-owner"), "http://localhost".into(), None, vec![]);
    assert_eq!(app().err().unwrap().to_string(), "hosted_channel_requires_server");
    assert_eq!(std::fs::read(&path).unwrap(), original);
    let server = Domain::open_with_options(
        folder.path(), Some("other-owner"), "http://localhost".into(), None, vec![],
        RoomCreationPolicy::Ordinary, Some(HostingMode::Lightweight),
    ).unwrap();
    assert_eq!(server.identity(), authority.identity());
    assert_eq!(server.owner_key(), "saved-owner");
    assert_eq!(server.hub.lock().unwrap().storage.schema_version().unwrap(), storage::DomainStorage::SCHEMA_VERSION);
    drop(server);
    assert_eq!(app().err().unwrap().to_string(), "hosted_channel_requires_server");
}

#[test]
fn previous_domain_sqlite_format_is_rejected_without_modification() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("channel.sqlite");
    let authority = Authority::new("old-owner".into(), vec![]).unwrap();
    drop(storage::Storage::open(&path).unwrap());
    rusqlite::Connection::open(&path).unwrap().execute(
        "INSERT INTO checkpoint(id,body) VALUES(1,?1)",
        [serde_json::to_string(&authority.export_backup()).unwrap()],
    ).unwrap();
    let original = std::fs::read(&path).unwrap();
    let result = Domain::open(directory.path(), Some("new-owner"), "http://localhost".into(), None, vec![]);
    assert!(result.err().unwrap().to_string().contains("unsupported_storage_version"));
    assert_eq!(std::fs::read(path).unwrap(), original);
}

#[test]
fn admission_retry_uses_the_successful_join_capability() {
    let folder = tempfile::tempdir().unwrap();
    let domain = Domain::open(folder.path(), Some("owner"), "http://localhost".into(), None, vec![]).unwrap();
    let mut hub = domain.hub.lock().unwrap();
    let db = rusqlite::Connection::open(folder.path().join("channel.sqlite")).unwrap();
    for patch in [true, false] {
        let mut guest = Endpoint::connect(&mut hub);
        db.execute_batch("CREATE TRIGGER reject_member BEFORE INSERT ON domain_user BEGIN SELECT RAISE(ABORT,'held'); END;").unwrap();
        guest.request(&mut hub, json!({"type":"join","name":"Guest","canPatchState":!patch}));
        assert_eq!(guest.drain(), [json!({"type":"error","code":"storage_failed"})]);
        db.execute_batch("DROP TRIGGER reject_member").unwrap();
        guest.request(&mut hub, json!({"type":"join","name":"Guest","canPatchState":patch}));
        assert!(guest.drain().iter().any(|e| e["type"] == "welcome"));
        assert_eq!(hub.clients[&guest.id].encoder.patches_state(), patch);
        guest.request(&mut hub, json!({"type":"join","name":"Guest","canPatchState":!patch}));
        assert_eq!(hub.clients[&guest.id].encoder.patches_state(), patch);
    }
}

#[test]
fn failed_admission_publishes_neither_a_user_nor_a_room_binding() {
    let folder = tempfile::tempdir().unwrap();
    let domain = Domain::open(folder.path(), Some("owner"), "http://localhost".into(), None, vec![]).unwrap();
    let mut hub = domain.hub.lock().unwrap();
    let mut owner = Endpoint::join(&mut hub, "owner");
    let db = rusqlite::Connection::open(folder.path().join("channel.sqlite")).unwrap();
    let initial = serde_json::to_value(hub.authority.export_backup()).unwrap();
    db.execute_batch("CREATE TRIGGER reject_member BEFORE INSERT ON domain_user BEGIN SELECT RAISE(ABORT,'held'); END;").unwrap();
    let mut guest = Endpoint::connect(&mut hub);
    guest.request(&mut hub, json!({"type":"join","name":"Guest"}));
    assert_eq!(guest.drain(), [json!({"type":"error","code":"storage_failed"})]);
    assert_eq!(hub.authority.session_for_connection(guest.id), None);
    assert!(owner.drain().is_empty());
    assert_eq!(serde_json::to_value(hub.authority.export_backup()).unwrap(), initial);
    assert_eq!(serde_json::to_value(hub.storage.load().unwrap().unwrap()).unwrap(), initial);
    db.execute_batch("DROP TRIGGER reject_member").unwrap();
    guest.request(&mut hub, json!({"type":"join","name":"Guest"}));
    assert!(guest.drain().iter().any(|e| e["type"] == "welcome"));
    owner.drain();

    guest.request(&mut hub, json!({"type":"create_room","requestId":"create",
        "room":{"name":"Studio","icon":"couch","access":"private","hidden":true}}));
    let room = guest.drain().into_iter().find(|e| e["requestId"] == "create").unwrap()["result"]["room"].clone();
    let id = room["id"].as_str().unwrap();
    owner.drain();
    let mut prior = serde_json::to_value(hub.authority.export_backup()).unwrap();
    assert!(prior["state"]["hostedRooms"].get(id).is_none());
    let mut registration = json!({"type":"host_register","requestId":"register","room":room,"installation":Uuid::new_v4()});
    let mut sync: Option<Value> = None;
    for (name, operation) in [("Studio", "INSERT"), ("Renamed", "UPDATE")] {
        registration["room"]["name"] = json!(name);
        db.execute_batch(&format!("CREATE TRIGGER reject_registration AFTER {operation} ON domain_room BEGIN SELECT RAISE(ABORT,'held'); END;")).unwrap();
        guest.request(&mut hub, registration.clone());
        assert_eq!(guest.drain(), [json!({"type":"reply","requestId":"register",
            "result":{"type":"error","code":"storage_failed"}})]);
        assert!(owner.drain().is_empty());
        assert_eq!(serde_json::to_value(hub.authority.export_backup()).unwrap(), prior);
        assert_eq!(serde_json::to_value(hub.storage.load().unwrap().unwrap()).unwrap(), prior);
        if let Some(input) = sync {
            // A response to the original sync must still match the live binding.
            guest.request(&mut hub, json!({"type":"host_unsupported","roomId":id,
                "bindingId":input["bindingId"],"revision":input["revision"]}));
            assert!(guest.drain().is_empty());
        }
        db.execute_batch("DROP TRIGGER reject_registration").unwrap();
        guest.request(&mut hub, registration.clone());
        let replies = guest.drain();
        assert!(replies.iter().any(|e| e["type"] == "host_bound"));
        assert_eq!(replies.last().unwrap()["result"]["type"], "done");
        sync = Some(replies.iter().find(|e| e["type"] == "host_input").unwrap()["input"].clone());
        owner.drain();
        prior = serde_json::to_value(hub.storage.load().unwrap().unwrap()).unwrap();
        assert_eq!(prior["state"]["hostedRooms"][id]["summary"]["name"], name);
        assert_eq!(prior, serde_json::to_value(hub.authority.export_backup()).unwrap());
    }
}

#[test]
fn failed_relisting_and_owner_credential_refresh_preserve_the_live_session() {
    let folder = tempfile::tempdir().unwrap();
    let domain = Domain::open(folder.path(), Some("owner"), "http://localhost".into(), None, vec![]).unwrap();
    let mut hub = domain.hub.lock().unwrap();
    let owner = Endpoint::join(&mut hub, "owner");
    let guest = Endpoint::join(&mut hub, "invite");
    guest.request(&mut hub, json!({"type":"leave"}));
    owner.request(&mut hub, json!({"type":"hide_offline_member","userId":guest.user}));

    // Restore with a new bootstrap key while the saved personal credential still works.
    let mut saved = hub.storage.load().unwrap().unwrap();
    saved.owner_key = "new-owner".into();
    hub.clients.clear();
    hub.authority = saved.into_authority(vec![]).unwrap();
    let Hub { authority, storage, .. } = &mut *hub;
    storage.replace(authority).unwrap();
    let mut live = Endpoint::connect(&mut hub);
    live.request(&mut hub, json!({"type":"join","name":"Friend","credential":owner.credential}));
    let session = live.drain().into_iter().find(|e| e["type"] == "welcome").unwrap()["sessionId"].clone();
    let db = rusqlite::Connection::open(folder.path().join("channel.sqlite")).unwrap();
    for join in [
        json!({"type":"join","name":"Friend","credential":guest.credential}),
        json!({"type":"join","name":"Friend","ownerKey":"new-owner","sessionId":session}),
    ] {
        let prior = serde_json::to_value(hub.storage.load().unwrap().unwrap()).unwrap();
        let mut next = Endpoint::connect(&mut hub);
        db.execute_batch("CREATE TRIGGER reject_update BEFORE UPDATE ON domain_user BEGIN SELECT RAISE(ABORT,'held'); END;").unwrap();
        next.request(&mut hub, join.clone());
        assert_eq!(next.drain(), [json!({"type":"error","code":"storage_failed"})]);
        assert!(live.drain().is_empty());
        assert_eq!(hub.authority.session_for_connection(next.id), None);
        assert_eq!(json!(hub.authority.session_for_connection(live.id)), session);
        assert!(hub.clients.contains_key(&live.id));
        assert!(hub.is_owner_credential(&owner.credential));
        assert_eq!(hub.authority.owner_name(), Some("Friend"));
        assert_eq!(serde_json::to_value(hub.storage.load().unwrap().unwrap()).unwrap(), prior);
        db.execute_batch("DROP TRIGGER reject_update").unwrap();
        next.request(&mut hub, join.clone());
        let welcome = next.drain().into_iter().find(|e| e["type"] == "welcome").unwrap();
        let committed = serde_json::to_value(hub.storage.load().unwrap().unwrap()).unwrap();
        assert_ne!(committed, prior);
        assert_eq!(committed, serde_json::to_value(hub.authority.export_backup()).unwrap());
        if join.get("ownerKey").is_some() {
            assert_eq!(welcome["sessionId"], session);
            assert!(!hub.authority.is_owner_credential(&owner.credential));
            assert!(hub.authority.is_owner_credential(welcome["credential"].as_str().unwrap()));
        } else {
            assert_eq!(welcome["credential"], guest.credential);
            let user = committed["state"]["users"].as_array().unwrap().iter()
                .find(|user| user["id"] == json!(guest.user)).unwrap();
            assert!(user.get("unlisted").is_none());
        }
        live.drain();
    }
    assert!(!hub.clients.contains_key(&live.id));
}

#[test]
fn profile_storage_failure_preserves_the_shared_user_until_commit_and_reopen() {
    let folder = tempfile::tempdir().unwrap();
    let domain = Domain::open(
        folder.path(),
        Some("owner"),
        "http://localhost".into(),
        None,
        vec![],
    )
    .unwrap();
    let avatar = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==";
    let user;
    let committed_profile;
    let read_profile = |hub: &mut Hub, endpoint: &mut Endpoint, user: Uuid| {
        endpoint.request(
            hub,
            json!({"type":"profiles","requestId":"read-profile","ids":[user]}),
        );
        endpoint
            .drain()
            .into_iter()
            .find(|event| event["type"] == "reply" && event["requestId"] == "read-profile")
            .unwrap()["result"]["profiles"][0]
            .clone()
    };
    {
        let mut hub = domain.hub.lock().unwrap();
        let mut owner = Endpoint::join(&mut hub, "owner");
        // The directory has been saved. Joining and editing a profile should
        // only touch member rows, even if directory writes are unavailable.
        let failure = rusqlite::Connection::open(folder.path().join("channel.sqlite")).unwrap();
        failure.execute_batch("CREATE TRIGGER reject_header BEFORE INSERT ON checkpoint BEGIN SELECT RAISE(ABORT,'held'); END;").unwrap();
        owner.request(&mut hub, json!({"type":"update_domain","name":"Rejected","requestId":"rename"}));
        assert!(owner.drain().iter().any(|event| event["requestId"] == "rename"
            && event["result"]["code"] == "storage_failed"));
        let mut observer = Endpoint::join(&mut hub, "invite");
        user = owner.user;
        owner.drain();
        observer.drain();
        let initial_profile = read_profile(&mut hub, &mut owner, user);
        let saved = serde_json::to_value(hub.storage.load().unwrap().unwrap()).unwrap();
        failure.execute_batch("CREATE TRIGGER reject_profile BEFORE UPDATE ON domain_user BEGIN SELECT RAISE(ABORT,'held'); END;").unwrap();
        owner.request(&mut hub, json!({"type":"set_profile", "name":"New profile", "avatar":avatar, "requestId":"profile"}));
        let failed = owner.drain();
        assert!(failed.iter().any(|event| event["type"] == "reply"
            && event["result"] == json!({"type":"error","code":"storage_failed"})
            && event["requestId"] == "profile"));
        assert!(!failed
            .iter()
            .any(|event| event["type"] == "state" || event["result"]["type"] == "done"));
        assert!(observer.drain().is_empty());
        assert_eq!(serde_json::to_value(hub.storage.load().unwrap().unwrap()).unwrap(), saved);
        assert_eq!(hub.authority.owner_name(), Some("Friend"));
        assert_eq!(read_profile(&mut hub, &mut observer, user), initial_profile);
        failure
            .execute_batch("DROP TRIGGER reject_profile")
            .unwrap();
        owner.request(&mut hub, json!({"type":"set_profile", "name":"New profile", "avatar":avatar, "requestId":"retry"}));
        assert!(owner
            .drain()
            .iter()
            .any(|event| event["type"] == "reply" && event["result"]["type"] == "done" && event["requestId"] == "retry"));
        let summary = observer
            .drain()
            .into_iter()
            .find_map(|event| {
                (event["type"] == "state").then(|| {
                    event["state"]["users"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .find(|entry| entry["id"] == user.to_string())
                        .unwrap()
                        .clone()
                })
            })
            .unwrap();
        assert_eq!(summary["name"], "New profile");
        assert!(summary.get("avatar").is_none());
        assert_ne!(summary["version"], initial_profile["version"]);
        committed_profile = read_profile(&mut hub, &mut observer, user);
        assert_eq!(committed_profile["name"], "New profile");
        assert_eq!(committed_profile["avatar"], avatar);
        assert_eq!(committed_profile["version"], summary["version"]);
        failure.execute_batch("DROP TRIGGER reject_header").unwrap();
    }
    drop(domain);
    let reopened =
        Domain::open(folder.path(), Some(""), "http://localhost".into(), None, vec![]).unwrap();
    let mut hub = reopened.hub.lock().unwrap();
    let mut owner = Endpoint::join(&mut hub, "owner");
    assert_eq!(owner.user, user);
    assert_eq!(read_profile(&mut hub, &mut owner, user), committed_profile);
    let saved = serde_json::to_value(hub.storage.load().unwrap().unwrap()).unwrap();
    assert!(saved["state"]["users"]
        .as_array()
        .unwrap()
        .iter()
        .any(|entry| entry["id"] == user.to_string()
            && entry["name"] == "New profile"
            && entry["avatar"] == avatar));
}

#[test]
fn domain_metadata_requires_owner_and_commits_before_broadcast_then_reopens() {
    let path = std::env::temp_dir().join(format!("piik-domain-metadata-{}.sqlite", Uuid::new_v4()));
    let authority = Authority::new("owner".into(), vec![]).unwrap();
    let identity = authority.identity();
    let mut hub = Hub {
        pressure: TurnPressure::default(),
        generation: 0,
        launch_tickets: BTreeMap::new(),
        _directory_owner: None,
        authority,
        clients: BTreeMap::new(),
        invitation: watch::channel(super::Invitation::None).0,
        identity: watch::channel(identity).0,
        room_commands: None,
        storage: storage::DomainStorage::open(&path).unwrap(),
    };
    hub.storage.save_header(&hub.authority).unwrap();
    let mut owner = Endpoint::join(&mut hub, "owner");
    let mut guest = Endpoint::join(&mut hub, "invite");
    owner.drain();
    let original = serde_json::to_value(hub.authority.export_state()).unwrap();
    let icon = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==";
    let update =
        json!({"type":"update_domain","name":"  Friends  ","icon":icon,"requestId":"metadata"});
    guest.request(&mut hub, update.clone());
    assert!(guest
        .drain()
        .iter()
        .any(|event| event == &json!({"type":"reply","requestId":"metadata","result":{"type":"error","code":"forbidden"}})));
    assert_eq!(
        serde_json::to_value(hub.authority.export_state()).unwrap(),
        original
    );
    let database = rusqlite::Connection::open(&path).unwrap();
    database.execute_batch("CREATE TRIGGER reject_metadata BEFORE UPDATE ON checkpoint BEGIN SELECT RAISE(ABORT,'disk full'); END;").unwrap();
    owner.request(&mut hub, update.clone());
    assert!(owner
        .drain()
        .iter()
        .any(|event| event == &json!({"type":"reply","requestId":"metadata","result":{"type":"error","code":"storage_failed"}})));
    assert!(
        guest.drain().is_empty(),
        "failed metadata must not broadcast"
    );
    assert_eq!(
        serde_json::to_value(hub.authority.export_state()).unwrap(),
        original
    );
    assert_eq!(
        serde_json::to_value(hub.storage.load().unwrap().unwrap()).unwrap()["state"],
        original
    );
    database
        .execute_batch("DROP TRIGGER reject_metadata;")
        .unwrap();
    owner.request(&mut hub, update);
    let state = guest
        .drain()
        .into_iter()
        .find(|event| event["type"] == "state")
        .unwrap();
    assert_eq!(state["state"]["channel"]["name"], "Friends");
    assert_eq!(state["state"]["channel"]["icon"], icon);
    assert!(state["state"]["channel"].get("hasPassword").is_none());
    let _: piik_core::wire::Snapshot =
        serde_json::from_value(state["state"].clone()).unwrap();
    drop(hub);
    let store = storage::DomainStorage::open(&path).unwrap();
    let mut restored = store.load().unwrap().unwrap()
        .into_authority(vec![])
        .unwrap();
    let saved = serde_json::to_value(restored.export_state()).unwrap();
    assert_eq!(saved["name"], "Friends");
    assert_eq!(saved["icon"], icon);
    assert!(saved.get("access").is_none());
    assert!(saved.get("passwordHash").is_none());
    let join=Request::parse(&json!({"type":"join","canUsePeerTransport":true,"major":PRODUCT_VERSION.major,"minor":PRODUCT_VERSION.minor,
        "name":"Visitor",}).to_string()).unwrap();
    assert!(restored
        .handle(Uuid::new_v4(), join, 1)
        .events
        .iter()
        .any(|(_, event)| matches!(event, Event::Welcome { .. })));
    drop(store);
    drop(database);
    std::fs::remove_file(path).unwrap();
}

#[test]
fn retired_or_closing_connections_cannot_execute_queued_requests() {
    let authority = Authority::new("owner".into(), vec![]).unwrap();
    let identity = authority.identity();
    let mut hub = Hub {
        pressure: TurnPressure::default(),
        generation: 0,
        launch_tickets: BTreeMap::new(),
        _directory_owner: None,
        authority,
        clients: BTreeMap::new(),
        invitation: watch::channel(super::Invitation::None).0,
        identity: watch::channel(identity).0,
        room_commands: None,
        storage: storage::DomainStorage::open(Path::new(":memory:")).unwrap(),
    };
    hub.storage.save_header(&hub.authority).unwrap();
    let mut active = Endpoint::join(&mut hub, "owner");
    let mut retired = Endpoint::join(&mut hub, "invite");
    retired.request(&mut hub, json!({"type":"leave","requestId":"leaving"}));
    assert!(!hub.clients.contains_key(&retired.id));
    assert!(retired
        .drain()
        .iter()
        .any(|event| event["type"] == "reply" && event["result"]["type"] == "done" && event["requestId"] == "leaving"));
    let saved = serde_json::to_value(hub.storage.load().unwrap().unwrap()).unwrap();
    retired.request(&mut hub, json!({"type":"join","name":"Late join"}));
    assert_eq!(
        serde_json::to_value(hub.storage.load().unwrap().unwrap()).unwrap(),
        saved
    );
    active.drain();
    active.request(
        &mut hub,
        json!({"type":"set_profile","avatar":null,"name":"Active"}),
    );
    let state = active
        .drain()
        .into_iter()
        .find(|event| event["type"] == "state")
        .unwrap();
    assert_eq!(
        state["state"]["sessions"].as_array().unwrap().len(),
        1,
        "a queued Join must not revive the departed connection"
    );

    let mut closing = Endpoint::join(&mut hub, "invite");
    // Keep the receiver alive, as the real writer does while flushing its queue.
    let close = hub.clients[&closing.id].output.close.subscribe();
    hub.clients[&closing.id].output.close.send(true).unwrap();
    assert!(*close.borrow());
    let saved = serde_json::to_value(hub.storage.load().unwrap().unwrap()).unwrap();
    closing.request(
        &mut hub,
        json!({"type":"set_profile","avatar":null,"name":"Closing command"}),
    );
    assert_eq!(
        serde_json::to_value(hub.storage.load().unwrap().unwrap()).unwrap(),
        saved
    );
    assert!(closing.drain().is_empty());
    active.drain();
    active.request(
        &mut hub,
        json!({"type":"set_profile","avatar":null,"name":"Still active","requestId":"active"}),
    );
    assert!(active
        .drain()
        .iter()
        .any(|event| event["type"] == "reply" && event["result"]["type"] == "done" && event["requestId"] == "active"));
}

fn complete_host_turn(
    hub: &mut Hub,
    endpoint: &mut Endpoint,
    host: &mut piik_core::host::RoomHost,
    room_store: &mut storage::Storage,
) -> piik_core::host::HostOutput {
    let input = endpoint.take_events().into_iter()
        .find_map(|event| match event {
            Event::HostInput { input, .. } => Some(input),
            _ => None,
        })
        .unwrap();
    let work = host.dispatch(input).unwrap();
    if let Some(policy) = work.policy {
        room_store.save(&policy).unwrap();
    }
    let history = work
        .history
        .as_ref()
        .map(|request| room_store.history(request).unwrap());
    let output = host.finish(history).unwrap();
    endpoint.request(
        hub,
        json!({"type":"host_output", "roomId":host.policy().id, "output":output}),
    );
    output
}

#[test]
fn directory_save_failure_cannot_restore_a_room_hosts_revoked_flows() {
    use piik_core::{
        host::{RoomHost, RoomResult},
        wire::{RoomAccess, VideoCeiling, VideoResolution},
        RoomState,
    };
    let directory_path =
        std::env::temp_dir().join(format!("piik-directory-failure-{}.sqlite", Uuid::new_v4()));
    let room_path =
        std::env::temp_dir().join(format!("piik-host-policy-{}.sqlite", Uuid::new_v4()));
    let directory_store = storage::DomainStorage::open(&directory_path).unwrap();
    let mut room_store = storage::Storage::open(&room_path).unwrap();
    let authority = Authority::new("owner".into(), vec![]).unwrap();
    let identity = authority.identity();
    let mut hub = Hub {
        pressure: TurnPressure::default(),
        generation: 0,
        launch_tickets: BTreeMap::new(),
        _directory_owner: None,
        authority,
        clients: BTreeMap::new(),
        storage: directory_store,
        invitation: watch::channel(super::Invitation::None).0,
        identity: watch::channel(identity).0,
        room_commands: None,
    };
    hub.storage.save_header(&hub.authority).unwrap();
    let mut operator = Endpoint::join(&mut hub, "owner");
    let mut viewer = Endpoint::join(&mut hub, "invite");
    let mut host = RoomHost::new(
        RoomState::new(
            "hosted".into(),
            "Hosted".into(),
            Default::default(),
            operator.user,
            RoomAccess::Public,
            false,
            None,
        )
        .unwrap(),
    );
    room_store.save(host.policy()).unwrap();
    operator.request(
        &mut hub,
        json!({"type":"admit_room", "room":host.summary()}),
    );
    let admitted_users = serde_json::to_value(hub.authority.export_state()).unwrap()["users"]
        .as_array()
        .unwrap()
        .len();
    operator.request(&mut hub, json!({"type":"accept_room_installation","roomId":host.policy().id,"installation":host.installation()}));
    operator.request(
        &mut hub,
        json!({"type":"host_register", "installation":host.installation(), "room":host.summary()}),
    );
    complete_host_turn(&mut hub, &mut operator, &mut host, &mut room_store);
    let publication = Uuid::new_v4();
    let ceiling = VideoCeiling {
        resolution: VideoResolution {
            width: 1280,
            height: 720,
        },
        max_framerate: 30.0,
        max_bitrate: 5_000_000,
    };
    operator.request(&mut hub, json!({"type":"publish", "publication":{"id":publication,"roomId":"hosted","kind":"screen","source":{"kind":"screen","name":null},"videoSettings":{"ceiling":ceiling,"degradationPreference":"balanced"}}}));
    let output = complete_host_turn(&mut hub, &mut operator, &mut host, &mut room_store);
    assert!(matches!(output.reply.unwrap().result, RoomResult::Done));
    viewer.request(
        &mut hub,
        json!({"type":"subscribe", "publicationId":publication, "enabled":true}),
    );
    complete_host_turn(&mut hub, &mut operator, &mut host, &mut room_store);
    let state = viewer
        .drain()
        .into_iter()
        .filter(|event| event["type"] == "state")
        .last()
        .unwrap();
    let pair = state["state"]["pairs"][0]["id"].clone();
    assert!(pair.is_string());
    for endpoint in [&mut operator, &mut viewer] {
        endpoint.request(
            &mut hub,
            json!({"type":"link_state","pairId":pair,"state":"connected"}),
        );
    }
    complete_host_turn(&mut hub, &mut operator, &mut host, &mut room_store);
    assert!(viewer.drain().iter().any(|event| event["type"] == "state"
        && event["state"]["pairs"]
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["incoming"]
                .as_array()
                .unwrap()
                .iter()
                .any(|flow| flow["publicationId"] == publication.to_string()))));
    operator.drain();
    let database = rusqlite::Connection::open(&directory_path).unwrap();
    database.execute_batch("CREATE TRIGGER reject_room BEFORE UPDATE ON domain_room BEGIN SELECT RAISE(ABORT,'metadata unavailable'); END;").unwrap();
    operator.request(&mut hub, json!({"type":"update_room","icon":"couch","roomId":"hosted","name":"Private","access":"private","hidden":false,"requestId":"make-private"}));
    complete_host_turn(&mut hub, &mut operator, &mut host, &mut room_store);
    assert!(
        room_store.load().unwrap().unwrap().access == RoomAccess::Private,
        "the real room store committed first"
    );
    assert_eq!(
        serde_json::to_value(hub.storage.load().unwrap().unwrap()).unwrap()["state"]["hostedRooms"]["hosted"]
            ["summary"]["access"],
        "public",
        "the directory checkpoint really failed"
    );
    let updates = viewer.drain();
    viewer.request(
        &mut hub,
        json!({"type":"signal", "pairId":pair,"payload":{},"requestId":"retired-path"}),
    );
    assert!(
        viewer
            .drain()
            .iter()
            .any(|event| event["type"] == "reply" && event["result"]["type"] == "done" && event["requestId"] == "retired-path"),
        "retired signaling is acknowledged without restoring its revoked path"
    );
    let private = updates
        .iter()
        .find(|event| event["type"] == "state")
        .expect("committed room revocation must reach clients despite directory failure");
    assert!(private["state"]["pairs"]
        .as_array()
        .unwrap()
        .iter()
        .all(|pair| ["rooms", "incoming", "outgoing"]
            .iter()
            .all(|field| pair[*field].as_array().unwrap().is_empty())));
    assert!(!private["state"]["channel"]["rooms"]
        .as_array()
        .unwrap()
        .iter()
        .find(|room| room["id"] == "hosted")
        .unwrap()["can"]
        .as_array()
        .is_some_and(|names| names.iter().any(|name| name == "read")));
    let result = operator.drain();
    assert!(result.iter().any(|event| event["type"] == "reply"
        && event["requestId"] == "make-private"
        && event["result"]["type"] == "done"));
    assert!(result.iter().any(|event| event["type"] == "error"
        && event["code"] == "directory_storage_failed"
        && event.get("requestId").is_none()));

    // Site identity commits first. A later room grant has only its room storage owner.
    operator.request(
        &mut hub,
        json!({"type":"room_invite","roomId":"hosted","requestId":"invite"}),
    );
    viewer.request(
        &mut hub,
        json!({"type":"profiles","requestId":"profile","ids":[operator.user]}),
    );
    let profile = viewer.drain();
    assert!(profile.iter().any(|event| event["type"] == "reply"
        && event["requestId"] == "profile" && event["result"]["type"] == "profiles"));
    complete_host_turn(&mut hub, &mut operator, &mut host, &mut room_store);
    let events = operator.drain();
    let mut replies = events.iter().filter(|event| event["type"] == "reply");
    let reply = replies.next().unwrap();
    assert!(replies.next().is_none(), "{events:?}");
    assert_eq!(reply["requestId"], "invite");
    assert_eq!(reply["roomId"], "hosted");
    assert_eq!(reply["result"]["type"], "invite");
    let invitation = reply["result"]["key"].clone();
    // Reading the persisted directory must not acknowledge the failed update.
    let stale = serde_json::to_value(hub.storage.load().unwrap().unwrap()).unwrap();
    assert_eq!(stale["state"]["hostedRooms"]["hosted"]["summary"]["access"], "public");
    let mut failed = Endpoint::connect(&mut hub);
    failed.request(
        &mut hub,
        json!({"type":"join","name":"New visitor"}),
    );
    assert!(failed
        .drain()
        .iter()
        .any(|event| event["code"] == "storage_failed"));
    assert_eq!(
        serde_json::to_value(hub.authority.export_state()).unwrap()["users"]
            .as_array()
            .unwrap()
            .len(),
        admitted_users
    );
    // If the room update now succeeds but the member write fails, neither
    // may commit. The next admission must still repair the stale directory.
    database.execute_batch("DROP TRIGGER reject_room;
        CREATE TRIGGER reject_member BEFORE INSERT ON domain_user
        BEGIN SELECT RAISE(ABORT,'member unavailable'); END;").unwrap();
    failed.request(&mut hub, json!({"type":"join","name":"New visitor"}));
    assert_eq!(failed.drain(), [json!({"type":"error","code":"storage_failed"})]);
    assert_eq!(hub.authority.session_for_connection(failed.id), None);
    assert_eq!(serde_json::to_value(hub.storage.load().unwrap().unwrap()).unwrap(), stale);
    database.execute_batch("DROP TRIGGER reject_member;").unwrap();
    let mut invited = Endpoint::join(&mut hub, "invite");
    let recovered = serde_json::to_value(hub.storage.load().unwrap().unwrap()).unwrap();
    assert_eq!(recovered["state"]["hostedRooms"]["hosted"]["summary"]["access"], "private");
    complete_host_turn(&mut hub, &mut operator, &mut host, &mut room_store);
    database.execute_batch("CREATE TRIGGER reject_checkpoint BEFORE UPDATE ON checkpoint BEGIN SELECT RAISE(ABORT,'metadata unavailable'); END;
        CREATE TRIGGER reject_room BEFORE UPDATE ON domain_room BEGIN SELECT RAISE(ABORT,'metadata unavailable'); END;").unwrap();
    invited.request(
        &mut hub,
        json!({"type":"enter_room","roomId":"hosted","inviteKey":invitation,"requestId":"entry"}),
    );
    complete_host_turn(&mut hub, &mut operator, &mut host, &mut room_store);
    assert!(invited
        .drain()
        .iter()
        .any(|event| event["type"] == "reply"
            && event["requestId"] == "entry"
            && event["result"]["type"] == "done"));
    assert!(host.policy().grants.contains(&invited.user));
    drop(database);
    drop(room_store);
    drop(hub);
    std::fs::remove_file(directory_path).unwrap();
    std::fs::remove_file(room_path).unwrap();
}

fn stored_turn(
    hub: &mut Hub,
    endpoint: &mut Endpoint,
    host: &mut piik_core::StoredRoomHost,
) -> Uuid {
    let input = endpoint.take_events().into_iter()
        .find_map(|event| {
            if let Event::HostInput { input, .. } = event {
                Some(input)
            } else {
                None
            }
        })
        .unwrap();
    let output = host.dispatch(input).unwrap();
    let binding = output.binding_id;
    endpoint.request(
        hub,
        json!({"type":"host_output", "roomId":host.policy().id, "output":output}),
    );
    binding
}

#[tokio::test]
async fn conversation_confirmation_keeps_healthy_readers_state_in_turn_order() {
    use piik_core::{
        conversation::{ConversationAddress, ConversationRecord, ConversationReply, ConversationPacket, WriterBody},
        history::StoredMessage,
        wire::{ChatMessage, RoomAccess},
        StoredRoomHost,
    };

    let folder = tempfile::tempdir().unwrap();
    let domain = Domain::open(
        folder.path(),
        Some("owner"),
        "http://localhost".into(),
        None,
        vec![],
    )
    .unwrap();
    let (mut host, mut reader, mut observer, confirmation, page, history, closing) = {
        let mut hub = domain.hub.lock().unwrap();
        let mut host = Endpoint::join(&mut hub, "owner");
        let mut reader = Endpoint::join(&mut hub, "invite");
        let mut observer = Endpoint::join(&mut hub, "invite");
        let leaving = Endpoint::join(&mut hub, "invite");
        let policy = RoomState::new(
            "living".into(),
            "Living".into(),
            Default::default(),
            host.user,
            RoomAccess::Public,
            false,
            None,
        )
        .unwrap();
        let mut room = StoredRoomHost::create(Path::new(":memory:"), policy).unwrap();
        host.request(&mut hub, json!({"type":"admit_room","room":room.summary()}));
        host.request(&mut hub, json!({"type":"accept_room_installation","roomId":room.policy().id,"installation":room.installation()}));
        host.request(
            &mut hub,
            json!({"type":"host_register","installation":room.installation(),"room":room.summary()}),
        );
        stored_turn(&mut hub, &mut host, &mut room);
        reader.request(
            &mut hub,
            json!({"type":"browse","roomId":"living","active":true}),
        );
        let binding = stored_turn(&mut hub, &mut host, &mut room);
        let history = ConversationPacket::from_message(&json!({
            "roomId":"living","bindingId":binding,"sender":reader.session,
            "recipient":host.session,"requestId":"history","command":{"type":"history","before":null}
        })).unwrap();
        let page = ConversationPacket::from_message(&json!({
            "roomId":"living","bindingId":binding,"sender":host.session,
            "recipient":reader.session,"requestId":"history",
            "record":{"type":"history_page","messages":[],"hasMore":false,"oldestSeq":null,"before":null}
        })).unwrap();
        let confirmation = ConversationReply {
            address: ConversationAddress {
                room_id: "living".into(),
                binding_id: binding,
                sender: host.session,
                recipient: reader.session,
                request_id: "chat".into(),
            },
            body: WriterBody::Record(ConversationRecord::Confirmed {
                inserted: true,
                message: StoredMessage {
                    message: ChatMessage {
                        edited_at: None,
                        id: Uuid::new_v4(),
                        seq: 1,
                        user_id: reader.user,
                        text: "Hello".into(),
                        time: 1,
                        attachments: vec![],
                        mentions: vec![],
                        reply: None,
                        inline_images: Default::default(),
                        archived_author_name: None,
                    },
                    reactions: Default::default(),
                },
            }),
        };
        let packet = ConversationPacket::from_message(&confirmation)
            .unwrap();
        // This session's grace period expires on the history request.
        let disconnected = hub.authority.disconnect(leaving.id, 0);
        hub.apply(disconnected);
        reader.drain();
        observer.drain();
        let closing = hub.clients[&reader.id].output.close.subscribe();
        (host, reader, observer, packet, page, history, closing)
    };

    let request = |packet| {
        Request::parse(&json!({"type":"conversation","packet":packet}).to_string()).unwrap()
    };
    dispatch_request(&domain, reader.id, request(history.clone())).await;
    let expiry = host.drain();
    assert!(expiry.iter().any(|event| event["type"] == "host_input"));
    assert!(expiry.iter().any(|event| event["type"] == "state"));
    assert_eq!(expiry.last().unwrap()["type"], "conversation");
    assert!(observer.drain().iter().any(|event| event["type"] == "state"));
    reader.drain();

    dispatch_request(&domain, host.id, request(confirmation)).await;
    assert!(!*closing.borrow());
    host.drain();
    let update = dispatch_request(&domain, observer.id, Request::parse(
        &json!({"type":"set_profile","avatar":null,"name":"Updated"}).to_string()).unwrap());
    update.await;
    let names: Vec<_> = observer.take_events().into_iter().filter_map(|event| match event {
        Event::State { state } => state.users.into_iter().find(|user| user.id == observer.user).map(|user| user.name),
        _ => None,
    }).collect();
    assert_eq!(names, ["Friend", "Updated"]);
    host.drain();
    let page_reply = dispatch_request(&domain, host.id, request(page));
    page_reply.await;
    // The writer is still in the registry while its socket drains previously accepted output.
    domain.hub.lock().unwrap().clients[&host.id].output.close.send_replace(true);
    dispatch_request(&domain, reader.id, request(history)).await;
    assert!(host.take_events().is_empty());
    assert!(reader.drain().iter().any(|event| event["type"] == "conversation"
        && event["packet"]["requestId"] == "history" && event["packet"]["record"]["type"] == "history_page"));
}

#[test]
fn room_peer_commit_owns_confirmation_retry_without_domain_checkpoint() {
    use piik_core::{
        conversation::{
            ConversationAddress, ConversationCommand, ConversationRequest, ConversationPacket,
        },
        history::HistoryResult,
        wire::RoomAccess,
        RoomState, StoredRoomHost,
    };
    let folder = tempfile::tempdir().unwrap();
    let state = Domain::open(folder.path(), Some("owner"), "http://localhost".into(), None, vec![]).unwrap();
    std::fs::create_dir_all(folder.path().join("rooms")).unwrap();
    let mut hub = state.hub.lock().unwrap();
    let mut sender = Endpoint::join(&mut hub, "owner");
    let reader = Endpoint::join(&mut hub, "invite");
    let mut rooms: Vec<_> = ["living", "quiet"]
        .into_iter()
        .map(|id| {
            let mut host = StoredRoomHost::create(
                &folder.path().join("rooms").join(format!("{id}.sqlite")),
                RoomState::new(
                    id.into(),
                    id.into(),
                    Default::default(),
                    sender.user,
                    RoomAccess::Public,
                    false,
                    None,
                )
                .unwrap(),
            )
            .unwrap();
            sender.request(
                &mut hub,
                json!({"type":"admit_room", "room":host.summary()}),
            );
            sender.request(&mut hub, json!({"type":"accept_room_installation","roomId":host.policy().id,"installation":host.installation()}));
            sender.request(
                &mut hub,
                json!({"type":"host_register", "installation":host.installation(), "room":host.summary()}),
            );
            let binding = stored_turn(&mut hub, &mut sender, &mut host);
            (host, binding)
        })
        .collect();
    reader.request(
        &mut hub,
        json!({"type":"browse", "roomId":"living", "active":true}),
    );
    stored_turn(&mut hub, &mut sender, &mut rooms[0].0);

    let sender_session = sender.session;
    let reader_session = reader.session;
    let peer = |host: &mut StoredRoomHost, binding, command| {
        let request = ConversationRequest {
            address: ConversationAddress {
                room_id: host.policy().id.clone(),
                binding_id: binding,
                sender: reader_session,
                recipient: sender_session,
                request_id: Uuid::new_v4().to_string(),
            },
            command,
        };
        host.dispatch_peer(&ConversationPacket::from_message(&request).unwrap(), now())
            .unwrap()
            .result
            .map(|result| match result {
                piik_core::conversation::ConversationResult::History(history) => history,
                _ => panic!("history result expected"),
            })
    };
    let chat = |text: &str| ConversationCommand::Chat {
        mentions: vec![],
        reply: None,
        inline_images: Default::default(),
        text: text.into(),
        nonce: "same-send".into(),
        attachments: vec![],
    };
    let room_db = rusqlite::Connection::open(folder.path().join("rooms/living.sqlite")).unwrap();
    room_db.execute_batch("CREATE TRIGGER reject_message BEFORE INSERT ON message BEGIN SELECT RAISE(ABORT,'disk full'); END;").unwrap();
    let binding = rooms[0].1;
    assert!(matches!(
        peer(&mut rooms[0].0, binding, chat("Hello")),
        Err("storage_failed")
    ));
    room_db
        .execute_batch("DROP TRIGGER reject_message;")
        .unwrap();
    let binding = rooms[0].1;
    let HistoryResult::Sent(original) = peer(&mut rooms[0].0, binding, chat("Hello")).unwrap()
    else {
        panic!("room confirmation")
    };
    assert!(original.inserted);
    assert_eq!(original.message.message.seq, 1);
    assert_eq!(rooms[0].0.current_readers(), vec![reader.session]);
    let domain_db = rusqlite::Connection::open(folder.path().join("channel.sqlite")).unwrap();
    domain_db.execute_batch("CREATE TRIGGER reject_checkpoint BEFORE UPDATE ON checkpoint BEGIN SELECT RAISE(ABORT,'metadata unavailable'); END;
        CREATE TRIGGER reject_room BEFORE UPDATE ON domain_room BEGIN SELECT RAISE(ABORT,'metadata unavailable'); END;").unwrap();
    let HistoryResult::Sent(retry) = peer(&mut rooms[0].0, binding, chat("Changed retry")).unwrap()
    else {
        panic!("room retry")
    };
    assert!(
        !retry.inserted,
        "a retry must not rebroadcast the saved message"
    );
    assert_eq!(
        serde_json::to_value(retry.message).unwrap(),
        serde_json::to_value(&original.message).unwrap()
    );
    let binding = rooms[1].1;
    let HistoryResult::Sent(other) = peer(&mut rooms[1].0, binding, chat("Other room")).unwrap()
    else {
        panic!("other room")
    };
    assert_eq!(other.message.message.seq, 1);
    assert_ne!(other.message.message.id, original.message.message.id);
    let binding = rooms[0].1;
    assert!(
        matches!(peer(&mut rooms[0].0, binding, ConversationCommand::History { before: None, parts: vec!["inlineImages".into()] }).unwrap(),
        HistoryResult::Page { messages, .. } if messages.len() == 1 && messages[0].message.id == original.message.message.id)
    );
    assert_eq!(
        domain_db
            .query_row("SELECT count(*) FROM sqlite_schema WHERE name='message'", [], |row| row
                .get::<_, u64>(0))
            .unwrap(),
        0
    );
    let (old, _) = rooms.remove(0);
    drop(old);
    let mut reopened = StoredRoomHost::open(&folder.path().join("rooms/living.sqlite")).unwrap();
    sender.request(
        &mut hub,
        json!({"type":"host_register", "installation":reopened.installation(), "room":reopened.summary()}),
    );
    let binding = stored_turn(&mut hub, &mut sender, &mut reopened);
    let HistoryResult::Sent(retry) =
        peer(&mut reopened, binding, chat("Retry after restart")).unwrap()
    else {
        panic!("retained room confirmation")
    };
    assert!(!retry.inserted);
    assert_eq!(
        serde_json::to_value(retry.message).unwrap(),
        serde_json::to_value(&original.message).unwrap()
    );
    assert!(
        matches!(peer(&mut reopened, binding, ConversationCommand::History { before: None, parts: vec!["inlineImages".into()] }).unwrap(),
        HistoryResult::Page { messages, .. } if messages.len() == 1 && messages[0].message.id == original.message.message.id)
    );
    drop(reopened);
    drop(domain_db);
    drop(room_db);
    drop(rooms);
    drop(hub);
    drop(state);
    folder.close().unwrap();
}

use futures_util::{SinkExt, StreamExt};
use piik_core::wire::Snapshot;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;
use tokio_tungstenite::{
    connect_async,
    tungstenite::{client::IntoClientRequest, Message},
    MaybeTlsStream, WebSocketStream,
};
type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

async fn event<S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin>(socket: &mut WebSocketStream<S>) -> Event {
    loop {
        match socket.next().await.unwrap().unwrap() {
            Message::Text(text) => return serde_json::from_str(&text).unwrap(),
            Message::Ping(bytes) => socket.send(Message::Pong(bytes)).await.unwrap(),
            other => panic!("unexpected socket event: {other:?}"),
        }
    }
}
async fn state_when(socket: &mut Socket, predicate: impl Fn(&Snapshot) -> bool) -> Snapshot {
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            match event(socket).await {
                Event::Welcome { state, .. } | Event::State { state } if predicate(&state) => {
                    return state
                }
                Event::Error { code, .. } | Event::Reply { result: ReplyResult::Error { code }, .. } => panic!("server command failed: {code}"),
                _ => {}
            }
        }
    })
    .await
    .expect("server room state")
}
async fn send_request<S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin>(socket: &mut WebSocketStream<S>, mut value: Value) {
    if value["type"] == "join" {
        value["canUsePeerTransport"] = json!(true);
        value["major"] = json!(PRODUCT_VERSION.major);
        value["minor"] = json!(PRODUCT_VERSION.minor);
    } else if value.get("requestId").is_none() {
        value["requestId"] = json!(Uuid::new_v4().to_string());
    }
    socket
        .send(Message::Text(value.to_string().into()))
        .await
        .unwrap();
}
async fn connect(address: std::net::SocketAddr, key: &str, name: &str) -> (Socket, Uuid, Snapshot) {
    let (socket, session, state, _) = connect_with_credential(address, key, name).await;
    (socket, session, state)
}
async fn connect_with_credential(
    address: std::net::SocketAddr,
    key: &str,
    name: &str,
) -> (Socket, Uuid, Snapshot, String) {
    join_with_credential(address, key, name, None).await
}
async fn join_with_credential(
    address: std::net::SocketAddr,
    key: &str,
    name: &str,
    credential: Option<&str>,
) -> (Socket, Uuid, Snapshot, String) {
    let mut socket = send_join(address, key, name, credential).await;
    let Event::Welcome {
        session_id,
        state,
        credential,
        ..
    } = event(&mut socket).await
    else {
        panic!("authenticated welcome")
    };
    (socket, session_id, state, credential)
}

async fn send_join(address: std::net::SocketAddr, key: &str, name: &str, credential: Option<&str>) -> Socket {
    let mut socket = open_socket(address).await;
    send_request(
        &mut socket,
        json!({"type":"join", "ownerKey":(key!="invite").then_some(key), "name":name, "credential":credential}),
    )
    .await;
    socket
}

async fn open_socket(address: std::net::SocketAddr) -> Socket {
    let mut request = format!("ws://{address}/channel")
        .into_client_request()
        .unwrap();
    request
        .headers_mut()
        .insert("Origin", "http://localhost".parse().unwrap());
    connect_async(request).await.unwrap().0
}

#[tokio::test]
async fn snapshot_encoding_follows_the_physical_socket_across_resume() {
    async fn packet(socket: &mut Socket, kind: &str) -> Value {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                match socket.next().await.unwrap().unwrap() {
                    Message::Text(text) => {
                        let frame: Value = serde_json::from_str(&text).unwrap();
                        assert_ne!(frame["type"], "error");
                        if frame["type"] == kind { return frame; }
                    }
                    Message::Ping(bytes) => socket.send(Message::Pong(bytes)).await.unwrap(),
                    _ => panic!("connection closed before {kind}"),
                }
            }
        }).await.expect("expected socket frame")
    }

    let dir = tempfile::tempdir().unwrap();
    let domain = Domain::open(dir.path(), Some("owner"), "http://localhost".into(), None, vec![]).unwrap();
    domain.set_standby_scope(piik_core::StandbyScope::Activity);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let (stop, stopped) = oneshot::channel();
    let service = tokio::spawn(domain.serve(listener, Router::new(), async { let _ = stopped.await; }));
    let (mut legacy, _, _) = connect(address, "invite", "Reader").await;
    let mut browser = open_socket(address).await;
    send_request(&mut browser, json!({"type":"join","name":"Owner","ownerKey":"owner","canReuseMembers":true})).await;
    let first = packet(&mut browser, "welcome").await;
    assert!(first["state"]["sessions"].is_array() && first["state"]["users"].is_array());
    let _ = packet(&mut legacy, "state").await;
    send_request(&mut browser, json!({"type":"update_domain","name":"New name"})).await;
    let full = packet(&mut browser, "state").await;
    assert!(full.get("reuseMembers").is_none());
    assert_eq!(full["state"]["channel"]["name"], "New name");
    assert_eq!(full["state"]["users"], first["state"]["users"]);
    assert_eq!(full["state"]["sessions"], first["state"]["sessions"]);
    let old = packet(&mut legacy, "state").await;
    assert!(old["state"]["users"].is_array() && old["state"]["sessions"].is_array());
    assert_eq!(old["state"]["channel"]["name"], "New name");
    send_request(&mut browser, json!({"type":"set_profile","name":"Renamed"})).await;
    let edited = packet(&mut browser, "state").await;
    assert!(edited["state"]["sessions"].is_array());
    assert!(edited["state"]["users"].as_array().unwrap().iter().any(|u| u["name"] == "Renamed"));

    let mut resumed = open_socket(address).await;
    send_request(&mut resumed, json!({"type":"join","name":"Owner","credential":first["credential"],
        "sessionId":first["sessionId"]})).await;
    let welcome = packet(&mut resumed, "welcome").await;
    assert_eq!(welcome["sessionId"], first["sessionId"]);
    assert_eq!(welcome["state"]["users"], edited["state"]["users"]);
    send_request(&mut resumed, json!({"type":"update_domain","name":"Another name"})).await;
    let changed = packet(&mut resumed, "state").await;
    assert_eq!(changed["state"]["channel"]["name"], "Another name");
    assert_eq!(changed["state"]["sessions"], welcome["state"]["sessions"]);
    // The next physical connection opts into patches despite the previous
    // generation using ordinary full frames. A reply must follow its change.
    let mut patch = open_socket(address).await;
    send_request(&mut patch, json!({"type":"join","name":"Owner","credential":first["credential"],
        "sessionId":first["sessionId"],"canPatchState":true})).await;
    let initial = packet(&mut patch, "welcome").await;
    assert_eq!(initial["state"]["channel"]["name"], "Another name");
    assert!(initial["state"]["users"].is_array() && initial["state"]["sessions"].is_array());
    send_request(&mut patch, json!({"type":"update_domain","name":"Final name","requestId":"rename"})).await;
    let change = packet(&mut patch, "state_patch").await;
    assert_eq!(change["patch"], json!([{"op":"replace","path":"/channel/name","value":"Final name"}]));
    assert_eq!(packet(&mut patch, "reply").await["requestId"], "rename");
    drop((legacy, browser, resumed, patch));
    stop.send(()).unwrap();
    tokio::time::timeout(Duration::from_secs(5), service).await.unwrap().unwrap().unwrap();
}

fn loopback_client() -> reqwest::Client {
    let _ = rustls::crypto::ring::default_provider().install_default();
    reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(10))
        .build()
        .unwrap()
}

async fn room_backup_http(
    address: std::net::SocketAddr,
    path: &str,
    credential: &str,
    upload: Option<Vec<u8>>,
) -> (u16, Vec<u8>) {
    let response = loopback_client()
        .request(
            if upload.is_some() {
                reqwest::Method::PUT
            } else {
                reqwest::Method::GET
            },
            format!("http://{address}{path}"),
        )
        .bearer_auth(credential)
        .header("Content-Type", "application/zip")
        .body(upload.unwrap_or_default())
        .send()
        .await
        .unwrap();
    (
        response.status().as_u16(),
        response.bytes().await.unwrap().to_vec(),
    )
}
async fn start_server(
    folder: &Path,
) -> (
    std::net::SocketAddr,
    oneshot::Sender<()>,
    tokio::task::JoinHandle<anyhow::Result<()>>,
    Arc<Mutex<Hub>>,
) {
    start_server_with_options(folder, RoomCreationPolicy::Ordinary, HostingMode::Lightweight).await
}

async fn start_server_with_options(
    folder: &Path,
    policy: RoomCreationPolicy,
    mode: HostingMode,
) -> (
    std::net::SocketAddr,
    oneshot::Sender<()>,
    tokio::task::JoinHandle<anyhow::Result<()>>,
    Arc<Mutex<Hub>>,
) {
    let state = Domain::open_with_options(
        folder,
        Some("owner"),
        "http://localhost".into(),
        None,
        vec![],
        policy,
        Some(mode),
    )
    .unwrap();
    let hub = state.hub.clone();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let (stop, stopped) = oneshot::channel();
    let folder = folder.to_owned();
    // A free TCP port does not reserve the same port for UDP in parallel tests.
    let udp = piik_native::peer::server_udp::ServerUdp::bind(&[(
        std::net::SocketAddr::new(address.ip(), 0),
        None,
    )])
    .unwrap();
    let task = tokio::spawn(serve(
        listener,
        state,
        folder,
        Router::new(),
        udp,
        Default::default(),
        async {
            let _ = stopped.await;
        },
    ));
    (address, stop, task, hub)
}

#[tokio::test]
async fn wildcard_listeners_host_native_rooms_and_retire_on_stop() {
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
    for (bind, dial) in [
        (
            IpAddr::V4(Ipv4Addr::UNSPECIFIED),
            IpAddr::V4(Ipv4Addr::LOCALHOST),
        ),
        (
            IpAddr::V6(Ipv6Addr::UNSPECIFIED),
            IpAddr::V6(Ipv6Addr::LOCALHOST),
        ),
    ] {
        let folder = tempfile::tempdir().unwrap();
        let domain = Domain::open(
            folder.path(),
            Some("owner"),
            "http://localhost".into(),
            None,
            vec![],
        )
        .unwrap();
        let listener = TcpListener::bind(SocketAddr::new(bind, 0)).await.unwrap();
        let bound = listener.local_addr().unwrap();
        assert!(bound.ip().is_unspecified());
        let address = SocketAddr::new(dial, bound.port());
        let udp = piik_native::peer::server_udp::ServerUdp::bind(&[(
            SocketAddr::new(dial, 0),
            None,
        )])
        .unwrap();
        let (stop, stopped) = oneshot::channel();
        let task = tokio::spawn(serve(
            listener,
            domain,
            folder.path().to_owned(),
            Router::new(),
            udp,
            Default::default(),
            async {
                let _ = stopped.await;
            },
        ));
        let (mut socket, own_session, initial) = connect(address, "owner", "Owner").await;
        let ready = |state: &Snapshot| {
            state.channel.rooms.len() == 3 && state.channel.rooms.iter().all(|room| room.available)
        };
        let state = if ready(&initial) {
            initial
        } else {
            state_when(&mut socket, ready).await
        };
        let host = state.channel.rooms[0]
            .delivery
            .as_ref()
            .unwrap()
            .host_session_id;
        assert_ne!(host, own_session);
        stop.send(()).unwrap();
        state_when(&mut socket, |state| {
            !state.sessions.iter().any(|session| session.id == host)
                && state.channel.rooms.iter().all(|room| !room.available)
        })
        .await;
        tokio::time::timeout(Duration::from_secs(10), task)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(
            TcpListener::bind(bound).await.is_ok(),
            "public listener must be released"
        );
    }
}

#[tokio::test]
async fn invitation_checks_do_not_wait_for_an_unrelated_commit() {
    let folder = tempfile::tempdir().unwrap();
    let invited = "https://invite.example";
    let domain = Domain::open(folder.path(), Some("owner"), "http://localhost".into(),
        Some(invited.into()), vec![]).unwrap();
    let (entered, ready) = oneshot::channel();
    let (finish, done) = std::sync::mpsc::channel();
    let worker = domain.clone();
    let task = tokio::spawn(async move {
        worker.turn(move |_| {
            entered.send(()).unwrap();
            done.recv_timeout(Duration::from_secs(5)).expect("origin reads waited for a commit");
        }).await;
    });
    ready.await.unwrap();
    assert!(domain.allows_origin(invited));
    assert!(!domain.allows_origin("https://elsewhere.example"));
    assert_eq!(domain.invitation_origin().as_deref(), Some(invited));
    finish.send(()).unwrap();
    task.await.unwrap();
    domain.set_invitation(super::Invitation::Preparing).unwrap();
    assert!(!domain.allows_origin(invited));
    assert!(domain.allows_origin(domain.origin()));
}

#[test]
fn an_invitation_that_changes_reaches_connected_sessions_and_closes_its_old_origin() {
    let folder = tempfile::tempdir().unwrap();
    let (first, second) = ("https://first.example", "https://second.example");
    let own = "http://localhost";
    let open = |invitation: Option<&str>| {
        Domain::open(&folder.path().join(invitation.unwrap_or("own").replace([':', '/'], "-")),
            Some("owner"), own.into(), invitation.map(str::to_owned), vec![]).unwrap()
    };
    let domain = open(Some(first));
    let mut owner = Endpoint::connect(&mut domain.hub.lock().unwrap());
    owner.request(&mut domain.hub.lock().unwrap(), json!({"type":"join", "ownerKey":"owner", "name":"Owner"}));
    let invited = |events: Vec<Value>| events.into_iter()
        .filter(|event| event["type"] == "welcome" || event["type"] == "state")
        .map(|event| event["state"]["invitationOrigin"].clone()).collect::<Vec<_>>();
    assert_eq!(invited(owner.drain()), [json!(first)]);
    assert!(domain.allows_origin(own) && domain.allows_origin(first));

    // None for now: every session is told, with no address in the place of the one that went.
    domain.set_invitation(super::Invitation::Preparing).unwrap();
    let preparing = owner.drain();
    assert!(preparing.iter().any(|event| event["state"]["invitationStatus"] == "preparing"));
    assert_eq!(invited(preparing), [Value::Null]);
    assert!(domain.allows_origin(own) && !domain.allows_origin(first));
    // Saying the same again says nothing.
    domain.set_invitation(super::Invitation::Preparing).unwrap();
    assert!(owner.drain().is_empty());

    domain.set_invitation(super::Invitation::Unavailable).unwrap();
    let failed = owner.drain();
    assert!(failed.iter().any(|event| event["state"]["invitationStatus"] == "unavailable"
        && event["state"]["invitationOrigin"].is_null()));
    domain.set_invitation(super::Invitation::Available(second.into())).unwrap();
    assert_eq!(invited(owner.drain()), [json!(second)]);
    assert!(domain.allows_origin(second) && !domain.allows_origin(first));
    assert!(domain.set_invitation(super::Invitation::Available("https://second.example/path".into())).is_err());

    // A site given no other address invites people to the one it is served at.
    let plain = open(None);
    let mut alone = Endpoint::connect(&mut plain.hub.lock().unwrap());
    alone.request(&mut plain.hub.lock().unwrap(), json!({"type":"join", "name":"Friend"}));
    assert_eq!(invited(alone.drain()), [json!(own)]);
}

#[tokio::test]
async fn http_and_https_share_a_domain_and_release_both_listeners_on_stop() {
    use crate::web::LanHttps;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let folder = tempfile::tempdir().unwrap();
    let http = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let http_address = http.local_addr().unwrap();
    assert!(LanHttps::bind(http_address.ip(), http_address.port())
        .await
        .is_err());
    let https = LanHttps::bind(std::net::Ipv6Addr::LOCALHOST.into(), 0).await.unwrap();
    let https_address = https.listener.local_addr().unwrap();
    let invitation = https.origin().to_owned();
    let fingerprint = https.fingerprint();
    let mut roots = rustls::RootCertStore::empty();
    roots.add(https.certificate.clone()).unwrap();
    let tls = Arc::new(
        rustls::ClientConfig::builder()
            .with_root_certificates(roots)
            .with_no_client_auth(),
    );
    let state = Domain::open(
        folder.path(),
        Some("owner"),
        "http://localhost".into(),
        Some(invitation.clone()),
        vec![],
    )
    .unwrap();
    let identity = state.identity().0;
    let (stop, stopped) = oneshot::channel();
    let task = tokio::spawn(
        state.serve_with_https(http, Some(https), Router::new(), async {
            let _ = stopped.await;
        }),
    );
    let (mut owner, _, initial) = connect(http_address, "owner", "Owner").await;
    assert_eq!(initial.channel.id, identity);
    let mut request = format!("wss://{https_address}/channel")
        .into_client_request()
        .unwrap();
    request
        .headers_mut()
        .insert("Origin", invitation.parse().unwrap());
    let (mut guest, _) = tokio_tungstenite::connect_async_tls_with_config(
        request,
        None,
        false,
        Some(tokio_tungstenite::Connector::Rustls(tls.clone())),
    )
    .await
    .unwrap();
    send_request(&mut guest, json!({"type":"join", "name":"LAN guest"})).await;
    let Event::Welcome { state, .. } = event(&mut guest).await else {
        panic!("authenticated HTTPS welcome")
    };
    assert_eq!(state.channel.id, identity);
    assert_eq!(state.sessions.len(), 2);
    assert_eq!(state.invitation_origin, Some(invitation));
    state_when(&mut owner, |state| state.sessions.len() == 2).await;

    // Trust only this runtime's exact certificate; verify its IP SAN and the
    // advertised fingerprint without changing system trust or skipping TLS.
    let mut stream = tokio_rustls::TlsConnector::from(tls)
        .connect(
            https_address.ip().into(),
            TcpStream::connect(https_address).await.unwrap(),
        )
        .await
        .unwrap();
    let served = &stream.get_ref().1.peer_certificates().unwrap()[0];
    let actual: String = ring::digest::digest(&ring::digest::SHA256, served.as_ref())
        .as_ref()
        .iter()
        .map(|byte| format!("{byte:02X}"))
        .collect();
    assert_eq!(actual, fingerprint);
    stream
        .write_all(
            b"GET /api/app-launcher HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        )
        .await
        .unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).await.unwrap();
    assert!(
        response.starts_with("HTTP/1.1 404"),
        "LAN entry cannot expose local approval routes"
    );
    drop(stream);

    stop.send(()).unwrap();
    tokio::time::timeout(Duration::from_secs(5), task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    for socket in [&mut owner, &mut guest] {
        tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(frame) = socket.next().await {
                if matches!(frame.unwrap(), Message::Close(_)) {
                    return;
                }
            }
        })
        .await
        .expect("both entries retire their actual WebSocket owners");
    }
    let _http = TcpListener::bind(http_address).await.unwrap();
    let _https = TcpListener::bind(https_address).await.unwrap();
    folder.close().unwrap();
}

#[tokio::test]
async fn joined_transport_notices_ignore_only_unknown_states_without_a_request_id() {
    async fn outcome(socket: &mut Socket) -> Event {
        loop {
            let frame = event(socket).await;
            if matches!(frame, Event::Error { .. } | Event::Reply { .. }) { return frame; }
        }
    }

    let folder = tempfile::tempdir().unwrap();
    let (address, stop, task, _) = start_server(folder.path()).await;
    tokio::time::timeout(Duration::from_secs(5), async {
        let (mut socket, _, _) = connect(address, "owner", "Owner").await;
        for kind in ["link_state", "flow_state"] {
            let mut report = json!({
                "type": kind, "pairId": Uuid::new_v4(), "flowId": Uuid::new_v4(), "state": "future_state",
            });
            let frame = Message::Text(report.to_string().into());
            let mut first = open_socket(address).await;
            first.send(frame.clone()).await.unwrap();
            assert!(matches!(event(&mut first).await, Event::Error { code, .. } if code == "unsupported"));

            // The next correlated reply must be the first outcome on the joined socket.
            socket.send(frame).await.unwrap();
            let mut correlated = report.clone();
            correlated["requestId"] = json!(kind);
            send_request(&mut socket, correlated).await;
            assert!(matches!(outcome(&mut socket).await, Event::Reply {
                request_id, result: ReplyResult::Error { code }, ..
            } if request_id == kind && code == "unsupported"));

            report["pairId"] = json!("invalid");
            socket.send(Message::Text(report.to_string().into())).await.unwrap();
            assert!(matches!(outcome(&mut socket).await, Event::Error { code, .. } if code == "invalid_request"));
        }
        socket.send(Message::Text(json!({"type":"future_command"}).to_string().into())).await.unwrap();
        assert!(matches!(outcome(&mut socket).await, Event::Error { code, .. } if code == "unsupported"));
    }).await.unwrap();
    stop.send(()).unwrap();
    task.await.unwrap().unwrap();
}

#[tokio::test]
async fn incompatible_major_leaves_launch_ticket_for_one_compatible_join() {
    let directory = tempfile::tempdir().unwrap();
    let origin = "http://localhost";
    let domain = Domain::open(directory.path(), None, origin.into(), None, vec![]).unwrap();
    let ticket = domain.launch_ticket();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let (stop, stopped) = oneshot::channel();
    let task = tokio::spawn(domain.serve(listener, Router::new(), async {
        let _ = stopped.await;
    }));

    let join = |version: piik_core::ProductVersion| {
        let ticket = ticket.clone();
        async move {
            let mut request = format!("ws://{address}/channel")
                .into_client_request().unwrap();
            request.headers_mut().insert("Origin", origin.parse().unwrap());
            let (mut socket, _) = connect_async(request).await.unwrap();
            socket.send(Message::Text(json!({
                "type": "join",
                "major": version.major,
                "minor": version.minor,
                "name": "Owner",
                "ownerKey": ticket,

            }).to_string().into())).await.unwrap();
            tokio::time::timeout(Duration::from_secs(5), event(&mut socket)).await.unwrap()
        }
    };
    let newer_major = piik_core::ProductVersion {
        major: PRODUCT_VERSION.major + 1,
        minor: 0,
    };
    assert!(matches!(join(newer_major).await, Event::IncompatibleVersion { version } if version == PRODUCT_VERSION));

    let mixed_minor = piik_core::ProductVersion {
        major: PRODUCT_VERSION.major,
        minor: PRODUCT_VERSION.minor + 1,
    };
    let Event::Welcome { version, state, session_id, self_profile, .. } = join(mixed_minor).await else {
        panic!("a matching major must redeem the original launch ticket");
    };
    assert_eq!(version, PRODUCT_VERSION);
    assert_eq!(state.channel.owner_id, Some(self_profile.id));
    assert_eq!(
        state.sessions.iter().find(|session| session.id == session_id).unwrap().version,
        mixed_minor,
    );
    assert!(matches!(join(PRODUCT_VERSION).await, Event::Error { code, .. } if code == "invalid_owner_key"));
    stop.send(()).unwrap();
    task.await.unwrap().unwrap();
}

#[tokio::test]
async fn invitation_origin_is_only_a_second_exact_http_entry() {
    let directory = tempfile::tempdir().unwrap();
    let folder = directory.path().join("site");
    let primary = "http://localhost";
    let invitation = "https://invite.example";
    let owner = Uuid::new_v4().to_string();
    assert!(Domain::open(&folder, Some(&owner), format!("{primary}/path"), None, vec![]).is_err());
    assert!(Domain::open(
        &folder,
        Some(&owner),
        primary.into(),
        Some("https://user@invite.example".into()),
        vec![]
    )
    .is_err());
    assert!(
        !folder.exists(),
        "invalid entry configuration cannot initialize domain data"
    );
    let state = Domain::open(
        &folder,
        Some(&owner),
        primary.into(),
        Some(invitation.into()),
        vec![],
    )
    .unwrap();
    assert_eq!(
        state.origin(),
        primary,
        "Native retains the primary connection origin"
    );
    let last_warning = state.last_origin_warning.clone();
    let identity = state.identity().0;
    let hub = state.hub.clone();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let (stop, stopped) = oneshot::channel();
    let task = tokio::spawn(state.serve(listener, Router::new(), async {
        let _ = stopped.await;
    }));
    let request = |origin: &str| {
        let mut request = format!("ws://{address}/channel")
            .into_client_request()
            .unwrap();
        request
            .headers_mut()
            .insert("Origin", origin.parse().unwrap());
        request
    };
    let mut sockets = Vec::new();
    for (origin, key) in [(primary, owner.as_str()), (invitation, "invite")] {
        let (mut socket, _) = connect_async(request(origin)).await.unwrap();
        send_request(
            &mut socket,
            json!({"type":"join", "ownerKey":(key!="invite").then_some(key), "name":"Entry user"}),
        )
        .await;
        let text = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                match socket.next().await.unwrap().unwrap() {
                    Message::Text(text) => break text,
                    Message::Ping(bytes) => socket.send(Message::Pong(bytes)).await.unwrap(),
                    other => panic!("unexpected entry event: {other:?}"),
                }
            }
        })
        .await
        .unwrap();
        let welcome: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(welcome["type"], "welcome");
        assert_eq!(welcome["state"]["invitationOrigin"], invitation);
        assert_eq!(welcome["state"]["channel"]["id"], identity.to_string());
        assert_eq!(
            welcome["state"]["sessions"].as_array().unwrap().len(),
            sockets.len() + 1,
            "both entries share the same admitted domain"
        );
        assert!(
            !text.contains(&owner),
            "the actual Welcome never exposes the owner key"
        );
        sockets.push(socket);
    }
    assert!(last_warning.lock().unwrap().is_none());
    let mut first = None;
    for _ in 0..2 {
        assert!(matches!(connect_async(request("https://stranger.example")).await,
            Err(tokio_tungstenite::tungstenite::Error::Http(response)) if response.status() == 403));
        let at = last_warning.lock().unwrap().unwrap();
        assert_eq!(*first.get_or_insert(at), at);
    }
    let checkpoint = hub
        .lock()
        .unwrap()
        .storage
        .load()
        .unwrap()
        .unwrap();
    assert!(
        !serde_json::to_string(&checkpoint).unwrap().contains(invitation),
        "the invitation address is not domain identity or room data"
    );
    stop.send(()).unwrap();
    tokio::time::timeout(Duration::from_secs(5), task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    drop(sockets);
    drop(hub);
    let restored = Domain::open(&folder, Some(&owner), primary.into(), None, vec![]).unwrap();
    assert_eq!(restored.identity().0, identity);
    {
        let mut hub = restored.hub.lock().unwrap();
        let mut probe = Endpoint::connect(&mut hub);
        probe.request(
            &mut hub,
            json!({"type":"join", "ownerKey":owner, "name":"Restored owner"}),
        );
        let welcome = probe
            .drain()
            .into_iter()
            .find(|event| event["type"] == "welcome")
            .unwrap();
        assert!(
            welcome.get("invitationOrigin").is_none(),
            "without an override Welcome keeps its existing shape"
        );
    }
    drop(restored);
    directory.close().unwrap();
}

#[tokio::test]
async fn websocket_history_crosses_the_bounded_queue_without_a_media_pair() {
    use piik_core::conversation::{
        ConversationAddress, ConversationCommand, ConversationRecord, ConversationReply,
        ConversationRequest, ConversationPacket,
    };
    let folder = tempfile::tempdir().unwrap();
    let (address, stop, task, _) = start_server(folder.path()).await;
    let (mut socket, session, initial) = connect(address, "owner", "Reader").await;
    let state = if initial
        .channel
        .rooms
        .iter()
        .any(|room| room.id == "living" && room.available)
    {
        initial
    } else {
        state_when(&mut socket, |state| {
            state
                .channel
                .rooms
                .iter()
                .any(|room| room.id == "living" && room.available)
        })
        .await
    };
    let delivery = state
        .channel
        .rooms
        .iter()
        .find(|room| room.id == "living")
        .unwrap()
        .delivery
        .clone()
        .unwrap();

    send_request(
        &mut socket,
        json!({"type":"browse", "roomId":"living", "active":true}),
    )
    .await;
    let state = state_when(&mut socket, |state| {
        state
            .channel
            .rooms
            .iter()
            .any(|room| room.id == "living" && room.reading)
    })
    .await;
    assert!(
        state.pairs.iter().all(|pair| pair.rooms.is_empty()
            && pair.incoming.is_empty()
            && pair.outgoing.is_empty()),
        "reading history requires no room data grant or media flow"
    );
    let (mut observer, observer_session, _) = connect(address, "invite", "Observer").await;
    send_request(
        &mut observer,
        json!({"type":"browse", "roomId":"living", "active":true}),
    )
    .await;
    state_when(&mut observer, |state| {
        state.channel.rooms.iter().any(|room| room.id == "living" && room.reading)
    })
    .await;

    for index in 0..50 {
        let request_id = format!("message-{index}");
        let packet = ConversationPacket::from_message(&ConversationRequest {
            address: ConversationAddress {
                room_id: "living".into(),
                binding_id: delivery.binding_id,
                sender: session,
                recipient: delivery.host_session_id,
                request_id: request_id.clone(),
            },
            command: ConversationCommand::Chat {
                mentions: vec![],
                reply: None,
                inline_images: Default::default(),
                text: format!("Saved message {index}"),
                nonce: request_id.clone(),
                attachments: vec![],
            },
        }).unwrap();
        send_request(&mut socket, json!({"type":"conversation", "packet":packet})).await;
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                match event(&mut socket).await {
                    Event::Conversation { packet } => {
                        let reply = serde_json::from_value::<ConversationReply>(serde_json::to_value(&packet).unwrap()).unwrap();
                        if reply.address.request_id == request_id
                            && matches!(reply.content(), ConversationRecord::Confirmed { .. })
                        {
                            break;
                        }
                    }
                    Event::Error { code, .. } | Event::Reply { result: ReplyResult::Error { code }, .. } => panic!("conversation failed: {code}"),
                    _ => {}
                }
            }
        })
        .await
        .unwrap();
        if index == 0 {
            let live = tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    if let Event::Conversation { packet } = event(&mut observer).await {
                        break serde_json::from_value::<ConversationReply>(serde_json::to_value(&packet).unwrap()).unwrap();
                    }
                }
            })
            .await
            .unwrap();
            assert_eq!(live.address.recipient, observer_session);
            assert_eq!(live.address.binding_id, delivery.binding_id);
            assert_eq!(live.address.request_id, request_id);
            assert!(matches!(live.content(), ConversationRecord::LiveMessage { message } if message.seq == 1));
            observer.close(None).await.unwrap();
        }
    }
    let packet = ConversationPacket::from_message(&ConversationRequest {
        address: ConversationAddress {
            room_id: "living".into(),
            binding_id: delivery.binding_id,
            sender: session,
            recipient: delivery.host_session_id,
            request_id: "page".into(),
        },
        command: ConversationCommand::History { before: None, parts: vec!["inlineImages".into()] },
    }).unwrap();
    send_request(&mut socket, json!({"type":"conversation", "packet":packet})).await;
    let (mut messages, mut frames) = (0, 0);
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            match event(&mut socket).await {
                Event::Conversation { packet } => {
                    let reply = serde_json::from_value::<ConversationReply>(serde_json::to_value(&packet).unwrap()).unwrap();
                    if reply.address.request_id != "page" {
                        continue;
                    }
                    frames += 1;
                    match reply.content() {
                        ConversationRecord::HistoryPage { messages: rows, .. } => {
                            messages = rows.len();
                            assert_eq!(messages, 50);
                            break;
                        }
                        _ => panic!("unexpected history record"),
                    }
                }
                Event::Error { code, .. } | Event::Reply { result: ReplyResult::Error { code }, .. } => panic!("history failed: {code}"),
                _ => {}
            }
        }
    })
    .await
    .unwrap();
    assert_eq!((frames, messages), (1, 50));
    send_request(
        &mut socket,
        json!({"type":"set_profile","avatar":null, "name":"Still connected"}),
    )
    .await;
    state_when(&mut socket, |state| {
        state
            .users
            .iter()
            .any(|user| user.name == "Still connected")
    })
    .await;
    socket.close(None).await.unwrap();
    stop.send(()).unwrap();
    task.await.unwrap().unwrap();
}

#[tokio::test]
async fn service_hosts_three_rooms_as_one_native_endpoint_and_releases_them_on_restart() {
    use piik_core::{wire::RoomAccess, StoredRoomHost};
    let folder = tempfile::tempdir().unwrap();
    let (address, stop, task, hub) = start_server(folder.path()).await;
    let (mut admin, admin_session, initial) = connect(address, "owner", "Owner renamed").await;
    let ready = |state: &Snapshot| {
        state.channel.rooms.len() == 3 && state.channel.rooms.iter().all(|room| room.available)
    };
    let initial = if ready(&initial) {
        initial
    } else {
        state_when(&mut admin, ready).await
    };
    let native = initial.channel.rooms[0]
        .delivery
        .as_ref()
        .unwrap()
        .host_session_id;
    assert_ne!(
        native, admin_session,
        "the administrator page is not the Native endpoint"
    );
    assert!(initial.channel.rooms.iter().all(|room| room
        .delivery
        .as_ref()
        .unwrap()
        .host_session_id
        == native));
    let query = json!({"type":"room_topology", "roomId":"living", "requestId":"topology"});
    let checkpoint = serde_json::to_value(hub.lock().unwrap().authority.export_backup()).unwrap();
    admin
        .send(Message::Text(query.to_string().into()))
        .await
        .unwrap();
    let topology = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Event::Reply {
                request_id,
                result: ReplyResult::Topology { topology },
                ..
            } = event(&mut admin).await
            {
                assert_eq!(request_id, "topology");
                break topology;
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(
        topology.binding_id,
        initial.channel.rooms[0]
            .delivery
            .as_ref()
            .unwrap()
            .binding_id
    );
    assert!(topology.pairs.iter().all(|pair| {
        topology.session_ids.contains(&pair.first) && topology.session_ids.contains(&pair.second)
    }));
    assert!(topology.screen.is_none());
    assert_eq!(
        serde_json::to_value(hub.lock().unwrap().authority.export_backup()).unwrap(),
        checkpoint
    );
    let owner = initial
        .sessions
        .iter()
        .find(|session| session.id == native)
        .unwrap()
        .user_id;
    let rooms = crate::room_directory(folder.path(), (initial.channel.id, owner));
    assert!(initial
        .channel
        .rooms
        .iter()
        .all(|room| room.creator_id == owner && room.capabilities.attachments));
    send_request(
        &mut admin,
        json!({"type":"set_profile","avatar":null, "name":"Owner renamed"}),
    )
    .await;
    assert!(initial.channel.rooms.iter().all(|room| room.relay_capacity.is_none()));
    send_request(&mut admin, json!({"type":"update_room","roomId":"living","relayCapacity":3})).await;
    state_when(&mut admin, |state| state.channel.rooms.iter()
        .any(|room| room.id == "living" && room.relay_capacity == Some(3))).await;
    send_request(&mut admin, json!({"type":"update_room","icon":"couch", "roomId":"living", "name":"Saved living", "access":"private", "hidden":false, "password":"room-password"})).await;
    state_when(&mut admin, |state| {
        state.channel.rooms.iter().any(|room| {
            room.id == "living" && room.name == "Saved living" && room.access == RoomAccess::Private && room.relay_capacity == Some(3)
        })
    })
    .await;
    send_request(&mut admin, json!({"type":"update_room","roomId":"living","relayCapacity":null})).await;
    state_when(&mut admin, |state| state.channel.rooms.iter()
        .any(|room| room.id == "living" && room.relay_capacity.is_none())).await;
    let (mut guest, guest_session, _) = connect(address, "invite", "Guest").await;
    send_request(
        &mut guest,
        json!({"type":"enter_room", "roomId":"living", "password":"room-password"}),
    )
    .await;
    let admitted = state_when(&mut guest, |state| {
        state
            .channel
            .rooms
            .iter()
            .any(|room| room.id == "living" && room.reads())
    })
    .await;
    let guest_user = admitted
        .sessions
        .iter()
        .find(|session| session.id == guest_session)
        .unwrap()
        .user_id;
    for room in ["living", "studio"] {
        send_request(
            &mut admin,
            json!({"type":"browse", "roomId":room, "active":true}),
        )
        .await;
        send_request(
            &mut admin,
            json!({"type":"voice", "roomId":room,
            "joined":true, "muted":true, "deafened":false}),
        )
        .await;
    }
    state_when(&mut admin, |state| {
        ["living", "studio"].iter().all(|id| {
            state
                .channel
                .rooms
                .iter()
                .any(|room| room.id == *id && room.reading)
        })
    })
    .await;
    send_request(
        &mut admin,
        json!({"type":"browse", "roomId":"living", "active":false}),
    )
    .await;
    send_request(
        &mut admin,
        json!({"type":"voice", "roomId":"living",
        "joined":false, "muted":true, "deafened":false}),
    )
    .await;
    let remaining = state_when(&mut admin, |state| {
        state
            .channel
            .rooms
            .iter()
            .any(|room| room.id == "living" && !room.reading)
            && state
                .channel
                .rooms
                .iter()
                .any(|room| room.id == "studio" && room.reading)
    })
    .await;
    assert!(remaining
        .channel
        .rooms
        .iter()
        .any(|room| room.id == "studio" && room.reading));
    stop.send(()).unwrap();
    state_when(&mut admin, |state| {
        !state.sessions.iter().any(|session| session.id == native)
            && state.channel.rooms.iter().all(|room| !room.available)
    })
    .await;
    tokio::time::timeout(Duration::from_secs(10), task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    // Probe the still-owned authority immediately, before its 20-second expiry:
    // Native must have completed Leave rather than merely losing its socket.
    {
        let mut hub = hub.lock().unwrap();
        let mut probe = Endpoint::connect(&mut hub);
        probe.request(
            &mut hub,
            json!({"type":"join", "ownerKey":"owner", "name":"Owner renamed"}),
        );
        let welcome = probe
            .drain()
            .into_iter()
            .find(|event| event["type"] == "welcome")
            .unwrap();
        assert!(
            !welcome["state"]["sessions"]
                .as_array()
                .unwrap()
                .iter()
                .any(|session| session["id"] == native.to_string()),
            "Native Leave must retire its session before HTTP closes"
        );
    }
    drop(hub);
    drop(admin);
    drop(guest);
    for id in ["living", "studio", "quiet"] {
        let lock = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(rooms.join(format!("{id}.sqlite.lock")))
            .unwrap();
        lock.try_lock()
            .expect("stopped service releases the runtime lock");
    }
    let saved = StoredRoomHost::open(&rooms.join("living.sqlite")).unwrap();
    assert_eq!(saved.policy().name, "Saved living");
    assert!(saved.policy().access == RoomAccess::Private);
    assert!(saved.policy().grants.contains(&guest_user));
    drop(saved);
    let restored = Domain::open(folder.path(), Some("owner"), "http://localhost".into(), None, vec![]).unwrap();
    assert_eq!(
        restored.hub.lock().unwrap().authority.owner_name(),
        Some("Owner renamed")
    );
    drop(restored);
    let (address, stop, task, hub) = start_server(folder.path()).await;
    let (mut admin, _, initial) = connect(address, "owner", "Owner renamed").await;
    let initial = if ready(&initial) {
        initial
    } else {
        state_when(&mut admin, ready).await
    };
    let reopened = initial
        .channel
        .rooms
        .iter()
        .find(|room| room.id == "living")
        .unwrap();
    assert_eq!(reopened.creator_id, owner);
    assert_eq!(reopened.name, "Saved living");
    assert!(reopened.relay_capacity.is_none());
    assert_ne!(reopened.delivery.as_ref().unwrap().host_session_id, native);
    assert!(initial.publications.is_empty() && initial.voice.is_empty());
    assert!(initial.channel.rooms.iter().all(|room| !room.reading));
    stop.send(()).unwrap();
    tokio::time::timeout(Duration::from_secs(10), task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    drop(admin);
    drop(hub);
    folder.close().unwrap();
}

use piik_core::conversation::{
    ConversationAddress, ConversationCommand, ConversationRecord, ConversationReply,
    ConversationRequest, ConversationPacket,
};

async fn room_conversation(
    socket: &mut Socket,
    session: Uuid,
    state: &Snapshot,
    room_id: &str,
    command: ConversationCommand,
) -> Vec<ConversationRecord> {
    let delivery = state
        .channel
        .rooms
        .iter()
        .find(|room| room.id == room_id)
        .unwrap()
        .delivery
        .as_ref()
        .unwrap();

    let request_id = Uuid::new_v4().to_string();
    let packet = ConversationPacket::from_message(&ConversationRequest {
        address: ConversationAddress {
            room_id: room_id.into(),
            binding_id: delivery.binding_id,
            sender: session,
            recipient: delivery.host_session_id,
            request_id: request_id.clone(),
        },
        command,
    }).unwrap();
    send_request(socket, json!({"type":"conversation", "packet":packet})).await;
    tokio::time::timeout(Duration::from_secs(5), async {
        let mut records = vec![];
        loop {
            match event(socket).await {
                Event::Conversation { packet } => {
                    let reply = serde_json::from_value::<ConversationReply>(serde_json::to_value(&packet).unwrap()).unwrap();
                    if reply.address.request_id != request_id {
                        continue;
                    }
                    assert!(!matches!(reply.content(), ConversationRecord::Error { .. }));
                    let finished = matches!(
                        reply.content(),
                        ConversationRecord::Confirmed { .. }
                            | ConversationRecord::HistoryPage { .. }
                    );
                    records.push(reply.content().clone());
                    if finished {
                        return records;
                    }
                }
                Event::Error { code, .. } | Event::Reply { result: ReplyResult::Error { code }, .. } => panic!("conversation failed: {code}"),
                _ => {}
            }
        }
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn room_creation_attempt_and_written_reply_reach_diagnostic_export() {
    use std::io::{Cursor, Read};
    use piik_native::diagnostics;

    diagnostics::install().unwrap();
    for mode in [HostingMode::Lightweight, HostingMode::Hosted] {
        let folder = tempfile::tempdir().unwrap();
        drop(Domain::open_with_options(
            folder.path(), Some("owner"), "http://localhost".into(), None, vec![],
            RoomCreationPolicy::Ordinary, Some(mode),
        ).unwrap());
        let (address, stop, task, _) = start_server(folder.path()).await;
        // A buffered creation may reach the Server before its own writer's Welcome.
        let mut socket = send_join(address, "owner", "Fixture creator", None).await;
        let request = Uuid::new_v4().to_string();
        send_request(&mut socket, json!({
            "type": "create_room", "requestId": request,
            "room": {"name":"Fixture confidential room","icon":"couch","access":"private","hidden":true}
        })).await;
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Event::Reply { request_id, result, .. } = event(&mut socket).await {
                    if request_id == request {
                        match result {
                            ReplyResult::RoomCreated { .. } => break,
                            ReplyResult::Error { code } => panic!("{mode:?} creation rejected: {code}"),
                            _ => panic!("{mode:?} creation did not return a room"),
                        }
                    }
                }
            }
        }).await.unwrap();
        stop.send(()).unwrap();
        task.await.unwrap().unwrap();

        let mut bytes = Vec::new();
        diagnostics::snapshot().write_archive(&mut bytes, "test", "revision", "fixture", Default::default()).unwrap();
        let mut zip = zip::ZipArchive::new(Cursor::new(bytes)).unwrap();
        let mut events = String::new();
        zip.by_name("events.ndjson").unwrap().read_to_string(&mut events).unwrap();
        let mut stages = events.lines().filter_map(|line| {
            let entry: Value = serde_json::from_str(line).unwrap();
            let fact: Value = serde_json::from_str(entry["message"].as_str()?).ok()?;
            if fact["event"] != "create_room" || fact["requestId"] != request { return None; }
            assert_eq!(fact.as_object().unwrap().len(), 3);
            Some(fact["stage"].as_str().unwrap().to_owned())
        }).collect::<Vec<_>>();
        stages.sort();
        assert_eq!(stages, ["received", "reply_queued", "reply_written"]);
    }
}

#[tokio::test]
async fn hosted_private_room_keeps_its_manager_grants_and_history_on_service_restart() {
    use piik_core::wire::{HostingMode, RoomCreationPolicy};
    let folder = tempfile::tempdir().unwrap();
    drop(
        Domain::open_with_options(
            folder.path(),
            Some("owner"),
            "http://localhost".into(),
            None,
            vec![],
            RoomCreationPolicy::Ordinary,
            Some(HostingMode::Hosted),
        )
        .unwrap(),
    );
    let (address, stop, task, _) = start_server(folder.path()).await;
    let (mut operator, operator_session, _, operator_credential) =
        connect_with_credential(address, "owner", "Operator").await;
    let (mut creator, creator_session, _, creator_credential) =
        connect_with_credential(address, "invite", "Manager").await;
    send_request(
        &mut creator,
        json!({"type":"create_room","room":{"name":"Hidden guest room","icon":"couch",
        "access":"private","hidden":true}}),
    )
    .await;
    let room = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            match event(&mut creator).await {
                Event::Reply { result: ReplyResult::RoomCreated { room }, .. } => break room,
                Event::Error { code, .. } | Event::Reply { result: ReplyResult::Error { code }, .. } => panic!("creation failed: {code}"),
                _ => {}
            }
        }
    })
    .await
    .unwrap();
    send_request(&mut creator, json!({"type":"room_invite","roomId":room.id})).await;
    let invite = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            match event(&mut creator).await {
                Event::Reply { result: ReplyResult::Invite { key }, .. } => break key,
                Event::Error { code, .. } | Event::Reply { result: ReplyResult::Error { code }, .. } => panic!("invite failed: {code}"),
                _ => {}
            }
        }
    })
    .await
    .unwrap();
    let (mut reader, session, initial, credential) =
        connect_with_credential(address, "invite", "Reader").await;
    assert!(!initial.channel.rooms.iter().any(|r| r.id == room.id));
    send_request(
        &mut reader,
        json!({"type":"enter_room","roomId":room.id,"inviteKey":invite}),
    )
    .await;
    let readable = |state: &Snapshot| {
        state
            .channel
            .rooms
            .iter()
            .any(|r| r.id == room.id && r.reads() && r.available && !r.manages())
    };
    let initial = state_when(&mut reader, readable).await;
    assert_ne!(creator_session, operator_session);
    assert_ne!(creator_credential, operator_credential);
    assert_ne!(credential, creator_credential);
    assert_ne!(credential, operator_credential);
    let room_backup_path = format!("/channel/rooms/{}/backup", room.id);
    let (status, archive) =
        room_backup_http(address, &room_backup_path, &creator_credential, None).await;
    assert_eq!(status, 200, "{:?}", String::from_utf8_lossy(&archive));
    {
        let download = tempfile::tempdir().unwrap();
        let piik_native::backup::StagedBackup::Room { snapshot } =
            piik_native::backup::stage(std::io::Cursor::new(&archive), download.path()).unwrap()
        else {
            panic!("room");
        };
        assert_eq!(snapshot.metadata().own_credential.as_ref().unwrap().credential, creator_credential);
    }
    for unauthorized in [&credential, &operator_credential] {
        assert_eq!(
            room_backup_http(address, &room_backup_path, unauthorized, None)
                .await
                .0,
            403
        );
        assert_eq!(
            room_backup_http(address, &room_backup_path, unauthorized, Some(Vec::new()))
                .await
                .0,
            403
        );
    }
    send_request(
        &mut creator,
        json!({"type":"create_room","room":{"name":"Other guest room","icon":"couch",
        "access":"public","hidden":false}}),
    )
    .await;
    let mut other_creation_state: Option<Snapshot> = None;
    let other_room = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            match event(&mut creator).await {
                Event::State { state } => {
                    other_creation_state = Some(state);
                }
                Event::Reply { result: ReplyResult::RoomCreated { room }, .. } => break room,
                Event::Error { code, .. } | Event::Reply { result: ReplyResult::Error { code }, .. } => panic!("creation failed: {code}"),
                _ => {}
            }
        }
    })
    .await
    .unwrap();
    let other_backup_path = format!("/channel/rooms/{}/backup", other_room.id);
    let other_ready = |state: &Snapshot| {
        state
            .channel
            .rooms
            .iter()
            .any(|room| room.id == other_room.id && room.available)
    };
    // The ready State can arrive before the correlated creation result.
    if !other_creation_state.as_ref().is_some_and(other_ready) {
        state_when(&mut creator, other_ready).await;
    }
    let (status, wrong_room) =
        room_backup_http(address, &other_backup_path, &creator_credential, None).await;
    assert_eq!(status, 200);
    let (status, response) = room_backup_http(
        address,
        &room_backup_path,
        &creator_credential,
        Some(wrong_room),
    )
    .await;
    assert_eq!(status, 409, "{:?}", String::from_utf8_lossy(&response));
    assert_eq!(
        serde_json::from_slice::<Value>(&response).unwrap()["error"],
        "backup_room_mismatch"
    );
    let (status, response) = room_backup_http(
        address,
        &room_backup_path,
        &creator_credential,
        Some(archive),
    )
    .await;
    assert_eq!(status, 200, "{:?}", String::from_utf8_lossy(&response));
    for path in ["/channel/backup", "/channel/hosting"] {
        assert_eq!(
            room_backup_http(address, path, &creator_credential, None)
                .await
                .0,
            403
        );
    }
    let (status, domain_archive) = room_backup_http(
        address,
        "/channel/backup",
        &operator_credential,
        None,
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(
        room_backup_http(
            address,
            "/channel/backup",
            &creator_credential,
            Some(domain_archive)
        )
        .await
        .0,
        403
    );
    send_request(&mut operator, json!({"type":"leave"})).await;
    assert_ne!(
        initial
            .channel
            .rooms
            .iter()
            .find(|r| r.id == room.id)
            .unwrap()
            .delivery
            .as_ref()
            .unwrap()
            .host_session_id,
        creator_session
    );
    send_request(&mut creator, json!({"type":"leave"})).await;
    state_when(&mut reader, |s| {
        readable(s) && !s.sessions.iter().any(|e| e.id == creator_session)
    })
    .await;
    send_request(
        &mut reader,
        json!({"type":"browse","roomId":room.id,"active":true}),
    )
    .await;
    let state = state_when(&mut reader, |s| {
        s.channel.rooms.iter().any(|r| r.id == room.id && r.reading)
    })
    .await;
    let image = piik_core::AttachmentDescriptor {
        id: Uuid::new_v4(), name: "sample.gif".into(), media_type: "image/gif".into(),
        size: 6, sha256: "a".repeat(64),
    };
    let sent = room_conversation(
        &mut reader,
        session,
        &state,
        &room.id,
        ConversationCommand::Chat {
            text: "After manager left".into(),
            nonce: "reader-1".into(),
            mentions: vec![],
            reply: None,
            attachments: vec![image.clone()],
            inline_images: BTreeMap::from([(image.id, piik_core::attachment::ImageRendition {
                data: "R0lGODlh".into(), media_type: "image/gif".into(), width: 1, height: 1,
            })]),
        },
    )
    .await;
    assert!(matches!(&sent[0], ConversationRecord::Confirmed { message, .. } if message.message.seq == 1));
    let client = loopback_client();
    let clear = |credential: &str| client.post(format!("http://{address}/channel/rooms/media/clear")).bearer_auth(credential);
    assert_eq!(clear(&creator_credential).send().await.unwrap().status(), 403);
    let db = crate::room_directory(folder.path(), (state.channel.id, state.channel.owner_id.unwrap()))
        .join(format!("{}.sqlite", room.id));
    let storage = storage::sqlite::open_canonical(&db, Default::default()).unwrap();
    storage.execute_batch("CREATE TRIGGER keep_image BEFORE UPDATE OF inline_images ON message BEGIN SELECT RAISE(ABORT,'held'); END;").unwrap();
    let partial = clear(&operator_credential).send().await.unwrap();
    assert_eq!(partial.status(), 200);
    let report: Value = serde_json::from_slice(&partial.bytes().await.unwrap()).unwrap();
    assert_eq!(report["failedRooms"], 1);
    assert!(report["clearedRooms"].as_u64().unwrap() >= 1);
    storage.execute_batch("DROP TRIGGER keep_image").unwrap();
    drop(storage);
    let response = clear(&operator_credential).send().await.unwrap();
    assert_eq!(response.status(), 200);
    let report: Value = serde_json::from_slice(&response.bytes().await.unwrap()).unwrap();
    assert_eq!(report["failedRooms"], 0);
    assert_eq!(report["compactionFailures"], 0);
    assert!(report["clearedRooms"].as_u64().unwrap() >= 2);
    let delivery = state.channel.rooms.iter().find(|r| r.id == room.id).unwrap().delivery.as_ref().unwrap();

    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Event::Conversation { packet } = event(&mut reader).await {
                let reply = serde_json::from_value::<ConversationReply>(serde_json::to_value(&packet).unwrap()).unwrap();
                if matches!(reply.content(), ConversationRecord::RoomMediaCleared { through_seq: 1 }) {
                    assert_eq!(reply.address.binding_id, delivery.binding_id);
                    assert_eq!(reply.address.recipient, session);
                    break;
                }
            }
        }
    }).await.unwrap();
    stop.send(()).unwrap();
    task.await.unwrap().unwrap();
    let (address, stop, task, _) = start_server(folder.path()).await;
    let (mut reader, session, initial, _) =
        join_with_credential(address, "invite", "Reader", Some(&credential)).await;
    if !readable(&initial) {
        state_when(&mut reader, readable).await;
    }
    send_request(
        &mut reader,
        json!({"type":"browse","roomId":room.id,"active":true}),
    )
    .await;
    let state = state_when(&mut reader, |s| {
        s.channel.rooms.iter().any(|r| r.id == room.id && r.reading)
    })
    .await;
    let history = room_conversation(
        &mut reader,
        session,
        &state,
        &room.id,
        ConversationCommand::History { before: None, parts: vec!["inlineImages".into()] },
    )
    .await;
    assert!(history.iter().any(|r| matches!(r, ConversationRecord::HistoryPage {messages, ..} if messages.iter().any(|message| message.message.text == "After manager left" && message.message.inline_images.is_empty() && message.message.attachments.len() == 1))));
    let (_, _, stranger) = connect(address, "invite", "Stranger").await;
    assert!(!stranger.channel.rooms.iter().any(|r| r.id == room.id));
    // The operator is told the room exists and may remove it: its name, and no row.
    let only_removable = |state: &Snapshot| {
        state.channel.rooms.iter().all(|r| r.id != room.id)
            && state.channel.removable_rooms.iter().any(|entry| entry.id == room.id && entry.name.is_some())
    };
    let (mut operator, _, state) = connect(address, "owner", "Operator").await;
    assert!(only_removable(&state));
    send_request(
        &mut operator,
        json!({"type":"set_room_creation_policy","policy":"owner_only"}),
    )
    .await;
    state_when(&mut operator, |s| {
        s.channel.room_creation_policy == RoomCreationPolicy::OwnerOnly
    })
    .await;
    let database = crate::room_directory(
        folder.path(),
        (state.channel.id, state.channel.owner_id.unwrap()),
    )
    .join(format!("{}.sqlite", room.id));
    let failure = storage::sqlite::open_canonical(&database, Default::default()).unwrap();
    failure.execute_batch("CREATE TRIGGER refuse_delete BEFORE DELETE ON checkpoint BEGIN SELECT RAISE(ABORT,'held'); END;").unwrap();
    let remove = json!({"type":"delete_room","roomId":room.id,"deleteData":false,"requestId":"remove-private"});
    operator
        .send(Message::Text(remove.to_string().into()))
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            match event(&mut operator).await {
                Event::Reply { result: ReplyResult::Error { code }, request_id, room_id: Some(room_id) }
                    if request_id == "remove-private" && room_id == room.id =>
                {
                    assert_eq!(code, "storage_failed");
                    break;
                }
                Event::Reply { request_id, .. } if request_id == "remove-private" =>
                    panic!("invalid result for failed deletion"),
                _ => {}
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(
        failure
            .query_row("SELECT COUNT(*) FROM message", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        1
    );
    stop.send(()).unwrap();
    task.await.unwrap().unwrap();
    let (address, stop, task, hub) = start_server(folder.path()).await;
    let (mut operator, _, state) = connect(address, "owner", "Operator").await;
    // The removal is pending: the binding is known only by its identifier.
    assert!(state.channel.managed_room_ids.contains(&room.id));
    assert!(state.channel.rooms.iter().all(|entry| entry.id != room.id));
    assert!(state.channel.removable_rooms.iter().any(|entry| entry.id == room.id && entry.name.is_none()));
    let (_, _, stranger) = connect(address, "invite", "Stranger").await;
    assert!(stranger.channel.managed_room_ids.is_empty());
    assert!(stranger
        .channel
        .rooms
        .iter()
        .all(|entry| entry.id != room.id));
    // Both guest rooms are intentionally suspended by owner_only. Only the fresh
    // Native session, not a room binding, must be ready for DeleteRetired.
    let commands = hub.lock().unwrap().room_commands.clone().unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let (result, reply) = oneshot::channel();
            commands.send(piik_native::session::HostCommand::LocalEndpoint(result)).await.unwrap();
            if reply.await.unwrap().is_some() { break; }
        }
    }).await.expect("Native service did not process its Welcome");
    piik_native::diagnostics::install().unwrap();
    let recorded_failure = |baseline, operation: &str, role: &str| {
        let tail = piik_native::diagnostics::session_tail_after(baseline, baseline).unwrap();
        tail.iter().any(|entry| {
            let event = serde_json::to_value(entry).unwrap();
            let Some(message) = event["detail"]["message"].as_str() else { return false };
            let Ok(value) = serde_json::from_str::<serde_json::Value>(message) else { return false };
            value["operation"] == operation && value["outcome"] == "failed" && value["pathRole"] == role
        })
    };
    let baseline = piik_native::diagnostics::current_sequence();
    // With only the pending directory entry, force the offline writer itself to fail.
    send_request(&mut operator, remove.clone()).await;
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Event::Reply { result, request_id, .. } = event(&mut operator).await {
                if request_id == "remove-private" {
                    assert!(matches!(result, ReplyResult::Error { code } if code == "storage_failed"));
                    break;
                }
            }
        }
    }).await.unwrap();
    assert!(recorded_failure(baseline, "delete-room", "room-store"));
    assert_eq!(failure.query_row("SELECT COUNT(*) FROM message", [], |r| r.get::<_, i64>(0)).unwrap(), 1);
    let baseline = piik_native::diagnostics::current_sequence();
    failure.execute_batch("DROP TRIGGER refuse_delete").unwrap();
    // The room database may commit before the directory can acknowledge it.
    let directory_fault = rusqlite::Connection::open(folder.path().join("channel.sqlite")).unwrap();
    directory_fault
        .execute_batch(
            "CREATE TRIGGER refuse_cleanup BEFORE UPDATE ON checkpoint
         WHEN json_type(OLD.body,'$.state.pendingRoomDeletions') IS NOT NULL
          AND json_type(NEW.body,'$.state.pendingRoomDeletions') IS NULL
         BEGIN SELECT RAISE(ABORT,'held'); END;",
        )
        .unwrap();
    send_request(&mut operator, remove.clone()).await;
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            match event(&mut operator).await {
                Event::Reply { result: ReplyResult::Error { code }, request_id, room_id: Some(room_id) }
                    if request_id == "remove-private" && room_id == room.id =>
                {
                    assert_eq!(code, "storage_failed");
                    break;
                }
                Event::Reply { request_id, .. } if request_id == "remove-private" =>
                    panic!("invalid result for an uncommitted directory removal"),
                _ => {}
            }
        }
    })
    .await
    .unwrap();
    assert!(storage::Storage::open_existing(&database)
        .unwrap()
        .load()
        .unwrap()
        .is_none());
    assert!(recorded_failure(baseline, "finish-room-deletion", "domain-store"));
    directory_fault
        .execute_batch("DROP TRIGGER refuse_cleanup")
        .unwrap();
    // Its maker is told of the unfinished removal as the operator is, and finishes it.
    let (mut maker, _, state, _) =
        join_with_credential(address, "invite", "Manager", Some(&creator_credential)).await;
    assert!(state.channel.managed_room_ids.is_empty());
    assert!(state.channel.removable_rooms.iter().any(|entry| entry.id == room.id && entry.name.is_none()));
    send_request(&mut maker, remove).await;
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            match event(&mut maker).await {
                Event::Reply {
                    result: ReplyResult::Deleted { data_removed },
                    request_id,
                    room_id: Some(room_id),
                } if request_id == "remove-private" && room_id == room.id => {
                    assert!(data_removed);
                    break;
                }
                Event::Reply { request_id, .. } if request_id == "remove-private" =>
                    panic!("invalid retirement result"),
                _ => {}
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(
        failure
            .query_row("SELECT COUNT(*) FROM message", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        0
    );
    let (_, _, state) = connect(address, "owner", "Operator").await;
    assert!(!state.channel.managed_room_ids.contains(&room.id));
    assert!(storage::Storage::open_existing(&database)
        .unwrap()
        .load()
        .unwrap()
        .is_none());
    stop.send(()).unwrap();
    task.await.unwrap().unwrap();
}

#[tokio::test]
async fn invalid_room_storage_keeps_sibling_chat_and_http_available_and_recovers_after_repair() {
    use piik_core::{
        history::{HistoryRequest, MessageDraft},
        storage::Storage,
        wire::RoomAccess,
        RoomState, StoredRoomHost,
    };

    for damage in [
        "locked",
        "empty",
        "corrupt",
        "unsupported",
        "invalid_json",
        "invalid_policy",
        "missing_history",
        "duplicate_id",
        "late_duplicate",
    ] {
        let folder = tempfile::tempdir().unwrap();
        let domain = Domain::open(
            folder.path(),
            Some("owner"),
            "http://localhost".into(),
            None,
            vec![],
        )
        .unwrap();
        let identity = domain.identity();
        let rooms = crate::room_directory(folder.path(), identity);
        std::fs::create_dir_all(&rooms).unwrap();
        {
            let mut hub = domain.hub.lock().unwrap();
            let owner = Endpoint::join(&mut hub, "owner");
            for id in ["healthy", "damaged"] {
                let path = rooms.join(format!("{id}.sqlite"));
                let room = StoredRoomHost::create(
                    &path,
                    RoomState::new(
                        id.into(),
                        id.into(),
                        Default::default(),
                        identity.1,
                        RoomAccess::Public,
                        false,
                        None,
                    )
                    .unwrap(),
                )
                .unwrap();
                owner.request(
                    &mut hub,
                    json!({"type":"admit_room", "room":room.summary()}),
                );
                owner.request(
                    &mut hub,
                    json!({"type":"accept_room_installation", "roomId":id, "installation":room.installation()}),
                );
                drop(room);
                Storage::open(&path)
                    .unwrap()
                    .history(&HistoryRequest::Send {
                        room_id: id.into(),
                        draft: MessageDraft::new(
                            identity.1,
                            "before-restart".into(),
                            "Retained history".into(),
                            vec![],
                            Default::default(),
                            vec![],
                            None,
                            1,
                        )
                        .unwrap(),
                    })
                    .unwrap();
            }
        }
        drop(domain);
        let damaged = rooms.join("damaged.sqlite");
        let original = std::fs::read(&damaged).unwrap();
        let mut room_lock = None;
        let duplicate = rooms.join("another-name.sqlite");
        if damage == "late_duplicate" {
            std::fs::write(&damaged, b"unreadable checkpoint").unwrap();
        } else if damage == "duplicate_id" {
            std::fs::copy(&damaged, &duplicate).unwrap();
        } else if damage == "locked" {
            let lock = std::fs::File::create(damaged.with_added_extension("lock")).unwrap();
            lock.try_lock().unwrap();
            room_lock = Some(lock);
        } else if damage == "empty" {
            std::fs::write(&damaged, b"").unwrap();
        } else if damage == "corrupt" {
            std::fs::write(&damaged, b"not a SQLite database").unwrap();
        } else {
            let db = storage::sqlite::open_canonical(&damaged, Default::default()).unwrap();
            match damage {
                "unsupported" => db.execute_batch("PRAGMA user_version=7;").unwrap(),
                "invalid_json" => {
                    db.execute("UPDATE checkpoint SET body='{'", []).unwrap();
                }
                "invalid_policy" => {
                    let body: String = db
                        .query_row("SELECT body FROM checkpoint", [], |row| row.get(0))
                        .unwrap();
                    let mut policy: Value = serde_json::from_str(&body).unwrap();
                    policy["relayCapacity"] = json!(0);
                    db.execute("UPDATE checkpoint SET body=?1", [policy.to_string()])
                        .unwrap();
                }
                "missing_history" => db.execute_batch("DROP TABLE message;").unwrap(),
                _ => unreachable!(),
            }
        }
        let expected_bytes = if damage == "late_duplicate" { original.clone() } else { std::fs::read(&damaged).unwrap() };
        for repaired in [false, true] {
            if repaired {
                if matches!(damage, "duplicate_id" | "late_duplicate") {
                    assert_eq!(std::fs::read(&duplicate).unwrap(), original);
                    std::fs::remove_file(&duplicate).unwrap();
                } else if damage == "locked" {
                    drop(room_lock.take());
                } else {
                    std::fs::write(&damaged, &original).unwrap();
                }
            }
            let (address, stop, task, hub) = start_server(folder.path()).await;
            let (mut socket, session, initial, _) =
                connect_with_credential(address, "owner", "Owner").await;
            let ready = |state: &Snapshot| {
                state.channel.rooms.len() == 2
                    && state
                        .channel
                        .rooms
                        .iter()
                        .all(|room| room.available == (room.id == "healthy" || repaired))
            };
            let state = if ready(&initial) {
                initial
            } else {
                state_when(&mut socket, ready).await
            };
            assert_eq!(
                state
                    .channel
                    .rooms
                    .iter()
                    .find(|room| room.id == "damaged")
                    .unwrap()
                    .creator_id,
                identity.1
            );
            let health = loopback_client().get(format!("http://{address}/healthz")).send().await.unwrap();
            assert_eq!(health.status(), 200);
            assert_eq!(health.headers().get(axum::http::header::CACHE_CONTROL).and_then(|v| v.to_str().ok()), Some("no-store"));
            assert_eq!(health.text().await.unwrap(), HEALTH_MARKER);
            send_request(
                &mut socket,
                json!({"type":"browse", "roomId":"healthy", "active":true}),
            )
            .await;
            let state = state_when(&mut socket, |state| {
                state
                    .channel
                    .rooms
                    .iter()
                    .any(|room| room.id == "healthy" && room.reading)
            })
            .await;
            if matches!(damage, "duplicate_id" | "late_duplicate") && !repaired {
                if damage == "late_duplicate" {
                    std::fs::write(&damaged, &original).unwrap();
                    std::fs::write(&duplicate, &original).unwrap();
                }
                let commands = hub.lock().unwrap().room_commands.clone().unwrap();
                let (result, reply) = tokio::sync::oneshot::channel();
                commands.send(piik_native::session::HostCommand::DeleteRetired {
                    id: "damaged".into(),
                    creator: identity.1,
                    result,
                }).await.unwrap();
                assert!(!reply.await.unwrap(), "ambiguous files must both survive");
            }
            let expected = if repaired { 3 } else { 2 };
            let sent = room_conversation(
                &mut socket,
                session,
                &state,
                "healthy",
                ConversationCommand::Chat {
                    mentions: vec![],
                    reply: None,
                    inline_images: Default::default(),
                    text: format!("Healthy {expected}"),
                    nonce: format!("healthy-{expected}"),
                    attachments: vec![],
                },
            )
            .await;
            assert!(
                matches!(&sent[0], ConversationRecord::Confirmed { message, .. } if message.message.seq == expected)
            );
            let history = room_conversation(
                &mut socket,
                session,
                &state,
                "healthy",
                ConversationCommand::History { before: None, parts: vec!["inlineImages".into()] },
            )
            .await;
            assert!(history.iter().any(|record| matches!(record, ConversationRecord::HistoryPage { messages, .. } if messages.iter().any(|message| message.message.text == "Retained history"))));
            assert!(
                matches!(history.last(), Some(ConversationRecord::HistoryPage { messages, .. }) if messages.len() == expected as usize)
            );
            assert!(
                !task.is_finished(),
                "{damage}: a room data failure must not end shared hosting"
            );
            stop.send(()).unwrap();
            tokio::time::timeout(Duration::from_secs(10), task)
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            drop(socket);
            drop(hub);
            if !repaired {
                assert_eq!(
                    std::fs::read(&damaged).unwrap(),
                    expected_bytes,
                    "{damage}: failed data stays untouched"
                );
            }
        }
    }
}

#[tokio::test]
async fn unscoped_sqlite_at_rooms_root_prevents_http_startup() {
    let folder = tempfile::tempdir().unwrap();
    std::fs::create_dir(folder.path().join("rooms")).unwrap();
    let unscoped = folder.path().join("rooms/legacy.sqlite");
    std::fs::write(&unscoped, b"preserved private layout").unwrap();
    let (address, _stop, rejected, hub) = start_server(folder.path()).await;
    assert!(tokio::time::timeout(Duration::from_secs(10), rejected)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err()
        .to_string()
        .contains("unsupported_room_storage_layout"));
    assert_eq!(
        std::fs::read(&unscoped).unwrap(),
        b"preserved private layout"
    );
    TcpListener::bind(address).await.expect("failed hosting releases HTTP listener");
    drop(hub);
}

// Channels without seed rooms cannot use a room snapshot to signal Native admission.
async fn wait_for_hosting(hub: &Mutex<Hub>) {
    let commands = hub.lock().unwrap().room_commands.clone().unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let (result, reply) = oneshot::channel();
            commands.send(piik_native::session::HostCommand::Describe(result)).await.unwrap();
            match reply.await.unwrap() {
                Ok(_) => break,
                Err(code) => assert_eq!(code, "hosting_unavailable"),
            }
        }
    }).await.expect("Native hosting did not become available");
}

#[tokio::test]
async fn invite_only_channel_starts_empty_and_guests_can_create_hidden_rooms() {
    let folder = tempfile::tempdir().unwrap();
    let (address, stop, task, hub) = start_server_with_options(
        folder.path(), RoomCreationPolicy::InviteOnly, HostingMode::Hosted,
    ).await;
    let (mut creator, _, initial) = connect(address, "invite", "Creator").await;
    wait_for_hosting(&hub).await;
    assert_eq!(initial.channel.room_creation_policy, RoomCreationPolicy::InviteOnly);
    assert!(initial.channel.rooms.is_empty());
    send_request(&mut creator, json!({
        "type":"create_room", "room":{"name":"Guests","icon":"couch","access":"private","hidden":true}
    })).await;
    let created = state_when(&mut creator, |state| {
        state.channel.rooms.iter().any(|room| room.name == "Guests" && room.available)
    }).await;
    assert_eq!(created.channel.rooms.len(), 1);
    let room = &created.channel.rooms[0];
    assert!(room.access == piik_core::wire::RoomAccess::Private);
    assert!(room.hidden && !room.has_password);
    let (_, _, visitor) = connect(address, "invite", "Visitor").await;
    assert!(visitor.channel.rooms.is_empty());
    stop.send(()).unwrap();
    task.await.unwrap().unwrap();
}

#[tokio::test]
async fn member_restores_history_after_hosted_registration_refuses_another_installation() {
    use piik_core::wire::{HostingMode, RoomCreationPolicy};

    let folder = tempfile::tempdir().unwrap();
    drop(Domain::open_with_options(
        folder.path(), Some("owner"), "http://localhost".into(), None, vec![],
        RoomCreationPolicy::Ordinary, Some(HostingMode::Hosted),
    ).unwrap());
    let (address, stop, task, hub) = start_server(folder.path()).await;
    let (mut owner, _, _, operator) = connect_with_credential(address, "owner", "Operator").await;
    wait_for_hosting(&hub).await;
    send_request(&mut owner, json!({
        "type":"create_room", "room":{"name":"Operator room","icon":"couch","access":"public","hidden":false}
    })).await;
    let owner_state = state_when(&mut owner, |state| {
        state
            .channel
            .rooms
            .iter()
            .any(|r| r.name == "Operator room" && r.available)
    })
    .await;
    let other_room = owner_state
        .channel
        .rooms
        .iter()
        .find(|r| r.name == "Operator room")
        .unwrap();
    let (mut creator, session, _, credential) = connect_with_credential(address, "invite", "Creator").await;
    send_request(&mut creator, json!({
        "type":"create_room", "room":{"name":"Member room","icon":"couch","access":"public","hidden":false}
    })).await;
    let created = state_when(&mut creator, |state| state.channel.rooms.iter().any(|r| r.name == "Member room" && r.available)).await;
    let room = created.channel.rooms.iter().find(|r| r.name == "Member room").unwrap();
    let path = format!("/channel/rooms/{}/backup", room.id);
    let (status, empty) = room_backup_http(address, &path, &credential, None).await;
    assert_eq!(status, 200);
    let earlier = hub.lock().unwrap().authority.clone();

    send_request(&mut creator, json!({"type":"browse","roomId":room.id,"active":true})).await;
    let reading = |s: &Snapshot| s.channel.rooms.iter().any(|r| r.id == room.id && r.reading && r.available);
    let state = state_when(&mut creator, reading).await;
    room_conversation(&mut creator, session, &state, &room.id, ConversationCommand::Chat {
        text: "Saved before replacement".into(), nonce: "saved".into(),
        attachments: vec![], inline_images: Default::default(), mentions: vec![], reply: None,
    }).await;
    let (status, saved) = room_backup_http(address, &path, &credential, None).await;
    assert_eq!(status, 200);
    let (status, body) = room_backup_http(address, &path, &credential, Some(empty)).await;
    assert_eq!(status, 200, "{}", String::from_utf8_lossy(&body));
    stop.send(()).unwrap();
    task.await.unwrap().unwrap();

    // A second creator has its own mismatched writer in the same site.
    let identity = earlier.identity();
    let other =
        crate::room_directory(folder.path(), identity).join(format!("{}.sqlite", other_room.id));
    let snapshot = tempfile::tempdir().unwrap();
    let mut writer = piik_core::StoredRoomHost::open(&other).unwrap();
    let backup = piik_core::RoomBackup::snapshot_readonly(
        &other,
        &snapshot.path().join("other.sqlite"),
        identity.0,
        &other_room.id,
        identity.1,
        None,
        || false,
    )
    .unwrap();
    writer.replace(&backup).unwrap();
    drop(writer);

    // Restart the Domain from its earlier header while keeping the replaced room files.
    hub.lock().unwrap().storage.save_header(&earlier).unwrap();
    drop(hub);
    let (address, stop, task, _) = start_server(folder.path()).await;
    let (mut creator, session, _, _) =
        join_with_credential(address, "invite", "Creator", Some(&credential)).await;
    let hosting_path = "/channel/hosting";
    let description_path = format!("{hosting_path}?room={}", room.id);
    let other_path = format!("{hosting_path}?room={}", other_room.id);
    let reason = |id: &str| json!({"roomId":id,"reason":"installation_mismatch"});
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let (status, body) = room_backup_http(address, hosting_path, &operator, None).await;
            let description: Value = serde_json::from_slice(&body).unwrap();
            if status == 200
                && description["unavailable"].as_array().is_some_and(|rooms| {
                    rooms.contains(&reason(&room.id)) && rooms.contains(&reason(&other_room.id))
                })
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("both writers report installation mismatches");

    let (_, _, _, member) = connect_with_credential(address, "invite", "Member").await;
    for (path, bearer) in [
        (hosting_path, credential.as_str()),
        (description_path.as_str(), member.as_str()),
        (other_path.as_str(), credential.as_str()),
    ] {
        let (status, body) = room_backup_http(address, path, bearer, None).await;
        assert_eq!(status, 403);
        assert_eq!(
            serde_json::from_slice::<Value>(&body).unwrap(),
            json!({"error":"forbidden"})
        );
    }
    for bearer in [&credential, &operator] {
        let (status, body) = room_backup_http(address, &description_path, bearer, None).await;
        assert_eq!(status, 200);
        let description: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(description["unavailable"], json!([reason(&room.id)]));
        assert_eq!(description["roomIds"], json!([]));
    }

    let (status, body) = room_backup_http(address, &path, &credential, Some(saved)).await;
    assert_eq!(status, 200, "{}", String::from_utf8_lossy(&body));
    let (status, body) = room_backup_http(address, &description_path, &credential, None).await;
    assert_eq!(status, 200);
    assert!(serde_json::from_slice::<Value>(&body)
        .unwrap()
        .get("unavailable")
        .is_none());
    send_request(&mut creator, json!({"type":"browse","roomId":room.id,"active":true})).await;
    let state = state_when(&mut creator, reading).await;
    let history = room_conversation(&mut creator, session, &state, &room.id,
        ConversationCommand::History { before: None, parts: vec![] }).await;
    assert!(matches!(history.as_slice(), [ConversationRecord::HistoryPage { messages, .. }]
        if messages.len() == 1 && messages[0].message.text == "Saved before replacement"));
    stop.send(()).unwrap();
    task.await.unwrap().unwrap();
}

#[tokio::test]
async fn room_location_distinguishes_an_absent_service_from_a_stopped_writer() {
    let folder = tempfile::tempdir().unwrap();
    let domain = Domain::open(folder.path(), Some("owner"), "http://localhost".into(), None, vec![]).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let (stop, stopped) = oneshot::channel();
    let task = tokio::spawn(domain.clone().serve(listener, Router::new(), async { let _ = stopped.await; }));
    let (mut owner, _, _, credential) = connect_with_credential(address, "owner", "Owner").await;
    let path = "/channel/hosting?room=first";
    let (status, body) = room_backup_http(address, path, &credential, None).await;
    assert_eq!(status, 404);
    assert_eq!(serde_json::from_slice::<Value>(&body).unwrap()["error"], "hosting_not_configured");
    let (writer, service) = mpsc::channel(1);
    domain.set_room_commands(Some(writer));
    drop(service);
    let (status, body) = room_backup_http(address, path, &credential, None).await;
    assert_eq!(status, 503);
    assert_eq!(serde_json::from_slice::<Value>(&body).unwrap()["error"], "hosting_unavailable");
    owner.close(None).await.unwrap();
    stop.send(()).unwrap();
    task.await.unwrap().unwrap();
}

#[tokio::test]
async fn room_backup_http_restores_native_history_and_reopens_named_imports() {
    use piik_core::{backup::HistoryRow, history::StoredMessage, RoomBackup};
    use piik_native::backup::{self, StagedBackup};
    use std::io::Cursor;
    let folder = tempfile::tempdir().unwrap();
    let (address, stop, task, hub) = start_server(folder.path()).await;
    let (mut owner, _, mut state, credential) =
        connect_with_credential(address, "owner", "Owner").await;
    if !state.channel.rooms.iter().all(|room| room.available) || state.channel.rooms.len() != 3 {
        state = state_when(&mut owner, |state| {
            state.channel.rooms.len() == 3 && state.channel.rooms.iter().all(|room| room.available)
        })
        .await;
    }
    let previous = state
        .channel
        .rooms
        .iter()
        .find(|room| room.id == "living")
        .unwrap()
        .delivery
        .as_ref()
        .unwrap()
        .binding_id;
    let saved = serde_json::to_value(hub.lock().unwrap().authority.export_backup()).unwrap();
    let (status, bytes) =
        room_backup_http(address, "/channel/identity", &credential, None).await;
    assert_eq!(status, 200);
    let identified: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(identified["domainId"], state.channel.id.to_string());
    send_request(
        &mut owner,
        json!({"type":"profiles","ids":[state.channel.owner_id.unwrap()]}),
    )
    .await;
    let profile = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            match event(&mut owner).await {
                Event::Reply {
                    result: ReplyResult::Profiles { mut profiles, total: 1, next_cursor: None, .. },
                    ..
                } => break profiles.pop().unwrap(),
                Event::Error { code, .. } | Event::Reply { result: ReplyResult::Error { code }, .. } => panic!("profile read failed: {code}"),
                _ => {}
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(identified["user"], serde_json::to_value(profile).unwrap());
    assert_eq!(
        serde_json::to_value(hub.lock().unwrap().authority.export_backup()).unwrap(),
        saved
    );
    assert_eq!(
        room_backup_http(address, "/channel/identity", "invalid", None)
            .await
            .0,
        403
    );
    let (status, bytes) =
        room_backup_http(address, "/channel/hosting", &credential, None).await;
    assert_eq!(status, 200);
    let description: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(
        description["sessionId"],
        state.channel.rooms[0]
            .delivery
            .as_ref()
            .unwrap()
            .host_session_id
            .to_string()
    );
    assert_eq!(description["roomIds"], json!(["living", "quiet", "studio"]));
    assert_eq!(
        room_backup_http(
            address,
            "/channel/rooms/living/backup",
            "not-owner",
            None
        )
        .await
        .0,
        403
    );
    let (status, bytes) = room_backup_http(
        address,
        "/channel/rooms/living/backup",
        &credential,
        None,
    )
    .await;
    assert_eq!(status, 200);
    let download = tempfile::tempdir().unwrap();
    let StagedBackup::Room { snapshot } =
        backup::stage(Cursor::new(bytes), download.path()).unwrap()
    else {
        panic!("room");
    };
    assert!(snapshot.metadata().retained_files.is_empty());
    assert!(snapshot.metadata().own_credential.is_none());
    let mut metadata = snapshot.metadata().clone();
    // Older room archives included the channel owner's personal credential.
    metadata.own_credential = Some(piik_core::backup::OwnCredential {
        user_id: metadata.policy.creator_id,
        credential: credential.clone(),
    });
    metadata.policy.name = "Restored living".into();
    let rows = (1..=55)
        .map(|seq| {
            HistoryRow::Message(piik_core::backup::LiveHistoryRow {
                nonce: format!("retained-{seq}"),
                message: StoredMessage {
                    message: piik_core::wire::ChatMessage {
                        edited_at: None,
                        mentions: vec![],
                        reply: None,
                        inline_images: Default::default(),
                        id: Uuid::new_v4(),
                        seq,
                        user_id: metadata.policy.creator_id,
                        archived_author_name: None,
                        text: format!("Saved {seq}"),
                        time: seq,
                        attachments: vec![],
                    },
                    reactions: Default::default(),
                },
            })
        })
        .collect::<Vec<_>>();
    let make = |metadata, path: &str| {
        let room = RoomBackup::stage(
            &folder.path().join(path),
            metadata,
            rows.iter().cloned().map(Ok),
        )
        .unwrap();
        let mut bytes = vec![];
        backup::write_room(
            &room,
            &mut bytes,
        )
        .unwrap();
        bytes
    };
    send_request(
        &mut owner,
        json!({"type":"browse","roomId":"living","active":true}),
    )
    .await;
    state_when(&mut owner, |state| {
        state
            .channel
            .rooms
            .iter()
            .any(|room| room.id == "living" && room.reading)
    })
    .await;
    let (status, _) = room_backup_http(
        address,
        "/channel/rooms/backup",
        &credential,
        Some(make(metadata.clone(), "restore.sqlite")),
    )
    .await;
    assert_eq!(status, 200);
    let state = state_when(&mut owner, |state| {
        state.channel.rooms.iter().any(|room| {
            room.id == "living"
                && room.name == "Restored living"
                && room.available
                && !room.reading
                && room
                    .delivery
                    .as_ref()
                    .is_some_and(|delivery| delivery.binding_id != previous)
        })
    })
    .await;
    assert!(state.publications.is_empty() && state.voice.is_empty());
    assert_eq!(
        room_backup_http(
            address,
            "/channel/rooms/backup",
            &credential,
            Some(b"not a zip".to_vec())
        )
        .await
        .0,
        400
    );
    let (status, bytes) = room_backup_http(
        address,
        "/channel/rooms/living/backup",
        &credential,
        None,
    )
    .await;
    assert_eq!(status, 200);
    let restored = tempfile::tempdir().unwrap();
    let StagedBackup::Room {
        snapshot: restored_room,
        ..
    } = backup::stage(Cursor::new(bytes), restored.path()).unwrap()
    else {
        panic!("room");
    };
    let mut actual = vec![];
    restored_room
        .for_each_row(|row| {
            actual.push(row);
            Ok(())
        })
        .unwrap();
    assert_eq!(
        serde_json::to_value(actual).unwrap(),
        serde_json::to_value(&rows).unwrap()
    );
    metadata.policy.id = "imported-room".into();
    assert_eq!(
        room_backup_http(
            address,
            "/channel/rooms/backup",
            &credential,
            Some(make(metadata, "named.sqlite"))
        )
        .await
        .0,
        200
    );
    state_when(&mut owner, |state| {
        state
            .channel
            .rooms
            .iter()
            .any(|room| room.id == "imported-room" && room.available)
    })
    .await;
    assert!(
        !crate::room_directory(folder.path(), hub.lock().unwrap().authority.identity())
            .join("imported-room.sqlite")
            .exists(),
        "room ID never chooses a filesystem path"
    );
    stop.send(()).unwrap();
    task.await.unwrap().unwrap();
    drop((owner, hub));
    let (address, stop, task, hub) = start_server(folder.path()).await;
    let (mut owner, _, state) = connect(address, "owner", "Owner").await;
    if !state
        .channel
        .rooms
        .iter()
        .any(|room| room.id == "imported-room" && room.available)
    {
        state_when(&mut owner, |state| {
            state
                .channel
                .rooms
                .iter()
                .any(|room| room.id == "imported-room" && room.available)
        })
        .await;
    }
    assert_eq!(
        room_backup_http(
            address,
            "/channel/rooms/imported-room/backup",
            &credential,
            None
        )
        .await
        .0,
        200
    );
    stop.send(()).unwrap();
    task.await.unwrap().unwrap();
    drop((owner, hub, snapshot, restored_room));
}

#[tokio::test]
async fn offline_member_credential_survives_server_restart_and_channel_export() {
    use piik_native::backup::{self, StagedBackup};
    let folder = tempfile::tempdir().unwrap();
    let (address, stop, task, _) = start_server(folder.path()).await;
    let (owner, _, _, owner_credential) = connect_with_credential(address, "owner", "Owner").await;
    let (member, session, state, credential) =
        connect_with_credential(address, "invite", "Member").await;
    let user = state.sessions.iter().find(|s| s.id == session).unwrap().user_id;
    assert_ne!(Some(user), state.channel.owner_id);
    drop((member, owner));
    stop.send(()).unwrap();
    task.await.unwrap().unwrap();

    let (address, stop, task, _) = start_server(folder.path()).await;
    let (status, bytes) = room_backup_http(address, "/channel/backup", &owner_credential, None).await;
    assert_eq!(status, 200);
    let staging = tempfile::tempdir().unwrap();
    let StagedBackup::Domain(metadata) =
        backup::stage(std::io::Cursor::new(bytes), staging.path()).unwrap()
    else {
        panic!("domain backup")
    };
    let restored = metadata.into_authority(vec![]).unwrap();
    assert_eq!(restored.user_for_credential(&credential).unwrap().id, user);

    let (status, bytes) = room_backup_http(address, "/channel/identity", &credential, None).await;
    assert_eq!(status, 200);
    let identified: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(identified["user"]["id"], user.to_string());

    let (member, session, state, _) =
        join_with_credential(address, "invite", "Member", Some(&credential)).await;
    assert!(state.sessions.iter().any(|s| s.id == session && s.user_id == user));
    drop(member);
    stop.send(()).unwrap();
    task.await.unwrap().unwrap();
}

#[tokio::test]
async fn domain_backup_restarts_its_operator_and_preserves_other_domain_room_files() {
    use piik_native::backup::{self, StagedBackup};
    let folder = tempfile::tempdir().unwrap();
    let (address, stop, task, hub) = start_server(folder.path()).await;
    let (mut owner, _, initial, credential) =
        connect_with_credential(address, "owner", "Owner").await;
    let ready = |state: &Snapshot| {
        state.channel.rooms.len() == 3 && state.channel.rooms.iter().all(|room| room.available)
    };
    let initial = if ready(&initial) {
        initial
    } else {
        state_when(&mut owner, ready).await
    };
    let old_native = initial.channel.rooms[0]
        .delivery
        .as_ref()
        .unwrap()
        .host_session_id;
    let identity = hub.lock().unwrap().authority.identity();
    let rooms = crate::room_directory(folder.path(), identity);
    let (status, bytes) =
        room_backup_http(address, "/channel/backup", &credential, None).await;
    assert_eq!(status, 200);
    let staging = tempfile::tempdir().unwrap();
    let StagedBackup::Domain(mut metadata) =
        backup::stage(std::io::Cursor::new(bytes), staging.path()).unwrap()
    else {
        panic!("domain backup")
    };
    assert_eq!(metadata.owner_key, "owner");
    let archive = |metadata: &DomainMetadata| {
        let mut bytes = vec![];
        backup::write_domain(metadata, &mut bytes).unwrap();
        bytes
    };
    metadata.owner_key = "restored-owner".into();
    // Reject only the new durable record. Ordinary old-domain admissions can
    // still commit, proving the service reopens its old operator after failure.
    let reject = rusqlite::Connection::open(folder.path().join("channel.sqlite")).unwrap();
    reject.execute_batch("CREATE TRIGGER reject_restore BEFORE INSERT ON domain_user WHEN EXISTS(SELECT 1 FROM checkpoint WHERE instr(body, 'restored-owner') > 0) BEGIN SELECT RAISE(ABORT, 'restore_rejected'); END;").unwrap();
    let (status, failure) = room_backup_http(
        address,
        "/channel/backup",
        &credential,
        Some(archive(&metadata)),
    )
    .await;
    assert_eq!(status, 409);
    assert_eq!(serde_json::from_slice::<Value>(&failure).unwrap(), json!({"error":"storage_failed"}));
    let after_failure = state_when(&mut owner, |state| {
        ready(state)
            && state.channel.rooms[0]
                .delivery
                .as_ref()
                .unwrap()
                .host_session_id
                != old_native
    })
    .await;
    assert_eq!(hub.lock().unwrap().authority.owner_admission_key(), "owner");
    reject.execute_batch("DROP TRIGGER reject_restore").unwrap();
    drop(reject);
    let (status, result) = room_backup_http(
        address,
        "/channel/backup",
        &credential,
        Some(archive(&metadata)),
    )
    .await;
    assert_eq!(status, 200, "{}", String::from_utf8_lossy(&result));
    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(frame) = owner.next().await {
            if matches!(frame.unwrap(), Message::Close(_)) {
                return;
            }
        }
    })
    .await
    .unwrap();
    let (mut owner, _, initial, current_credential) =
        connect_with_credential(address, "restored-owner", "Stale name").await;
    let restored = if ready(&initial) {
        initial
    } else {
        state_when(&mut owner, ready).await
    };
    assert_eq!(restored.channel.id, identity.0);
    assert_ne!(
        restored.channel.rooms[0]
            .delivery
            .as_ref()
            .unwrap()
            .host_session_id,
        after_failure.channel.rooms[0]
            .delivery
            .as_ref()
            .unwrap()
            .host_session_id
    );
    assert_eq!(
        room_backup_http(address, "/channel/identity", &credential, None)
            .await
            .0,
        403
    );
    assert!(restored.publications.is_empty() && restored.voice.is_empty());
    assert!(restored.channel.rooms.iter().all(|room| !room.reading));
    let previous_file = std::fs::read(rooms.join("living.sqlite")).unwrap();
    let next_id = Uuid::new_v4();
    let mut different = serde_json::to_value(metadata).unwrap();
    different["state"]["id"] = json!(next_id);
    let different: DomainMetadata = serde_json::from_value(different).unwrap();
    assert_eq!(
        room_backup_http(
            address,
            "/channel/backup",
            &current_credential,
            Some(archive(&different))
        )
        .await
        .0,
        200
    );
    let (mut owner, _, initial, _) =
        connect_with_credential(address, "restored-owner", "Owner").await;
    let admitted = |state: &Snapshot| state.sessions.len() >= 2;
    let current = if admitted(&initial) {
        initial
    } else {
        state_when(&mut owner, admitted).await
    };
    assert_eq!(current.channel.id, next_id);
    assert_eq!(current.channel.rooms.len(), 3);
    assert!(current.channel.rooms.iter().all(|room| !room.available));
    let directory = serde_json::to_value(hub.lock().unwrap().storage.load().unwrap().unwrap()).unwrap();
    let rooms_in_archive = directory["state"]["hostedRooms"].as_object().unwrap();
    assert_eq!(rooms_in_archive.len(), 3);
    assert!(rooms_in_archive.values().all(|room| room["installation"].is_null()));
    assert!(
        std::fs::read_dir(crate::room_directory(folder.path(), (next_id, identity.1)))
            .unwrap()
            .next()
            .is_none()
    );
    assert_eq!(
        std::fs::read(rooms.join("living.sqlite")).unwrap(),
        previous_file
    );
    stop.send(()).unwrap();
    task.await.unwrap().unwrap();
    drop((owner, hub));
    let (address, stop, task, hub) = start_server(folder.path()).await;
    let (mut owner, _, initial) = connect(address, "restored-owner", "Owner").await;
    let current = if admitted(&initial) {
        initial
    } else {
        state_when(&mut owner, admitted).await
    };
    assert_eq!(current.channel.id, next_id);
    assert!(current.channel.rooms.iter().all(|room| !room.available));
    stop.send(()).unwrap();
    task.await.unwrap().unwrap();
    drop((owner, hub));
}

async fn room_copy_http(
    address: std::net::SocketAddr,
    credential: &str,
    session: Uuid,
    archive: &[u8],
) -> (u16, Value) {
    let response = loopback_client()
        .post(format!("http://{address}/channel/rooms/copy"))
        .bearer_auth(credential)
        .header("X-Piik-Session", session.to_string())
        .header("Content-Type", "application/zip")
        .body(archive.to_vec())
        .send()
        .await
        .unwrap();
    let status = response.status().as_u16();
    let bytes = response.bytes().await.unwrap();
    let body = serde_json::from_slice(&bytes)
        .unwrap_or_else(|_| panic!("HTTP {status}: {}", String::from_utf8_lossy(&bytes)));
    (status, body)
}

fn copy_archive(manifest: &Value, history: &str, settings: &Value) -> Vec<u8> {
    use std::io::Write;
    let mut archive = Vec::new();
    let options = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Stored);
    let mut zip = zip::ZipWriter::new_stream(&mut archive);
    zip.start_file("manifest.json", options).unwrap();
    zip.write_all(manifest.to_string().as_bytes()).unwrap();
    zip.start_file("history.ndjson", options).unwrap();
    zip.write_all(history.as_bytes()).unwrap();
    zip.start_file("settings.json", options).unwrap();
    zip.write_all(settings.to_string().as_bytes()).unwrap();
    zip.finish().unwrap();
    archive
}

#[tokio::test]
async fn hosted_room_copy_installs_history_under_fresh_authority() {
    use piik_core::wire::{HostingMode, RoomCreationPolicy};

    let folder = tempfile::tempdir().unwrap();
    drop(
        Domain::open_with_options(
            folder.path(),
            Some("owner"),
            "http://localhost".into(),
            None,
            vec![],
            RoomCreationPolicy::Ordinary,
            Some(HostingMode::Hosted),
        )
        .unwrap(),
    );
    let (address, stop, task, hub) = start_server(folder.path()).await;
    let (mut operator, operator_session, _, owner_credential) =
        connect_with_credential(address, "owner", "Operator").await;
    let (mut creator, creator_session, _, creator_credential) =
        connect_with_credential(address, "invite", "Creator").await;
    let identity = hub.lock().unwrap().authority.identity();
    let path = crate::room_directory(folder.path(), identity).join("unrelated.sqlite");
    let locked = storage::sqlite::open_canonical(&path, Default::default()).unwrap();
    locked.execute_batch("BEGIN EXCLUSIVE; CREATE TABLE hold(value)").unwrap();
    send_request(
        &mut operator,
        json!({"type":"create_room","room":{
            "name":"Backup source","icon":"couch","access":"public","hidden":false
        }}),
    )
    .await;
    let source = state_when(&mut operator, |state| {
        state
            .channel
            .rooms
            .iter()
            .any(|room| room.name == "Backup source" && room.available)
    })
    .await
    .channel
    .rooms
    .into_iter()
    .find(|room| room.name == "Backup source")
    .unwrap();
    let backup_path = format!("/channel/rooms/{}/backup", source.id);

    // A normal browser copy carries history and archived names, without room credentials.
    let source_author = Uuid::new_v4();
    let message_id = Uuid::new_v4();
    let image_id = Uuid::new_v4();
    let thumbnail = "UklGRmFiY2RXRUJQcHJldmlldw==";
    let manifest = json!({
        "kind": "room_copy", "version": 2,
        "authors": {(source_author.to_string()): "Source author"}, "retainedFiles": []
    });
    let message = json!({
        "nonce":"source-retry",
        "id":message_id, "seq":1, "userId":source_author, "text":"Copied history", "time":1,
        "attachments":[{"id":image_id,"name":"image.png","size":1000,"mediaType":"image/png","sha256":"a".repeat(64)}],
        "inlineImages":{(image_id.to_string()):{"data":thumbnail,"mediaType":"image/webp","width":48,"height":32}},
        "reactions":{"revision":1,"counts":{"wave":1}}
    });
    let pack = |history: &str, settings: &Value| copy_archive(&manifest, history, settings);
    let (status, full) = room_backup_http(address, &backup_path, &owner_credential, None).await;
    assert_eq!(status, 200);
    let settings = json!({
        "type":"create_room",
        "room":{"name":"Imported conversation","icon":"couch",
                "access":"private","hidden":true}
    });
    let reply = json!({
        "nonce":"second", "id":Uuid::new_v4(), "seq":2, "userId":Uuid::new_v4(),
        "text":"Reply", "time":2, "attachments":[], "reactions":{"revision":0,"counts":{}},
        "reply":{"seq":1,"notify":false}
    });
    let history = format!("{message}\n{reply}\n");
    let valid = pack(&history, &settings);
    let malformed = pack("invalid history", &settings);
    let interrupted = &valid[..valid.len() - 32];
    let authority = || serde_json::to_value(hub.lock().unwrap().authority.export_backup()).unwrap();
    let before = authority();
    for (session, archive, expected_status) in [
        (operator_session, valid.as_slice(), 403),
        (creator_session, malformed.as_slice(), 400),
        (creator_session, full.as_slice(), 400),
        (creator_session, b"invalid archive".as_slice(), 400),
        // Simulate an upload ending before the ZIP directory.
        (creator_session, interrupted, 400),
    ] {
        let (status, body) = room_copy_http(address, &creator_credential, session, archive).await;
        assert_eq!(status, expected_status, "{body}");
        assert!(body["error"].is_string(), "{body}");
        assert_eq!(authority(), before);
    }
    // Settings carrying any command other than creating a room are refused.
    let (status, body) = room_copy_http(
        address,
        &creator_credential,
        creator_session,
        &pack(&history, &json!({"type":"leave"})),
    )
    .await;
    assert_eq!(status, 400, "{body}");
    assert_eq!(body["error"], "expected_create_room");
    assert_eq!(authority(), before);

    send_request(
        &mut operator,
        json!({"type":"set_room_creation_policy","policy":"owner_only"}),
    )
    .await;
    state_when(&mut operator, |state| {
        state.channel.room_creation_policy == RoomCreationPolicy::OwnerOnly
    })
    .await;
    let before = authority();
    for archive in [&[][..], valid.as_slice()] {
        let (status, body) =
            room_copy_http(address, &creator_credential, creator_session, archive).await;
        assert_eq!(status, 403, "{body}");
        assert_eq!(body["error"], "room_creation_restricted");
        assert_eq!(authority(), before);
    }

    send_request(
        &mut operator,
        json!({"type":"set_room_creation_policy","policy":"invite_only"}),
    )
    .await;
    state_when(&mut operator, |state| {
        state.channel.room_creation_policy == RoomCreationPolicy::InviteOnly
    })
    .await;
    let before = authority();
    let mut public = settings.clone();
    public["room"]["access"] = json!("public");
    public["room"]["hidden"] = json!(false);
    let (status, body) = room_copy_http(
        address,
        &creator_credential,
        creator_session,
        &pack(&history, &public),
    )
    .await;
    assert_eq!(status, 403, "{body}");
    assert_eq!(body["error"], "room_creation_restricted");
    assert_eq!(authority(), before);

    let (status, body) =
        room_copy_http(address, &creator_credential, creator_session, &valid).await;
    assert!((200..300).contains(&status), "{status}: {body}");
    let room: piik_core::host::RoomSummary =
        serde_json::from_value(body["room"].clone()).unwrap();
    assert_ne!(room.id, source.id);
    assert_ne!(room.creator_id, source_author);
    let creator_ready = state_when(&mut creator, |state| {
        state
            .channel
            .rooms
            .iter()
            .any(|r| r.id == room.id && r.manages() && r.available)
    })
    .await;
    let creator_info = creator_ready
        .sessions
        .iter()
        .find(|session| session.id == creator_session)
        .unwrap();
    assert_eq!(room.creator_id, creator_info.user_id);
    assert_ne!(Some(room.creator_id), creator_ready.channel.owner_id);
    send_request(&mut creator, json!({"type":"room_invite","roomId":room.id})).await;
    let invite = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            match event(&mut creator).await {
                Event::Reply { result: ReplyResult::Invite { key }, .. } => break key,
                Event::Error { code, .. } | Event::Reply { result: ReplyResult::Error { code }, .. } => panic!("invite failed: {code}"),
                _ => {}
            }
        }
    })
    .await
    .unwrap();
    let (mut reader, reader_session, initial) = connect(address, "invite", "Reader").await;
    assert!(!initial.channel.rooms.iter().any(|r| r.id == room.id));
    send_request(
        &mut reader,
        json!({"type":"enter_room","roomId":room.id,"inviteKey":invite}),
    )
    .await;
    state_when(&mut reader, |state| {
        state
            .channel
            .rooms
            .iter()
            .any(|r| r.id == room.id && r.reads() && r.available && !r.manages())
    })
    .await;
    send_request(
        &mut reader,
        json!({"type":"browse","roomId":room.id,"active":true}),
    )
    .await;
    let readable = state_when(&mut reader, |state| {
        state
            .channel
            .rooms
            .iter()
            .any(|r| r.id == room.id && r.reading)
    })
    .await;
    let history = room_conversation(
        &mut reader,
        reader_session,
        &readable,
        &room.id,
        ConversationCommand::History { before: None, parts: vec!["inlineImages".into()] },
    )
    .await;
    let [ConversationRecord::HistoryPage { messages, .. }] = history.as_slice() else { panic!("one history page expected") };
    let [stored, response] = messages.as_slice() else { panic!("two retained messages expected") };
    let message = &stored.message;
    assert!(message.id != message_id && message.user_id != source_author && message.user_id != room.creator_id
        && message.archived_author_name.as_deref() == Some("Source author")
        && response.message.reply.as_ref().is_some_and(|reply| reply.user_id == message.user_id
            && reply.archived_author_name.as_deref() == Some("Source author"))
        && message.text == "Copied history"
        && message.inline_images.get(&image_id).is_some_and(|image| image.data == thumbnail)
        && stored.reactions.counts.get("wave") == Some(&1));
    stop.send(()).unwrap();
    task.await.unwrap().unwrap();
}

fn copy_creator(domain: &Domain) -> (Endpoint, axum::http::HeaderMap) {
    use axum::http::{header, HeaderMap};
    let mut hub = domain.hub.lock().unwrap();
    let mut creator = Endpoint::connect(&mut hub);
    creator.request(&mut hub, json!({"type":"join","name":"Creator"}));
    let welcome = creator.drain().into_iter().find(|event| event["type"] == "welcome").unwrap();
    let mut headers = HeaderMap::new();
    let credential = welcome["credential"].as_str().unwrap();
    headers.insert(header::AUTHORIZATION, format!("Bearer {credential}").parse().unwrap());
    headers.insert(header::CONTENT_TYPE, "application/zip".parse().unwrap());
    headers.insert("x-piik-session", welcome["sessionId"].as_str().unwrap().parse().unwrap());
    (creator, headers)
}

#[tokio::test]
async fn leaving_during_copy_releases_upload_scratch() {
    use axum::{body::{Body, Bytes}, extract::State, http::StatusCode};
    use tokio::sync::oneshot;

    let folder = tempfile::tempdir().unwrap();
    let domain = Domain::open_with_options(
        folder.path(), Some("owner"), "http://localhost".into(), None, vec![],
        RoomCreationPolicy::Ordinary, Some(HostingMode::Hosted),
    ).unwrap();
    let (creator, headers) = copy_creator(&domain);
    let (started, reading) = oneshot::channel();
    let (producer, finished) = oneshot::channel::<()>();
    let body = Body::from_stream(futures_util::stream::once(async move {
        started.send(()).unwrap();
        let _ = finished.await;
        Ok::<_, std::io::Error>(Bytes::new())
    }));
    let request = tokio::spawn(backup::create_copy(State(domain.clone()), headers, body));
    tokio::time::timeout(Duration::from_secs(5), reading).await.unwrap().unwrap();
    creator.request(&mut domain.hub.lock().unwrap(), json!({"type":"leave"}));
    let (status, error) = tokio::time::timeout(Duration::from_secs(5), request)
        .await.unwrap().unwrap().unwrap_err();
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(error.0["error"], "disconnected");
    let _released = tokio::time::timeout(Duration::from_secs(5), domain.room_restore.acquire())
        .await.unwrap().unwrap();
    drop(producer);
}

#[tokio::test]
async fn staged_copy_waits_for_writer_or_releases_scratch_on_leave() {
    use axum::{body::Body, extract::State, http::StatusCode};
    use piik_core::host::RoomSummary;
    use piik_native::session::HostCommand;

    let folder = tempfile::tempdir().unwrap();
    let domain = Domain::open_with_options(
        folder.path(), Some("owner"), "http://localhost".into(), None, vec![],
        RoomCreationPolicy::Ordinary, Some(HostingMode::Hosted),
    ).unwrap();
    let (writer, mut commands) = mpsc::channel(1);
    domain.set_room_commands(Some(writer.clone()));
    let archive = copy_archive(&json!({"kind":"room_copy","version":2,"authors":{},"retainedFiles":[]}), "",
        &json!({"type":"create_room","room":{"name":"Queued copy","icon":"couch","access":"public","hidden":false}}));

    for outcome in ["leave", "created", "shutdown"] {
        let (creator, headers) = copy_creator(&domain);
        let occupied = writer.reserve().await.unwrap();
        let handles = writer.strong_count();
        let request = tokio::spawn(backup::create_copy(State(domain.clone()), headers, Body::from(archive.clone())));
        tokio::time::timeout(Duration::from_secs(5), async {
            // create_copy clones the writer only after the complete upload has been staged.
            while writer.strong_count() == handles {
                assert!(!request.is_finished(), "copy failed instead of waiting for its writer");
                tokio::task::yield_now().await;
            }
        }).await.unwrap();
        assert_eq!(domain.room_restore.available_permits(), 0);
        let check = crate::backup::observe_scratch_release(&domain.tmp_dir, &domain.room_restore);
        if outcome == "leave" {
            creator.request(&mut domain.hub.lock().unwrap(), json!({"type":"leave"}));
            let (status, error) = tokio::time::timeout(Duration::from_secs(5), request).await.unwrap().unwrap().unwrap_err();
            assert_eq!(status, StatusCode::CONFLICT);
            assert_eq!(error.0["error"], "disconnected");
            drop(occupied);
            assert!(matches!(commands.try_recv(), Err(mpsc::error::TryRecvError::Empty)));
        } else {
            drop(occupied);
            let Some(HostCommand::CreateCopy { snapshot, scratch, result }) =
                tokio::time::timeout(Duration::from_secs(5), commands.recv()).await.unwrap() else { panic!("expected staged copy") };
            let room = RoomSummary::from_policy(&snapshot.room.metadata().policy);
            assert_eq!(room.name, "Queued copy");
            assert!(!room.creator_id.is_nil());
            drop((snapshot, scratch));
            if outcome == "shutdown" {
                // Hold the writer reply open so shutdown wins after handoff.
                domain.close_clients().await;
                let (status, error) = tokio::time::timeout(Duration::from_secs(5), request).await.unwrap().unwrap().unwrap_err();
                assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
                assert_eq!(error.0["error"], "room_creation_unconfirmed");
                assert_eq!(error.0["roomId"], room.id);
                assert!(result.is_closed());
            } else {
                assert!(result.send(Ok(room)).is_ok());
                assert_eq!(request.await.unwrap().unwrap().status(), StatusCode::CREATED);
            }
        }
        check();
        assert_eq!(domain.room_restore.available_permits(), 1);
    }
}

#[tokio::test]
async fn copy_rechecks_the_client_and_room_writer_at_handoff() {
    use axum::{body::Body, extract::State};
    for failure in ["closed client", "replaced writer", "closed writer"] {
        let folder = tempfile::tempdir().unwrap();
        let domain = Domain::open_with_options(
            folder.path(), Some("owner"), "http://localhost".into(), None, vec![],
            RoomCreationPolicy::Ordinary, Some(HostingMode::Hosted),
        ).unwrap();
        let (writer, mut commands) = mpsc::channel(1);
        domain.set_room_commands(Some(writer.clone()));
        let (creator, headers) = copy_creator(&domain);
        let archive = copy_archive(&json!({"kind":"room_copy","version":2,"authors":{},"retainedFiles":[]}), "",
            &json!({"type":"create_room","room":{"name":"Queued","icon":"couch","access":"public","hidden":false}}));
        let held = writer.reserve().await.unwrap();
        let handles = writer.strong_count();
        let request = tokio::spawn(backup::create_copy(State(domain.clone()), headers, Body::from(archive)));
        tokio::time::timeout(Duration::from_secs(5), async {
            while writer.strong_count() == handles {
                assert!(!request.is_finished());
                tokio::task::yield_now().await;
            }
        }).await.unwrap();
        // Hold the commit turn while the writer grants its last slot.
        let turn = domain.turns.acquire().await.unwrap();
        drop(held);
        tokio::time::timeout(Duration::from_secs(5), async {
            while writer.capacity() != 0 { tokio::task::yield_now().await; }
        }).await.unwrap();
        let (replacement, _receiver) = mpsc::channel(1);
        match failure {
            "closed client" => { domain.hub.lock().unwrap().clients[&creator.id].output.close.send_replace(true); }
            "replaced writer" => domain.set_room_commands(Some(replacement)),
            _ => commands.close(),
        }
        drop(turn);
        let (_, error) = tokio::time::timeout(Duration::from_secs(5), request)
            .await.expect("retired handoff must settle").unwrap().unwrap_err();
        let expected = if failure == "closed client" { "disconnected" } else { "hosting_unavailable" };
        assert_eq!(error.0["error"], expected);
        assert!(commands.try_recv().is_err());
        assert_eq!(domain.room_restore.available_permits(), 1);
    }
}

#[tokio::test]
async fn owner_room_backup_rejects_busy_restore_before_reading_upload() {
    use axum::{body::{Body, Bytes}, extract::State, http::{header, HeaderMap, StatusCode}};
    use std::sync::atomic::{AtomicBool, Ordering};
    let folder = tempfile::tempdir().unwrap();
    let domain = Domain::open(folder.path(), Some("owner"), "http://localhost".into(), None, vec![]).unwrap();
    let mut headers = HeaderMap::new();
    let (commands, _writer) = mpsc::channel(1);
    {
        let mut hub = domain.hub.lock().unwrap();
        hub.room_commands = Some(commands);
        let mut owner = Endpoint::connect(&mut hub);
        owner.request(&mut hub, json!({"type":"join","ownerKey":"owner","name":"Owner"}));
        let welcome = owner.drain().into_iter().find(|event| event["type"] == "welcome").unwrap();
        let credential = welcome["credential"].as_str().unwrap();
        headers.insert(header::AUTHORIZATION, format!("Bearer {credential}").parse().unwrap());
    }
    headers.insert(header::CONTENT_TYPE, "application/zip".parse().unwrap());
    let _busy = domain.room_restore.clone().try_acquire_owned().unwrap();
    let polled = Arc::new(AtomicBool::new(false));
    let observed = polled.clone();
    let body = Body::from_stream(futures_util::stream::once(async move {
        observed.store(true, Ordering::SeqCst);
        Ok::<_, std::io::Error>(Bytes::new())
    }));
    let (status, _) = backup::restore(State(domain), headers, body).await.unwrap_err();
    assert_eq!(status, StatusCode::CONFLICT);
    assert!(!polled.load(Ordering::SeqCst));
}

#[tokio::test]
async fn cancelled_hosted_creation_waiting_for_capacity_has_no_reservation() {
    let directory = tempfile::tempdir().unwrap();
    let domain = Domain::open_with_options(
        directory.path(), Some("owner"), "http://localhost".into(), None, vec![],
        RoomCreationPolicy::Ordinary, Some(HostingMode::Hosted),
    ).unwrap();
    let (writer, mut commands) = mpsc::channel(1);
    let occupied = writer.reserve().await.unwrap();
    domain.set_room_commands(Some(writer.clone()));
    let owner = Endpoint::join(&mut domain.hub.lock().unwrap(), "owner");
    let request = Request::parse(&json!({
        "type":"create_room", "requestId":"create", "room":{
            "name":"Waiting", "icon":"couch","access":"public","hidden":false
        }
    }).to_string()).unwrap();
    let mut creation = Box::pin(create_room(&domain, owner.id, request));
    assert!(futures_util::poll!(&mut creation).is_pending());
    drop(creation);
    drop(occupied);
    assert!(matches!(commands.try_recv(), Err(mpsc::error::TryRecvError::Empty)));
    {
        let mut hub = domain.hub.lock().unwrap();
        hub.clients.remove(&owner.id);
        let effects = hub.authority.disconnect(owner.id, now());
        hub.apply(effects);
    }
    let mut hub = domain.hub.lock().unwrap();
    let mut resumed = Endpoint::connect(&mut hub);
    resumed.request(&mut hub, json!({
        "type":"join","ownerKey":"owner","sessionId":owner.session,"name":"Friend"
    }));
    let welcome = resumed.drain().into_iter().find(|event| event["type"] == "welcome").unwrap();
    assert_eq!(welcome["sessionId"], owner.session.to_string());
    assert!(welcome["state"]["channel"].get("managedRoomIds").is_none());
}

#[tokio::test]
async fn hosted_creation_waits_for_the_room_writer() {
    use piik_native::session::HostCommand;

    let directory = tempfile::tempdir().unwrap();
    let domain = Domain::open_with_options(
        directory.path(), Some("owner"), "http://localhost".into(), None, vec![],
        RoomCreationPolicy::Ordinary, Some(HostingMode::Hosted),
    ).unwrap();
    let (writer, mut commands) = mpsc::channel(1);
    let occupied = writer.reserve().await.unwrap();
    domain.set_room_commands(Some(writer.clone()));
    let mut owner = Endpoint::join(&mut domain.hub.lock().unwrap(), "owner");
    let request = Request::parse(&json!({
        "type":"create_room", "requestId":"create", "room":{
            "name":"Living room","icon":"couch","access":"public","hidden":false
        }
    }).to_string()).unwrap();
    let mut creation = Box::pin(create_room(&domain, owner.id, request));
    assert!(futures_util::poll!(&mut creation).is_pending());
    drop(occupied);
    let writer = async {
        let HostCommand::Open(open) = commands.recv().await.unwrap() else { panic!("expected room open") };
        assert!(open.result.send(Err("room_busy".into())).is_ok());
    };
    let receive_reply = async {
        while let Some(batch) = owner.events.recv().await {
            for event in batch.decode(&mut owner.images) {
                let event = serde_json::to_value(event).unwrap();
                if event["requestId"] == "create" { return event["result"].clone(); }
            }
        }
        panic!("missing room creation reply");
    };
    let (_, (), reply) = tokio::join!(creation, writer, receive_reply);
    assert_eq!(reply, json!({"type":"error","code":"room_busy"}));
}

#[tokio::test(start_paused = true)]
async fn hosted_request_deadline_releases_the_reader_but_keeps_the_commit() {
    use piik_native::session::HostCommand;
    let folder = tempfile::tempdir().unwrap();
    let domain = Domain::open_with_options(
        folder.path(), Some("owner"), "http://localhost".into(), None, vec![],
        RoomCreationPolicy::Ordinary, Some(HostingMode::Hosted),
    ).unwrap();
    let mut owner = Endpoint::join(&mut domain.hub.lock().unwrap(), "owner");
    let (writer, mut commands) = mpsc::channel(1);
    domain.set_room_commands(Some(writer.clone()));
    let create = |id| Request::parse(&json!({
        "type":"create_room", "requestId":id, "room":{
            "name":"Waiting", "icon":"couch","access":"public","hidden":false
        }
    }).to_string()).unwrap();
    // Before handoff, a full queue owns neither a room nor a future commit.
    let occupied = writer.reserve().await.unwrap();
    create_room(&domain, owner.id, create("queued")).await;
    drop(occupied);
    let events = owner.drain();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["result"]["code"], "room_busy");
    assert!(matches!(commands.try_recv(), Err(mpsc::error::TryRecvError::Empty)));

    create_room(&domain, owner.id, create("handed")).await;
    let HostCommand::Open(open) = commands.try_recv().unwrap() else { panic!("missing open") };
    let events = owner.drain();
    assert_eq!(events.last().unwrap()["result"]["type"], "unknown_outcome");
    assert_eq!(events.last().unwrap()["requestId"], "handed");
    owner.request(&mut domain.hub.lock().unwrap(), json!({"type":"set_profile","name":"Next","requestId":"next"}));
    assert_eq!(owner.drain().last().unwrap()["requestId"], "next");
    assert!(open.result.send(Err("room_busy".into())).is_ok());
    let batch = owner.events.recv().await.unwrap();
    let events = batch.decode(&mut owner.images);
    assert!(matches!(events.as_slice(), [Event::State { .. }]));

    let id = "late-delete";
    seed_offline_hosted_room(&domain, id);
    owner.drain();
    let request = Request::parse(&json!({"type":"delete_room","roomId":id,"deleteData":true,"requestId":"delete"}).to_string()).unwrap();
    let lost = Request::parse(&json!({"type":"delete_room","roomId":id,"deleteData":true,"requestId":"lost"}).to_string()).unwrap();
    let writer = async {
        let HostCommand::DeleteRetired { result, .. } = commands.recv().await.unwrap() else { panic!("missing delete") };
        drop(result);
    };
    tokio::join!(delete_room(&domain, owner.id, lost, id.into()), writer);
    let events = owner.drain();
    assert_eq!(events.last().unwrap()["requestId"], "lost");
    assert_eq!(events.last().unwrap()["result"]["type"], "unknown_outcome");
    delete_room(&domain, owner.id, request, id.into()).await;
    let HostCommand::DeleteRetired { result, .. } = commands.try_recv().unwrap() else { panic!("missing delete") };
    let events = owner.drain();
    assert_eq!(events.last().unwrap()["requestId"], "delete");
    assert_eq!(events.last().unwrap()["result"]["type"], "unknown_outcome");
    result.send(true).unwrap();
    domain.tasks.close();
    domain.tasks.wait().await;
    assert!(owner.drain().iter().all(|event| event["type"] != "reply"));
    let saved = domain.hub.lock().unwrap().storage.load().unwrap().unwrap();
    assert!(serde_json::to_value(saved).unwrap()["state"].get("pendingRoomDeletions").is_none());
}

#[tokio::test(start_paused = true)]
async fn expired_deletion_waits_release_writer_capacity_and_leave_a_durable_retry() {
    use piik_native::session::HostCommand;
    let folder = tempfile::tempdir().unwrap();
    let open = || Domain::open_with_options(
        folder.path(), Some("owner"), "http://localhost".into(), None, vec![],
        RoomCreationPolicy::Ordinary, Some(HostingMode::Hosted),
    ).unwrap();
    let room = "queued-delete";
    let request = |id: &str| Request::parse(&json!({
        "type":"delete_room", "roomId":room, "deleteData":true, "requestId":id
    }).to_string()).unwrap();

    {
        let domain = open();
        let mut owner = Endpoint::join(&mut domain.hub.lock().unwrap(), "owner");
        seed_offline_hosted_room(&domain, room);
        let (writer, mut commands) = mpsc::channel(1);
        domain.set_room_commands(Some(writer.clone()));
        let occupied = writer.reserve().await.unwrap();
        for id in ["first", "retry"] {
            delete_room(&domain, owner.id, request(id), room.into()).await;
            let events = owner.drain();
            let replies: Vec<_> = events.iter().filter(|event| event["type"] == "reply").collect();
            assert_eq!(replies.len(), 1);
            assert_eq!(replies[0]["requestId"], id);
            assert_eq!(replies[0]["result"]["type"], "unknown_outcome");
        }
        drop(occupied);
        // A queued reserve would own the released permit even before its task runs.
        drop(writer.try_reserve().expect("an expired delete still owns the writer slot"));
        assert!(matches!(commands.try_recv(), Err(mpsc::error::TryRecvError::Empty)));
        domain.tasks.close();
        domain.tasks.wait().await;
    }

    let domain = open();
    let mut owner = Endpoint::join(&mut domain.hub.lock().unwrap(), "owner");
    let saved = domain.hub.lock().unwrap().storage.load().unwrap().unwrap();
    assert_eq!(serde_json::to_value(saved).unwrap()["state"]["pendingRoomDeletions"][room], json!(owner.user));
    let (writer, mut commands) = mpsc::channel(1);
    domain.set_room_commands(Some(writer));
    delete_room(&domain, owner.id, request("resume"), room.into()).await;
    let HostCommand::DeleteRetired { id, creator, result } = commands.try_recv().unwrap() else {
        panic!("missing deletion after restart");
    };
    assert_eq!((id.as_str(), creator), (room, owner.user));
    let events = owner.drain();
    assert_eq!(events.last().unwrap()["requestId"], "resume");
    assert_eq!(events.last().unwrap()["result"]["type"], "unknown_outcome");
    result.send(true).unwrap();
    domain.tasks.close();
    domain.tasks.wait().await;
    assert!(owner.drain().iter().all(|event| event["type"] != "reply"));
    let saved = domain.hub.lock().unwrap().storage.load().unwrap().unwrap();
    assert!(serde_json::to_value(saved).unwrap()["state"].get("pendingRoomDeletions").is_none());
}

fn seed_offline_hosted_room(domain: &Domain, id: &str) {
    let mut hub = domain.hub.lock().unwrap();
    let writer = Endpoint::join(&mut hub, "owner");
    hub.authority.set_room_writer(piik_core::host::ServiceEndpoint {
        session_id: writer.session, connection_id: writer.id,
    }).unwrap();
    let policy = RoomState::new(id.into(), "Offline".into(), Default::default(), writer.user,
        piik_core::wire::RoomAccess::Public, false, None).unwrap();
    writer.request(&mut hub, json!({"type":"admit_room","room":piik_core::host::RoomSummary::from_policy(&policy)}));
    assert_eq!(hub.authority.offline_hosted_creator(id), Some(writer.user));
    let effects = hub.authority.disconnect(writer.id, now());
    hub.apply(effects);
    hub.clients.remove(&writer.id);
}

#[tokio::test]
async fn hosting_mode_change_rechecks_queued_creation_and_rolls_back_on_storage_failure() {
    let folder = tempfile::tempdir().unwrap();
    let domain = Domain::open_with_options(
        folder.path(), Some("owner"), "http://localhost".into(), None, vec![],
        RoomCreationPolicy::Ordinary, Some(HostingMode::Hosted),
    ).unwrap();
    let (writer, mut commands) = mpsc::channel(1);
    domain.set_room_commands(Some(writer.clone()));
    let (mut owner, mut service) = {
        let mut hub = domain.hub.lock().unwrap();
        let service = Endpoint::join(&mut hub, "owner");
        let owner = Endpoint::join(&mut hub, "owner");
        hub.authority.set_room_writer(piik_core::host::ServiceEndpoint {
            session_id: service.session, connection_id: service.id,
        }).unwrap();
        (owner, service)
    };
    service.drain();
    let switch = json!({"type":"set_hosting_mode","mode":"lightweight","requestId":"switch"});
    let db = rusqlite::Connection::open(folder.path().join("channel.sqlite")).unwrap();
    db.execute_batch("CREATE TRIGGER reject_header BEFORE INSERT ON checkpoint BEGIN SELECT RAISE(ABORT,'held'); END;").unwrap();
    owner.request(&mut domain.hub.lock().unwrap(), switch.clone());
    assert_eq!(owner.drain().last().unwrap()["result"]["code"], "storage_failed");
    assert!(service.drain().is_empty());
    assert_eq!(domain.channel_settings().1, HostingMode::Hosted);
    db.execute_batch("DROP TRIGGER reject_header").unwrap();

    let occupied = writer.reserve().await.unwrap();
    let request = Request::parse(&json!({
        "type":"create_room", "requestId":"create",
        "room":{"name":"Queued","icon":"couch","access":"public","hidden":false}
    }).to_string()).unwrap();
    let mut creation = Box::pin(create_room(&domain, owner.id, request));
    assert!(futures_util::poll!(&mut creation).is_pending());
    // The first turn selected Hosted. The writer slot is still occupied.
    let turn = domain.turns.acquire().await.unwrap();
    owner.request(&mut domain.hub.lock().unwrap(), switch);
    assert_eq!(domain.channel_settings().1, HostingMode::Lightweight);
    drop(turn);
    drop(occupied);
    tokio::time::timeout(Duration::from_secs(5), creation).await.unwrap();
    assert!(commands.try_recv().is_err());
    let replies = owner.drain();
    assert_eq!(replies.iter().find(|e| e["requestId"] == "create").unwrap()["result"]["code"], "hosting_mode_unavailable");
    assert!(replies.iter().all(|e| e["state"]["channel"].get("managedRoomIds").is_none()));
}

#[tokio::test]
async fn hosted_creation_rechecks_the_room_writer_at_handoff() {
    for replace in [true, false] {
        let folder = tempfile::tempdir().unwrap();
        let domain = Domain::open_with_options(
            folder.path(), Some("owner"), "http://localhost".into(), None, vec![],
            RoomCreationPolicy::Ordinary, Some(HostingMode::Hosted),
        ).unwrap();
        let (writer, mut commands) = mpsc::channel(1);
        domain.set_room_commands(Some(writer.clone()));
        let mut owner = Endpoint::join(&mut domain.hub.lock().unwrap(), "owner");
        let request = Request::parse(&json!({
            "type":"create_room","requestId":"create",
            "room":{"name":"Queued","icon":"couch","access":"public","hidden":false}
        }).to_string()).unwrap();
        let occupied = writer.reserve().await.unwrap();
        let mut creation = Box::pin(create_room(&domain, owner.id, request));
        // Start the first turn, then hold the next one until creation has its writer slot.
        assert!(futures_util::poll!(&mut creation).is_pending());
        let turn = domain.turns.acquire().await.unwrap();
        drop(occupied);
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                assert!(futures_util::poll!(&mut creation).is_pending());
                if writer.capacity() == 0 { break; }
                tokio::task::yield_now().await;
            }
        }).await.unwrap();
        let (replacement, mut other) = mpsc::channel(1);
        if replace {
            domain.set_room_commands(Some(replacement));
        } else {
            commands.close();
        }
        drop(turn);
        tokio::time::timeout(Duration::from_secs(5), creation).await.unwrap();
        assert!(commands.try_recv().is_err());
        assert!(other.try_recv().is_err());
        let events = owner.drain();
        let mut replies = events.iter().filter(|e| e["requestId"] == "create");
        assert_eq!(replies.next().unwrap()["result"], json!({"type":"error","code":"hosting_unavailable"}));
        assert!(replies.next().is_none());
        let last = events.iter().rev().find(|e| e["type"] == "state").unwrap();
        assert!(last["state"]["channel"].get("managedRoomIds").is_none());
    }
}

#[tokio::test]
async fn hosted_creation_reservation_follows_writer_outcome() {
    use piik_native::{hosted_room::HostedRoom, session::HostCommand};

    let folder = tempfile::tempdir().unwrap();
    let domain = Domain::open_with_options(
        folder.path(), Some("owner"), "http://localhost".into(), None, vec![],
        RoomCreationPolicy::Ordinary, Some(HostingMode::Hosted),
    ).unwrap();
    let (writer, mut commands) = mpsc::channel(1);
    let mut owner = {
        let mut hub = domain.hub.lock().unwrap();
        hub.room_commands = Some(writer);
        Endpoint::join(&mut hub, "owner")
    };
    let request = || Request::parse(&json!({
        "type":"create_room", "requestId":"create", "room":{
            "name":"Living room","icon":"couch","access":"public","hidden":false
        }
    }).to_string()).unwrap();

    // Cancel after handoff, before the writer settles the reservation.
    {
        let mut creating = Box::pin(create_room(&domain, owner.id, request()));
        let handoff = tokio::select! {
            _ = &mut creating => panic!("finished before the room writer replied"),
            command = commands.recv() => command.expect("room writer is live"),
        };
        drop(creating);
        let HostCommand::Open(open) = handoff else {
            panic!("expected room open");
        };
        let id = open.room.id;
        assert!(open.result.send(Err("room_busy".into())).is_ok());
        let events = owner.until_request("create").await;
        assert!(events.iter().any(|event| event["type"] == "state"
            && !event["state"]["channel"]["managedRoomIds"].as_array().is_some_and(|ids| ids.contains(&json!(id)))));
    }
    {
        let room_id = "offline-delete";
        seed_offline_hosted_room(&domain, room_id);
        owner.drain();
        let request = Request::parse(&json!({"type":"delete_room","roomId":room_id,"deleteData":true,"requestId":"delete"}).to_string()).unwrap();
        let mut deleting = Box::pin(delete_room(&domain, owner.id, request, room_id.into()));
        let handoff = tokio::select! {
            _ = &mut deleting => panic!("finished before the room writer replied"),
            command = commands.recv() => command.expect("room writer is live"),
        };
        drop(deleting);
        let HostCommand::DeleteRetired { id, creator, result } = handoff else {
            panic!("expected data retirement");
        };
        assert_eq!((id.as_str(), creator), (room_id, owner.user));
        result.send(true).unwrap();
        let events = owner.until_request("delete").await;
        assert!(events.iter().any(|event| event["result"] == json!({"type":"deleted", "dataRemoved":true})));
        let saved = domain.hub.lock().unwrap().storage.load().unwrap().unwrap();
        assert!(serde_json::to_value(saved).unwrap()["state"].get("pendingRoomDeletions").is_none());
    }
    for (outcome, correlated) in [
        ("room_busy", true), ("room_created_connection_failed", true), ("room_creation_unconfirmed", true), ("success", true),
        ("room_busy", false), ("success", false),
    ] {
        let mut create = request();
        if !correlated {
            create.request_id = None;
        }
        let writer = async {
            let HostCommand::Open(open) = commands.recv().await.unwrap() else {
                panic!("expected room open");
            };
            let id = open.room.id.clone();
            if outcome == "room_busy" {
                assert!(open.result.send(Err(outcome.into())).is_ok());
            } else {
                let path = folder.path().join(format!("{id}.sqlite"));
                let room = HostedRoom::create(&path, open.room.into_policy(open.creator_id).unwrap()).unwrap();
                if outcome == "success" {
                    assert!(open.result.send(Ok(room.summary())).is_ok());
                } else if outcome == "room_created_connection_failed" {
                    assert!(open.result.send(Err(outcome.into())).is_ok());
                } else {
                    drop(open.result);
                }
            }
            id
        };
        let creating = create_room(&domain, owner.id, create);
        let mut events = Vec::new();
        let reading = async {
            tokio::pin!(creating);
            loop {
                tokio::select! {
                    _ = &mut creating => break,
                    batch = owner.events.recv() => {
                        let batch = batch.unwrap();
                        events.extend(batch.decode(&mut owner.images).iter().map(|event| serde_json::to_value(event).unwrap()));
                    }
                }
            }
        };
        let (_, id) = tokio::join!(reading, writer);
        events.extend(owner.drain());
        let snapshots: Vec<_> = events.iter()
            .filter(|event| event["type"] == "state")
            .map(|event| event["state"]["channel"]["managedRoomIds"].as_array().cloned().unwrap_or_default())
            .collect();
        assert!(snapshots[0].contains(&json!(id)));
        assert_eq!(snapshots.last().unwrap().contains(&json!(id)), outcome != "room_busy");
        let terminal: Vec<_> = events.iter()
            .filter(|event| matches!(event["type"].as_str(), Some("reply" | "error")))
            .collect();
        if correlated {
            assert_eq!(terminal.len(), 1, "{events:?}");
            let reply = terminal[0];
            assert_eq!(reply["type"], "reply");
            assert_eq!(reply["requestId"], "create");
            assert!(reply.get("roomId").is_none());
            if outcome == "success" {
                assert_eq!(reply["result"]["type"], "room_created");
            } else {
                assert_eq!(reply["result"], json!({"type":"error","code":outcome}));
            }
        } else if outcome == "success" {
            assert!(terminal.is_empty(), "{events:?}");
        } else {
            assert_eq!(terminal, vec![&json!({"type":"error","code":outcome})]);
        }
        if outcome == "room_creation_unconfirmed" {
            owner.request(&mut domain.hub.lock().unwrap(), json!({"type":"cancel_room_creation","roomId":id}));
            assert!(owner.drain().iter().any(|event| event["type"] == "state"),
                "the creator must still own the reservation after a lost writer reply");
        }
    }
    let owner_id = owner.id;
    let resume_during_install = async {
        let snapshot = owner.events.recv().await.unwrap();
        snapshot.decode(&mut owner.images);
        let HostCommand::Open(open) = commands.recv().await.unwrap() else {
            panic!("expected room open");
        };
        let room_id = open.room.id.clone();
        let mut hub = domain.hub.lock().unwrap();
        let mut resumed = Endpoint::connect(&mut hub);
        resumed.request(&mut hub, json!({
            "type":"join", "ownerKey":"owner", "sessionId":owner.session, "name":"Friend"
        }));
        assert_eq!(hub.authority.current_connection(owner.session), Some(resumed.id));
        assert!(resumed.drain().iter().any(|event|
            event["type"] == "welcome" && event["state"]["channel"]["managedRoomIds"]
                .as_array().is_some_and(|ids| ids.contains(&json!(room_id)))));
        assert!(open.result.send(Err("room_busy".into())).is_ok());
        drop(hub);
        let batch = resumed.events.recv().await.unwrap();
        let events: Vec<_> = batch.decode(&mut resumed.images).iter().map(|e| serde_json::to_value(e).unwrap()).collect();
        (events, room_id)
    };
    let (_, (events, id)) = tokio::join!(
        create_room(&domain, owner_id, request()), resume_during_install
    );
    assert!(events.iter().any(|event|
        event["type"] == "state" && !event["state"]["channel"]["managedRoomIds"]
            .as_array().is_some_and(|ids| ids.contains(&json!(id)))),
        "confirmed failure must clear the reservation after a session resumes");

}

#[test]
fn room_read_ahead_only_admits_empty_probes_and_stops_at_leave_or_capacity() {
    let (events, mut queue) = mpsc::unbounded_channel();
    let output = Client::new(events, watch::channel(false).0).output;
    let mut pending = ReadAhead::default();
    let wake = r#"{"type":"profiles","requestId":"wake","ids":[]}"#;
    pending.receive(wake.into(), &output);
    assert!(pending.frames.is_empty());
    assert_eq!(queue.try_recv().unwrap().frames.len(), 1);
    pending.receive(r#"{"type":"profiles","ids":[],"requestId":"probe","omitAvatars":true}"#.into(), &output);
    assert!(pending.frames.is_empty());
    assert_eq!(queue.try_recv().unwrap().frames.len(), 1);
    for ordered in [
        json!({"type":"profiles","ids":[]}),
        json!({"type":"profiles","requestId":"all"}),
        json!({"type":"profiles","requestId":"all","ids":null}),
        json!({"type":"profiles","requestId":"search","ids":[],"query":""}),
        json!({"type":"profiles","requestId":"page","ids":[],"after":Uuid::new_v4()}),
        json!({"type":"profiles","requestId":"named","ids":[Uuid::new_v4()]}),
        json!({"type":"profiles","requestId":"names","omitAvatars":true}),
        json!({"type":"profiles","requestId":"some","ids":[Uuid::new_v4()],"omitAvatars":true}),
    ] {
        let text = ordered.to_string();
        pending.receive(text.clone().into(), &output);
        assert_eq!(pending.pop().unwrap().as_str(), text);
    }
    // The queued frame must not retain the socket's backing allocation.
    let mut backing = String::with_capacity(piik_core::wire::CHANNEL_MESSAGE_BYTES);
    backing.push_str("{}");
    pending.receive(backing.into(), &output);
    assert_eq!(pending.frames[0].capacity(), pending.bytes);
    for _ in 1..ReadAhead::MAX_FRAMES {
        assert!(pending.can_read());
        pending.receive("{}".into(), &output);
    }
    assert!(!pending.can_read());
    pending.pop().unwrap();
    assert!(pending.can_read());
    let padded = wake.to_owned() + &" ".repeat(piik_core::wire::CHANNEL_MESSAGE_BYTES - wake.len());
    pending.receive(padded.into(), &output);
    pending.pop().unwrap();
    assert!(!pending.can_read(), "large frames are limited by bytes as well as count");
    while pending.pop().is_some() {}
    assert_eq!(pending.bytes, 0);
    assert!(queue.try_recv().is_err());
    for frame in [
        r#"{"type":"leave"}"#.to_owned(),
        format!(r#"{{"extra":"{}","type":"le\u0061ve"}}"#, "x".repeat(PROBE_BYTES)),
        format!(r#"{{"type":"profiles","type":"leave","extra":"{}"}}"#, "x".repeat(PROBE_BYTES)),
    ] {
        assert!(pending.can_read());
        pending.receive(frame.into(), &output);
        assert!(!pending.can_read());
        pending.pop().unwrap();
    }
}

#[test]
fn a_probe_can_follow_several_large_projections_but_cannot_fill_the_output_queue() {
    let (events, mut queue) = mpsc::unbounded_channel();
    let output = Client::new(events, watch::channel(false).0).output;
    let mut pending = ReadAhead::default();
    // Model the wire size of a 30-person room without retaining a second
    // decoded copy of the large payload while the current turn is pending.
    let large = json!({"type":"profiles","ids":[],"requestId":"padded","extra":"x".repeat(300_000)}).to_string();
    for _ in 0..6 {
        pending.receive(large.clone().into(), &output);
        assert!(pending.can_read());
    }
    let id = "\u{1}".repeat(piik_core::wire::ID_BYTES);
    let text = json!({"type":"profiles","ids":[],"requestId":id}).to_string();
    assert!(text.len() <= PROBE_BYTES);
    pending.receive(text.into(), &output);
    assert_eq!(pending.frames.len(), 6);
    let first = queue.try_recv().unwrap();
    let decoded: Value = serde_json::from_str(&first.frames[0].0).unwrap();
    assert_eq!(decoded["requestId"], id);
    assert!(first.first_reply.is_none());
    let available = output.probes.available_permits();
    let rest = output.probes.try_acquire_many(available as u32).unwrap();
    let wake = r#"{"type":"profiles","ids":[],"requestId":"next"}"#;
    pending.receive(wake.into(), &output);
    assert_eq!(pending.frames.back().unwrap(), wake);
    assert!(queue.try_recv().is_err());
    assert!(!*output.close.borrow());
    drop((first, rest));
    assert_eq!(output.probes.available_permits(), ReadAhead::MAX_FRAMES);
}

// This is the same request the page sends when it regains visibility. It
// must finish before the writer is released, even behind an ordered edit.
async fn probe_during_room_work<S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin>(socket: &mut WebSocketStream<S>) {
    send_request(socket, json!({"type":"profiles","requestId":"wake","ids":[]})).await;
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if let Event::Reply { request_id, room_id, result } = event(socket).await {
                assert_eq!(request_id, "wake", "only the liveness check may bypass room work");
                assert!(room_id.is_none());
                assert!(matches!(result, ReplyResult::Profiles { profiles, total: 0, next_cursor: None, omitted_avatars }
                    if profiles.is_empty() && omitted_avatars.is_empty()));
                break;
            }
        }
    }).await.expect("a pending room writer blocked the connection check");
}

#[tokio::test]
async fn deployment_identity_check_waits_for_the_channel_writer_without_a_login() {
    let folder = tempfile::tempdir().unwrap();
    let domain = Domain::open(folder.path(), Some("owner"), "http://localhost".into(), None, vec![]).unwrap();
    let held = domain.turns.acquire().await.unwrap();
    let check = identify(State(domain.clone()), HeaderMap::new());
    let idle = Arc::strong_count(&domain.turns);
    tokio::pin!(check);
    assert!(futures_util::poll!(&mut check).is_pending());
    assert_eq!(Arc::strong_count(&domain.turns), idle + 1, "identity must queue on the writer");
    drop(held);
    let (status, Json(body)) = tokio::time::timeout(Duration::from_secs(3), check)
        .await.expect("channel writer did not resume").unwrap_err();
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body, json!({"error":"forbidden"}));
}

#[tokio::test]
async fn empty_profile_probe_survives_a_busy_domain_after_welcome() {
    let folder = tempfile::tempdir().unwrap();
    let domain = Domain::open(folder.path(), Some("owner"), "http://localhost".into(), None, vec![]).unwrap();
    let mut socket = in_memory_owner(&domain).await;
    // Only this socket can queue on the writer. No expiry loop or other client runs here.
    let held = domain.turns.acquire().await.unwrap();
    let idle = Arc::strong_count(&domain.turns);
    for id in ["first", "second"] {
        send_request(&mut socket, json!({"type":"profiles","requestId":id})).await;
    }
    tokio::time::timeout(Duration::from_secs(3), async {
        while Arc::strong_count(&domain.turns) == idle { tokio::task::yield_now().await; }
    }).await.expect("the first directory read must queue before the probe");

    tokio::time::pause();
    probe_during_room_work(&mut socket).await;
    let mut pings = 0;
    let blocked = tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            assert!(matches!(socket.next().await.unwrap().unwrap(), Message::Ping(_)));
            socket.flush().await.unwrap(); // Tungstenite queued the Pong.
            pings += 1;
        }
    }).await;
    assert!(blocked.is_err() && pings >= 5);
    tokio::time::resume();
    drop(held);
    for expected in ["first", "second"] {
        let reply = tokio::time::timeout(Duration::from_secs(3), event(&mut socket)).await.unwrap();
        assert!(matches!(reply, Event::Reply { request_id, result: ReplyResult::Profiles { .. }, .. } if request_id == expected));
    }
    drop(socket);
    domain.tasks.close();
    tokio::time::timeout(Duration::from_secs(3), domain.tasks.wait()).await.unwrap();
}

#[tokio::test]
async fn channel_turn_blocks_welcome_but_not_upgrade_or_static_files() {
    let folder = tempfile::tempdir().unwrap();
    let domain = Domain::open(folder.path(), Some("owner"), "http://localhost".into(), None, vec![]).unwrap();
    let web = tempfile::tempdir().unwrap();
    let files = [("index.html", "<link rel=stylesheet href=/assets/site.css>"), ("assets/site.css", "body{}")];
    std::fs::create_dir(web.path().join("assets")).unwrap();
    for (path, body) in files {
        std::fs::write(web.path().join(path), body).unwrap();
    }
    // Only Join can queue a turn here. Serve the production routes without the expiry timer.
    let routes = domain.channel_router(crate::web::frontend(web.path()).unwrap());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let (stop, stopped) = oneshot::channel();
    let service = tokio::spawn(crate::web::serve_http(listener, routes, crate::web::HttpEntry::Channel, async {
        let _ = stopped.await;
    }));

    let held = domain.turns.acquire().await.unwrap();
    let mut guest = tokio::time::timeout(Duration::from_secs(3), open_socket(address)).await.expect("HTTP 101");
    let idle = Arc::strong_count(&domain.turns);
    send_request(&mut guest, json!({"type":"join","name":"Guest"})).await;
    tokio::time::timeout(Duration::from_secs(3), async {
        while Arc::strong_count(&domain.turns) == idle { tokio::task::yield_now().await; }
    }).await.expect("Join must queue on the writer");

    let client = loopback_client();
    for (path, body) in [("", files[0].1), files[1]] {
        let response = client.get(format!("http://{address}/{path}")).send().await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.text().await.unwrap(), body);
    }
    {
        let welcome = event(&mut guest);
        tokio::pin!(welcome);
        assert!(futures_util::poll!(&mut welcome).is_pending());
        drop(held);
        assert!(matches!(tokio::time::timeout(Duration::from_secs(3), welcome).await.unwrap(), Event::Welcome { .. }));
    }

    drop((client, guest));
    stop.send(()).unwrap();
    service.await.unwrap().unwrap();
    domain.tasks.close();
    tokio::time::timeout(Duration::from_secs(3), domain.tasks.wait()).await.unwrap();
}

#[tokio::test]
async fn queued_create_and_probe_do_not_block_another_join() {
    let folder = tempfile::tempdir().unwrap();
    let domain = Domain::open_with_options(
        folder.path(), Some("owner"), "http://localhost".into(), None, vec![],
        RoomCreationPolicy::Ordinary, Some(HostingMode::Lightweight),
    ).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    // Only the owner's socket can request turns until we open the second socket.
    // Serve the real channel routes without the periodic expiry task.
    let routes = domain.channel_router(Router::new());
    let (stop, stopped) = oneshot::channel();
    let service = tokio::spawn(async move {
        axum::serve(listener, routes)
            .with_graceful_shutdown(async { let _ = stopped.await; })
            .await.unwrap();
    });
    let (mut owner, _, _) = connect(address, "owner", "Owner").await;
    let held = domain.turns.acquire().await.unwrap();
    send_request(&mut owner, json!({
        "type":"create_room", "requestId":"create", "room":{
            "name":"Living room","icon":"couch","access":"public","hidden":false
        }
    })).await;
    probe_during_room_work(&mut owner).await;
    drop(held);

    let guest = tokio::time::timeout(Duration::from_secs(3), async {
        let (guest, _, _) = connect(address, "invite", "Guest").await;
        guest
    }).await.expect("a queued probe stalled Welcome on another connection");
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if let Event::Reply { request_id, result, .. } = event(&mut owner).await {
                assert_eq!(request_id, "create");
                assert!(matches!(result, ReplyResult::RoomCreated { .. }));
                return;
            }
        }
    }).await.expect("the queued creation must settle");
    drop((owner, guest));
    stop.send(()).unwrap();
    service.await.unwrap();
    domain.tasks.close();
    tokio::time::timeout(Duration::from_secs(3), domain.tasks.wait()).await.unwrap();
    assert!(domain.hub.lock().unwrap().clients.is_empty());
}

#[tokio::test]
async fn room_writer_work_does_not_spend_the_socket_read_timeout() {
    use piik_native::session::HostCommand;

    let folder = tempfile::tempdir().unwrap();
    let domain = Domain::open_with_options(
        folder.path(), Some("owner"), "http://localhost".into(), None, vec![],
        RoomCreationPolicy::Ordinary, Some(HostingMode::Hosted),
    ).unwrap();
    let (writer, mut commands) = mpsc::channel(1);
    domain.set_room_commands(Some(writer));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let (stop, stopped) = oneshot::channel();
    let service = tokio::spawn(domain.clone().serve(listener, Router::new(), async {
        let _ = stopped.await;
    }));
    let (mut socket, _, _) = connect(address, "owner", "Owner").await;
    socket.send(Message::Text(json!({
        "type":"create_room", "requestId":"create", "room":{
            "name":"Living room","icon":"couch","access":"public","hidden":false
        }
    }).to_string().into())).await.unwrap();
    socket.send(Message::Text(json!({
        "type":"set_profile", "requestId":"profile", "name":"After creation"
    }).to_string().into())).await.unwrap();
    let HostCommand::Open(open) = tokio::time::timeout(Duration::from_secs(5), commands.recv())
        .await.unwrap().unwrap() else { panic!("expected room create"); };
    send_request(&mut socket, json!({"type":"profiles","requestId":"malformed","ids":false})).await;
    send_request(&mut socket, json!({"type":"profiles","requestId":"search","ids":[],"query":""})).await;
    send_request(&mut socket, json!({"type":"profiles","requestId":"named","ids":[Uuid::new_v4()]})).await;
    probe_during_room_work(&mut socket).await;
    let client = tokio::spawn(async move {
        let mut pings = 0;
        let mut outcomes = Vec::new();
        loop {
            match socket.next().await {
                Some(Ok(Message::Ping(bytes))) => {
                    pings += 1;
                    if socket.send(Message::Pong(bytes)).await.is_err() {
                        return (false, pings, outcomes);
                    }
                }
                Some(Ok(Message::Text(text))) => {
                    let event: Event = serde_json::from_str(&text).unwrap();
                    match event {
                        Event::Reply { request_id, room_id: None, result: ReplyResult::Error { code } } => {
                            assert_eq!(code, match request_id.as_str() {
                                "create" => "room_busy",
                                "malformed" => "invalid_request",
                                "search" => "invalid_profile_query",
                                _ => panic!("unexpected failure: {request_id}"),
                            });
                            outcomes.push(request_id);
                        }
                        Event::Reply { request_id, result: ReplyResult::Done, .. } if request_id == "profile" => {
                            outcomes.push(request_id);
                        }
                        Event::Reply { request_id, result: ReplyResult::Profiles { .. }, .. } => {
                            outcomes.push(request_id);
                            let _ = socket.close(None).await;
                            return (true, pings, outcomes);
                        }
                        _ => {}
                    }
                }
                Some(Ok(Message::Pong(_))) => {}
                _ => return (false, pings, outcomes),
            }
        }
    });
    // The server's own writer takes longer than the socket read timeout.
    // The single client keeps answering Ping while its next command waits in order.
    tokio::time::sleep(crate::domain::WS_READ_TIMEOUT + Duration::from_secs(1)).await;
    assert_eq!(domain.hub.lock().unwrap().authority.owner_name().as_deref(), Some("Owner"));
    assert!(open.result.send(Err("room_busy".into())).is_ok());
    let outcome = tokio::time::timeout(Duration::from_secs(5), client).await;
    let _ = stop.send(());
    tokio::time::timeout(Duration::from_secs(5), service).await.unwrap().unwrap().unwrap();
    let (alive, pings, outcomes) = outcome.unwrap().unwrap();
    eprintln!("delayed writer: alive={alive}, answered_pings={pings}, outcomes={outcomes:?}");
    assert!(pings >= 4, "client answered the server's heartbeats during the writer wait");
    assert!(alive, "server work must not make the responsive client idle");
    assert_eq!(outcomes, ["create", "profile", "malformed", "search", "named"], "commands remain ordered");
}

#[tokio::test]
async fn a_cancelled_caller_does_not_interrupt_a_commit_or_block_the_runtime() {
    let folder = tempfile::tempdir().unwrap();
    let domain = Domain::open(folder.path(), Some("owner"), "http://localhost".into(), None, vec![]).unwrap();
    let (entered, started) = oneshot::channel();
    let (finish, release) = std::sync::mpsc::channel();
    let (record, mut completed) = oneshot::channel();
    let state = domain.clone();
    let writer = tokio::spawn(async move {
        state.turn(move |_| {
            entered.send(std::thread::current().id()).unwrap();
            release.recv_timeout(Duration::from_secs(5)).expect("runtime stayed responsive");
            record.send(()).unwrap();
        }).await
    });
    assert_ne!(started.await.unwrap(), std::thread::current().id());
    writer.abort();
    assert!(writer.await.unwrap_err().is_cancelled());
    let mut cancelled = Box::pin(domain.turn(|_| panic!("cancelled before admission")));
    assert!(futures_util::poll!(&mut cancelled).is_pending());
    drop(cancelled);
    let mut next = Box::pin(domain.turn(move |_| completed.try_recv().is_ok()));
    assert!(futures_util::poll!(&mut next).is_pending());
    finish.send(()).unwrap();
    assert!(tokio::time::timeout(Duration::from_secs(5), next).await.unwrap());
}

#[tokio::test(start_paused = true)]
async fn shutdown_cancels_expiry_waiting_for_the_domain_writer() {
    let folder = tempfile::tempdir().unwrap();
    let domain = Domain::open(folder.path(), Some("owner"), "http://localhost".into(), None, vec![]).unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let writer = domain.turns.acquire().await.unwrap();
    let (stop, stopped) = oneshot::channel();
    let mut service = Box::pin(domain.clone().serve(listener, Router::new(), async {
        stopped.await.unwrap();
    }));

    // Hold the writer until both the expiry tick and shutdown have requested it.
    assert!(futures_util::poll!(&mut service).is_pending());
    tokio::time::advance(Duration::from_secs(1)).await;
    assert!(futures_util::poll!(&mut service).is_pending());
    stop.send(()).unwrap();
    assert!(futures_util::poll!(&mut service).is_pending());
    drop(writer);
    tokio::time::resume();
    tokio::time::timeout(Duration::from_secs(5), service).await
        .expect("stopped expiry must release its place ahead of shutdown").unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 1)]
async fn buffered_room_registrations_drain_with_one_runtime_worker() {
    use piik_core::wire::RoomAccess;

    let folder = tempfile::tempdir().unwrap();
    let domain = Domain::open(folder.path(), Some("owner"), "http://localhost".into(), None, vec![]).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let (stop, stopped) = oneshot::channel();
    let service = tokio::spawn(domain.clone().serve(listener, Router::new(), async { let _ = stopped.await; }));
    let (mut socket, session, _) = connect(address, "owner", "Owner").await;
    let rooms: Vec<_> = (0..32).map(|index| piik_core::host::RoomHost::new(RoomState::new(
        format!("room-{index}"), format!("Room {index}"), Default::default(),
        domain.identity().1, RoomAccess::Public, false, None,
    ).unwrap())).collect();
    {
        let mut hub = domain.hub.lock().unwrap();
        let connection = hub.authority.current_connection(session).unwrap();
        for host in &rooms {
            let room = host.summary();
            let effects = hub.authority.handle(connection, Request::parse(&json!({
                "type":"admit_room", "room":room,
            }).to_string()).unwrap(), now());
            let accepted = hub.authority.handle(connection, Request::parse(&json!({"type":"accept_room_installation","roomId":room.id,"installation":host.installation()}).to_string()).unwrap(), now());
            assert!(!accepted.events.iter().any(|(_, event)| matches!(event, Event::Error { .. })));
            assert!(effects.close.is_empty());
            assert!(!effects.events.iter().any(|(_, event)| matches!(event, Event::Error { .. })));
        }
    }
    for (index, host) in rooms.iter().enumerate() {
        socket.feed(Message::Text(json!({
            "type":"host_register", "installation":host.installation(), "room":host.summary(), "requestId":format!("register-{index}"),
        }).to_string().into())).await.unwrap();
    }
    socket.flush().await.unwrap();
    let health = async {
        let response = loopback_client().get(format!("http://{address}/healthz")).send().await.unwrap();
        assert_eq!(response.status(), 200);
        assert_eq!(response.text().await.unwrap(), HEALTH_MARKER);
    };
    let registrations = async {
        let mut acknowledgements = Vec::new();
        loop {
            match socket.next().await {
                Some(Ok(Message::Text(text))) => match serde_json::from_str::<Event>(&text).unwrap() {
                    Event::Reply { request_id, result: ReplyResult::Done, .. } if request_id.starts_with("register-") => {
                        acknowledgements.push(request_id);
                        if acknowledgements.len() == rooms.len() { break; }
                    }
                    Event::Error { code, .. } | Event::Reply { result: ReplyResult::Error { code }, .. } => panic!("registration error: {code}"),
                    _ => {}
                },
                Some(Ok(Message::Ping(bytes))) => { let _ = socket.send(Message::Pong(bytes)).await; }
                Some(Ok(Message::Pong(_))) => {}
                terminal => {
                    eprintln!("registration terminal: {terminal:?}");
                    break;
                }
            }
        }
        acknowledgements
    };
    let result = tokio::time::timeout(Duration::from_secs(5), async {
        tokio::join!(health, registrations).1
    }).await;
    let _ = socket.close(None).await;
    stop.send(()).unwrap();
    tokio::time::timeout(Duration::from_secs(5), service).await.unwrap().unwrap().unwrap();
    let acknowledgements = result.unwrap();
    eprintln!("single-worker buffered registration: acknowledgements={}/32", acknowledgements.len());
    assert_eq!(acknowledgements, (0..32).map(|index| format!("register-{index}")).collect::<Vec<_>>());
}

#[test]
fn one_disconnect_turn_delivers_all_room_inputs_in_order() {
    use piik_core::wire::RoomAccess;
    let temp = tempfile::tempdir().unwrap();
    let domain = Domain::open(temp.path(), Some("owner"), "http://localhost".into(), None, vec![]).unwrap();
    let mut hub = domain.hub.lock().unwrap();
    let mut writer = Endpoint::join(&mut hub, "owner");
    let mut member = Endpoint::join(&mut hub, "invite");
    writer.drain();
    for index in 0..65 {
        let host = piik_core::host::RoomHost::new(RoomState::new(format!("room-{index}"), format!("Room {index}"),
            Default::default(), writer.user, RoomAccess::Public, false, None).unwrap());
        let room = host.summary();
        for command in [json!({"type":"admit_room","room":room}), json!({"type":"accept_room_installation","roomId":room.id,"installation":host.installation()}), json!({"type":"host_register","room":room,"installation":host.installation()})] {
            writer.request(&mut hub, command);
            let events = writer.drain();
            assert!(events.iter().all(|e| e["type"] != "error"));
            member.drain();
        }
    }
    let closing = hub.clients[&writer.id].output.close.subscribe();
    assert!(!*closing.borrow());
    assert!(writer.drain().is_empty());
    let turn = hub.authority.disconnect(member.id, now());
    let expected = turn.events.iter().filter(|(id, event)| *id == writer.id && matches!(event, Event::HostInput { .. })).count();
    let ordered_event = |event: &Event| {
        let json = serde_json::to_value(event).unwrap();
        if matches!(event, Event::HostInput { .. }) { json } else { json["type"].clone() }
    };
    let ordered: Vec<_> = turn.events.iter().filter(|(id, _)| *id == writer.id)
        .map(|(_, event)| ordered_event(event)).collect();
    hub.apply(turn);
    let actual = writer.take_events();
    assert_eq!(expected, 65);
    assert_eq!(actual.iter().map(ordered_event).collect::<Vec<_>>(), ordered);
    assert_eq!(actual.iter().filter(|event| matches!(event, Event::HostInput { .. })).count(), 65);
    assert!(!*closing.borrow());
}

#[tokio::test(start_paused = true)]
async fn queue_age_reaches_the_reply_after_earlier_frames_and_ping() {
    use axum::extract::ws::Message;
    let (events, mut queue) = mpsc::unbounded_channel();
    let (close, mut closing) = watch::channel(false);
    let mut client = Client::new(events, close);
    let state = || Event::ConversationState {
        state: piik_core::wire::ConversationSnapshot {
            channel: piik_core::wire::ConversationChannelInfo { hosting_mode: HostingMode::Lightweight, rooms: vec![] },
            sessions: vec![],
        },
    };
    client.enqueue(vec![state(), state(), Event::completion(Some("probe".into()), None, ReplyResult::Done)], None, None);
    let batch = queue.try_recv().unwrap();
    let (index, queued) = batch.first_reply.unwrap();
    assert_eq!(index, 1, "duplicate state was suppressed");
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = seen.clone();
    let sink = futures_util::sink::unfold((), move |(), frame: Message| {
        let log = log.clone();
        async move {
            let kind = match frame {
                Message::Text(t) => if t.contains("probe") { "reply" } else { "state" },
                Message::Ping(_) => "ping",
                _ => unreachable!(),
            };
            log.lock().unwrap().push((kind, queued.elapsed().as_secs()));
            if kind == "state" { tokio::time::sleep(Duration::from_secs(6)).await; }
            Ok::<_, axum::Error>(())
        }
    });
    tokio::pin!(sink);
    let mut ping = queued + WS_PING_INTERVAL;
    assert!(send_batch(&mut sink, batch, &mut closing, &client.output.budget, &mut None, &mut ping).await);
    assert_eq!(*seen.lock().unwrap(), [("state", 0), ("ping", 6), ("reply", 6)]);
    assert_eq!(client.output.budget.available_permits(), PENDING_BYTES);
}

async fn in_memory_socket(domain: &Domain) -> WebSocketStream<tokio::io::DuplexStream> {
    use hyper_util::{rt::TokioIo, service::TowerToHyperService};

    let router = Router::new().route("/channel", get(upgrade)).with_state(domain.clone());
    let (client, server) = tokio::io::duplex(64 * 1024);
    let http = tokio::spawn(hyper::server::conn::http1::Builder::new()
        .serve_connection(TokioIo::new(server), TowerToHyperService::new(router)).with_upgrades());
    let mut request = "ws://localhost/channel".into_client_request().unwrap();
    request.headers_mut().insert("Origin", "http://localhost".parse().unwrap());
    let (socket, _) = tokio_tungstenite::client_async(request, client).await.unwrap();
    http.await.unwrap().unwrap();
    socket
}

async fn in_memory_owner(domain: &Domain) -> WebSocketStream<tokio::io::DuplexStream> {
    let mut socket = in_memory_socket(domain).await;
    send_request(&mut socket, json!({"type":"join","ownerKey":"owner","name":"Owner"})).await;
    assert!(matches!(event(&mut socket).await, Event::Welcome { .. }));
    socket
}

#[tokio::test]
async fn peer_close_receives_its_websocket_acknowledgement() {
    use tokio_tungstenite::tungstenite::protocol::{frame::coding::CloseCode, CloseFrame};
    let folder = tempfile::tempdir().unwrap();
    let domain = Domain::open(folder.path(), Some("owner"), "http://localhost".into(), None, vec![]).unwrap();
    for mut socket in [in_memory_owner(&domain).await, in_memory_socket(&domain).await] {
        let frame = CloseFrame { code: CloseCode::Normal, reason: "leaving".into() };
        socket.close(Some(frame.clone())).await.unwrap();
        let reply = tokio::time::timeout(WS_SHUTDOWN_DRAIN, socket.next()).await.unwrap();
        assert_eq!(reply.unwrap().unwrap(), Message::Close(Some(frame)));
    }
    domain.tasks.close();
    tokio::time::timeout(WS_SHUTDOWN_DRAIN, domain.tasks.wait()).await.unwrap();
}

#[tokio::test]
async fn a_probe_cannot_replace_admission_or_bypass_leave() {
    let folder = tempfile::tempdir().unwrap();
    let domain = Domain::open(folder.path(), Some("owner"), "http://localhost".into(), None, vec![]).unwrap();
    let mut socket = in_memory_socket(&domain).await;
    let probe = json!({"type":"profiles","requestId":"wake","ids":[]});
    // Even after reading the first frame, a failed Join leaves this client
    // unauthenticated until it retries successfully.
    let db = rusqlite::Connection::open(folder.path().join("channel.sqlite")).unwrap();
    db.execute_batch("CREATE TRIGGER reject_member BEFORE INSERT ON domain_user BEGIN SELECT RAISE(ABORT,'held'); END;").unwrap();
    send_request(&mut socket, json!({"type":"join","name":"Guest"})).await;
    assert!(matches!(event(&mut socket).await, Event::Error { code, .. } if code == "storage_failed"));
    send_request(&mut socket, probe.clone()).await;
    assert!(matches!(event(&mut socket).await, Event::Error { code, .. } if code == "join_required"));
    db.execute_batch("DROP TRIGGER reject_member").unwrap();

    let mut socket = in_memory_owner(&domain).await;
    let held = domain.turns.acquire().await.unwrap();
    send_request(&mut socket, json!({"type":"invalid","requestId":"bad"})).await;
    send_request(&mut socket, json!({"type":"profiles","requestId":"before"})).await;
    probe_during_room_work(&mut socket).await;
    send_request(&mut socket, json!({"type":"leave","requestId":"bye"})).await;
    send_request(&mut socket, probe).await;
    drop(held);
    let mut replies = Vec::new();
    while let Some(Ok(frame)) = tokio::time::timeout(Duration::from_secs(3), socket.next()).await.unwrap() {
        match frame {
            Message::Text(text) => if let Event::Reply { request_id, .. } = serde_json::from_str(&text).unwrap() {
                replies.push(request_id);
            },
            Message::Close(_) => break,
            _ => {}
        }
    }
    assert_eq!(replies, ["bad", "before", "bye"]);
}

#[test]
fn liveness_replies_obey_the_same_output_budget_and_close_signal() {
    let (events, mut queue) = mpsc::unbounded_channel();
    let client = Client::new(events, watch::channel(false).0);
    let output = client.output.clone();
    assert!(output.answer_probe("first"));
    let reply = queue.try_recv().unwrap();
    assert_eq!(output.budget.available_permits(), PENDING_BYTES - frame_budget_cost(reply.frames[0].0.len()));
    let rest = client.output.budget.try_acquire_many(output.budget.available_permits() as u32).unwrap();
    assert!(!output.answer_probe("full"));
    assert!(output.budget.is_closed() && !client.is_open());
    assert!(queue.try_recv().is_err());
    drop((rest, reply));
    assert_eq!(output.budget.available_permits(), PENDING_BYTES);

    let (events, mut queue) = mpsc::unbounded_channel();
    let client = Client::new(events, watch::channel(false).0);
    client.output.close.send_replace(true);
    assert!(!client.output.answer_probe("late"));
    assert!(queue.try_recv().is_err());
    assert_eq!(client.output.budget.available_permits(), PENDING_BYTES);
}

#[tokio::test]
async fn writer_timeout_without_close_cancels_queued_edits_and_retires_the_client() {
    let folder = tempfile::tempdir().unwrap();
    let domain = Domain::open(folder.path(), Some("owner"), "http://localhost".into(), None, vec![]).unwrap();
    let mut socket = in_memory_owner(&domain).await;
    let (connection, output) = domain.hub.lock().unwrap().clients.iter()
        .next().map(|(&id, client)| (id, client.output.clone())).unwrap();
    let held = domain.turns.acquire().await.unwrap();
    for name in ["First", "Second"] {
        send_request(&mut socket, json!({"type":"set_profile","requestId":name,"name":name})).await;
    }
    // A reply to a later probe proves the reader has accepted both edits.
    probe_during_room_work(&mut socket).await;

    // Keep the client open but stop reading. Fill the 64 KiB duplex pipe
    // without exhausting the socket budget or reaching the read deadline.
    tokio::time::pause();
    let started = tokio::time::Instant::now();
    domain.hub.lock().unwrap().send(connection, Event::Error {
        code: "x".repeat(128 * 1024), room_id: None,
    });
    tokio::time::timeout(WS_WRITE_TIMEOUT + Duration::from_secs(1), output.events.closed())
        .await.expect("stalled writer did not release its receiver");
    assert!(started.elapsed() >= WS_WRITE_TIMEOUT && started.elapsed() < WS_READ_TIMEOUT);
    assert!(!output.budget.is_closed());
    tokio::time::resume();
    drop(held);
    domain.tasks.close();
    tokio::time::timeout(Duration::from_secs(3), domain.tasks.wait()).await.expect("session cleanup");
    let hub = domain.hub.lock().unwrap();
    assert!(!hub.clients.contains_key(&connection));
    assert!(hub.authority.session_for_connection(connection).is_none());
    assert_eq!(output.budget.available_permits(), PENDING_BYTES);
    assert_eq!(hub.authority.owner_name(), Some("Owner"));
}

#[tokio::test]
async fn shutdown_refuses_edits_of_a_socket_that_has_closed() {
    let folder = tempfile::tempdir().unwrap();
    let domain = Domain::open(folder.path(), Some("owner"), "http://localhost".into(), None, vec![]).unwrap();
    let mut socket = in_memory_owner(&domain).await;
    let outbound = domain.hub.lock().unwrap().clients.values().next().unwrap().output.events.clone();
    let held = domain.turns.acquire().await.unwrap();
    for name in ["First", "Second", "Third"] {
        send_request(&mut socket, json!({"type":"set_profile","requestId":name,"name":name})).await;
    }
    probe_during_room_work(&mut socket).await;
    tokio::time::pause();
    socket.close(None).await.unwrap();
    tokio::time::timeout(WS_PING_INTERVAL * 2, outbound.closed()).await.expect("writer exit after Close");
    tokio::time::resume();
    // Queue shutdown behind the first edit and before the next. The output
    // receiver is gone, so sending a notification alone cannot seal the queue.
    let closing = domain.close_clients();
    tokio::pin!(closing);
    assert!(futures_util::poll!(&mut closing).is_pending());
    drop(held);
    closing.await;
    domain.tasks.close();
    tokio::time::timeout(Duration::from_secs(3), domain.tasks.wait()).await.expect("session cleanup");
    assert_eq!(domain.hub.lock().unwrap().authority.owner_name(), Some("First"));
}

#[tokio::test]
async fn queued_profile_edits_commit_in_order_after_a_websocket_close() {
    let folder = tempfile::tempdir().unwrap();
    let domain = Domain::open(folder.path(), Some("owner"), "http://localhost".into(), None, vec![]).unwrap();
    let owner = domain.identity().1;
    let mut observer = Endpoint::join(&mut domain.hub.lock().unwrap(), "invite");
    let mut socket = in_memory_owner(&domain).await;
    let outbound = domain.hub.lock().unwrap().clients.iter()
        .find(|(id, _)| **id != observer.id).unwrap().1.output.events.clone();
    let held = domain.turns.acquire().await.unwrap();
    observer.drain();
    let idle = Arc::strong_count(&domain.turns);
    for name in ["First", "Second"] {
        let edit = json!({"type":"set_profile","requestId":name,"name":name});
        socket.send(Message::Text(edit.to_string().into())).await.unwrap();
    }
    tokio::time::timeout(Duration::from_secs(3), async {
        while Arc::strong_count(&domain.turns) == idle { tokio::task::yield_now().await; }
    }).await.expect("first edit must be waiting for the writer");

    // A Ping after receiving Close ends the writer. Keep the permit until
    // the receiver has gone, so the test covers writer-first cancellation.
    tokio::time::pause();
    socket.close(None).await.unwrap();
    tokio::time::timeout(WS_PING_INTERVAL * 2, outbound.closed()).await.expect("writer exit after Close");
    tokio::time::resume();
    drop(held);
    domain.tasks.close();
    tokio::time::timeout(Duration::from_secs(3), domain.tasks.wait()).await.expect("session cleanup");

    let mut names: Vec<_> = observer.take_events().into_iter().filter_map(|event| match event {
        Event::State { state } => state.users.into_iter().find(|user| user.id == owner).map(|user| user.name),
        _ => None,
    }).collect();
    names.dedup(); // Disconnect may publish the last name again.
    assert_eq!(names, ["First", "Second"]);
}

#[tokio::test]
async fn queued_profile_reply_does_not_block_the_next_command_or_overtake_its_state() {
    let folder = tempfile::tempdir().unwrap();
    let domain = Domain::open(folder.path(), Some("owner"), "http://localhost".into(), None, vec![]).unwrap();
    let (mut author, mut guest, mut observer) = {
        let mut hub = domain.hub.lock().unwrap();
        let mut author = Endpoint::join(&mut hub, "owner");
        let mut guest = Endpoint::join(&mut hub, "invite");
        let observer = Endpoint::join(&mut hub, "invite");
        author.drain();
        guest.drain();
        (author, guest, observer)
    };
    let request = |json: Value| Request::parse(&json.to_string()).unwrap();
    let author_id = author.id;
    let submits = async {
        for command in [
            json!({"type":"set_profile","name":"Changed","requestId":"edit"}),
            json!({"type":"profiles","requestId":"after-edit"}),
        ] { dispatch_request(&domain, author_id, request(command)).await; }
    };
    // No socket is draining. Both commands must still commit in order.
    tokio::time::timeout(Duration::from_secs(5), submits).await.expect("no socket drain needed");
    assert!(observer.drain().iter().any(|v| v["type"] == "state"));
    let events = author.drain();
    let state = events.iter().position(|v| v["type"] == "state").unwrap();
    let edit = events.iter().position(|v| v["requestId"] == "edit").unwrap();
    let read = events.iter().position(|v| v["requestId"] == "after-edit" && v["result"]["type"] == "profiles").unwrap();
    assert!(state < edit && edit < read);
    let retained = guest.drain();
    assert_eq!(retained.len(), 1);
    assert_eq!(retained[0]["type"], "state");
}

#[test]
fn unchanged_room_scoped_presence_does_not_queue_channel_churn() {
    let dir = tempfile::tempdir().unwrap();
    let domain = Domain::open_with_options(
        dir.path(), Some("owner"), "http://localhost".into(), None, vec![],
        RoomCreationPolicy::InviteOnly, Some(HostingMode::Lightweight),
    ).unwrap();
    domain.set_room_scoped_presence(true);
    domain.set_standby_scope(piik_core::StandbyScope::Room);
    let mut hub = domain.hub.lock().unwrap();
    let mut host = Endpoint::join(&mut hub, "invite");
    let _first = Endpoint::join(&mut hub, "invite");
    host.drain();
    let _second = Endpoint::join(&mut hub, "invite");
    assert!(host.drain().is_empty());
    host.request(&mut hub, json!({"type":"set_profile","name":"Updated","requestId":"changed"}));
    let events = host.drain();
    assert_eq!(events[0]["state"]["users"][0]["name"], "Updated");
    assert_eq!(events[1]["requestId"], "changed");
}

#[test]
fn matching_broadcasts_share_bytes_but_charge_each_writer_until_flush() {
    let dir = tempfile::tempdir().unwrap();
    let domain = Domain::open(dir.path(), Some("owner"), "http://localhost".into(), None, vec![]).unwrap();
    domain.set_standby_scope(piik_core::StandbyScope::Activity);
    let mut hub = domain.hub.lock().unwrap();
    let mut author = Endpoint::join(&mut hub, "owner");
    let mut first = Endpoint::join(&mut hub, "invite");
    let mut second = Endpoint::join(&mut hub, "invite");
    author.drain();
    first.drain();
    second.drain();
    author.request(&mut hub, json!({"type":"set_profile","name":"Updated","requestId":"change"}));
    let a = first.events.try_recv().unwrap();
    let b = second.events.try_recv().unwrap();
    let owner = author.events.try_recv().unwrap();
    assert_eq!(a.frames.len(), 1);
    assert_eq!(b.frames.len(), 1);
    assert_ne!(a.frames[0].0, owner.frames[0].0);
    assert_eq!(a.frames[0].0, b.frames[0].0);
    assert!(std::ptr::eq(a.frames[0].0.as_str(), b.frames[0].0.as_str()));
    let remaining = |id| hub.clients[&id].output.budget.available_permits();
    let charged = PENDING_BYTES - frame_budget_cost(a.frames[0].0.len());
    assert_eq!((remaining(first.id), remaining(second.id)), (charged, charged));
    drop(a);
    assert_eq!((remaining(first.id), remaining(second.id)), (PENDING_BYTES, charged));

    // Equal length alone must never make two recipients see the same session.
    let visible = |id| Event::ConversationState {
        state: piik_core::wire::ConversationSnapshot {
            channel: piik_core::wire::ConversationChannelInfo { hosting_mode: HostingMode::Lightweight, rooms: vec![] },
            sessions: vec![piik_core::wire::ConversationSession { id, version: PRODUCT_VERSION }],
        },
    };
    hub.apply(Effects {
        events: vec![(first.id, visible(first.session)), (second.id, visible(second.session))],
        ..Effects::default()
    });
    let a = first.events.try_recv().unwrap();
    let b = second.events.try_recv().unwrap();
    assert_eq!(a.frames[0].0.len(), b.frames[0].0.len());
    for (batch, session) in [(a, first.session), (b, second.session)] {
        assert_eq!(batch.frames[0].0.as_str(), serde_json::to_string(&visible(session)).unwrap());
    }
}

#[test]
fn two_equal_removals_are_distinct_transitions_even_in_one_batch() {
    let mut core = Authority::new("owner".into(), vec![]).unwrap();
    let join = Request::parse(&json!({"type":"join","name":"Owner","ownerKey":"owner",
        "major":PRODUCT_VERSION.major,"minor":PRODUCT_VERSION.minor,"canPatchState":true}).to_string()).unwrap();
    let (events, mut queue) = mpsc::unbounded_channel();
    let mut client = Client::new(events, watch::channel(false).0);
    client.encoder = piik_core::wire_images::SocketEncoder::for_join(&join.command);
    let mut greeting = core.handle(Uuid::new_v4(), join, 0).events.into_iter()
        .find_map(|(_, event)| matches!(event, Event::Welcome { .. }).then_some(event)).unwrap();
    let Event::Welcome { state, .. } = &mut greeting else { panic!() };
    state.subscriptions = vec![Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4()];
    let mut state = state.clone();
    client.enqueue(vec![greeting], None, None);
    drop(queue.try_recv().unwrap());
    let same = Event::State { state: state.clone() };
    state.subscriptions.remove(0);
    let once = Event::State { state: state.clone() };
    state.subscriptions.remove(0);
    client.enqueue(vec![same, once, Event::State { state: state.clone() }], None, None);
    let batch = queue.try_recv().unwrap();
    assert_eq!(batch.frames.len(), 2);
    assert_eq!(batch.frames[0].0, batch.frames[1].0);
    assert_eq!(serde_json::from_str::<Value>(&batch.frames[0].0).unwrap(),
        json!({"type":"state_patch","patch":[{"op":"remove","path":"/subscriptions/0"}]}));
    client.output.budget = Arc::new(Semaphore::new(0));
    state.subscriptions.clear();
    client.enqueue(vec![Event::State { state }], None, None);
    assert!(*client.output.close.borrow());
    assert!(queue.try_recv().is_err());
}

#[test]
fn pending_payload_budget_closes_only_the_recipient_that_stops_draining() {
    let event = || Event::Error { code: "test".into(), room_id: None };
    let size = frame_budget_cost(serde_json::to_vec(&event()).unwrap().len());
    let client = || {
        let (events, queue) = mpsc::unbounded_channel();
        let mut client = Client::new(events, watch::channel(false).0);
        client.output.budget = Arc::new(Semaphore::new(2 * size));
        (client, queue)
    };
    let (mut slow, mut slow_queue) = client();
    let (mut healthy, mut healthy_queue) = client();
    for peer in [&mut slow, &mut healthy] {
        peer.enqueue(vec![event(), event()], None, None);
    }
    let in_flight = slow_queue.try_recv().unwrap();
    drop(healthy_queue.try_recv().unwrap());
    slow.enqueue(vec![event()], None, None);
    healthy.enqueue(vec![event()], None, None);
    assert!(*slow.output.close.borrow() && !*healthy.output.close.borrow());
    assert_eq!(healthy_queue.try_recv().unwrap().frames.len(), 1);
    assert_eq!(slow.output.budget.available_permits(), 0);
    drop(in_flight);
    assert_eq!(slow.output.budget.available_permits(), 2 * size);
}

#[tokio::test]
async fn oversized_welcome_closes_without_a_wire_error_and_reports_only_the_reason() {
    use piik_native::diagnostics;

    diagnostics::install().unwrap();
    let recorded = |baseline, frame: &str, reason: &str| {
        let expected = json!({"event":"channel_frame_rejected","frame":frame,"reason":reason});
        diagnostics::session_tail_after(baseline, baseline).unwrap_or_default().iter().any(|entry| {
            let event = serde_json::to_value(entry).unwrap();
            event["detail"]["message"].as_str().and_then(|s| serde_json::from_str::<Value>(s).ok())
                .as_ref() == Some(&expected)
        })
    };
    let folder = tempfile::tempdir().unwrap();
    let domain = Domain::open(folder.path(), Some("owner"), "http://localhost".into(), None, vec![]).unwrap();
    let mut socket = in_memory_socket(&domain).await;
    // Pad only the outgoing snapshot, after the HTTP origin check. No large inbound frame.
    domain.hub.lock().unwrap().invitation.send_replace(super::Invitation::Available(
        "x".repeat(piik_core::wire::CHANNEL_MESSAGE_BYTES),
    ));
    let baseline = diagnostics::current_sequence();
    send_request(&mut socket, json!({"type":"join","ownerKey":"owner","name":"Owner","canPatchState":true})).await;
    let next = tokio::time::timeout(Duration::from_secs(5), socket.next()).await.unwrap();
    assert!(matches!(next, Some(Ok(Message::Close(_)))));
    domain.tasks.close();
    tokio::time::timeout(Duration::from_secs(5), domain.tasks.wait()).await.unwrap();
    assert!(domain.hub.lock().unwrap().clients.is_empty());
    assert!(recorded(baseline, "welcome", "oversize"));

    // A non-serializable event follows the same close path but has no encoded size.
    let (events, mut queue) = mpsc::unbounded_channel();
    let (close, _closing) = watch::channel(false);
    let mut client = Client::new(events, close);
    let baseline = diagnostics::current_sequence();
    client.enqueue(vec![Event::Unknown], None, None);
    assert!(!client.is_open() && queue.try_recv().is_err());
    assert!(recorded(baseline, "other", "encode_failed"));
}

#[test]
fn pending_payload_budget_fits_two_max_size_frames_and_closes_on_third() {
    let overhead = serde_json::to_vec(&Event::Error { code: String::new(), room_id: None })
        .unwrap()
        .len();
    let max_frame = || Event::Error {
        code: "x".repeat(piik_core::wire::CHANNEL_MESSAGE_BYTES - overhead),
        room_id: None,
    };
    assert_eq!(
        serde_json::to_vec(&max_frame()).unwrap().len(),
        piik_core::wire::CHANNEL_MESSAGE_BYTES
    );

    let (events, mut queue) = mpsc::unbounded_channel();
    let (close, _closing) = watch::channel(false);
    let mut client = Client::new(events, close);

    client.enqueue(vec![max_frame(), max_frame()], None, None);
    assert!(!*client.output.close.borrow(), "exactly two full-size frames must fit within PENDING_BYTES");
    let batch = queue.try_recv().unwrap();
    assert_eq!(batch.frames.len(), 2);
    assert_eq!(client.output.budget.available_permits(), 0);

    client.enqueue(vec![Event::Error { code: "third".into(), room_id: None }], None, None);
    assert!(*client.output.close.borrow(), "a third frame beyond two full-size frames must close the slow peer");
    assert!(client.output.budget.is_closed());
    drop(batch);
}

#[tokio::test(start_paused = true)]
async fn shutdown_interrupts_in_flight_write_and_shares_one_drain_deadline() {
    use std::pin::Pin;
    use std::task::{Context, Poll};

    struct GatedSink {
        sent: Vec<String>,
        flush_gates: std::collections::VecDeque<tokio::sync::oneshot::Receiver<()>>,
        current_gate: Option<tokio::sync::oneshot::Receiver<()>>,
    }

    impl Sink<axum::extract::ws::Message> for GatedSink {
        type Error = axum::Error;

        fn poll_ready(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
            Poll::Ready(Ok(()))
        }

        fn start_send(mut self: Pin<&mut Self>, item: axum::extract::ws::Message) -> Result<(), Self::Error> {
            if let axum::extract::ws::Message::Text(text) = item {
                self.sent.push(text.to_string());
            }
            self.current_gate = self.flush_gates.pop_front();
            Ok(())
        }

        fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
            if let Some(gate) = self.current_gate.as_mut() {
                match Pin::new(gate).poll(cx) {
                    Poll::Ready(_) => {
                        self.current_gate = None;
                        Poll::Ready(Ok(()))
                    }
                    Poll::Pending => Poll::Pending,
                }
            } else {
                Poll::Ready(Ok(()))
            }
        }

        fn poll_close(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
            self.poll_flush(cx)
        }
    }

    let (events, mut queue) = mpsc::unbounded_channel();
    let (close_tx, mut close_rx) = watch::channel(false);
    let mut client = Client::new(events, close_tx.clone());
    let budget = client.output.budget.clone();
    client.enqueue(
        vec![
            Event::Error { code: "first".into(), room_id: None },
            Event::Error { code: "second".into(), room_id: None },
        ],
        None,
        None,
    );
    let batch = queue.try_recv().unwrap();

    let (release_first, first_gate) = tokio::sync::oneshot::channel();
    let (_hold_second, second_gate) = tokio::sync::oneshot::channel();
    let mut sink = GatedSink {
        sent: Vec::new(),
        flush_gates: [first_gate, second_gate].into(),
        current_gate: None,
    };
    let mut close_deadline = None;
    let start = tokio::time::Instant::now();
    let mut next_ping = start + WS_PING_INTERVAL;

    let task = tokio::spawn(async move {
        let ok = send_batch(
            &mut sink,
            batch,
            &mut close_rx,
            &budget,
            &mut close_deadline,
            &mut next_ping,
        )
        .await;
        (ok, sink.sent, close_deadline, tokio::time::Instant::now())
    });

    // Let frame 1 enter its in-flight flush, then trigger shutdown at t = 1s (well before 15s write timeout).
    tokio::time::advance(Duration::from_secs(1)).await;
    tokio::task::yield_now().await;
    close_tx.send_replace(true);
    tokio::task::yield_now().await;

    // Release frame 1 at t = 3s: it must finish the SAME in-flight send without resending,
    // and frame 2 must expire at the shared t = 6s (1s + WS_SHUTDOWN_DRAIN) deadline.
    tokio::time::advance(Duration::from_secs(2)).await;
    let _ = release_first.send(());
    tokio::task::yield_now().await;

    let (ok, sent, deadline, finished_at) = task.await.unwrap();
    assert!(!ok, "stalled second frame must abort at the shared shutdown drain deadline");
    assert_eq!(sent.len(), 2, "in-flight frame 1 must not be resent when shutdown begins");
    assert!(sent[0].contains("first") && sent[1].contains("second"));
    let expected_deadline = start + Duration::from_secs(1) + WS_SHUTDOWN_DRAIN;
    assert_eq!(deadline, Some(expected_deadline));
    assert!(
        finished_at >= expected_deadline && finished_at < start + WS_WRITE_TIMEOUT,
        "shutdown drain must finish at the shared 5s deadline, not after WS_WRITE_TIMEOUT"
    );
}

#[tokio::test(start_paused = true)]
async fn ws_writer_interleaves_due_ping_within_and_across_batches_without_pinging_during_shutdown() {
    use std::pin::Pin;
    use std::task::{Context, Poll};

    struct RecordingGatedSink {
        frames: Arc<Mutex<Vec<(&'static str, Duration)>>>,
        start: tokio::time::Instant,
        flush_gates: std::collections::VecDeque<tokio::sync::oneshot::Receiver<()>>,
        current_gate: Option<tokio::sync::oneshot::Receiver<()>>,
    }

    impl Sink<axum::extract::ws::Message> for RecordingGatedSink {
        type Error = axum::Error;

        fn poll_ready(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
            Poll::Ready(Ok(()))
        }

        fn start_send(mut self: Pin<&mut Self>, item: axum::extract::ws::Message) -> Result<(), Self::Error> {
            let tag = match &item {
                axum::extract::ws::Message::Text(_) => "text",
                axum::extract::ws::Message::Ping(_) => "ping",
                _ => "other",
            };
            self.frames.lock().unwrap().push((tag, self.start.elapsed()));
            if matches!(item, axum::extract::ws::Message::Text(_)) {
                self.current_gate = self.flush_gates.pop_front();
            }
            Ok(())
        }

        fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
            if let Some(gate) = self.current_gate.as_mut() {
                match Pin::new(gate).poll(cx) {
                    Poll::Ready(_) => {
                        self.current_gate = None;
                        Poll::Ready(Ok(()))
                    }
                    Poll::Pending => Poll::Pending,
                }
            } else {
                Poll::Ready(Ok(()))
            }
        }

        fn poll_close(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
            self.frames.lock().unwrap().push(("close", self.start.elapsed()));
            self.poll_flush(cx)
        }
    }

    let start = tokio::time::Instant::now();
    let frames = Arc::new(Mutex::new(Vec::new()));
    let (events, queue) = mpsc::unbounded_channel();
    let (close_tx, close_rx) = watch::channel(false);
    let mut client = Client::new(events, close_tx.clone());
    let budget = client.output.budget.clone();

    // Batch 1: two slow 14s frames in the SAME batch.
    client.enqueue(
        vec![
            Event::Error { code: "b1-f1".into(), room_id: None },
            Event::Error { code: "b1-f2".into(), room_id: None },
        ],
        None,
        None,
    );
    // Batch 2 & 3: already queued behind Batch 1 (cross-batch continuous traffic).
    client.enqueue(vec![Event::Error { code: "b2-f1".into(), room_id: None }], None, None);
    client.enqueue(vec![Event::Error { code: "b3-f1".into(), room_id: None }], None, None);

    let (r1, g1) = tokio::sync::oneshot::channel();
    let (r2, g2) = tokio::sync::oneshot::channel();
    let (r3, g3) = tokio::sync::oneshot::channel();
    let (r4, g4) = tokio::sync::oneshot::channel();
    let sink = RecordingGatedSink {
        frames: frames.clone(),
        start,
        flush_gates: [g1, g2, g3, g4].into(),
        current_gate: None,
    };

    let writer_task = tokio::spawn(drive_ws_writer(sink, queue, close_rx, budget));
    tokio::task::yield_now().await;

    // Frame 1 takes 14s (< 16s write timeout, > 5s ping interval).
    tokio::time::advance(Duration::from_secs(14)).await;
    let _ = r1.send(());
    tokio::task::yield_now().await;

    // Between Frame 1 and Frame 2 in the SAME batch, Ping MUST fire immediately at t=14s
    // (well before WS_READ_TIMEOUT = 26s) before Frame 2 starts.
    {
        let recorded = frames.lock().unwrap();
        assert_eq!(recorded.len(), 3, "expected text1, interleaved ping, text2; got {recorded:?}");
        assert_eq!(recorded[0].0, "text");
        assert_eq!(recorded[1], ("ping", Duration::from_secs(14)));
        assert_eq!(recorded[2], ("text", Duration::from_secs(14)));
    }

    // Frame 2 takes another 14s (t=28s > next_ping=19s). Even with Batch 2 & Batch 3 already
    // queued, outer select must send Ping BEFORE popping Batch 2 (no cross-batch starvation).
    tokio::time::advance(Duration::from_secs(14)).await;
    let _ = r2.send(());
    tokio::task::yield_now().await;
    {
        let recorded = frames.lock().unwrap();
        assert_eq!(recorded.len(), 5, "expected ping before batch 2; got {recorded:?}");
        assert_eq!(recorded[3], ("ping", Duration::from_secs(28)));
        assert_eq!(recorded[4], ("text", Duration::from_secs(28)));
    }

    // Now advance 6s past next_ping (t=34s > 33s) while Batch 2 is flushing, trigger graceful
    // shutdown BEFORE releasing Batch 2, and confirm shutdown drain sends Batch 3 + Close
    // WITHOUT injecting a redundant Ping during shutdown.
    tokio::time::advance(Duration::from_secs(6)).await;
    let _ = close_tx.send_replace(true);
    tokio::task::yield_now().await;
    let _ = r3.send(());
    let _ = r4.send(());
    tokio::time::timeout(Duration::from_secs(5), writer_task)
        .await
        .unwrap()
        .unwrap();

    let recorded = frames.lock().unwrap();
    let tags: Vec<&str> = recorded.iter().map(|(tag, _)| *tag).collect();
    assert_eq!(
        tags,
        vec!["text", "ping", "text", "ping", "text", "text", "close"],
        "unexpected WS frame sequence: {recorded:?}"
    );
}

#[test]
fn creator_installation_is_confirmed_after_checkpoint_and_reopens() {
    use piik_core::{host::RoomSummary, RoomBackup, StoredRoomHost};

    let dir = tempfile::tempdir().unwrap();
    let open = || Domain::open(dir.path(), Some("owner"), "http://localhost".into(), None, vec![]).unwrap();
    let site = open();
    let domain_id = site.identity().0;
    let path = dir.path().join("host.sqlite");
    let (room, installation) = {
        let mut hub = site.hub.lock().unwrap();
        let mut owner = Endpoint::join(&mut hub, "owner");
        owner.request(&mut hub, json!({"type":"create_room","requestId":"new",
            "room":{"name":"Temporary room","icon":"couch","access":"public","hidden":false}}));
        let summary: RoomSummary = serde_json::from_value(owner.drain().into_iter()
            .find(|v| v["requestId"] == "new").unwrap()["result"]["room"].clone()).unwrap();
        let mut host = StoredRoomHost::create(&path, summary.new_policy(None, None, None).unwrap()).unwrap();
        owner.request(&mut hub, json!({"type":"host_register","room":host.summary(),"installation":host.installation()}));
        let original_binding = stored_turn(&mut hub, &mut owner, &mut host);
        owner.drain();
        let old = host.installation();
        let backup = RoomBackup::snapshot_readonly(&path, &dir.path().join("snapshot.sqlite"),
            domain_id, &summary.id, owner.user, None, || false).unwrap();
        host.replace(&backup).unwrap();
        let current = host.installation();
        assert_ne!(current, old);

        let db = rusqlite::Connection::open(dir.path().join("channel.sqlite")).unwrap();
        db.execute_batch("CREATE TRIGGER reject_install BEFORE UPDATE ON domain_room BEGIN SELECT RAISE(ABORT,'fixture'); END;").unwrap();
        let acceptance = json!({"type":"accept_room_installation","roomId":summary.id,"installation":current,"requestId":"accept"});
        owner.request(&mut hub, acceptance.clone());
        let rejected = owner.drain();
        assert!(rejected.iter().any(|v| v["requestId"] == "accept" && v["result"]["code"] == "storage_failed"));
        assert!(!rejected.iter().any(|v| matches!(v["type"].as_str(), Some("host_bound" | "state" | "host_input"))));
        let checkpoint = |hub: &Hub| serde_json::to_value(hub.storage.load().unwrap().unwrap()).unwrap()
            ["state"]["hostedRooms"][&summary.id]["installation"].clone();
        assert_eq!(checkpoint(&hub), json!(old));
        db.execute_batch("DROP TRIGGER reject_install").unwrap();
        owner.request(&mut hub, acceptance);
        assert!(owner.drain().iter().any(|v| v["requestId"] == "accept" && v["result"]["type"] == "done"));
        assert_eq!(checkpoint(&hub), json!(current));
        owner.request(&mut hub, json!({"type":"host_register","room":host.summary(),"installation":current}));
        assert_ne!(stored_turn(&mut hub, &mut owner, &mut host), original_binding);
        (summary.id, current)
    };
    drop(site);
    let site = open();
    let mut hub = site.hub.lock().unwrap();
    let mut owner = Endpoint::join(&mut hub, "owner");
    let mut reopened = StoredRoomHost::open(&path).unwrap();
    assert_eq!(reopened.policy().id, room);
    assert_eq!(reopened.installation(), installation);
    owner.request(&mut hub, json!({"type":"host_register","room":reopened.summary(),"installation":reopened.installation()}));
    stored_turn(&mut hub, &mut owner, &mut reopened);
    assert!(owner.drain().iter().any(|v| v["type"] == "state" &&
        v["state"]["channel"]["rooms"].as_array().unwrap().iter().any(|r| r["id"] == room && r["available"] == true)));
}

#[tokio::test]
async fn superseded_installation_cannot_restore_revoked_grants_or_purged_history() {
    use piik_core::{
        conversation::ConversationResult, history::HistoryResult, host::RoomSummary,
        RoomBackup, StoredRoomHost,
    };

    let dir = tempfile::tempdir().unwrap();
    let open = || Domain::open(dir.path(), Some("owner"), "http://localhost".into(), None, vec![]).unwrap();
    let path = dir.path().join("current.sqlite");
    let retained = dir.path().join("retained.sqlite");
    let peer = |host: &mut StoredRoomHost, binding, session, command| {
        let packet = ConversationPacket::from_message(&ConversationRequest {
            address: ConversationAddress {
                room_id: host.policy().id.clone(), binding_id: binding,
                sender: session, recipient: session, request_id: Uuid::new_v4().to_string(),
            },
            command,
        }).unwrap();
        let ConversationResult::History(result) = host.dispatch_peer(&packet, now()).unwrap().result.unwrap()
        else { panic!("expected a history result"); };
        result
    };
    let site = open();
    let domain_id = site.identity().0;
    let (room, guest, old_installation, current_installation, old_directory, credential) = {
        let mut hub = site.hub.lock().unwrap();
        let mut owner = Endpoint::join(&mut hub, "owner");
        let guest = Endpoint::join(&mut hub, "invite");
        owner.drain();
        owner.request(&mut hub, json!({"type":"create_room","requestId":"new",
            "room":{"name":"Temporary private room","icon":"couch","access":"private","hidden":false}}));
        let summary: RoomSummary = serde_json::from_value(owner.drain().into_iter()
            .find(|v| v["requestId"] == "new").unwrap()["result"]["room"].clone()).unwrap();
        let mut policy = summary.new_policy(None, None, None).unwrap();
        policy.grants.insert(guest.user);
        let mut host = StoredRoomHost::create(&path, policy).unwrap();
        owner.request(&mut hub, json!({"type":"host_register","room":host.summary(),"installation":host.installation()}));
        stored_turn(&mut hub, &mut owner, &mut host);
        owner.request(&mut hub, json!({"type":"browse","roomId":summary.id,"active":true}));
        let binding = stored_turn(&mut hub, &mut owner, &mut host);
        assert!(matches!(peer(&mut host, binding, owner.session, ConversationCommand::Chat {
            nonce: "old-message".into(), text: "Temporary test history".into(),
            mentions: vec![], reply: None, attachments: vec![], inline_images: Default::default(),
        }), HistoryResult::Sent(_)));
        let original = host.installation();
        let old_directory = hub.authority.export_backup();
        let backup = RoomBackup::snapshot_readonly(&path, &retained, domain_id,
            &summary.id, owner.user, None, || false).unwrap();
        host.replace(&backup).unwrap();
        drop(backup);
        let current = host.installation();
        assert_ne!(original, current);
        owner.drain();
        owner.request(&mut hub, json!({"type":"accept_room_installation","roomId":summary.id,
            "installation":current,"requestId":"accept"}));
        assert!(owner.drain().iter().any(|v| v["requestId"] == "accept" && v["result"]["type"] == "done"));
        owner.request(&mut hub, json!({"type":"host_register","room":host.summary(),"installation":current}));
        stored_turn(&mut hub, &mut owner, &mut host);
        owner.request(&mut hub, json!({"type":"revoke_room_access","roomId":summary.id,
            "userId":guest.user,"requestId":"revoke"}));
        stored_turn(&mut hub, &mut owner, &mut host);
        assert!(owner.drain().iter().any(|v| v["requestId"] == "revoke" && v["result"]["type"] == "done"));
        assert!(!host.policy().reads(guest.user));
        owner.request(&mut hub, json!({"type":"browse","roomId":summary.id,"active":true}));
        let binding = stored_turn(&mut hub, &mut owner, &mut host);
        assert!(matches!(peer(&mut host, binding, owner.session,
            ConversationCommand::ClearHistory { through_seq: 1 }),
            HistoryResult::HistoryCleared { through_seq: 1 }));
        assert_eq!(host.installation(), current, "purge keeps the installed room identity");
        (summary.id, guest.user, original, current, old_directory, owner.credential)
    };
    // Restoring the channel directory does not restore the writer's room data.
    site.restore(old_directory, credential).await.unwrap();
    drop(site);

    // Both stores and the directory are reopened. Ordinary registration must not
    // implicitly authorize the retained copy as another restore.
    let site = open();
    let mut hub = site.hub.lock().unwrap();
    let mut owner = Endpoint::join(&mut hub, "owner");
    let old = StoredRoomHost::open(&retained).unwrap();
    assert_eq!(old.installation(), old_installation);
    assert!(old.policy().reads(guest));
    let old_db = rusqlite::Connection::open(&retained).unwrap();
    assert_eq!(old_db.query_row("SELECT count(*) FROM message", [], |row| row.get::<_, u64>(0)).unwrap(), 1);
    owner.request(&mut hub, json!({"type":"host_register","room":old.summary(),
        "installation":old.installation(),"requestId":"stale-register"}));
    let rejected = owner.drain();
    assert!(rejected.iter().any(|v| v["requestId"] == "stale-register" &&
        v["result"]["code"] == "room_installation_mismatch"), "{rejected:?}");
    assert!(!rejected.iter().any(|v| matches!(v["type"].as_str(), Some("host_bound" | "host_input"))));
    let checkpoint = serde_json::to_value(hub.storage.load().unwrap().unwrap()).unwrap();
    assert_eq!(checkpoint["state"]["hostedRooms"][&room]["installation"], json!(current_installation));

    let mut current = StoredRoomHost::open(&path).unwrap();
    assert_eq!(current.installation(), current_installation);
    assert!(!current.policy().reads(guest), "the revoked grant remains revoked after restart");
    owner.request(&mut hub, json!({"type":"host_register","room":current.summary(),"installation":current.installation()}));
    stored_turn(&mut hub, &mut owner, &mut current);
    owner.request(&mut hub, json!({"type":"browse","roomId":room,"active":true}));
    let binding = stored_turn(&mut hub, &mut owner, &mut current);
    assert!(matches!(peer(&mut current, binding, owner.session,
        ConversationCommand::History { before: None, parts: vec!["inlineImages".into()] }),
        HistoryResult::Page { messages, .. } if messages.is_empty()));
    assert_eq!(current.installation(), current_installation);
    drop((current, old, old_db, owner));
    drop(hub);
    drop(site);
    dir.close().unwrap();
}

#[tokio::test]
async fn stale_hosted_deletion_settlement_after_restore_preserves_restored_pending_deletion_across_reopen() {
    use piik_native::session::HostCommand;

    let folder = tempfile::tempdir().unwrap();
    let domain = Domain::open_with_options(
        folder.path(), Some("owner"), "http://localhost".into(), None, vec![],
        RoomCreationPolicy::Ordinary, Some(HostingMode::Hosted),
    ).unwrap();
    let (writer, mut commands) = mpsc::channel(1);
    domain.set_room_commands(Some(writer));
    let mut owner = Endpoint::join(&mut domain.hub.lock().unwrap(), "owner");
    let room_id = "offline-delete";
    seed_offline_hosted_room(&domain, room_id);
    owner.drain();
    let before_deletion = domain.hub.lock().unwrap().authority.export_backup();
    // Even a channel owner's UI is a different connection from its assigned writer.
    let policy = RoomState::new(room_id.into(), "Offline".into(), Default::default(), owner.user,
        piik_core::wire::RoomAccess::Public, false, None).unwrap();
    for command in [
        json!({"type":"admit_room","room":piik_core::host::RoomSummary::from_policy(&policy),"requestId":"claim"}),
        json!({"type":"accept_room_installation","roomId":room_id,"installation":Uuid::new_v4(),"requestId":"claim"}),
    ] {
        owner.request(&mut domain.hub.lock().unwrap(), command);
        assert!(owner.drain().iter().any(|e| e["requestId"] == "claim" && e["result"]["code"] == "forbidden"));
    }

    let request = Request::parse(&json!({
        "type": "delete_room", "roomId": room_id, "deleteData": true, "requestId": "delete-stale"
    }).to_string()).unwrap();
    let deleting = {
        let domain = domain.clone();
        tokio::spawn(async move { delete_room(&domain, owner.id, request, room_id.into()).await })
    };
    let HostCommand::DeleteRetired { id, creator, result } = tokio::time::timeout(
        Duration::from_secs(5),
        commands.recv(),
    ).await.unwrap().expect("expected DeleteRetired command") else {
        panic!("expected HostCommand::DeleteRetired");
    };
    assert_eq!((id.as_str(), creator), (room_id, owner.user));

    // The directory predates deletion, but the outstanding file operation is local.
    let backup = domain.hub.lock().unwrap().storage.load().unwrap().unwrap();
    assert_eq!(
        serde_json::to_value(&backup).unwrap()["state"]["pendingRoomDeletions"][room_id],
        json!(owner.user),
    );
    domain.restore(before_deletion, owner.credential.clone()).await.unwrap();
    assert!(!domain.hub.lock().unwrap().authority.is_room_creator(room_id, owner.user));

    // Completing the stale pre-restore writer reply must not clear the restored backup's pending deletion.
    result.send(true).unwrap();
    tokio::time::timeout(Duration::from_secs(5), deleting).await.unwrap().unwrap();
    assert_eq!(
        domain.hub.lock().unwrap().authority.offline_hosted_creator(room_id),
        Some(owner.user),
        "stale finish_hosted_deletion cleared restored pending deletion in memory",
    );
    let stored = domain.hub.lock().unwrap().storage.load().unwrap().unwrap();
    assert_eq!(
        serde_json::to_value(&stored).unwrap()["state"]["pendingRoomDeletions"][room_id],
        json!(owner.user),
        "stale finish_hosted_deletion cleared restored pending deletion in sqlite",
    );
    let owner_user = owner.user;
    drop((owner, commands, domain));

    let reopened = Domain::open_with_options(
        folder.path(), None, "http://localhost".into(), None, vec![],
        RoomCreationPolicy::Ordinary, Some(HostingMode::Hosted),
    ).unwrap();
    assert_eq!(
        reopened.hub.lock().unwrap().authority.offline_hosted_creator(room_id),
        Some(owner_user),
        "restored pending deletion must survive reopening from disk",
    );
    let persisted = reopened.hub.lock().unwrap().storage.load().unwrap().unwrap();
    assert_eq!(
        serde_json::to_value(&persisted).unwrap()["state"]["pendingRoomDeletions"][room_id],
        json!(owner_user),
    );
    // Replaying an older directory cannot recreate a deletion already settled on this volume.
    let owner = {
        let mut hub = reopened.hub.lock().unwrap();
        let owner = Endpoint::join(&mut hub, "owner");
        hub.authority.finish_hosted_deletion(room_id);
        hub.storage.save_header(&hub.authority).unwrap();
        owner
    };
    reopened.restore(backup, owner.credential).await.unwrap();
    assert_eq!(reopened.hub.lock().unwrap().authority.offline_hosted_creator(room_id), None);
}

#[tokio::test]
async fn stale_hosted_creation_settlement_after_restore_does_not_mutate_restored_authority() {
    use piik_native::session::HostCommand;

    let folder = tempfile::tempdir().unwrap();
    let domain = Domain::open_with_options(
        folder.path(), Some("owner"), "http://localhost".into(), None, vec![],
        RoomCreationPolicy::Ordinary, Some(HostingMode::Hosted),
    ).unwrap();
    let (writer, mut commands) = mpsc::channel(1);
    domain.set_room_commands(Some(writer));
    let mut owner = Endpoint::join(&mut domain.hub.lock().unwrap(), "owner");
    let preserved_room = "preserved-after-restore";
    seed_offline_hosted_room(&domain, preserved_room);
    owner.drain();
    let backup = domain.hub.lock().unwrap().storage.load().unwrap().unwrap();

    let request = Request::parse(&json!({
        "type": "create_room", "requestId": "create-stale", "room": {
            "name": "Stale room", "icon": "couch", "access": "public", "hidden": false
        }
    }).to_string()).unwrap();
    let creating = {
        let domain = domain.clone();
        tokio::spawn(async move { create_room(&domain, owner.id, request).await })
    };
    let HostCommand::Open(open) = tokio::time::timeout(
        Duration::from_secs(5),
        commands.recv(),
    ).await.unwrap().expect("expected Open command") else {
        panic!("expected HostCommand::Open");
    };

    domain.restore(backup, owner.credential).await.unwrap();
    assert_eq!(domain.hub.lock().unwrap().generation, 1);

    let _ = open.result.send(Err("room_busy".into()));
    tokio::time::timeout(Duration::from_secs(5), creating).await.unwrap().unwrap();
    assert_eq!(domain.hub.lock().unwrap().generation, 1);
    assert_eq!(
        domain.hub.lock().unwrap().authority.offline_hosted_creator(preserved_room),
        Some(owner.user),
    );
}

#[tokio::test]
async fn serve_drains_upgraded_sessions_and_hosted_settlements_before_releasing_directory_lock() {
    use piik_native::session::HostCommand;

    let folder = tempfile::tempdir().unwrap();
    let domain = Domain::open_with_options(
        folder.path(), Some("owner"), "http://localhost".into(), None, vec![],
        RoomCreationPolicy::Ordinary, Some(HostingMode::Hosted),
    ).unwrap();
    let (writer, mut commands) = mpsc::channel(1);
    domain.set_room_commands(Some(writer));
    let room_id = "drain-room";
    seed_offline_hosted_room(&domain, room_id);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let (stop, stopped) = oneshot::channel();
    let service = tokio::spawn(domain.serve(listener, Router::new(), async {
        let _ = stopped.await;
    }));

    let (mut socket, _session, state) = connect(address, "owner", "Owner").await;
    let owner_user = state.channel.owner_id.unwrap();
    assert!(state.channel.rooms.iter().any(|room| room.id == room_id));

    socket.send(Message::Text(json!({
        "type": "delete_room", "roomId": room_id, "deleteData": true, "requestId": "delete-drain"
    }).to_string().into())).await.unwrap();
    let HostCommand::DeleteRetired { id, creator, result: _held_result } = tokio::time::timeout(
        Duration::from_secs(5),
        commands.recv(),
    ).await.unwrap().expect("expected DeleteRetired") else {
        panic!("expected HostCommand::DeleteRetired");
    };
    assert_eq!((id.as_str(), creator), (room_id, owner_user));

    probe_during_room_work(&mut socket).await;
    // Close the requesting socket so the hosted deletion settlement is detached from the session,
    // then stop the server while the writer command is still held open.
    let _ = socket.close(None).await;
    drop(socket);
    let _ = stop.send(());
    tokio::time::timeout(Duration::from_secs(5), service).await.unwrap().unwrap().unwrap();

    // Directory lock must already be released once serve returns, and the uncommitted deletion stays pending.
    let reopened = Domain::open_with_options(
        folder.path(), None, "http://localhost".into(), None, vec![],
        RoomCreationPolicy::Ordinary, Some(HostingMode::Hosted),
    ).unwrap();
    assert_eq!(
        reopened.hub.lock().unwrap().authority.offline_hosted_creator(room_id),
        Some(owner_user),
    );
}

#[tokio::test]
async fn serve_waits_for_accepted_upgrade_before_callback_entry_and_releases_directory_lock() {
    use std::{
        pin::Pin,
        task::{Context, Poll},
    };
    use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, DuplexStream, ReadBuf};

    enum UpgradeGate {
        Waiting(oneshot::Receiver<bool>),
        Allow,
        Fail,
    }

    struct GatedUpgradeIo {
        inner: DuplexStream,
        started: Option<oneshot::Sender<()>>,
        gate: UpgradeGate,
    }

    impl AsyncRead for GatedUpgradeIo {
        fn poll_read(
            mut self: Pin<&mut Self>,
            cx: &mut Context<'_>,
            buf: &mut ReadBuf<'_>,
        ) -> Poll<std::io::Result<()>> {
            Pin::new(&mut self.inner).poll_read(cx, buf)
        }
    }

    impl AsyncWrite for GatedUpgradeIo {
        fn poll_write(
            mut self: Pin<&mut Self>,
            cx: &mut Context<'_>,
            buf: &[u8],
        ) -> Poll<std::io::Result<usize>> {
            if let Some(started) = self.started.take() {
                let _ = started.send(());
            }
            if let UpgradeGate::Waiting(release) = &mut self.gate {
                match Pin::new(release).poll(cx) {
                    Poll::Pending => return Poll::Pending,
                    Poll::Ready(Ok(true)) => self.gate = UpgradeGate::Allow,
                    Poll::Ready(_) => self.gate = UpgradeGate::Fail,
                }
            }
            match self.gate {
                UpgradeGate::Allow => Pin::new(&mut self.inner).poll_write(cx, buf),
                UpgradeGate::Fail => Poll::Ready(Err(std::io::Error::new(
                    std::io::ErrorKind::BrokenPipe,
                    "aborted upgrade",
                ))),
                UpgradeGate::Waiting(_) => unreachable!(),
            }
        }

        fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
            Pin::new(&mut self.inner).poll_flush(cx)
        }

        fn poll_shutdown(
            mut self: Pin<&mut Self>,
            cx: &mut Context<'_>,
        ) -> Poll<std::io::Result<()>> {
            Pin::new(&mut self.inner).poll_shutdown(cx)
        }
    }

    struct OneShotListener(Option<GatedUpgradeIo>);

    impl axum::serve::Listener for OneShotListener {
        type Io = GatedUpgradeIo;
        type Addr = std::net::SocketAddr;

        async fn accept(&mut self) -> (Self::Io, Self::Addr) {
            match self.0.take() {
                Some(io) => (io, std::net::SocketAddr::from(([127, 0, 0, 1], 0))),
                None => std::future::pending().await,
            }
        }

        fn local_addr(&self) -> std::io::Result<Self::Addr> {
            Ok(std::net::SocketAddr::from(([127, 0, 0, 1], 0)))
        }
    }

    for fulfill_upgrade in [true, false] {
        let folder = tempfile::tempdir().unwrap();
        let domain = Domain::open(
            folder.path(),
            Some("owner"),
            "http://localhost".into(),
            None,
            vec![],
        )
        .unwrap();
        let mut closing = domain.closing.subscribe();
        let tasks = domain.tasks.clone();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let (stop, stopped) = oneshot::channel();
        let mut service = tokio::spawn(domain.clone().serve(listener, Router::new(), async {
            let _ = stopped.await;
        }));

        let (mut client_io, server_io) = tokio::io::duplex(4096);
        let (started_tx, started_rx) = oneshot::channel();
        let (release_tx, release_rx) = oneshot::channel();
        let (stop_upgrade_http, upgrade_http_stopped) = oneshot::channel();
        // Move `Domain` out of the test router on entry so only `serve` and the
        // upgrade task can retain `channel.lock` once the handler runs.
        let domain_slot = Arc::new(Mutex::new(Some(domain)));
        let upgrade_app = Router::new().route(
            "/channel",
            get(move |headers: HeaderMap, socket: WebSocketUpgrade| {
                let state = domain_slot.lock().unwrap().take().expect("single upgrade");
                upgrade(State(state), headers, socket)
            }),
        );
        let upgrade_http = tokio::spawn(async move {
            axum::serve(
                OneShotListener(Some(GatedUpgradeIo {
                    inner: server_io,
                    started: Some(started_tx),
                    gate: UpgradeGate::Waiting(release_rx),
                })),
                upgrade_app,
            )
            .with_graceful_shutdown(async {
                let _ = upgrade_http_stopped.await;
            })
            .await
        });

        client_io
            .write_all(
                b"GET /channel HTTP/1.1\r\n\
                  Host: localhost\r\n\
                  Origin: http://localhost\r\n\
                  Connection: Upgrade\r\n\
                  Upgrade: websocket\r\n\
                  Sec-WebSocket-Version: 13\r\n\
                  Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\
                  \r\n",
            )
            .await
            .unwrap();

        // Wait until `upgrade` has returned 101 and hyper is blocked before fulfilling `OnUpgrade`,
        // so Axum's spawned upgrade task has not entered the session callback yet.
        tokio::time::timeout(Duration::from_secs(5), started_rx)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(tasks.len(), 1);

        // Shut down `Domain::serve` while the accepted upgrade is held before callback entry.
        let _ = stop.send(());
        tokio::time::timeout(Duration::from_secs(5), closing.wait_for(|closed| *closed))
            .await
            .unwrap()
            .unwrap();
        tokio::time::timeout(Duration::from_secs(5), async {
            while !tasks.is_closed() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();

        // `Domain::serve` must not return while the accepted upgrade has not settled yet.
        assert!(
            tokio::time::timeout(Duration::from_millis(50), &mut service)
                .await
                .is_err(),
            "serve returned before held upgrade settled (fulfill_upgrade={fulfill_upgrade})",
        );
        assert!(
            Domain::open(folder.path(), None, "http://localhost".into(), None, vec![]).is_err(),
            "directory lock must stay held while serve waits on held upgrade",
        );

        // Release the held upgrade (either fulfilling into the post-shutdown callback or failing it).
        release_tx.send(fulfill_upgrade).unwrap();
        tokio::time::timeout(Duration::from_secs(5), &mut service)
            .await
            .unwrap()
            .unwrap()
            .unwrap();

        // Exclusive channel directory reopen must succeed immediately once `serve` returns.
        let reopened = Domain::open(
            folder.path(),
            None,
            "http://localhost".into(),
            None,
            vec![],
        )
        .unwrap();
        drop(reopened);

        let mut response = Vec::new();
        tokio::time::timeout(Duration::from_secs(5), client_io.read_to_end(&mut response))
            .await
            .unwrap()
            .unwrap();
        if fulfill_upgrade {
            let text = std::str::from_utf8(&response).unwrap();
            assert!(
                text.starts_with("HTTP/1.1 101 Switching Protocols\r\n"),
                "expected 101 upgrade response before post-shutdown retirement, got: {text:?}",
            );
        } else {
            assert!(
                response.is_empty(),
                "failed upgrade should not have delivered a 101 response",
            );
        }

        let _ = stop_upgrade_http.send(());
        tokio::time::timeout(Duration::from_secs(5), upgrade_http)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
    }
}
