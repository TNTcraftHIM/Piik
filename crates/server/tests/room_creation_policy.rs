use futures_util::{SinkExt, StreamExt};
use piik_core::PRODUCT_VERSION;
use piik_server::domain::Domain;
use serde_json::{json, Value};
use std::{net::UdpSocket, path::Path, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    net::TcpStream,
    process::{Child, Command},
    time::timeout,
};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{client::IntoClientRequest, Message},
    MaybeTlsStream, WebSocketStream,
};
use uuid::Uuid;

const OWNER_KEY: &str = "local-test-owner";
const POLICY_ENV: &str = "PIIK_ROOM_CREATION_POLICY";
const MODE_ENV: &str = "PIIK_HOSTING_MODE";
const ROOM_PICTURE: &str = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==";
const DEADLINE: Duration = Duration::from_secs(10);
type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

fn server(data: &Path, frontend: &Path) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_piik-server"));
    command
        .kill_on_drop(true)
        .env("PIIK_BIND_ADDRESS", "127.0.0.1")
        .env("PIIK_PORT", "0")
        .env("PIIK_UDP_BIND_ADDRESS", "127.0.0.1")
        .env("PIIK_ICE_SERVERS", "[]")
        .env("PIIK_OWNER_KEY", OWNER_KEY)
        .env("PIIK_SERVICE_TRANSIT", "off")
        .env("PIIK_DATA_DIR", data)
        .env("PIIK_WEB_DIR", frontend)
        .env_remove("PIIK_UDP_PUBLIC_ADDRESS")
        .env_remove("PIIK_INVITATION_ORIGIN")
        .env_remove("PIIK_WEB_ORIGIN")
        .env_remove(POLICY_ENV)
        .env_remove(MODE_ENV)
        .stdout(Stdio::piped());
    command
}

async fn launch(mut command: Command) -> (Child, String) {
    let udp = UdpSocket::bind("127.0.0.1:0").expect("Allocate a test UDP port");
    let udp_port = udp.local_addr().unwrap().port();
    command.env("PIIK_UDP_PORT", udp_port.to_string());
    drop(udp);
    let mut process = command.spawn().unwrap();
    let mut lines = BufReader::new(process.stdout.take().unwrap()).lines();
    let line = timeout(DEADLINE, async {
        let line = lines
            .next_line()
            .await
            .unwrap()
            .expect("Server exited before binding");
        assert!(lines.next_line().await.unwrap().is_some());
        line
    })
    .await
    .expect("Server startup timed out");
    let origin = line.strip_prefix("Piik Server: ").unwrap().to_string();
    (process, origin)
}

async fn next_event(socket: &mut Socket, expected: impl Fn(&Value) -> bool) -> Value {
    timeout(DEADLINE, async {
        loop {
            let message = socket
                .next()
                .await
                .expect("Server closed the socket")
                .unwrap();
            if let Message::Text(text) = message {
                let event: Value = serde_json::from_str(text.as_str()).unwrap();
                if expected(&event) {
                    return event;
                }
            }
        }
    })
    .await
    .expect("Server did not reply")
}

async fn join(origin: &str, owner: bool) -> (Socket, Value) {
    let address = origin.strip_prefix("http://").unwrap();
    let mut request = format!("ws://{address}/channel")
        .into_client_request()
        .unwrap();
    request
        .headers_mut()
        .insert("Origin", origin.parse().unwrap());
    let (mut socket, _) = timeout(DEADLINE, connect_async(request))
        .await
        .expect("WebSocket upgrade timed out")
        .unwrap();
    let mut join = json!({
        "type": "join",
        "major": PRODUCT_VERSION.major,
        "minor": PRODUCT_VERSION.minor,
        "canUsePeerTransport": false,
        "name": "Room policy check",
        });
    if owner {
        join["ownerKey"] = json!(OWNER_KEY);
    }
    socket
        .send(Message::Text(join.to_string().into()))
        .await
        .unwrap();
    let welcome = next_event(&mut socket, |event| {
        matches!(event["type"].as_str(), Some("welcome" | "error"))
    })
    .await;
    assert_eq!(welcome["type"], "welcome", "{welcome}");
    (socket, welcome)
}

async fn request(socket: &mut Socket, mut command: Value) -> Value {
    let id = Uuid::new_v4().to_string();
    command["requestId"] = json!(id);
    socket
        .send(Message::Text(command.to_string().into()))
        .await
        .unwrap();
    next_event(socket, |event| event["type"] == "reply" && event["requestId"] == id).await["result"].clone()
}

#[tokio::test]
async fn server_seeds_demo_policy_and_restores_later_admin_choice() {
    let temp = tempfile::tempdir().unwrap();
    let frontend = temp.path().join("web");
    std::fs::create_dir(&frontend).unwrap();
    std::fs::write(frontend.join("index.html"), "Room policy check").unwrap();

    let seeded = |event: &Value| {
        event["state"]["channel"]["rooms"]
            .as_array()
            .is_some_and(|rooms| {
                [("living", "Living room"), ("studio", "Studio"), ("quiet", "Quiet corner")]
                    .iter()
                    .all(|(id, name)| {
                        rooms.iter().any(|room| {
                            room["id"] == *id && room["name"] == *name && room["available"] == true
                        })
                    })
            })
    };
    let default_data = temp.path().join("default");
    let owner_ready = |event: &Value| {
        seeded(event) && event["state"]["channel"]["hostingModeChange"] == "available"
    };
    for (current, target) in [("lightweight", "hosted"), ("hosted", "lightweight")] {
        let (mut process, origin) = launch(server(&default_data, &frontend)).await;
        let (mut owner, welcome) = join(&origin, true).await;
        assert_eq!(welcome["state"]["channel"]["hostingMode"], current);
        if !owner_ready(&welcome) {
            next_event(&mut owner, owner_ready).await;
        }
        let (mut guest, welcome) = join(&origin, false).await;
        let channel = &welcome["state"]["channel"];
        assert_eq!(channel["roomCreationPolicy"], "ordinary");
        assert_eq!(channel["hostingMode"], current);
        assert!(channel.get("hostingModeChange").is_none());
        assert!(seeded(&welcome));

        let change = json!({"type": "set_hosting_mode", "mode": target});
        let denied = request(&mut guest, change.clone()).await;
        assert_eq!(denied, json!({"type": "error", "code": "forbidden"}));
        let changed = request(&mut owner, change).await;
        assert_eq!(changed["type"], "done", "{changed}");
        let update = next_event(&mut guest, |event| {
            event["state"]["channel"]["hostingMode"] == target && seeded(event)
        })
        .await;
        assert!(update["state"]["channel"].get("hostingModeChange").is_none());
        // A form opened before the switch can arrive with the old storage model.
        // Older clients identify that model only by the fields they send.
        let stale = if current == "hosted" {
            vec![
                json!({"password":"hosted-fixture"}),
                json!({"picture":ROOM_PICTURE}),
                json!({"allowServiceRelay":false}),
            ]
        } else {
            vec![json!({"hasPassword":true})]
        };
        for mut command in stale.into_iter().chain([json!({"hostingMode":current})]) {
            command["type"] = json!("create_room");
            command["room"] = json!({"name":"Stale","icon":"couch","access":"private","hidden":true});
            let rejected = request(&mut guest, command).await;
            assert_eq!(rejected["code"], "hosting_mode_unavailable", "{rejected}");
        }
        process.kill().await.unwrap();
    }

    let invalid_data = temp.path().join("invalid");
    for (key, value) in [
        (POLICY_ENV, "public"),
        (MODE_ENV, "public"),
        ("SFU_ONLY", "true"),
        ("PIIK_SERVICE_TRANSIT", "public"),
        ("PIIK_SERVICE_TRANSIT_SCREEN", "public"),
        ("PIIK_ICE_SERVERS", "[false]"),
        ("PIIK_ICE_SERVERS", r#"[{"urls":[]}]"#),
        ("PIIK_ICE_SERVERS", r#"[{"urls":"https://example.test"}]"#),
        ("PIIK_ICE_SERVERS", r#"[{"urls":"turn:example.test"}]"#),
    ] {
        let output = timeout(
            DEADLINE,
            server(&invalid_data, &frontend).env(key, value).output(),
        )
        .await
        .expect("Invalid configuration should exit")
        .unwrap();
        assert!(!output.status.success());
        assert!(String::from_utf8_lossy(&output.stderr).contains(key));
        assert!(!invalid_data.exists());
    }

    let demo_config = include_str!("../../../deploy/systemd/piik-demo.conf.example");
    let demo_settings = demo_config
        .lines()
        .filter_map(|line| line.strip_prefix("Environment="))
        .map(|setting| setting.split_once('=').unwrap());
    let demo_data = invalid_data;
    let mut command = server(&demo_data, &frontend);
    command.envs(demo_settings.clone());
    let (mut process, origin) = launch(command).await;
    let (mut guest, welcome) = join(&origin, false).await;
    assert_eq!(
        welcome["state"]["channel"]["roomCreationPolicy"],
        "invite_only"
    );
    assert_eq!(welcome["state"]["channel"]["hostingMode"], "lightweight");
    assert_eq!(welcome["state"]["channel"]["rooms"], json!([]));
    let mut room = json!({
        "name": "Guest room",
        "icon": "couch",
        "access": "public",
        "hidden": false
    });
    let rejected = request(&mut guest, json!({"type": "create_room", "room": room})).await;
    assert_eq!(rejected["code"], "room_creation_restricted", "{rejected}");
    room["access"] = json!("private");
    room["hidden"] = json!(true);
    let created = request(&mut guest, json!({"type": "create_room", "room": room})).await;
    assert_eq!(created["type"], "room_created", "{created}");
    let (_, visitor) = join(&origin, false).await;
    assert_eq!(visitor["state"]["channel"]["rooms"], json!([]));
    let (mut owner, _) = join(&origin, true).await;
    let changed = request(
        &mut owner,
        json!({
            "type": "set_room_creation_policy",
            "policy": "owner_only"
        }),
    )
    .await;
    assert_eq!(changed["type"], "done", "{changed}");
    process.kill().await.unwrap();

    for explicit in [true, false] {
        let mut command = server(&demo_data, &frontend);
        if explicit {
            command.envs(demo_settings.clone()).env(MODE_ENV, "hosted");
        }
        command.stderr(Stdio::piped());
        let (mut process, origin) = launch(command).await;
        let (_, welcome) = join(&origin, false).await;
        let channel = &welcome["state"]["channel"];
        assert_eq!(channel["roomCreationPolicy"], "owner_only");
        assert_eq!(channel["hostingMode"], "lightweight");
        process.kill().await.unwrap();
        let output = timeout(DEADLINE, process.wait_with_output())
            .await
            .unwrap()
            .unwrap();
        let warnings = String::from_utf8_lossy(&output.stderr);
        for (key, requested, saved) in [
            (POLICY_ENV, "invite_only", "owner_only"),
            (MODE_ENV, "hosted", "lightweight"),
        ] {
            if explicit {
                assert!(
                    warnings.lines().any(|line| {
                        line.contains(key) && line.contains(requested) && line.contains(saved)
                    }),
                    "Missing warning for {key} in {warnings}"
                );
            } else {
                assert!(!warnings.contains(key), "Unexpected warning for {key} in {warnings}");
            }
        }
    }

    let hosted_data = temp.path().join("hosted");
    let mut command = server(&hosted_data, &frontend);
    command.env(MODE_ENV, "hosted").env("PIIK_SERVICE_TRANSIT", "required")
        .env("PIIK_SERVICE_TRANSIT_VOICE", "auto");
    let (mut process, origin) = launch(command).await;
    let (mut owner, welcome) = join(&origin, true).await;
    assert_eq!(welcome["state"]["channel"]["hostingMode"], "hosted");
    if !owner_ready(&welcome) {
        next_event(&mut owner, owner_ready).await;
    }
    let (mut guest, _) = join(&origin, false).await;
    let created = request(
        &mut guest,
        json!({
            "type": "create_room",
            "room": {"name": "Member room", "icon": "couch", "access": "public", "hidden": false}
        }),
    )
    .await;
    assert_eq!(created["type"], "room_created", "{created}");
    next_event(&mut owner, |event| {
        event["state"]["channel"]["hostingModeChange"] == "room_storage"
    })
    .await;
    let blocked = request(
        &mut owner,
        json!({"type": "set_hosting_mode", "mode": "lightweight"}),
    )
    .await;
    assert_eq!(blocked, json!({"type": "error", "code": "hosting_mode_unavailable"}));
    let picture = ROOM_PICTURE;
    let created = request(&mut owner, json!({
        "type": "create_room",
        "room": {"name": "Hosted picture", "icon": "couch", "access": "private", "hidden": false},
        "hasPassword": false, "password": "hosted-fixture", "picture": picture
    })).await;
    assert_eq!(created["type"], "room_created", "{created}");
    assert_eq!(created["room"]["icon"], "couch");
    assert_eq!(created["room"]["hasPassword"], true);
    assert!(created["room"].get("password").is_none());
    assert!(!created.to_string().contains(picture));
    let id = created["room"]["id"].as_str().unwrap();
    owner
        .send(Message::Text(
            json!({"type":"browse","roomId":id,"active":true})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    next_event(&mut owner, |event| {
        event["state"]["channel"]["rooms"]
            .as_array()
            .is_some_and(|rooms| {
                rooms.iter().any(|room| {
                    room["id"] == id && room["reading"] == true && room["picture"] == picture
                        && room["serviceRelay"]["required"] == json!(["screen","files"]) && room["serviceRelay"]["available"] == true
                })
            })
    })
    .await;
    owner
        .send(Message::Text(
            json!({
                "type":"update_room","roomId":id,"name":"Hosted picture cleared",
                "icon":"couch","access":"public","hidden":false,"picture":null
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    next_event(&mut owner, |event| {
        event["state"]["channel"]["rooms"]
            .as_array()
            .is_some_and(|rooms| {
                rooms.iter().any(|room| {
                    room["id"] == id
                        && room["name"] == "Hosted picture cleared"
                        && room["reading"] == true
                        && room["icon"] == "couch"
                        && room.get("picture").is_some_and(Value::is_null)
                })
            })
    })
    .await;
    process.kill().await.unwrap();
    let app_open = Domain::open(&hosted_data, Some(OWNER_KEY), origin, None, vec![]);
    assert_eq!(
        app_open.err().unwrap().to_string(),
        "hosted_channel_requires_server"
    );
}
