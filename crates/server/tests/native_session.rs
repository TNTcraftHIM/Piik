use futures_util::{SinkExt, StreamExt};
use piik_core::{
    wire::{Command, Event, ReplyResult, Request},
    Authority, Effects, StoredRoomHost,
};
use piik_native::session::{run, Config, RoomFile};
use serde_json::{json, Value};
use std::{path::PathBuf, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::oneshot,
};
use tokio_tungstenite::{accept_async, tungstenite::Message, WebSocketStream};
use uuid::Uuid;

const ROOM_PICTURE: &str = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==";

fn http_client(timeout: Duration) -> reqwest::Client {
    let _ = rustls::crypto::ring::default_provider().install_default();
    reqwest::Client::builder().timeout(timeout).build().unwrap()
}

// The socket boundary delivers production Authority effects without mirroring
// room permissions, persistence, sequence allocation or routing in the fixture.
struct Domain {
    authority: Authority,
    socket: WebSocketStream<TcpStream>,
    connection: Uuid,
    events: Vec<(Uuid, Event)>,
    commands: Vec<Command>,
    now: u64,
}
impl Domain {
    async fn accept(listener: &TcpListener) -> Self {
        let socket = tokio::time::timeout(Duration::from_secs(5), async {
            let (stream, _) = listener.accept().await.unwrap();
            accept_async(stream).await.unwrap()
        })
        .await
        .expect("Native TCP connection and WebSocket handshake must complete within 5 seconds");
        Self {
            authority: Authority::new("owner".into(), vec![json!({"urls":"stun:127.0.0.1:9"})])
                .unwrap(),
            socket,
            connection: Uuid::new_v4(),
            events: Vec::new(),
            commands: Vec::new(),
            now: 100,
        }
    }
    async fn apply(&mut self, effects: Effects) {
        for (connection, event) in effects.events {
            if connection == self.connection && !matches!(event, Event::Deferred { .. }) {
                self.socket
                    .send(Message::Text(serde_json::to_string(&event).unwrap().into()))
                    .await
                    .unwrap();
            }
            self.events.push((connection, event));
        }
        if effects.close.contains(&self.connection) {
            self.socket.close(None).await.unwrap();
        }
    }
    async fn command(&mut self, connection: Uuid, command: Value) {
        let effects = self.authority.handle(
            connection,
            Request::parse(&command.to_string()).unwrap(),
            self.now,
        );
        self.apply(effects).await;
    }
    async fn handle_native(&mut self, request: Request) {
        let command = request.command.clone();
        let effects = self.authority.handle(self.connection, request, self.now);
        if let Command::HostOutput { room_id, output } = &command {
            if let Some(code) = effects.events.iter().find_map(|(to, event)| match event {
                Event::Error { code, .. } | Event::Reply { result: ReplyResult::Error { code }, .. }
                    if *to == self.connection => Some(code),
                _ => None,
            }) {
                panic!(
                    "Core rejected room {room_id} revision {}: {code}",
                    output.revision
                );
            }
        }
        self.commands.push(command);
        self.apply(effects).await;
    }
    async fn step(&mut self) {
        let message = self.socket.next().await.unwrap().unwrap();
        if let Message::Text(text) = message {
            self.handle_native(Request::parse(&text).unwrap()).await;
        }
    }
    async fn room_turn(&mut self, id: &str) {
        let (binding, revision) = self
            .events
            .iter()
            .rev()
            .find_map(|(to, event)| match event {
                Event::HostInput { room_id, input } if *to == self.connection && room_id == id => {
                    Some((input.binding_id, input.revision))
                }
                _ => None,
            })
            .expect("Core dispatched this room turn");
        tokio::time::timeout(Duration::from_secs(5), async {
            while !self.commands.iter().any(|command| {
                matches!(command,
                Command::HostOutput { room_id, output }
                    if room_id == id && output.binding_id == binding && output.revision == revision)
            }) {
                self.step().await;
            }
        })
        .await
        .expect("Native returned the dispatched room revision");
    }
    async fn until(&mut self, predicate: impl Fn(Uuid, &Event) -> bool) -> Event {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Some(index) = self
                    .events
                    .iter()
                    .position(|(connection, event)| predicate(*connection, event))
                {
                    return self.events.remove(index).1;
                }
                self.step().await;
            }
        })
        .await
        .expect("native endpoint did not complete its real room turn")
    }
    fn reserve_seeds(&mut self) {
        let writer = piik_core::host::ServiceEndpoint {
            session_id: self.authority.session_for_connection(self.connection).unwrap(),
            connection_id: self.connection,
        };
        self.authority.set_room_writer(writer).unwrap();
        self.authority.reserve_bootstrap_rooms(writer, &[("one", "one"), ("two", "two")]).unwrap();
    }

    async fn bound(&mut self, id: &str) -> Uuid {
        match self
            .until(|_, event| matches!(event, Event::HostBound { room_id, .. } if room_id == id))
            .await
        {
            Event::HostBound { binding_id, .. } => binding_id,
            _ => unreachable!(),
        }
    }

    async fn reconnect(&mut self, listener: &TcpListener, elapsed: u64) {
        self.socket.close(None).await.unwrap();
        self.authority.disconnect(self.connection, self.now);
        self.now += elapsed;
        self.authority.expire(self.now);
        let (stream, _) = tokio::time::timeout(Duration::from_secs(5), listener.accept())
            .await.unwrap().unwrap();
        self.socket = accept_async(stream).await.unwrap();
        self.connection = Uuid::new_v4();
        self.events.clear();
        self.commands.clear();
    }
}

async fn control_event(page: &mut WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>) -> Value {
    let frame = tokio::time::timeout(Duration::from_secs(5), page.next()).await.unwrap().unwrap().unwrap();
    serde_json::from_str(frame.to_text().unwrap()).unwrap()
}

async fn initial_control_state(page: &mut WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>) -> Value {
    assert_eq!(control_event(page).await["type"], "native_preparation");
    let capacity = control_event(page).await;
    assert_eq!(capacity["type"], "relay_capacity");
    capacity
}

#[cfg(all(feature = "capture", target_os = "windows"))]
async fn capture_reply(
    domain: &mut Domain,
    page: &mut WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>,
) -> Value {
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            tokio::select! {
                reply = page.next() => return serde_json::from_str(&reply.unwrap().unwrap().into_text().unwrap()).unwrap(),
                _ = domain.step() => {},
            }
        }
    }).await.expect("capture admission completes while the Domain processes its requests")
}

async fn app_http(
    address: std::net::SocketAddr,
    method: &str,
    path: &str,
    origin: Option<&str>,
    body: Option<Value>,
) -> (u16, Value) {
    let mut socket = TcpStream::connect(address).await.unwrap();
    let body = body.map(|value| value.to_string()).unwrap_or_default();
    let local = format!("http://{address}");
    let fetch_site = if matches!(method, "GET" | "HEAD")
        && path.starts_with("/api/app-launcher")
        && origin.is_none_or(|value| value == local)
    {
        "Sec-Fetch-Site: same-origin\r\n"
    } else {
        ""
    };
    let origin = origin
        .map(|value| format!("Origin: {value}\r\n"))
        .unwrap_or_default();
    let request = format!("{method} {path} HTTP/1.1\r\nHost: {address}\r\n{origin}{fetch_site}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
    socket.write_all(request.as_bytes()).await.unwrap();
    let mut response = Vec::new();
    tokio::time::timeout(Duration::from_secs(5), socket.read_to_end(&mut response))
        .await
        .unwrap()
        .unwrap();
    let response = String::from_utf8(response).unwrap();
    let (head, body) = response.split_once("\r\n\r\n").unwrap();
    let status = head.split_whitespace().nth(1).unwrap().parse().unwrap();
    (status, serde_json::from_str(body).unwrap_or(Value::Null))
}

#[tokio::test]
async fn committed_domain_restore_reports_native_restart_failure_without_rolling_back_authority() {
    use piik_core::{backup::DomainMetadata, storage::DomainStorage};
    use piik_native::peer::server_udp::ServerUdp;
    use piik_server::{domain::Domain as ServerDomain, serve_server};
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;

    let directory = tempfile::tempdir().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let origin = format!("http://{address}");
    let domain =
        ServerDomain::open(directory.path(), Some("old-owner"), origin.clone(), None, vec![]).unwrap();
    let old_identity = domain.identity();
    let mut replacement = Authority::new("restored-owner".into(), vec![]).unwrap();
    replacement.handle(
        Uuid::new_v4(),
        Request::parse(
            &json!({"type":"join","canUsePeerTransport":true,"major":piik_core::PRODUCT_VERSION.major,"minor":piik_core::PRODUCT_VERSION.minor,
            "name":"Restored owner","ownerKey":"restored-owner"})
            .to_string(),
        )
        .unwrap(),
        0,
    );
    let identity = replacement.identity();
    let metadata = replacement.export_backup();
    let mut archive = Vec::new();
    piik_native::backup::write_domain(&metadata, &mut archive).unwrap();
    std::fs::create_dir_all(directory.path().join("rooms")).unwrap();
    let obstruction = directory.path().join("rooms").join(identity.0.to_string());
    std::fs::write(
        &obstruction,
        b"owned fixture blocking the new room directory",
    )
    .unwrap();
    let udp = ServerUdp::bind(&[("127.0.0.1:0".parse().unwrap(), None)]).unwrap();
    let service = tokio::spawn(serve_server(
        listener,
        domain,
        directory.path().to_owned(),
        axum::Router::new(),
        udp,
        Default::default(),
        std::future::pending(),
    ));
    let mut upgrade = format!("ws://{address}/channel")
        .into_client_request()
        .unwrap();
    upgrade
        .headers_mut()
        .insert("Origin", origin.parse().unwrap());
    let (mut page, _) = tokio_tungstenite::connect_async(upgrade).await.unwrap();
    page.send(Message::Text(json!({"type":"join","canUsePeerTransport":true,"major":piik_core::PRODUCT_VERSION.major,"minor":piik_core::PRODUCT_VERSION.minor,"name":"Owner","ownerKey":"old-owner"}).to_string().into())).await.unwrap();
    let credential = tokio::time::timeout(Duration::from_secs(10), async {
        let mut credential = None;
        loop {
            let frame = page.next().await.unwrap().unwrap();
            let Message::Text(text) = frame else {
                continue;
            };
            let event: Event = serde_json::from_str(&text).unwrap();
            let state = match event {
                Event::Welcome {
                    credential: value,
                    state,
                    ..
                } => {
                    credential = Some(value);
                    state
                }
                Event::State { state } => state,
                _ => continue,
            };
            if state.channel.rooms.iter().any(|room| room.available) {
                break credential.unwrap();
            }
        }
    })
    .await
    .unwrap();
    let (status, body) = {
        let response = http_client(Duration::from_secs(10))
            .put(format!("http://{address}/channel/backup"))
            .header("Authorization", format!("Bearer {credential}"))
            .header("Content-Type", "application/zip")
            .body(archive)
            .send()
            .await
            .unwrap();
        (
            response.status().as_u16(),
            serde_json::from_slice::<Value>(&response.bytes().await.unwrap()).unwrap(),
        )
    };
    let stopped = tokio::time::timeout(Duration::from_secs(10), service)
        .await
        .unwrap()
        .unwrap();
    assert!(
        stopped.is_err(),
        "the actual Native startup must fail at the obstructed directory"
    );
    assert_eq!(status, 409);
    assert_eq!(body["error"], "domain_restored_connection_failed");
    let saved: DomainMetadata = DomainStorage::open(&directory.path().join("channel.sqlite")).unwrap().load().unwrap().unwrap();
    assert_ne!(identity, old_identity);
    assert_eq!(saved.owner_key, "restored-owner");
    assert_eq!(saved.into_authority(vec![]).unwrap().identity(), identity);
    assert!(obstruction.is_file());
}

#[tokio::test]
async fn interrupted_unconfirmed_native_creation_reports_failure_without_replaying_it() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("pending.sqlite");
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}/channel", listener.local_addr().unwrap());
    let expected_path = path.clone();
    let native = tokio::spawn(run(
        Config {
            url,
            origin: "http://localhost".into(),
            name: "Participant".into(),
            owner_key: None,
            credential: None,
            server_udp: None,
        },
        vec![RoomFile {
            path,
            id: "new-room".into(),
            name: "New room".into(),
            bootstrap: false,
        }],
        std::future::pending(),
    ));
    let mut domain = Domain::accept(&listener).await;
    domain
        .until(|_, event| matches!(event, Event::Welcome { .. }))
        .await;
    let request = Request::parse(
        domain
            .socket
            .next()
            .await
            .unwrap()
            .unwrap()
            .to_text()
            .unwrap(),
    )
    .unwrap();
    assert!(matches!(request.command, Command::CreateRoom { .. }));
    let effects = domain
        .authority
        .handle(domain.connection, request, domain.now);
    assert!(effects
        .events
        .iter()
        .any(|(_, event)| matches!(event, Event::Reply { result: ReplyResult::RoomCreated { .. }, .. })));
    // The reserved ID never reaches the creator, so it cannot bind its writer.
    domain.socket.close(None).await.unwrap();
    let result = tokio::time::timeout(Duration::from_secs(5), native)
        .await
        .unwrap()
        .unwrap();
    assert!(result
        .unwrap_err()
        .to_string()
        .contains("room_creation_interrupted"));
    assert!(
        !expected_path.exists(),
        "unconfirmed creation never wrote a local policy"
    );
    assert!(
        serde_json::to_value(domain.authority.export_state()).unwrap()["hostedRooms"]
            .as_object()
            .unwrap()
            .is_empty(),
        "only a bound room enters the durable directory"
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(100), listener.accept())
            .await
            .is_err(),
        "failure does not start another creation or reconnect"
    );
}

#[tokio::test]
async fn ordinary_native_creation_uses_the_domain_id_and_reopens_that_saved_identity() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("participant.sqlite");
    let mut authority = None;
    let mut credential = None;
    let mut saved_id = None;
    for first in [true, false] {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/channel", listener.local_addr().unwrap());
        let (stop, stopped) = oneshot::channel();
        let native = tokio::spawn(run(
            Config {
                url,
                origin: "http://localhost".into(),
                name: "Participant".into(),
                owner_key: None,
                credential: credential.clone(),
                server_udp: None,
            },
            vec![RoomFile {
                path: path.clone(),
                id: "caller-cannot-choose-this".into(),
                name: "Participant room".into(),
                bootstrap: false,
            }],
            async {
                let _ = stopped.await;
            },
        ));
        let mut domain = Domain::accept(&listener).await;
        if let Some(previous) = authority.take() {
            domain.authority = previous;
        }
        let id = if first {
            let Event::Reply { result: ReplyResult::RoomCreated { room }, .. } = domain
                .until(|_, event| matches!(event, Event::Reply { result: ReplyResult::RoomCreated { .. }, .. }))
                .await
            else {
                unreachable!()
            };
            assert_ne!(room.id, "caller-cannot-choose-this");
            saved_id = Some(room.id.clone());
            room.id
        } else {
            saved_id.clone().unwrap()
        };
        domain.bound(&id).await;
        domain.room_turn(&id).await;
        assert!(
            !domain
                .commands
                .iter()
                .any(|command| matches!(command, Command::AdmitRoom { .. })),
            "ordinary native creation never uses bootstrap authority"
        );
        if !first {
            assert!(
                !domain
                    .commands
                    .iter()
                    .any(|command| matches!(command, Command::CreateRoom { .. })),
                "existing policy is restored, never recreated"
            );
        }
        assert_eq!(StoredRoomHost::open(&path).unwrap().policy().id, id);
        credential = domain.events.iter().find_map(|(_, event)| match event {
            Event::Welcome { credential, .. } => Some(credential.clone()),
            _ => None,
        });
        stop.send(()).unwrap();
        domain.until(|_, event| matches!(event, Event::Reply { request_id, result: ReplyResult::Done, .. } if request_id == "native-leave")).await;
        tokio::time::timeout(Duration::from_secs(5), native)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        authority = Some(domain.authority);
    }
}

#[tokio::test]
async fn rejected_identity_never_creates_room_storage() {
    let folder = std::env::temp_dir().join(format!("piik-native-rejected-{}", Uuid::new_v4()));
    std::fs::create_dir(&folder).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let native = tokio::spawn(run(
        Config {
            url: format!("ws://{}/channel", listener.local_addr().unwrap()),
            origin: "http://localhost".into(),
            name: "Rejected".into(),
            owner_key: Some("wrong-owner".into()),
            credential: None,
            server_udp: None,
        },
        vec![RoomFile {
            path: folder.join("one.sqlite"),
            id: "one".into(),
            name: "one".into(),
            bootstrap: true,
        }],
        std::future::pending(),
    ));
    let mut domain = Domain::accept(&listener).await;
    domain
        .until(|_, event| matches!(event, Event::Error { .. }))
        .await;
    let result = tokio::time::timeout(Duration::from_secs(5), native)
        .await
        .unwrap()
        .unwrap();
    assert!(result
        .unwrap_err()
        .to_string()
        .starts_with("admission failed:"));
    assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 0);
    std::fs::remove_dir(folder).unwrap();
}

fn start(
    url: String,
    folder: PathBuf,
) -> (
    oneshot::Sender<()>,
    tokio::task::JoinHandle<anyhow::Result<()>>,
) {
    let (stop, stopped) = oneshot::channel();
    let task = tokio::spawn(async move {
        let result = run(
            Config {
                url,
                origin: "http://localhost".into(),
                name: "Native".into(),
                owner_key: Some("owner".into()),
                credential: None,
                server_udp: None,
            },
            ["one", "two"]
                .into_iter()
                .map(|id| RoomFile {
                    path: folder.join(format!("{id}.sqlite")),
                    id: id.into(),
                    name: id.into(),
                    bootstrap: true,
                })
                .collect(),
            async {
                let _ = stopped.await;
            },
        )
        .await;
        if let Err(error) = &result {
            eprintln!("Native session failed: {error}");
        }
        result
    });
    (stop, task)
}

#[tokio::test]
async fn native_registration_refusal_keeps_its_other_room_online() {
    for code in ["room_creation_restricted", "room_already_hosted", "room_installation_mismatch"] {
        let folder = tempfile::tempdir().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let (stop, native) = start(
            format!("ws://{}", listener.local_addr().unwrap()),
            folder.path().into(),
        );
        let mut domain = Domain::accept(&listener).await;
        domain
            .until(|_, event| matches!(event, Event::Welcome { .. }))
            .await;
        domain.reserve_seeds();
        loop {
            let packet = domain.socket.next().await.unwrap().unwrap();
            let request = Request::parse(packet.to_text().unwrap()).unwrap();
            if matches!(&request.command, Command::HostRegister { room, .. } if room.id == "one") {
                let refused = Event::completion(request.request_id, None, ReplyResult::Error { code: code.into() });
                domain
                    .socket
                    .send(Message::Text(
                        serde_json::to_string(&refused).unwrap().into(),
                    ))
                    .await
                    .unwrap();
                break;
            }
            domain.handle_native(request).await;
        }
        domain.bound("two").await;
        domain.room_turn("two").await;
        stop.send(()).unwrap();
        domain.until(|_, event| matches!(event, Event::Reply { request_id, result: ReplyResult::Done, .. } if request_id == "native-leave")).await;
        native.await.unwrap().unwrap();
        assert_eq!(
            StoredRoomHost::open(&folder.path().join("one.sqlite"))
                .unwrap()
                .policy()
                .id,
            "one"
        );
    }
}

#[tokio::test]
async fn native_recovery_respects_directory_removal_and_preserves_the_room_file() {
    let folder = tempfile::tempdir().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let (stop, native) = start(
        format!("ws://{}", listener.local_addr().unwrap()),
        folder.path().into(),
    );
    let mut domain = Domain::accept(&listener).await;
    domain
        .until(|_, event| matches!(event, Event::Welcome { .. }))
        .await;
    domain.reserve_seeds();
    // Drop the first registration before the authority sees it.
    let packet = domain.socket.next().await.unwrap().unwrap();
    assert!(matches!(
        Request::parse(packet.to_text().unwrap()).unwrap().command,
        Command::HostRegister { .. }
    ));
    domain.reconnect(&listener, 1000).await;
    domain.bound("one").await;
    domain.bound("two").await;
    domain.room_turn("two").await;
    domain
        .command(
            domain.connection,
            json!({
                "type":"delete_room", "roomId":"one", "deleteData":false, "requestId":"remove"
            }),
        )
        .await;
    domain
        .until(|_, event| {
            matches!(
                event,
                Event::Reply {
                    result: ReplyResult::Deleted {
                        data_removed: false
                    },
                    ..
                }
            )
        })
        .await;
    domain
        .reconnect(&listener, piik_core::RECOVERY_MS + 1)
        .await;
    domain.bound("two").await;
    domain.room_turn("two").await;
    assert!(
        !domain.commands.iter().any(|command| matches!(command,
            Command::AdmitRoom { room } | Command::HostRegister { room, .. } if room.id == "one"
        )),
        "a removed seed cannot be admitted again on a fresh session"
    );
    assert_eq!(
        StoredRoomHost::open(&folder.path().join("one.sqlite"))
            .unwrap()
            .policy()
            .id,
        "one"
    );
    stop.send(()).unwrap();
    domain
        .until(
            |_, event| matches!(event, Event::Reply { request_id, result: ReplyResult::Done, .. } if request_id == "native-leave"),
        )
        .await;
    native.await.unwrap().unwrap();
}

#[tokio::test]
async fn real_session_resumes_bindings_and_restarts_from_committed_room_files() {
    let executable = std::env::var_os("CHANNEL_NATIVE_EXECUTABLE").expect(
        "Run with npm run check:rust, or set CHANNEL_NATIVE_EXECUTABLE to a matching Native build",
    );
    let folder = std::env::temp_dir().join(format!("piik-native-{}", Uuid::new_v4()));
    std::fs::create_dir(&folder).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}/channel", listener.local_addr().unwrap());
    let (stop, native) = start(url.clone(), folder.clone());
    let mut domain = Domain::accept(&listener).await;
    let initial = match domain
        .until(|_, event| matches!(event, Event::Welcome { .. }))
        .await
    {
        Event::Welcome { session_id, .. } => session_id,
        _ => unreachable!(),
    };
    domain.reserve_seeds();
    let binding = domain.bound("one").await;
    domain.bound("two").await;
    // A reader retains scoped status for the room it opened during host recovery.
    let guest = Uuid::new_v4();

    domain.command(guest, json!({
        "type":"join","canUsePeerTransport":true,"major":piik_core::PRODUCT_VERSION.major,"minor":piik_core::PRODUCT_VERSION.minor, "name": "Observer", })).await;
    domain
        .command(guest, json!({"type":"browse","roomId":"one","active":true}))
        .await;
    domain.until(|connection, event| connection == guest && matches!(event, Event::State { state } if state.channel.rooms.iter().any(|room| room.id == "one" && room.reading))).await;
    domain
        .command(
            domain.connection,
            json!({"type":"browse","roomId":"one","active":true}),
        )
        .await;
    domain.until(|_, event| matches!(event, Event::State { state } if state.channel.rooms.iter().any(|room| room.id == "one" && room.reading))).await;

    domain
        .command(
            domain.connection,
            json!({"type":"set_profile","avatar":null, "name":"Owner renamed"}),
        )
        .await;
    domain.until(|_, event| matches!(event, Event::State { state } if state.users.iter().any(|user| user.name == "Owner renamed"))).await;

    domain
        .command(
            domain.connection,
            json!({"type":"update_room", "roomId":"one", "name":"one",
        "icon":"star", "picture":ROOM_PICTURE, "access":"public", "hidden":false}),
        )
        .await;
    domain.until(|connection, event| connection == guest && matches!(event, Event::State { state } if state.channel.rooms.iter().any(|room| room.id == "one" && room.reading && room.picture.as_deref() == Some(ROOM_PICTURE)))).await;
    domain.events.clear();
    domain
        .command(guest, json!({"type":"browse","roomId":"one","active":false}))
        .await;
    domain.until(|connection, event| connection == guest && matches!(event, Event::State { state } if state.channel.rooms.iter().any(|room| room.id == "one" && !room.reading && room.picture.is_none() && serde_json::to_value(&room.icon).unwrap() == json!("star")))).await;
    domain
        .command(guest, json!({"type":"browse","roomId":"one","active":true}))
        .await;
    domain.until(|connection, event| connection == guest && matches!(event, Event::State { state } if state.channel.rooms.iter().any(|room| room.id == "one" && room.reading && room.picture.as_deref() == Some(ROOM_PICTURE)))).await;

    // A real socket loss resumes the same admitted session and live RoomHost.
    domain.events.clear();
    domain.socket.close(None).await.unwrap();
    let effects = domain.authority.disconnect(domain.connection, domain.now);
    let recovering = effects
        .events
        .iter()
        .find_map(|(connection, event)| match event {
            Event::State { state } if *connection == guest => {
                state.channel.rooms.iter().find(|room| room.id == "one")
            }
            _ => None,
        })
        .unwrap();
    assert!(!recovering.available);
    assert_eq!(recovering.delivery.as_ref().unwrap().binding_id, binding);
    domain.events.extend(effects.events);
    // A second real process cannot steal the database during the first process's
    // recovery window, even though the domain could admit its new endpoint.
    let contender_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut contender = tokio::process::Command::new(executable)
        .kill_on_drop(true)
        .args([
            "--room",
            folder.join("one.sqlite").to_str().unwrap(),
            "stolen",
            "--room",
            folder.join("contender.sqlite").to_str().unwrap(),
            "Contender room",
        ])
        .env(
            "CHANNEL_WS_URL",
            format!(
                "ws://{}/channel",
                contender_listener.local_addr().unwrap()
            ),
        )
        .env("CHANNEL_UI_ORIGIN", "http://localhost")
        .env("PIIK_CHANNEL_NATIVE_OWNER_KEY", "owner")
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let mut contender_domain = Domain::accept(&contender_listener).await;
    contender_domain.authority = domain.authority.clone();
    let created = contender_domain
        .until(|_, event| matches!(event, Event::Reply { result: ReplyResult::RoomCreated { .. }, .. }))
        .await;
    let Event::Reply { result: ReplyResult::RoomCreated { room }, .. } = created else { unreachable!() };
    contender_domain.bound(&room.id).await;
    assert!(contender.try_wait().unwrap().is_none());
    assert!(!contender_domain.commands.iter().any(|command| {
        matches!(command, Command::HostRegister { room, .. } if room.id == "one")
    }));

    // End this fixture's admission explicitly on reconnect.
    contender_domain.reconnect(&contender_listener, 1).await;
    let join = tokio::time::timeout(Duration::from_secs(5), contender_domain.socket.next())
        .await.expect("contender reconnects").unwrap().unwrap();
    assert!(matches!(Request::parse(join.to_text().unwrap()).unwrap().command, Command::Join { .. }));
    contender_domain.socket.send(Message::Text(serde_json::to_string(&Event::Error {
        code: "admission_revoked".into(), room_id: None,
    }).unwrap().into())).await.unwrap();
    if let Some(Ok(Message::Text(text))) = tokio::time::timeout(
        Duration::from_secs(5), contender_domain.socket.next(),
    ).await.expect("contender ends the rejected admission") {
        let leave = Request::parse(&text).unwrap();
        assert!(matches!(leave.command, Command::Leave));
        contender_domain.socket.send(Message::Text(serde_json::to_string(&Event::Reply {
            request_id: leave.request_id.unwrap(), room_id: None, result: ReplyResult::Done,
        }).unwrap().into())).await.unwrap();
    }
    let output = tokio::time::timeout(Duration::from_secs(5), contender.wait_with_output()).await.unwrap().unwrap();
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("room_storage_in_use") && stderr.contains("admission_revoked"), "{stderr}");
    assert_eq!(
        StoredRoomHost::open(&folder.join("one.sqlite"))
            .unwrap()
            .policy()
            .name,
        "one"
    );
    let (stream, _) = tokio::time::timeout(Duration::from_secs(5), listener.accept())
        .await
        .unwrap()
        .unwrap();
    domain.socket = accept_async(stream).await.unwrap();
    domain.connection = Uuid::new_v4();
    domain.now += 1_000;
    let resumed = domain
        .until(|_, event| matches!(event, Event::Welcome { .. }))
        .await;
    assert!(matches!(resumed, Event::Welcome { session_id, .. } if session_id == initial));
    assert!(
        matches!(resumed, Event::Welcome { state, .. } if state.users.iter().any(|user| user.name == "Owner renamed"))
    );
    assert_eq!(domain.bound("one").await, binding);
    domain.bound("two").await;
    domain.room_turn("one").await;
    domain.room_turn("two").await;
    domain.until(|_, event| matches!(event, Event::State { state } if state.channel.rooms.iter().any(|room| room.id == "one" && room.reading))).await;

    // Explicit session end retires its room activities immediately.
    stop.send(()).unwrap();
    domain.events.clear();
    domain.until(|_, event| matches!(event, Event::State { state } if state.channel.rooms.iter().any(|room| room.id == "one" && !room.available && !room.reading))).await;
    tokio::time::timeout(Duration::from_secs(5), native)
        .await
        .unwrap()
        .unwrap()
        .unwrap();

    let (stop, native) = start(url, folder.clone());
    let (stream, _) = listener.accept().await.unwrap();
    domain.socket = accept_async(stream).await.unwrap();
    domain.connection = Uuid::new_v4();
    domain.events.clear();
    let reopened = domain
        .until(|_, event| matches!(event, Event::Welcome { .. }))
        .await;
    assert!(matches!(reopened, Event::Welcome { session_id, .. } if session_id != initial));
    assert_ne!(domain.bound("one").await, binding);
    domain.bound("two").await;
    domain.until(|_, event| matches!(event, Event::State { state } if state.channel.rooms.iter().any(|room| room.id == "one" && room.available && !room.reading))).await;
    assert_eq!(
        StoredRoomHost::open(&folder.join("one.sqlite"))
            .unwrap()
            .policy()
            .appearance.picture.as_deref(),
        Some(ROOM_PICTURE)
    );
    for id in ["one", "two"] {
        assert_eq!(
            StoredRoomHost::open(&folder.join(format!("{id}.sqlite")))
                .unwrap()
                .policy()
                .id,
            id
        );
    }
    stop.send(()).unwrap();
    domain.events.clear();
    // The guest keeps the known room, but not a reader or delivery from its former writer.
    domain.until(|connection, event| connection == guest && matches!(event, Event::State { state }
        if state.channel.rooms.iter().any(|room| room.id == "one" && !room.available && !room.reading && room.delivery.is_none()))).await;
    tokio::time::timeout(Duration::from_secs(5), native)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    std::fs::remove_dir_all(folder).unwrap();
}

#[tokio::test]
async fn app_diagnostics_are_local_always_recorded_and_survive_service_restart() {
    use piik_server::app;

    // The recorder is process-wide and other tests start the App service.
    const ISOLATED: &str = "PIIK_TEST_ISOLATED_DIAGNOSTICS";
    if std::env::var_os(ISOLATED).is_none() {
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "app_diagnostics_are_local_always_recorded_and_survive_service_restart",
            ])
            .env(ISOLATED, "1")
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        return;
    }

    let mut before = std::io::Cursor::new(Vec::new());
    piik_native::diagnostics::snapshot()
        .write_archive(&mut before, "test", "test", "test", Default::default())
        .unwrap();
    let mut archive = zip::ZipArchive::new(before).unwrap();
    let metadata: serde_json::Value =
        serde_json::from_reader(archive.by_name("metadata.json").unwrap()).unwrap();
    assert_eq!(metadata["startedAtMs"], serde_json::Value::Null);

    let folder = tempfile::tempdir().unwrap();
    let assets = folder.path().join("web");
    std::fs::create_dir(&assets).unwrap();
    let config = || app::Config {
        data_root: folder.path().to_owned(),
        assets: assets.clone(),
        open_browser: false,
        terminal_notice: None,
        window_navigation: None,
        website_permission_reset: None,
        page_player: None,
        cloudflared: "cloudflared".into(),
        ice_servers: vec![],
    };
    for restart in [false, true] {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let local = format!("http://{address}");
        let (stop, stopped) = oneshot::channel();
        let service = tokio::spawn(app::serve(
            listener,
            config(),
            async {
                let _ = stopped.await;
            },
            None,
        ));
        let (_, state) = app_http(address, "GET", "/api/app-launcher", None, None).await;
        // There is no recording switch to report.
        assert!(state.get("debug").is_none());
        if !restart {
            assert_eq!(
                app_http(
                    address,
                    "POST",
                    "/api/app-launcher/site",
                    Some(&local),
                    Some(json!({"site":"https://approved.example","allowed":true}))
                )
                .await
                .0,
                200
            );
            for origin in [None, Some("https://approved.example")] {
                assert_eq!(
                    app_http(
                        address,
                        "POST",
                        "/api/app-launcher/debug/export",
                        origin,
                        Some(json!({}))
                    )
                    .await
                    .0,
                    403
                );
            }
            // A real reviewed error producer, with no capture or network setup:
            // the configured frontend deliberately has no index.html.
            let (status, failure) = app_http(
                address,
                "POST",
                "/api/app-launcher/launch",
                Some(&local),
                Some(json!({"mode":"local"})),
            )
            .await;
            assert_eq!(status, 503);
            assert_eq!(failure["reason"], "configuration");
        }
        let bytes = {
            let response = http_client(Duration::from_secs(10))
                .post(format!("{local}/api/app-launcher/debug/export"))
                .header("Origin", &local)
                .header("Content-Type", "application/json")
                .body(r#"{"source":{"mode":"local"},"page":{"surface":"launcher","partial":true,"password":"seeded-r895-secret"},"options":{"includeNetworkAddresses":false}}"#)
                .send()
                .await
                .unwrap();
            assert_eq!(response.status().as_u16(), 200);
            assert_eq!(response.headers()["content-type"], "application/zip");
            assert_eq!(response.headers()["x-piik-diagnostic-partial"], "true");
            assert_eq!(response.headers()["cache-control"], "no-store");
            response.bytes().await.unwrap()
        };
        assert!(bytes.starts_with(b"PK"));
        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(&bytes)).unwrap();
        let metadata: serde_json::Value =
            serde_json::from_reader(archive.by_name("metadata.json").unwrap()).unwrap();
        assert_eq!(metadata["partial"], true);
        assert!(metadata["startedAtMs"].as_u64().is_some());
        let page: Value = serde_json::from_reader(archive.by_name("page-report.json").unwrap()).unwrap();
        assert_eq!(page["surface"], "launcher");
        assert!(!page.to_string().contains("seeded-r895-secret"));
        assert!(archive.by_name("app-state.json").is_ok());
        let events = std::io::read_to_string(archive.by_name("events.ndjson").unwrap()).unwrap();
        assert!(events.lines().any(|line| {
            let event: Value = serde_json::from_str(line).unwrap();
            event["target"] == "piik.app"
                && event["level"] == "ERROR"
                && event["file"] == "app_domain.rs"
                && event["message"].as_str().is_some_and(|message| {
                    serde_json::from_str::<Value>(message).is_ok_and(|failure| {
                        failure["state"] == "failed"
                            && failure["reason"] == "configuration"
                            && failure["error"] == "frontend directory must contain index.html"
                    })
                })
        }), "ZIP retains the structured site-startup failure across service restart");
        let contains = |value: &[u8]| bytes.windows(value.len()).any(|part| part == value);
        for value in [
            b"metadata.json".as_slice(),
            b"connections.json",
            b"events.ndjson",
        ] {
            assert!(contains(value), "missing expected ZIP entry/event");
        }
        assert!(
            !contains(b"approved.example"),
            "site registry is not diagnostics"
        );
        stop.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(5), service)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
    }
}

#[tokio::test]
async fn app_host_outlives_its_page_and_restores_rooms_only_after_real_admission() {
    use piik_native::hosted_room::HostedRoom;
    use piik_server::app;
    use tokio_tungstenite::{connect_async, tungstenite::client::IntoClientRequest};

    let folder = std::env::temp_dir().join(format!("piik-app-hosting-{}", Uuid::new_v4()));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let mut authority = Authority::new("owner".into(), vec![]).unwrap();
    let (channel, user) = authority.identity();
    let browser = Uuid::new_v4();
    let admitted = authority.handle(browser, Request::parse(&json!({"type":"join","canUsePeerTransport":true,"major":piik_core::PRODUCT_VERSION.major,"minor":piik_core::PRODUCT_VERSION.minor,"ownerKey":"owner","name":"Owner", }).to_string()).unwrap(), 100);
    let (credential, browser_session) = admitted
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::Welcome {
                credential,
                session_id,
                ..
            } => Some((credential, session_id)),
            _ => None,
        })
        .unwrap();
    let guest = authority.handle(Uuid::new_v4(), Request::parse(&json!({"type":"join","canUsePeerTransport":true,"major":piik_core::PRODUCT_VERSION.major,"minor":piik_core::PRODUCT_VERSION.minor,"name":"Guest", }).to_string()).unwrap(), 100);
    let guest_credential = guest
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::Welcome { credential, .. } => Some(credential),
            _ => None,
        })
        .unwrap();
    let assets = folder.join("web");
    std::fs::create_dir_all(&assets).unwrap();
    std::fs::write(
        assets.join("index.html"),
        "<!doctype html><title>App</title>",
    )
    .unwrap();
    let config = || app::Config {
        data_root: folder.clone(),
        assets: assets.clone(),
        open_browser: false,
        terminal_notice: None,
        window_navigation: None,
        website_permission_reset: None,
        page_player: None,
        cloudflared: "cloudflared".into(),
        ice_servers: vec![],
    };
    let app_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = app_listener.local_addr().unwrap();
    let (stop, stopped) = oneshot::channel();
    let service = tokio::spawn(app::serve(
        app_listener,
        config(),
        async {
            let _ = stopped.await;
        },
        None,
    ));
    let local_origin = format!("http://{address}");
    let (status, discovery) = app_http(address, "GET", "/connect-discovery", None, None).await;
    assert_eq!(status, 200);
    assert_eq!(discovery["service"], "piik-app");
    let version = piik_core::PRODUCT_VERSION;
    assert_eq!(discovery["major"], version.major);
    assert_eq!(discovery["minor"], version.minor);
    assert!(discovery.get("protocol").is_none());
    assert!(discovery.get("domainProtocol").is_none());
    assert!(
        discovery.get("token").is_none(),
        "discovery grants no authority"
    );
    assert_eq!(
        app_http(address, "GET", "/health", Some(&origin), None)
            .await
            .0,
        403
    );
    assert_eq!(
        app_http(
            address,
            "POST",
            "/api/app-launcher/site",
            Some(&origin),
            Some(json!({"site":origin,"allowed":true}))
        )
        .await
        .0,
        403,
        "a remote site cannot approve itself"
    );
    assert_eq!(
        app_http(
            address,
            "POST",
            "/api/app-launcher/site",
            Some(&local_origin),
            Some(json!({"site":origin,"allowed":true}))
        )
        .await
        .0,
        200
    );
    let (status, health) = app_http(address, "GET", "/health", Some(&origin), None).await;
    assert_eq!(status, 200);
    assert_eq!(health["service"], discovery["service"]);
    assert_eq!(health["major"], discovery["major"]);
    assert_eq!(health["minor"], discovery["minor"]);
    assert!(health.get("protocol").is_none());
    assert!(health.get("domainProtocol").is_none());
    assert_eq!(
        health.get("externalScreenInputAvailable"),
        piik_native::peer::supports_external_input()
            .then_some(&Value::Bool(true))
    );
    assert_eq!(health["port"], address.port());
    let (status, launcher) = app_http(
        address,
        "GET",
        "/api/app-launcher",
        Some(&local_origin),
        None,
    )
    .await;
    assert_eq!(status, 200);
    for key in ["version", "revision", "packageTarget"] {
        assert!(health[key].is_string());
        assert_eq!(health[key], launcher[key]);
        assert!(
            discovery.get(key).is_none(),
            "discovery exposes no build metadata"
        );
    }
    let token = health["token"].as_str().unwrap();
    let upgrade = |address, token: &str| {
        let mut request = format!("ws://{address}/rooms")
            .into_client_request()
            .unwrap();
        request
            .headers_mut()
            .insert("Origin", origin.parse().unwrap());
        request.headers_mut().insert(
            "sec-websocket-protocol",
            format!("piik-channel-rooms.{token}").parse().unwrap(),
        );
        request
    };
    let mut unapproved = upgrade(address, token);
    unapproved
        .headers_mut()
        .insert("Origin", "https://unapproved.example".parse().unwrap());
    assert!(
        matches!(connect_async(unapproved).await,
        Err(tokio_tungstenite::tungstenite::Error::Http(response)) if response.status() == 403),
        "a valid instance token does not authorize another Origin"
    );
    let (mut page, _) = connect_async(upgrade(address, token)).await.unwrap();
    page.send(Message::Text(
        json!({"id":"metrics-before-hello","type":"connection_metrics","roomId":"unknown"})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let denied: Value =
        serde_json::from_str(&page.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
    assert_eq!(denied["error"], "hello_required");
    let hello = |credential: &str| json!({"id":"hello","type":"hello","channelId":channel,"userId":user,"credential":credential,"name":"Owner"});
    page.send(Message::Text(hello(&guest_credential).to_string().into()))
        .await
        .unwrap();
    let mut domain = Domain::accept(&listener).await;
    domain.authority = authority;
    domain
        .until(|_, event| matches!(event, Event::Reply { request_id, result: ReplyResult::Done, .. } if request_id == "native-leave"))
        .await;
    let rejected: Value =
        serde_json::from_str(&page.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
    assert_eq!(rejected["error"], "owner_mismatch");
    assert!(
        !folder.join("rooms").exists(),
        "approval and public IDs cannot open room data before the claimed user's actual admission"
    );

    page.send(Message::Text(hello(&credential).to_string().into()))
        .await
        .unwrap();
    let (stream, _) = listener.accept().await.unwrap();
    domain.socket = accept_async(stream).await.unwrap();
    domain.connection = Uuid::new_v4();
    domain.events.clear();
    let welcome = domain
        .until(|_, event| matches!(event, Event::Welcome { .. }))
        .await;
    let Event::Welcome {
        session_id: native, ..
    } = welcome
    else {
        unreachable!()
    };
    assert_ne!(native, browser_session);
    let ready: Value =
        serde_json::from_str(&page.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
    assert!(ready.get("result").is_some());
    initial_control_state(&mut page).await;
    domain.command(browser, json!({
        "type":"create_room", "requestId":"create-app-room", "hasPassword":true,
        "room":{"name":"Saved private","icon":"couch","access":"private","hidden":true}
    })).await;
    let room = domain
        .events
        .iter()
        .find_map(|(connection, event)| match event {
            Event::Reply {
                result: ReplyResult::RoomCreated { room },
                request_id: id,
                room_id: None,
            } if *connection == browser && id == "create-app-room" => {
                assert!(room.has_password, "the reservation records password presence before the App registers");
                Some(room.id.clone())
            },
            _ => None,
        })
        .unwrap();
    let open = json!({"id":"open","type":"open","room":{
        "id":room,"name":"Saved private","icon":"couch","access":"private","hidden":true,
        "password":"room-secret","picture":ROOM_PICTURE,"creatorId":Uuid::new_v4()
    }});
    page.send(Message::Text(open.to_string().into()))
        .await
        .unwrap();
    let binding = domain.bound(&room).await;
    let opened: Value =
        serde_json::from_str(&page.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
    assert_eq!(opened["result"]["type"], "opened");
    let summary = &opened["result"]["room"];
    assert_eq!(summary["id"], room);
    assert_eq!(summary["creatorId"], json!(user));
    assert_eq!(summary["name"], "Saved private");
    assert_eq!(summary["access"], "private");
    assert_eq!(summary["hasPassword"], true);
    assert!(summary.get("picture").is_none());
    assert!(!opened.to_string().contains(ROOM_PICTURE));
    let sites: Vec<_> = std::fs::read_dir(folder.join("rooms"))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .collect();
    assert_eq!(sites.len(), 1);
    Uuid::parse_str(sites[0].file_name().unwrap().to_str().unwrap()).unwrap();
    let room_directory = sites[0].join(channel.to_string()).join(user.to_string());
    for (suffix, method) in [("hosting", "GET"), ("backup", "PUT")] {
        for allowed in [true, false] {
            let site = if allowed {
                origin.clone()
            } else {
                "https://unapproved.example".into()
            };
            let url = format!("http://{address}/rooms/{channel}/{user}/{suffix}");
            let (status, headers) = {
                let response = http_client(Duration::from_secs(5))
                    .request(reqwest::Method::OPTIONS, url)
                    .header("Origin", site)
                    .header("Access-Control-Request-Method", method)
                    .header(
                        "Access-Control-Request-Headers",
                        "authorization,content-type,x-piik-credential",
                    )
                    .send()
                    .await
                    .unwrap();
                (response.status().as_u16(), response.headers().clone())
            };
            assert_eq!(status, if allowed { 204 } else { 403 });
            if allowed {
                assert_eq!(headers["access-control-allow-origin"], origin);
                assert!(headers["access-control-allow-methods"]
                    .to_str()
                    .unwrap()
                    .contains(method));
                let names = headers["access-control-allow-headers"]
                    .to_str()
                    .unwrap()
                    .to_ascii_lowercase();
                for name in ["authorization", "content-type", "x-piik-credential"] {
                    assert!(names.contains(name));
                }
            } else {
                assert!(!headers.contains_key("access-control-allow-origin"));
            }
        }
    }
    for (request_origin, current_credential, expected) in [
        (origin.clone(), credential.clone(), 200),
        (origin.clone(), guest_credential.clone(), 403),
        ("https://unapproved.example".into(), credential.clone(), 403),
    ] {
        let token = token.to_owned();
        let url = format!("http://{address}/rooms/{channel}/{user}/{room}/backup");
        let description_url = format!("http://{address}/rooms/{channel}/{user}/hosting");
        let (status, bytes, description) = {
            let client = http_client(Duration::from_secs(5));
            let response = client
                .get(url)
                .header("Origin", &request_origin)
                .header("Authorization", format!("Bearer {token}"))
                .header("X-Piik-Credential", &current_credential)
                .send()
                .await
                .unwrap();
            let status = response.status().as_u16();
            let bytes = response.bytes().await.unwrap();
            let description: Option<Value> = if status == 200 {
                let response = client
                    .get(description_url)
                    .header("Origin", request_origin)
                    .header("Authorization", format!("Bearer {token}"))
                    .header("X-Piik-Credential", current_credential)
                    .send()
                    .await
                    .unwrap();
                assert_eq!(response.status().as_u16(), 200);
                Some(serde_json::from_slice(&response.bytes().await.unwrap()).unwrap())
            } else {
                None
            };
            (status, bytes, description)
        };
        assert_eq!(status, expected);
        if status == 200 {
            let description = description.unwrap();
            assert_eq!(description["sessionId"], native.to_string());
            assert_eq!(description["roomIds"], json!([room]));
            let directory = tempfile::tempdir().unwrap();
            let piik_native::backup::StagedBackup::Room { snapshot, .. } =
                piik_native::backup::stage(std::io::Cursor::new(bytes), directory.path())
                    .unwrap()
            else {
                panic!("room backup");
            };
            assert_eq!(snapshot.metadata().policy.id, room);
            assert!(snapshot.metadata().own_credential.is_none());
        }
    }
    let duplicate = TcpListener::bind("127.0.0.1:0").await.unwrap();
    assert!(
        tokio::time::timeout(
            Duration::from_secs(5),
            app::serve(duplicate, config(), std::future::pending(), None)
        )
        .await
        .unwrap()
        .is_err(),
        "a second App cannot own the same approval data directory"
    );
    domain.room_turn(&room).await;
    domain.command(browser, json!({"type":"browse","roomId":room,"active":true})).await;
    domain.until(|connection, event| connection == browser && matches!(event, Event::State { state } if state.channel.rooms.iter().any(|entry| entry.id == room && entry.reading && entry.picture.as_deref() == Some(ROOM_PICTURE)))).await;
    for (id, queried_room, publication, error) in [
        ("metrics", room.clone(), None, None),
        (
            "metrics-other-room",
            "unknown".into(),
            None,
            Some("room_unavailable"),
        ),
        (
            "metrics-other-publication",
            room.clone(),
            Some(Uuid::new_v4()),
            Some("publication_unavailable"),
        ),
    ] {
        let reply: Value = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                page.send(Message::Text(json!({"id":id,"type":"connection_metrics","roomId":queried_room,"publicationId":publication}).to_string().into())).await.unwrap();
                let reply: Value = serde_json::from_str(
                    &page.next().await.unwrap().unwrap().into_text().unwrap(),
                ).unwrap();
                assert_eq!(reply["id"], id);
                // The Domain has sent the first projection, but the App command
                // socket can run before Native consumes that signaling frame.
                if id == "metrics" && reply["error"] == "room_unavailable" {
                    tokio::task::yield_now().await;
                    continue;
                }
                break reply;
            }
        }).await.expect("Native must observe its room projection within the admission budget");
        assert_eq!(reply["id"], id);
        if let Some(error) = error {
            assert_eq!(reply["error"], error);
        } else {
            assert!(
                reply.get("error").is_none(),
                "metrics failed: {}",
                reply["error"]
            );
            assert_eq!(
                reply["result"],
                json!({"sessionId":native,"bindingId":binding,"connections":[]})
            );
        }
    }
    // Stopping an already-ended or foreign page's ID only consults this socket's
    // lease map, so an absent lease is an idempotent no-op.
    page.send(Message::Text(
        json!({"id":"stopped-capture","type":"stop_capture","publicationId":Uuid::new_v4()})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let stopped: Value =
        serde_json::from_str(&page.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
    assert_eq!(stopped, json!({"id":"stopped-capture","result":null}));
    for (operation, expected) in [
        (json!({"id":"selected","type":"stop_selected_capture","captureId":Uuid::new_v4()}),
         json!({"id":"selected","result":null})),
        (json!({"id":"partial","type":"stop_capture","publicationId":Uuid::new_v4(),"captureId":Uuid::new_v4()}),
         json!({"id":"partial","error":"invalid_request"})),
    ] {
        page.send(Message::Text(operation.to_string().into())).await.unwrap();
        let reply: Value = serde_json::from_str(&page.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
        assert_eq!(reply, expected);
    }
    #[cfg(all(feature = "capture", target_os = "windows"))]
    {
        let target = json!({"kind":"window","sourceId":"0","title":"Unopened test target","pid":0});
        let settings = json!({"width":1280,"height":720,"fps":24,"bitrate":2_000_000,"degradationPreference":"balanced"});
        page.send(Message::Text(
            json!({"id":"missing-capture-room","type":"prepare_capture","publicationId":Uuid::new_v4(),"codecMode":"auto","encodingExecution":"auto",
                "roomId":"missing-capture-room","target":target,"settings":settings}).to_string().into(),
        )).await.unwrap();
        let denied = capture_reply(&mut domain, &mut page).await;
        assert_eq!(denied["error"], "room_unavailable");

        let publication = Uuid::new_v4();
        page.send(Message::Text(
            json!({"id":"failed-prepare","type":"prepare_capture","codecMode":"auto","encodingExecution":"auto",
            "publicationId":publication,"roomId":room,"target":target,"settings":settings})
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
        let failed = capture_reply(&mut domain, &mut page).await;
        assert!(failed.get("error").is_some());
        let _ = tokio::time::timeout(Duration::from_millis(50), async {
            loop {
                domain.step().await;
            }
        })
        .await;
        assert!(
            !domain.commands.iter().any(|command| matches!(command,
            Command::Publish { publication: p } if p.id == publication)),
            "preparation never changes room publications"
        );

        for (name, command) in [
            (
                "cancel-candidate",
                json!({"type":"cancel_capture","publicationId":publication}),
            ),
            (
                "commit-missing",
                json!({"type":"commit_prepared_capture","publicationId":publication,"captureId":Uuid::new_v4()}),
            ),
            (
                "transfer-foreign",
                json!({"type":"transfer_source","publicationId":publication,"captureId":Uuid::new_v4(),"toSessionId":Uuid::new_v4()}),
            ),
        ] {
            let mut command = command;
            command["id"] = json!(name);
            page.send(Message::Text(command.to_string().into()))
                .await
                .unwrap();
            let reply: Value =
                serde_json::from_str(&page.next().await.unwrap().unwrap().into_text().unwrap())
                    .unwrap();
            if name == "cancel-candidate" {
                assert_eq!(reply["result"], Value::Null);
            } else {
                assert_eq!(reply["error"], "capture_unavailable");
            }
        }
        assert!(
            HostedRoom::open(&room_directory.join(format!("{room}.sqlite")), &room, user).is_err(),
            "failed or cancelled capture retains the existing Native room runtime lock"
        );
    }
    let refused_room = Uuid::new_v4().to_string();
    page.send(Message::Text(json!({"id":"unregistered-room","type":"open","room":{
        "id":refused_room,"name":"Retained refused room","icon":"couch","access":"public","hidden":false
    }}).to_string().into())).await.unwrap();
    let native_connection = domain.connection;
    domain
        .until(|connection, event| {
            connection == native_connection
                && matches!(event, Event::Reply { result: ReplyResult::Error { code }, .. } if code == "room_not_in_domain")
        })
        .await;
    let refused: Value =
        serde_json::from_str(&page.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
    assert_eq!(refused["error"], "room_not_in_domain");
    let refused_path = room_directory.join(format!("{refused_room}.sqlite"));
    assert!(
        refused_path.exists(),
        "registration refusal preserves already committed data"
    );
    // The rejection retires the slot. Its actor closes SQLite asynchronously.
    // This raw reopen bypasses the session's normal wait for the retiring actor.
    let lock = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(refused_path.with_added_extension("lock"))
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            match piik_native::hosted_room::try_lock_file(&lock) {
                Ok(()) => break,
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                Err(error) => panic!("cannot check the refused room lock: {error}"),
            }
        }
    })
    .await
    .expect("a rejected room must release its runtime lock while the App is still running");
    drop(lock);
    drop(HostedRoom::open(&refused_path, &refused_room, user).unwrap());
    let path = room_directory.join(format!("{room}.sqlite"));
    page.close(None).await.unwrap();
    while page.next().await.is_some() {}
    assert!(
        HostedRoom::open(&path, &room, user).is_err(),
        "the Native host retains the actual SQLite runtime lock after page close"
    );
    domain.command(browser, json!({"type":"leave"})).await;
    domain.room_turn(&room).await;
    domain.until(|_, event| matches!(event, Event::State {state} if state.channel.rooms.iter().any(|value| value.id == room && value.available))).await;

    // Reopening the control page uses the already admitted host and binding.
    let (mut page, _) = connect_async(upgrade(address, token)).await.unwrap();
    page.send(Message::Text(hello(&credential).to_string().into()))
        .await
        .unwrap();
    let _: Value =
        serde_json::from_str(&page.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
    initial_control_state(&mut page).await;
    page.send(Message::Text(open.to_string().into()))
        .await
        .unwrap();
    let reopened: Value =
        serde_json::from_str(&page.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
    assert_eq!(reopened["result"], opened["result"]);
    assert!(HostedRoom::open(&path, &room, user).is_err());
    stop.send(()).unwrap();
    domain
        .until(|_, event| matches!(event, Event::Reply { request_id, result: ReplyResult::Done, .. } if request_id == "native-leave"))
        .await;
    tokio::time::timeout(Duration::from_secs(5), service)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    // A new process/session restores the same committed policy without activities.
    let app_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = app_listener.local_addr().unwrap();
    let (stop, stopped) = oneshot::channel();
    let service = tokio::spawn(app::serve(
        app_listener,
        config(),
        async {
            let _ = stopped.await;
        },
        None,
    ));
    let (status, health) = app_http(address, "GET", "/health", Some(&origin), None).await;
    assert_eq!(
        status, 200,
        "the site's local approval survives App restart"
    );
    let (mut page, _) = connect_async(upgrade(address, health["token"].as_str().unwrap()))
        .await
        .unwrap();
    page.send(Message::Text(hello(&credential).to_string().into()))
        .await
        .unwrap();
    let (stream, _) = listener.accept().await.unwrap();
    domain.socket = accept_async(stream).await.unwrap();
    domain.connection = Uuid::new_v4();
    domain.events.clear();
    let next_binding = domain.bound(&room).await;
    assert!(!domain.commands.iter().rev().take_while(|command| !matches!(command, Command::Join { .. })).any(|command| matches!(command, Command::HostRegister { room, .. } if room.id == refused_room)), "a saved but unadmitted room is not automatically introduced on restart");
    assert_ne!(next_binding, binding);
    let ready: Value = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            tokio::select! {
                message = page.next() => break serde_json::from_str(&message.unwrap().unwrap().into_text().unwrap()).unwrap(),
                _ = domain.step() => {},
            }
        }
    }).await.unwrap();
    assert!(ready.get("result").is_some());
    initial_control_state(&mut page).await;
    domain.until(|_, event| matches!(event, Event::State {state} if state.channel.rooms.iter().any(|value| value.id == room && value.available) && state.voice.is_empty() && state.publications.is_empty())).await;
    drop(HostedRoom::open(&refused_path, &refused_room, user).unwrap());
    assert!(
        HostedRoom::open(&path, &room, user).is_err(),
        "a refused restore must not release another room's runtime"
    );
    let saved = StoredRoomHost::open(&path).unwrap();
    assert!(saved.policy().hidden);
    assert_eq!(saved.policy().appearance.picture.as_deref(), Some(ROOM_PICTURE));
    saved
        .policy()
        .clone()
        .enter(Uuid::new_v4(), Some("room-secret"), None, 0, &mut Default::default())
        .unwrap();
    drop(saved);
    stop.send(()).unwrap();
    domain
        .until(|_, event| matches!(event, Event::Reply { request_id, result: ReplyResult::Done, .. } if request_id == "native-leave"))
        .await;
    tokio::time::timeout(Duration::from_secs(5), service)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    std::fs::remove_dir_all(folder).unwrap();
}

/// A site started for a temporary public address is this device's site first. Without the tunnel
/// program it runs, says that it has no address and why, is entered as any site of this device,
/// and takes the launcher's requests about its address through the App's own check.
#[tokio::test]
async fn app_site_runs_without_the_tunnel_program_and_says_it_has_no_address() {
    use piik_server::app;

    let folder = std::env::temp_dir().join(format!("piik-app-link-{}", Uuid::new_v4()));
    let assets = folder.join("web");
    std::fs::create_dir_all(&assets).unwrap();
    std::fs::write(
        assets.join("index.html"),
        "<!doctype html><title>App</title>",
    )
    .unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let local = format!("http://{address}");
    let free = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let site_port = free.local_addr().unwrap().port();
    drop(free);
    let (stop, stopped) = oneshot::channel();
    let (entry_ready, entry) = oneshot::channel();
    let service = tokio::spawn(app::serve(
        listener,
        app::Config {
            data_root: folder.clone(),
            assets: assets.clone(),
            open_browser: false,
            terminal_notice: None,
            window_navigation: None,
            website_permission_reset: None,
            page_player: None,
            cloudflared: folder.join("missing-cloudflared"),
            ice_servers: vec![],
        },
        async {
            let _ = stopped.await;
        },
        Some(entry_ready),
    ));
    entry.await.unwrap();
    let (status, launched) = app_http(
        address,
        "POST",
        "/api/app-launcher/launch",
        Some(&local),
        Some(json!({"mode":"link","port":site_port})),
    )
    .await;
    assert_eq!(status, 200, "{launched}");
    let target = url::Url::parse(launched["target"].as_str().unwrap()).unwrap();
    assert_eq!(target.port(), Some(site_port));
    let state = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let (_, state) = app_http(address, "GET", "/api/app-launcher", None, None).await;
            if state["invitation"]["state"] == "unavailable" {
                break state;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("a site without the tunnel program says it has no address");
    assert_eq!(state["invitation"]["reason"], "tunnel-unavailable");
    assert!(state["target"].is_string(), "the site is running: {state}");
    let (status, entry) = app_http(
        address,
        "POST",
        "/api/app-launcher/owner-entry",
        Some(&local),
        Some(json!({})),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(
        url::Url::parse(entry["target"].as_str().unwrap()).unwrap().port(),
        Some(site_port)
    );
    // With no address there is nothing to check. Asking for one is taken, and leaves the site
    // running when it fails again.
    let ask = |path: &'static str| app_http(address, "POST", path, Some(&local), Some(json!({})));
    assert_eq!(ask("/api/app-launcher/address/check").await.0, 409);
    assert_eq!(ask("/api/app-launcher/address/replace").await.0, 200);
    let (_, state) = app_http(address, "GET", "/api/app-launcher", None, None).await;
    assert!(state["target"].is_string() && state["invitation"]["state"] != "published", "{state}");
    stop.send(()).unwrap();
    tokio::time::timeout(Duration::from_secs(5), service)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    std::fs::remove_dir_all(folder).unwrap();
}

#[tokio::test]
async fn app_launch_retries_owns_one_domain_and_preserves_its_origin() {

    use piik_core::{backup::DomainMetadata, storage::DomainStorage};
    use piik_server::{app, web};
    use rtc_stun::{
        fingerprint::FINGERPRINT,
        message::{
            Getter, Message as StunMessage, TransactionId, BINDING_REQUEST, BINDING_SUCCESS,
        },
        xoraddr::XorMappedAddress,
    };
    use tokio::net::UdpSocket;
    use tokio_tungstenite::{connect_async, tungstenite::client::IntoClientRequest};

    let folder = std::env::temp_dir().join(format!("piik-app-launch-{}", Uuid::new_v4()));
    let assets = folder.join("web");
    std::fs::create_dir_all(&assets).unwrap();
    std::fs::write(
        assets.join("index.html"),
        "<!doctype html><title>App</title>",
    )
    .unwrap();
    let config = || app::Config {
        data_root: folder.clone(),
        assets: assets.clone(),
        open_browser: false,
        terminal_notice: None,
        window_navigation: None,
        website_permission_reset: None,
        page_player: None,
        cloudflared: folder.join("missing-cloudflared"),
        ice_servers: vec![json!({"urls": ["stun:public-discovery.invalid:3478"]})],
    };
    let saved_identity = || -> Value {
        let db = rusqlite::Connection::open(folder.join("app.sqlite")).unwrap();
        let saved: String = db
            .query_row(
                "SELECT value FROM app_setting WHERE key='domain'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        serde_json::from_str(&saved).unwrap()
    };
    let lan = web::lan_addresses().unwrap().into_iter().next();
    let mut first = None;
    let saved_port = || -> Option<u16> {
        use rusqlite::OptionalExtension;
        let db = rusqlite::Connection::open(folder.join("app.sqlite")).unwrap();
        db.query_row(
            "SELECT value FROM app_setting WHERE key='domain_port'",
            [],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .unwrap()
        .map(|port| port.parse().unwrap())
    };
    let available = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let selected_port = available.local_addr().unwrap().port();
    drop(available);
    let mut retained_room = None;
    let mut blocked_http = None;
    let mut retired_stun = Vec::new();
    for attempt in 0..4 {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let local = format!("http://{address}");
        let (stop, stopped) = oneshot::channel();
        let (entry_ready, entry) = oneshot::channel();
        let service = tokio::spawn(app::serve(
            listener,
            config(),
            async {
                let _ = stopped.await;
            },
            Some(entry_ready),
        ));
        assert_eq!(
            entry.await.unwrap(),
            format!(
                "{local}/app{}",
                if attempt > 0 { "?start=1" } else { "" }
            )
        );
        let (_, initial) = app_http(address, "GET", "/api/app-launcher", None, None).await;
        assert_eq!(initial["sitePort"], json!(saved_port().unwrap_or(8787)));
        if attempt == 0 {
            let (status, failure) = app_http(
                address,
                "POST",
                "/api/app-launcher/launch",
                Some(&local),
                Some(json!({"mode":"local","lanAddress":"not-an-interface","port":selected_port})),
            )
            .await;
            assert_eq!(status, 503);
            assert_eq!(failure["reason"], "local-network");
            assert_eq!(
                saved_port(),
                None,
                "failed HTTPS preparation cannot pin an origin"
            );
            let failure_db = rusqlite::Connection::open(folder.join("app.sqlite")).unwrap();
            failure_db.execute_batch("CREATE TRIGGER reject_port BEFORE INSERT ON app_setting WHEN NEW.key='domain_port' BEGIN SELECT RAISE(ABORT,'port-save-failed'); END;").unwrap();
            let (status, failure) = app_http(
                address,
                "POST",
                "/api/app-launcher/launch",
                Some(&local),
                Some(json!({"mode":"link","port":selected_port})),
            )
            .await;
            assert_eq!(status, 503);
            assert_eq!(failure["reason"], "configuration");
            assert_eq!(saved_port(), None);
            failure_db
                .execute_batch("DROP TRIGGER reject_port")
                .unwrap();
            // A different retry fails for a reason of its own: a port that is taken.
            let taken = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let (status, failure) = app_http(
                address,
                "POST",
                "/api/app-launcher/launch",
                Some(&local),
                Some(json!({"mode":"link","port":taken.local_addr().unwrap().port()})),
            )
            .await;
            assert_eq!(status, 503);
            assert_eq!(
                failure["reason"], "local-port",
                "the failed Local attempt must be retired before a different retry"
            );
            assert_eq!(saved_port(), None);
            drop(taken);
        }
        let Some(lan) = &lan else {
            // A machine without an eligible adapter cannot offer Local mode.
            // The failure/retry and App shutdown assertions still run there.
            stop.send(()).unwrap();
            tokio::time::timeout(Duration::from_secs(5), service)
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            continue;
        };
        let mut request = json!({"mode":"local","lanAddress":lan.address});
        if attempt == 0 {
            request["port"] = json!(selected_port);
        }
        if attempt == 1 || attempt == 2 {
            let before = saved_port().unwrap();
            let failure = tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    let (_, state) =
                        app_http(address, "GET", "/api/app-launcher", None, None).await;
                    if state.get("detail").is_some() {
                        break state;
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            assert_eq!(failure["reason"], "local-port");
            assert!(failure["detail"]
                .as_str()
                .unwrap()
                .contains(&format!("127.0.0.1:{before}")));
            assert_eq!(saved_port(), Some(before));
            if attempt == 1 {
                drop(blocked_http.take());
            }
        }
        if attempt == 2 {
            let available = TcpListener::bind("127.0.0.1:0").await.unwrap();
            request["port"] = json!(available.local_addr().unwrap().port());
            let (status, failure) = app_http(
                address,
                "POST",
                "/api/app-launcher/launch",
                Some(&local),
                Some(request.clone()),
            )
            .await;
            assert_eq!(status, 503);
            assert_eq!(failure["reason"], "local-port");
            assert_eq!(
                saved_port(),
                Some(selected_port),
                "an occupied explicit choice cannot replace the saved port"
            );
            drop(available);
        }
        let expected_port = request["port"]
            .as_u64()
            .map(|port| port as u16)
            .unwrap_or_else(|| saved_port().unwrap());
        if attempt == 3 {
            let automatic = tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    let (_, state) =
                        app_http(address, "GET", "/api/app-launcher", None, None).await;
                    if state.get("target").is_some() || state.get("detail").is_some() {
                        break state;
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            assert_eq!(
                url::Url::parse(
                    automatic["target"]
                        .as_str()
                        .expect("owned startup uses the changed saved port without a manual retry")
                )
                .unwrap()
                .port(),
                Some(expected_port)
            );
        }
        let ((status, launched), (again_status, again)) = tokio::join!(
            app_http(
                address,
                "POST",
                "/api/app-launcher/launch",
                Some(&local),
                Some(request.clone())
            ),
            app_http(
                address,
                "POST",
                "/api/app-launcher/launch",
                Some(&local),
                Some(request.clone())
            ),
        );
        assert_eq!(status, 200);
        assert_eq!(again_status, 200);
        assert_eq!(
            launched, again,
            "concurrent launches share the App-owned startup"
        );
        let target = url::Url::parse(launched["target"].as_str().unwrap()).unwrap();
        assert_eq!(target.scheme(), "http");
        assert_eq!(target.host_str(), Some("127.0.0.1"));
        assert_eq!(target.port().unwrap(), expected_port);
        let (_, described) = app_http(address, "GET", "/api/app-launcher", None, None).await;
        assert_eq!(described["sitePort"], json!(target.port().unwrap()));
        let (status, running) = app_http(
            address,
            "POST",
            "/api/app-launcher/launch",
            Some(&local),
            Some(json!({"mode":"local", "lanAddress":lan.address, "port":1})),
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(
            running, launched,
            "a running domain cannot be moved by a repeated launch request"
        );
        let identity = saved_identity();
        let metadata: DomainMetadata = DomainStorage::open(&folder.join("domain/channel.sqlite")).unwrap().load().unwrap().unwrap();
        let owner = metadata.owner_key.as_str();
        if attempt == 1 {
            assert_ne!(
                identity["owner"], owner,
                "the original seed is no longer active"
            );
        }
        assert_eq!(target.fragment(), Some("piik-app=1"));
        let (status, entry) = app_http(address, "POST", "/api/app-launcher/owner-entry", Some(&local), Some(json!({}))).await;
        assert_eq!(status, 200);
        let entry = url::Url::parse(entry["target"].as_str().unwrap()).unwrap();
        assert_eq!(entry.origin(), target.origin());
        let ticket = url::form_urlencoded::parse(entry.fragment().unwrap().as_bytes())
            .find(|(key, _)| key == "launch").unwrap().1.into_owned();
        assert_ne!(ticket, owner);
        let domain_address =
            std::net::SocketAddr::new(std::net::Ipv4Addr::LOCALHOST.into(), target.port().unwrap());
        let lan_address =
            std::net::SocketAddr::new(lan.address.parse().unwrap(), domain_address.port());
        let invitation = format!("https://{lan_address}");
        if attempt == 0 {
            assert_eq!(
                app_http(address, "GET", "/health", Some(&invitation), None)
                    .await
                    .0,
                403,
                "the invitation origin needs its own explicit approval"
            );
            assert_eq!(
                app_http(
                    address,
                    "POST",
                    "/api/app-launcher/site",
                    Some(&local),
                    Some(json!({"site":invitation,"allowed":true}))
                )
                .await
                .0,
                200
            );
            let (status, saved) = app_http(
                address,
                "POST",
                "/api/app-launcher/startup-site",
                Some(&local),
                Some(json!({"site":invitation})),
            )
            .await;
            assert_eq!(status, 200);
            assert_eq!(saved["startupMode"], "local");
            assert_eq!(saved["startupSite"], invitation);
        }
        assert!(
            TcpListener::bind(lan_address).await.is_err(),
            "the TLS entry is actually bound"
        );
        assert_eq!(
            app_http(
                address,
                "GET",
                "/health",
                Some(target.origin().ascii_serialization().as_str()),
                None
            )
            .await
            .0,
            200,
            "only the local owner entry is automatically authorized"
        );
        assert_eq!(
            app_http(address, "GET", "/health", Some(&invitation), None)
                .await
                .0,
            if attempt >= 2 { 403 } else { 200 },
            "a changed invitation origin does not inherit the old origin's device approval"
        );
        assert_eq!(
            app_http(
                address,
                "POST",
                "/api/app-launcher/launch",
                Some(&invitation),
                Some(json!({"mode":"link","port":selected_port}))
            )
            .await
            .0,
            403,
            "LAN guests cannot control App startup"
        );
        // HTTP and HTTPS use the same Domain router, which has no App API or
        // bootstrap endpoint. The TLS adapter's real handshake is tested there.
        assert_eq!(
            app_http(domain_address, "GET", "/api/app-launcher", None, None)
                .await
                .0,
            404
        );
        let mut upgrade = format!("ws://{domain_address}/channel")
            .into_client_request()
            .unwrap();
        upgrade
            .headers_mut()
            .insert("Origin", invitation.parse().unwrap());
        let (mut guest, _) = connect_async(upgrade).await.unwrap();
        guest
            .send(Message::Text(
                json!({"type":"join","canUsePeerTransport":true,"major":piik_core::PRODUCT_VERSION.major,"minor":piik_core::PRODUCT_VERSION.minor,"name":"LAN guest",
            })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
        let welcome = tokio::time::timeout(Duration::from_secs(5), guest.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let text = welcome.into_text().unwrap();
        assert!(
            !text.contains(owner),
            "the public Welcome cannot contain the owner bootstrap"
        );
        let welcome: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(welcome["type"], "welcome");
        assert_eq!(welcome["state"]["invitationOrigin"], invitation);
        let stun_url = welcome["state"]["iceServers"][0]["urls"][0]
            .as_str()
            .unwrap();
        let stun_address: std::net::SocketAddr =
            stun_url.strip_prefix("stun:").unwrap().parse().unwrap();
        assert_eq!(stun_address.ip(), lan_address.ip());
        assert_ne!(stun_address.port(), 0);
        assert_eq!(
            welcome["state"]["iceServers"],
            json!([{"urls": [stun_url]}]),
            "the Domain supplies only selected-LAN discovery to its participants"
        );
        let client = UdpSocket::bind((lan_address.ip(), 0)).await.unwrap();
        client.send_to(&[0; 4096], stun_address).await.unwrap();
        let mut ignored = StunMessage::new();
        ignored
            .build(&[Box::new(TransactionId::new()), Box::new(BINDING_SUCCESS)])
            .unwrap();
        client.send_to(&ignored.raw, stun_address).await.unwrap();
        let mut request = StunMessage::new();
        request
            .build(&[
                Box::new(TransactionId::new()),
                Box::new(BINDING_REQUEST),
                Box::new(FINGERPRINT),
            ])
            .unwrap();
        client.send_to(&request.raw, stun_address).await.unwrap();
        let mut bytes = [0; 2048];
        let (length, source) =
            tokio::time::timeout(Duration::from_secs(5), client.recv_from(&mut bytes))
                .await
                .unwrap()
                .unwrap();
        assert_eq!(source, stun_address);
        let mut response = StunMessage::new();
        response.unmarshal_binary(&bytes[..length]).unwrap();
        assert_eq!(response.typ, BINDING_SUCCESS);
        assert_eq!(response.transaction_id, request.transaction_id);
        FINGERPRINT.check(&response).unwrap();
        let mut mapped = XorMappedAddress::default();
        mapped.get_from(&response).unwrap();
        assert_eq!(
            (mapped.ip, mapped.port),
            (
                client.local_addr().unwrap().ip(),
                client.local_addr().unwrap().port()
            )
        );
        let domain = welcome["state"]["channel"]["id"].clone();
        if let Some((old_port, old_domain, old_identity)) = &first {
            if attempt == 1 {
                assert_eq!(
                    domain_address.port(),
                    *old_port,
                    "restart preserves the saved port"
                );
            } else {
                assert_ne!(
                    domain_address.port(),
                    *old_port,
                    "explicit choice changes only the address"
                );
            }
            assert_eq!(&domain, old_domain);
            assert_eq!(
                &identity, old_identity,
                "restart preserves the local data namespace"
            );
        } else {
            first = Some((domain_address.port(), domain, identity));
        }
        if attempt == 0 {
            use piik_native::backup::{self, StagedBackup};
            let origin = target.origin().ascii_serialization();
            let mut request = format!("ws://{domain_address}/channel")
                .into_client_request()
                .unwrap();
            request
                .headers_mut()
                .insert("Origin", origin.parse().unwrap());
            let (mut admin, _) = connect_async(request).await.unwrap();
            admin.send(Message::Text(json!({"type":"join","canUsePeerTransport":true,"major":piik_core::PRODUCT_VERSION.major,"minor":piik_core::PRODUCT_VERSION.minor,"ownerKey":ticket,"name":"Owner", }).to_string().into())).await.unwrap();
            let admitted: Value =
                serde_json::from_str(&admin.next().await.unwrap().unwrap().into_text().unwrap())
                    .unwrap();
            let credential = admitted["credential"].as_str().unwrap().to_owned();
            let channel = admitted["state"]["channel"]["id"].as_str().unwrap();
            let user = admitted["state"]["channel"]["ownerId"].as_str().unwrap();
            let (_, health) = app_http(address, "GET", "/health", Some(&origin), None).await;
            let mut request = format!("ws://{address}/rooms")
                .into_client_request()
                .unwrap();
            request
                .headers_mut()
                .insert("Origin", origin.parse().unwrap());
            request.headers_mut().insert(
                "sec-websocket-protocol",
                format!("piik-channel-rooms.{}", health["token"].as_str().unwrap())
                    .parse()
                    .unwrap(),
            );
            let (mut control, _) = connect_async(request).await.unwrap();
            control.send(Message::Text(json!({"id":"hello","type":"hello","channelId":channel,"userId":user,"credential":credential,"name":"Owner"}).to_string().into())).await.unwrap();
            let ready: Value =
                serde_json::from_str(&control.next().await.unwrap().unwrap().into_text().unwrap())
                    .unwrap();
            assert!(ready.get("result").is_some());
            admin.send(Message::Text(json!({
                "type":"create_room", "requestId":"create-app-room",
                "room":{"name":"Saved local room","icon":"couch","access":"public","hidden":false}
            }).to_string().into())).await.unwrap();
            let room = tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    let frame = admin.next().await.unwrap().unwrap();
                    let Message::Text(text) = frame else {
                        continue;
                    };
                    let event: Event = serde_json::from_str(&text).unwrap();
                    if let Event::Reply {
                        result: ReplyResult::RoomCreated { room },
                        request_id: id,
                        room_id: None,
                    } = event
                    {
                        if id == "create-app-room" {
                            break room.id;
                        }
                    }
                }
            })
            .await
            .unwrap();
            control.send(Message::Text(json!({"id":"open","type":"open","room":{
                "id":room,"name":"Saved local room","icon":"couch","access":"public","hidden":false
            }}).to_string().into())).await.unwrap();
            let opened = tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    let event: Value = serde_json::from_str(
                        &control.next().await.unwrap().unwrap().into_text().unwrap(),
                    ).unwrap();
                    if event["id"] == "open" {
                        break event;
                    }
                    assert!(event.get("id").is_none());
                }
            }).await.expect("open reply");
            assert_eq!(opened["result"]["type"], "opened");
            assert_eq!(opened["result"]["room"]["id"], room);
            let room_path = folder
                .join("rooms")
                .join(saved_identity()["namespace"].as_str().unwrap())
                .join(channel)
                .join(user)
                .join(format!("{room}.sqlite"));
            {
                let url = format!("http://{domain_address}/channel/backup");
                let client = http_client(Duration::from_secs(10));
                let response = client
                    .get(&url)
                    .header("Authorization", format!("Bearer {credential}"))
                    .send()
                    .await
                    .unwrap()
                    .error_for_status()
                    .unwrap();
                let bytes = response.bytes().await.unwrap();
                let directory = tempfile::tempdir().unwrap();
                let StagedBackup::Domain(mut metadata) =
                    backup::stage(std::io::Cursor::new(bytes), directory.path()).unwrap()
                else {
                    panic!("domain backup")
                };
                metadata.owner_key = Uuid::new_v4().to_string();
                let mut archive = vec![];
                backup::write_domain(&metadata, &mut archive).unwrap();
                let response = client
                    .put(url)
                    .header("Authorization", format!("Bearer {credential}"))
                    .header("Content-Type", "application/zip")
                    .body(archive)
                    .send()
                    .await
                    .unwrap();
                assert_eq!(response.status().as_u16(), 200);
            }
            tokio::time::timeout(Duration::from_secs(5), async {
                while let Some(frame) = control.next().await {
                    if matches!(frame.unwrap(), Message::Close(_)) {
                        break;
                    }
                }
            })
            .await
            .expect("retired Native closes its old App command connection");
            let lock = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(format!("{}.lock", room_path.display()))
                .unwrap();
            lock.try_lock()
                .expect("Domain restore joined the real Native room owner");
            assert_eq!(
                piik_core::StoredRoomHost::open(&room_path)
                    .unwrap()
                    .policy()
                    .id,
                room
            );
            let (_, state) = app_http(address, "GET", "/api/app-launcher", None, None).await;
            let refreshed = url::Url::parse(state["target"].as_str().unwrap()).unwrap();
            assert_eq!(refreshed.origin(), target.origin());
            assert_eq!(refreshed, target);
            retained_room = Some((room_path, room.to_owned()));
            drop((admin, control, lock));
        }
        stop.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(5), service)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(frame) = guest.next().await {
                if matches!(frame.unwrap(), Message::Close(_)) {
                    break;
                }
            }
        })
        .await
        .expect("App stop retires the local Domain's actual socket");
        assert_eq!(saved_port(), Some(domain_address.port()));
        let db = rusqlite::Connection::open(folder.join("app.sqlite")).unwrap();
        let startup: String = db
            .query_row(
                "SELECT value FROM app_setting WHERE key='startup'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(
            serde_json::from_str::<Value>(&startup).unwrap()["value"]
                .get("port")
                .is_none(),
            "owned startup follows the saved port rather than a previous request override"
        );
        drop(db);
        if let Some((path, id)) = &retained_room {
            assert_eq!(
                &StoredRoomHost::open(path).unwrap().policy().id,
                id,
                "port selection retains the room namespace and data"
            );
        }
        if attempt <= 1 {
            blocked_http = Some(TcpListener::bind(domain_address).await.unwrap());
        } else {
            drop(TcpListener::bind(domain_address).await.unwrap());
        }
        drop(TcpListener::bind(lan_address).await.unwrap());
        retired_stun.push(UdpSocket::bind(stun_address).await.unwrap());
    }
    drop(blocked_http);
    drop(retired_stun);
    std::fs::remove_dir_all(folder).unwrap();
}

#[tokio::test]
async fn app_external_origin_is_exact_and_owned_startup_restores_it() {

    use piik_server::app;
    use tokio_tungstenite::{connect_async, tungstenite::client::IntoClientRequest};
    let directory = tempfile::tempdir().unwrap();
    let assets = directory.path().join("web");
    std::fs::create_dir(&assets).unwrap();
    std::fs::write(
        assets.join("index.html"),
        "<!doctype html><title>External App</title>",
    )
    .unwrap();
    let reservation = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let site_address = reservation.local_addr().unwrap();
    drop(reservation);
    let public = "https://owned.example:8443";
    let mut identity = None;
    for restart in [false, true] {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let local = format!("http://{address}");
        let (stop, stopped) = oneshot::channel();
        let (entry_ready, entry) = oneshot::channel();
        let service = tokio::spawn(app::serve(
            listener,
            app::Config {
                data_root: directory.path().into(),
                assets: assets.clone(),
                open_browser: false,
                terminal_notice: None,
                window_navigation: None,
                website_permission_reset: None,
                page_player: None,
                cloudflared: directory.path().join("not-installed"),
                ice_servers: vec![],
            },
            async {
                let _ = stopped.await;
            },
            Some(entry_ready),
        ));
        entry.await.unwrap();
        if !restart {
            for request in [
                json!({"mode":"external"}),
                json!({"mode":"external","publicOrigin":"http://owned.example"}),
                json!({"mode":"external","publicOrigin":"https://owned.example/"}),
                json!({"mode":"external","publicOrigin":"https://user:secret@owned.example"}),
                json!({"mode":"external","publicOrigin":"https://owned.example/path"}),
                json!({"mode":"external","publicOrigin":"https://owned.example?query"}),
                json!({"mode":"external","publicOrigin":"https://owned.example#owner=secret"}),
                json!({"mode":"local","publicOrigin":public}),
                json!({"mode":"link","publicOrigin":public}),
            ] {
                assert_eq!(
                    app_http(
                        address,
                        "POST",
                        "/api/app-launcher/launch",
                        Some(&local),
                        Some(request)
                    )
                    .await
                    .0,
                    400
                );
            }
            let (_, before) = app_http(address, "GET", "/api/app-launcher", None, None).await;
            assert!(before.get("target").is_none());
            assert_eq!(before["siteAddress"], "http://127.0.0.1:8787");
            let (status, launched) = app_http(
                address,
                "POST",
                "/api/app-launcher/launch",
                Some(&local),
                Some(json!({"mode":"external","publicOrigin":public,"port":site_address.port()})),
            )
            .await;
            assert_eq!(status, 200);
            assert!(launched.get("localCertificate").is_none());
            // Exercise the same JSON envelope and loopback port the running settings form uses.
            let (_, running) = app_http(address, "GET", "/api/app-launcher", None, None).await;
            let change = json!({
                "launchId": running["launchId"],
                "request": { "mode": "external", "publicOrigin": public, "port": site_address.port() }
            });
            let replace = "/api/app-launcher/restart";
            let (status, next) = app_http(address, "POST", replace, Some(&local), Some(change.clone())).await;
            assert_eq!(status, 200);
            assert_eq!(next["target"], launched["target"]);
            let (status, stale) = app_http(address, "POST", replace, Some(&local), Some(change)).await;
            assert_eq!(status, 409);
            assert_eq!(stale["reason"], "launch_changed");
        }
        let state = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let (_, state) = app_http(address, "GET", "/api/app-launcher", None, None).await;
                if state.get("target").is_some() {
                    break state;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert_eq!(state["publicOrigin"], public);
        assert_eq!(state["siteAddress"], format!("http://{site_address}"));
        let target = url::Url::parse(state["target"].as_str().unwrap()).unwrap();
        assert_eq!(
            target.origin().ascii_serialization(),
            format!("http://{site_address}")
        );
        assert_eq!(target.fragment(), Some("piik-app=1"));
        assert_eq!(app_http(site_address, "GET", "/", None, None).await.0, 200);
        assert_eq!(
            app_http(site_address, "GET", "/api/app-launcher", None, None)
                .await
                .0,
            404
        );
        assert_eq!(
            app_http(address, "GET", "/health", Some(public), None)
                .await
                .0,
            if restart { 200 } else { 403 }
        );
        assert_eq!(
            app_http(
                address,
                "POST",
                "/api/app-launcher/launch",
                Some(public),
                Some(json!({"mode":"external","publicOrigin":public}))
            )
            .await
            .0,
            403
        );
        for origin in ["https://other.example", "https://owned.example:8443/"] {
            let mut request = format!("ws://{site_address}/channel")
                .into_client_request()
                .unwrap();
            request
                .headers_mut()
                .insert("Origin", origin.parse().unwrap());
            let error = connect_async(request).await.unwrap_err();
            assert!(
                matches!(error,tokio_tungstenite::tungstenite::Error::Http(response) if response.status()==403)
            );
        }
        let mut request = format!("ws://{site_address}/channel")
            .into_client_request()
            .unwrap();
        request
            .headers_mut()
            .insert("Origin", public.parse().unwrap());
        let (mut viewer, _) = connect_async(request).await.unwrap();
        viewer.send(Message::Text(json!({"type":"join","canUsePeerTransport":true,"major":piik_core::PRODUCT_VERSION.major,"minor":piik_core::PRODUCT_VERSION.minor,"name":"External viewer",}).to_string().into())).await.unwrap();
        let welcome: Value =
            serde_json::from_str(&viewer.next().await.unwrap().unwrap().into_text().unwrap())
                .unwrap();
        assert_eq!(welcome["type"], "welcome");
        assert_eq!(welcome["state"]["invitationOrigin"], public);
        if let Some(previous) = &identity {
            assert_eq!(&welcome["state"]["channel"]["id"], previous);
        } else {
            identity = Some(welcome["state"]["channel"]["id"].clone());
        }
        if !restart {
            assert_eq!(
                app_http(
                    address,
                    "POST",
                    "/api/app-launcher/site",
                    Some(&local),
                    Some(json!({"site":public,"allowed":true}))
                )
                .await
                .0,
                200
            );
            let (status, saved) = app_http(
                address,
                "POST",
                "/api/app-launcher/startup-site",
                Some(&local),
                Some(json!({"site":public})),
            )
            .await;
            assert_eq!(status, 200);
            assert_eq!(saved["startupMode"], "external");
            let db = rusqlite::Connection::open(directory.path().join("app.sqlite")).unwrap();
            let saved: String = db
                .query_row(
                    "SELECT value FROM app_setting WHERE key='startup'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            let saved: Value = serde_json::from_str(&saved).unwrap();
            assert_eq!(saved, json!({"kind":"owned"}));
        }
        stop.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(5), service)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(frame) = viewer.next().await {
                if matches!(frame.unwrap(), Message::Close(_)) {
                    break;
                }
            }
        })
        .await
        .unwrap();
        drop(TcpListener::bind(site_address).await.unwrap());
        drop(TcpListener::bind(address).await.unwrap());
    }
}

#[tokio::test]
async fn app_relay_capacity_confirms_the_native_endpoint_without_changing_the_browser() {

    use piik_server::app;
    use tokio_tungstenite::{connect_async, tungstenite::client::IntoClientRequest};
    async fn reply(
        domain: &mut Domain,
        page: &mut WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>,
    ) -> Value {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop { tokio::select! {
                message=page.next()=>return serde_json::from_str(&message.unwrap().unwrap().into_text().unwrap()).unwrap(),
                _=domain.step()=>{},
            }}
        }).await.expect("App responded through its admitted Native endpoint")
    }
    let directory = tempfile::tempdir().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let mut authority = Authority::new("owner".into(), vec![]).unwrap();
    let (channel, user) = authority.identity();
    let browser = Uuid::new_v4();
    let admitted=authority.handle(browser,Request::parse(&json!({"type":"join","canUsePeerTransport":true,"major":piik_core::PRODUCT_VERSION.major,"minor":piik_core::PRODUCT_VERSION.minor,"ownerKey":"owner","name":"Owner",}).to_string()).unwrap(),100);
    let (credential, browser_session) = admitted
        .events
        .into_iter()
        .find_map(|(_, event)| match event {
            Event::Welcome {
                credential,
                session_id,
                ..
            } => Some((credential, session_id)),
            _ => None,
        })
        .unwrap();
    let assets = directory.path().join("web");
    std::fs::create_dir_all(&assets).unwrap();
    std::fs::write(
        assets.join("index.html"),
        "<!doctype html><title>Owned</title>",
    )
    .unwrap();
    let app_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = app_listener.local_addr().unwrap();
    let config = app::Config {
        data_root: directory.path().into(),
        assets,
        open_browser: false,
        terminal_notice: None,
        window_navigation: None,
        website_permission_reset: None,
        page_player: None,
        cloudflared: "unused".into(),
        ice_servers: vec![],
    };
    let (stop, stopped) = oneshot::channel();
    let service = tokio::spawn(app::serve(
        app_listener,
        config,
        async {
            let _ = stopped.await;
        },
        None,
    ));
    let local = format!("http://{address}");
    assert_eq!(
        app_http(
            address,
            "POST",
            "/api/app-launcher/site",
            Some(&local),
            Some(json!({"site":origin,"allowed":true}))
        )
        .await
        .0,
        200
    );
    let (status, health) = app_http(address, "GET", "/health", Some(&origin), None).await;
    assert_eq!(status, 200);
    let upgrade = || {
        let mut request = format!("ws://{address}/rooms")
            .into_client_request()
            .unwrap();
        request
            .headers_mut()
            .insert("Origin", origin.parse().unwrap());
        request.headers_mut().insert(
            "sec-websocket-protocol",
            format!("piik-channel-rooms.{}", health["token"].as_str().unwrap())
                .parse()
                .unwrap(),
        );
        request
    };
    let hello = json!({"id":"hello","type":"hello","channelId":channel,"userId":user,"credential":credential,"name":"Owner"});
    let (mut page, _) = connect_async(upgrade()).await.unwrap();
    page.send(Message::Text(hello.to_string().into()))
        .await
        .unwrap();
    let mut domain = Domain::accept(&listener).await;
    domain.authority = authority;
    let Event::Welcome {
        session_id: native, ..
    } = domain
        .until(|_, event| matches!(event, Event::Welcome { .. }))
        .await
    else {
        unreachable!()
    };
    async fn reply_id(
        domain: &mut Domain,
        page: &mut WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>,
        id: &str,
    ) -> Value {
        loop {
            let message = reply(domain, page).await;
            if message.get("id").and_then(Value::as_str) == Some(id) {
                return message;
            }
            assert_eq!(message["type"], "relay_capacity", "unexpected event while waiting for {id}: {message}");
        }
    }
    assert_ne!(native, browser_session);
    let admitted = reply(&mut domain, &mut page).await;
    let instance = Uuid::parse_str(admitted["result"]["diagnosticInstance"].as_str().unwrap()).unwrap();
    assert_eq!(instance.get_version_num(), 4);
    assert_eq!(admitted, json!({"id":"hello","result":{"sessionId":native,"diagnosticInstance":instance}}));
    let initial_capacity = initial_control_state(&mut page).await;
    assert_eq!(initial_capacity["sessionId"], native.to_string());
    assert!(initial_capacity["relayOverride"].is_null());
    assert_eq!(initial_capacity["minValidSeq"], 0);
    let read = json!({"id":"read","type":"relay_capacity","action":"read"});
    page.send(Message::Text(read.to_string().into()))
        .await
        .unwrap();
    let current = reply_id(&mut domain, &mut page, "read").await;
    assert_eq!(current["result"]["sessionId"], native.to_string());
    assert!(current["result"].get("roomId").is_none());
    assert!(current["result"]["relayOverride"].is_null());
    for (capacity, expected_min_valid_seq) in [(0, 1), (3, 1)] {
        page.send(Message::Text(json!({"id":"set","type":"relay_capacity","action":"set","sessionId":native,"capacity":capacity}).to_string().into())).await.unwrap();
        let accepted = reply_id(&mut domain, &mut page, "set").await;
        assert_eq!(accepted["result"]["relayOverride"], capacity, "{accepted}");
        assert_eq!(accepted["result"]["minValidSeq"], expected_min_valid_seq, "{accepted}");
    }
    page.send(Message::Text(json!({"id":"stale","type":"relay_capacity","action":"set","sessionId":browser_session,"capacity":7}).to_string().into())).await.unwrap();
    assert_eq!(reply_id(&mut domain, &mut page, "stale").await["error"], "app_context_changed");
    page.close(None).await.unwrap();
    let (mut page, _) = connect_async(upgrade()).await.unwrap();
    page.send(Message::Text(hello.to_string().into()))
        .await
        .unwrap();
    assert_eq!(reply(&mut domain, &mut page).await, json!({"id":"hello","result":{"sessionId":native,"diagnosticInstance":instance}}));
    let reconnected_capacity = initial_control_state(&mut page).await;
    assert_eq!(reconnected_capacity["sessionId"], native.to_string());
    assert_eq!(reconnected_capacity["relayOverride"], 3);
    assert_eq!(reconnected_capacity["minValidSeq"], 1);
    page.send(Message::Text(read.to_string().into()))
        .await
        .unwrap();
    let retained = reply_id(&mut domain, &mut page, "read").await;
    assert_eq!(retained["result"]["sessionId"], native.to_string());
    assert_eq!(retained["result"]["relayOverride"], 3);
    page.send(Message::Text(json!({"id":"follow","type":"relay_capacity","action":"set","sessionId":native,"capacity":null}).to_string().into())).await.unwrap();
    let followed = reply_id(&mut domain, &mut page, "follow").await;
    assert!(followed["error"].is_null());
    assert!(followed["result"]["relayOverride"].is_null());
    page.close(None).await.unwrap();
    stop.send(()).unwrap();
    domain
        .until(|_, event| matches!(event,Event::Reply { request_id, result: ReplyResult::Done, .. } if request_id=="native-leave"))
        .await;
    tokio::time::timeout(Duration::from_secs(5), service)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}
