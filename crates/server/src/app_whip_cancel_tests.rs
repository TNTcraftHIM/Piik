use super::*;
use anyhow::ensure;
use tokio_tungstenite::{
    connect_async,
    tungstenite::{client::IntoClientRequest, Message as WsMessage},
    MaybeTlsStream, WebSocketStream,
};

type Socket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

async fn replies(socket: &mut Socket, ids: &[&str]) -> Vec<Value> {
    timeout(Duration::from_secs(3), async {
        let mut replies = Vec::<Value>::new();
        while ids
            .iter()
            .any(|id| !replies.iter().any(|reply| reply["id"] == *id))
        {
            let value = socket.next().await.unwrap().unwrap().into_text().unwrap();
            replies.push(serde_json::from_str(&value).unwrap());
        }
        replies
    })
    .await
    .unwrap()
}

fn reply<'a>(replies: &'a [Value], id: &str) -> &'a Value {
    replies.iter().find(|reply| reply["id"] == id).unwrap()
}

#[tokio::test]
async fn native_and_external_cancellation_keep_the_other_preparation_owner() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let address = listener.local_addr()?;
    let site = "https://owned.test".to_owned();
    let channel = Uuid::new_v4();
    let user = Uuid::new_v4();
    let publication = Uuid::new_v4();
    let binding = Uuid::new_v4();
    let state: piik_core::wire::Snapshot = serde_json::from_value(json!({
        "channel":{"id":channel,"name":"Owned fixture","icon":"couch","ownerId":null,"userCount":1,"historyWindow":100,
            "hostingMode":"lightweight","roomCreationPolicy":"ordinary","askUnnamedMemberName":false,"managedRoomIds":[],
            "rooms":[{"id":"room","name":"Room","icon":"couch","creatorId":user,"access":"private","hidden":false,
                "hasPassword":false,"voiceBitrate":64000,"relayCapacity":2,"relayOverride":null,"can":["read"],"available":true,"reading":false,
                "lastMessageSeq":0,"participantSessionIds":[],"fileActivity":[],"capabilities":{"attachments":true},
                "delivery":{"hostSessionId":Uuid::new_v4(),"bindingId":binding}}]},
        "files":[],"users":[],"sessions":[],"publications":[],"voice":[],"subscriptions":[],"pairs":[],"iceServers":[],
        "watchActivities":[],"watchSubscriptions":[],"watchBytes":[]
    }))?;
    let (_snapshot, observed) = watch::channel(Some(state));
    let authority = piik_native::peer::InputAuthority {
        scope: piik_native::peer::CaptureScope {
            publication_id: publication,
            room_id: "room".into(),
            binding_id: binding,
        },
        snapshot: observed,
    };
    let (commands, mut requests) = mpsc::channel(8);
    let (stop, mut stopped) = watch::channel(false);
    let host = Host {
        credential: "owned".into(),
        commands,
        ready: watch::channel(Some(Ok(Uuid::new_v4()))).1,
        preparation: watch::channel(Vec::new()).1,
        relay_capacity: watch::channel(None).1,
        stop,
        task: host_task(tokio::spawn(async move {
            let _ = stopped.wait_for(|stopped| *stopped).await;
            Ok(())
        })),
    };
    let mut sites = sites::Sites::open(directory.path())?;
    let permission = Arc::new(Permission::new(sites.approve(&site, true, false)?));
    let app = Arc::new(App {
        quit_settings: false,
        terminal_active: Default::default(),
        trust: Default::default(),
        capture_targets: Default::default(),
        capture_microphones: Default::default(),
        voice_shortcuts: Default::default(),
        config: Config {
            data_root: directory.path().into(),
            assets: directory.path().into(),
            open_browser: false,
            terminal_notice: None,
            page_player: Some(Arc::new(|command| {
                if let page::Command::Request { operation, events, reply, .. } = command {
                    match operation {
                        page::Operation::PagePrepare { page_id, .. } => {
                            let _ = reply.send(Ok(json!({"pageId":page_id})));
                        }
                        page::Operation::PageFocus { page_id } => {
                            for _ in 0..128 {
                                events.send(ControlEvent::PageMediaChanged { page_id });
                            }
                            events.send(ControlEvent::PageClosed { page_id });
                            let _ = reply.send(Err("page_player_closed".into()));
                        }
                        _ => panic!("unexpected page request"),
                    }
                }
                true
            })),
            website_permission_reset: None,
            window_navigation: None,
            cloudflared: PathBuf::new(),
            ice_servers: vec![],
        },
        port: address.port(),
        token: "owned".into(),
        host_creation: Default::default(),
        sites: Arc::new(Mutex::new(sites)),
        permission_tasks: Default::default(),
        registry: Mutex::new(Registry {
            approvals: BTreeMap::from([(site.clone(), permission)]),
            hosts: BTreeMap::from([((site.clone(), channel, user), host)]),
            local: None,
        }),
        tunnel: Default::default(),
        closing: watch::channel(false).0,
        launch: Mutex::new(None),
        desktop: Desktop::new(),
        external_inputs: Inputs::default(),
    });
    let router = Router::new()
        .route("/rooms", get(upgrade))
        .with_state(app.clone());
    let server = tokio::spawn(async move { axum::serve(listener, router).await });
    let result = async {
        let mut request = format!("ws://{address}/rooms").into_client_request()?;
        request.headers_mut().insert("Origin", site.parse()?);
        request.headers_mut().insert("Sec-WebSocket-Protocol", "piik-channel-rooms.owned".parse()?);
        let (mut socket, _) = connect_async(request).await?;
        macro_rules! send {
            ($value:expr) => { socket.send(WsMessage::Text($value.to_string().into())).await? };
        }
        send!(json!({"id":"hello","type":"hello","channelId":channel,"userId":user,"credential":"owned","name":"Owned"}));
        ensure!(reply(&replies(&mut socket, &["hello"]).await, "hello")["error"].is_null());

        send!(json!({"id":"arm","type":"prepare_external_input","publicationId":publication,"roomId":"room"}));
        let HostCommand::AuthorizeInput { result, .. } = timeout(Duration::from_secs(3), requests.recv()).await?.unwrap() else { panic!("expected input authorization") };
        assert!(result.send(Ok(authority.clone())).is_ok());
        let armed = replies(&mut socket, &["arm"]).await;
        let descriptor = &reply(&armed, "arm")["result"];
        let endpoint = url::Url::parse(descriptor["endpoint"].as_str().unwrap())?;
        let permit = Uuid::parse_str(endpoint.path_segments().unwrap().next_back().unwrap())?;
        let mut headers = HeaderMap::new();
        headers.insert(header::AUTHORIZATION, format!("Bearer {}", descriptor["token"].as_str().unwrap()).parse()?);
        headers.insert(header::CONTENT_TYPE, "application/sdp".parse()?);
        ensure!(app.external_inputs.authorized(permit, &headers).is_some());

        // A website window can close while a page request is waiting for the UI.
        let page_id = Uuid::new_v4();
        send!(json!({"id":"open-page","type":"page_prepare","pageId":page_id,"url":"https://owned.test/video"}));
        assert_eq!(reply(&replies(&mut socket, &["open-page"]).await, "open-page")["result"], json!({"pageId":page_id}));
        send!(json!({"id":"closing-page","type":"page_focus","pageId":page_id}));
        let closed = replies(&mut socket, &["closing-page"]).await;
        assert_eq!(reply(&closed, "closing-page")["error"], "page_player_closed");
        assert!(closed.iter().any(|event| event["type"] == "page_closed" && event["pageId"] == json!(page_id)));
        ensure!(app.external_inputs.authorized(permit, &headers).is_some());

        let sibling = Uuid::new_v4();
        send!(json!({"id":"arm-sibling","type":"prepare_external_input","publicationId":sibling,"roomId":"room"}));
        let HostCommand::AuthorizeInput { publication_id, result, .. } = timeout(Duration::from_secs(3), requests.recv()).await?.unwrap() else { panic!("expected sibling authorization") };
        assert_eq!(publication_id, sibling);
        let mut sibling_authority = authority.clone();
        sibling_authority.scope.publication_id = sibling;
        assert!(result.send(Ok(sibling_authority)).is_ok());
        let armed = replies(&mut socket, &["arm-sibling"]).await;
        let sibling_descriptor = &reply(&armed, "arm-sibling")["result"];
        let sibling_endpoint = url::Url::parse(sibling_descriptor["endpoint"].as_str().unwrap())?;
        let sibling_permit = Uuid::parse_str(sibling_endpoint.path_segments().unwrap().next_back().unwrap())?;
        let mut sibling_headers = HeaderMap::new();
        sibling_headers.insert(header::AUTHORIZATION, format!("Bearer {}", sibling_descriptor["token"].as_str().unwrap()).parse()?);
        ensure!(app.external_inputs.authorized(sibling_permit, &sibling_headers).is_some());
        ensure!(app.external_inputs.authorized(sibling_permit, &headers).is_none());
        let missing_generation = Uuid::new_v4();
        let missing_delete = delete(State(app.clone()), Path((permit, missing_generation)), headers.clone()).await;
        assert_eq!(missing_delete.status(), StatusCode::NOT_FOUND);

        let capture = |id| json!({"id":id,"type":"prepare_capture","publicationId":publication,"roomId":"room",
            "target":{"kind":"display","sourceId":"owned","title":"Owned fixture"},
            "settings":{"width":1280,"height":720,"fps":24,"bitrate":2_500_000,"degradationPreference":"balanced"},
            "codecMode":"vp8","encodingExecution":"software","audio":false});

        // This is the reported sibling path: the armed OBS input precedes Native B.
        let mut selected = capture("native-b");
        selected["audio"] = json!(true);
        selected["renderEndpointId"] = json!("fixture-endpoint");
        selected["showCaptureBorder"] = json!(true);
        send!(selected);
        let HostCommand::PrepareCapture(native_b) = timeout(Duration::from_secs(3), requests.recv()).await?.unwrap() else { panic!("expected Native capture preparation") };
        let options = &native_b.options;
        assert_eq!(serde_json::to_value(&options.target)?, selected["target"]);
        assert_eq!(serde_json::to_value(options.settings)?, selected["settings"]);
        assert_eq!(options.codec_mode, VideoCodecMode::Vp8);
        assert_eq!(options.encoding_execution, EncodingExecution::Software);
        assert!(options.audio && options.show_capture_border);
        assert!(options.exclude_audio.is_none());
        assert_eq!(options.render_endpoint_id.as_deref(), Some("fixture-endpoint"));
        send!(json!({"id":"cancel-b","type":"cancel_capture","publicationId":publication}));
        let cancelled = replies(&mut socket, &["native-b", "cancel-b"]).await;
        ensure!(reply(&cancelled, "native-b")["error"] == "capture_cancelled");
        ensure!(reply(&cancelled, "cancel-b")["error"].is_null());
        ensure!(native_b.result.is_closed());
        ensure!(app.external_inputs.authorized(permit, &headers).is_some(), "cancelling Native B revoked the already-armed OBS input A");
        ensure!(!cancelled.iter().any(|event| event["type"] == "external_input_state"));

        // The reverse direction must retire OBS A without cancelling a newer Native B.
        send!(capture("native-next"));
        let HostCommand::PrepareCapture(native_next) = timeout(Duration::from_secs(3), requests.recv()).await?.unwrap() else { panic!("expected Native capture preparation") };
        send!(json!({"id":"cancel-obs","type":"cancel_external_input","publicationId":publication}));
        let cancelled = replies(&mut socket, &["cancel-obs"]).await;
        ensure!(reply(&cancelled, "cancel-obs")["error"].is_null());
        ensure!(cancelled.iter().any(|event| event["type"] == "external_input_state" && event["state"] == "closed"));
        ensure!(!native_next.result.is_closed(), "OBS cancellation stopped the Native candidate");
        ensure!(app.external_inputs.authorized(permit, &headers).is_none());
        ensure!(offer(State(app.clone()), Path(permit), headers.clone(), "owned-offer".into()).await.status() == StatusCode::UNAUTHORIZED);
        let stale_delete = delete(State(app.clone()), Path((permit, missing_generation)), headers.clone()).await;
        assert_eq!(stale_delete.status(), StatusCode::UNAUTHORIZED);
        ensure!(app.external_inputs.authorized(sibling_permit, &sibling_headers).is_some());
        send!(json!({"id":"cleanup-native","type":"cancel_capture","publicationId":publication}));
        let cancelled = replies(&mut socket, &["native-next", "cleanup-native"]).await;
        ensure!(reply(&cancelled, "native-next")["error"] == "capture_cancelled");
        ensure!(native_next.result.is_closed());

        // The explicit operation also cancels authorization before a permit exists.
        send!(json!({"id":"early-obs","type":"prepare_external_input","publicationId":publication,"roomId":"room"}));
        let HostCommand::AuthorizeInput { result, .. } = timeout(Duration::from_secs(3), requests.recv()).await?.unwrap() else { panic!("expected input authorization") };
        send!(capture("busy-screen"));
        ensure!(reply(&replies(&mut socket, &["busy-screen"]).await, "busy-screen")["error"] == "capture_pending");
        send!(json!({"id":"cancel-screen","type":"cancel_capture","publicationId":publication}));
        ensure!(reply(&replies(&mut socket, &["cancel-screen"]).await, "cancel-screen")["error"].is_null());
        ensure!(!result.is_closed(), "screen cancellation took the pending OBS authorization");
        send!(json!({"id":"cancel-early","type":"cancel_external_input","publicationId":publication}));
        let cancelled = replies(&mut socket, &["early-obs", "cancel-early"]).await;
        ensure!(reply(&cancelled, "early-obs")["error"] == "capture_cancelled");
        ensure!(reply(&cancelled, "cancel-early")["error"].is_null());
        assert!(result.send(Ok(authority)).is_err(), "cancelled authorization accepted a late completion");
        send!(json!({"id":"sibling-again","type":"prepare_external_input","publicationId":sibling,"roomId":"room"}));
        let repeated = replies(&mut socket, &["sibling-again"]).await;
        assert_eq!(&reply(&repeated, "sibling-again")["result"], sibling_descriptor);
        send!(json!({"id":"stop-sibling","type":"cancel_external_input","publicationId":sibling}));
        ensure!(reply(&replies(&mut socket, &["stop-sibling"]).await, "stop-sibling")["error"].is_null());
        ensure!(app.external_inputs.authorized(sibling_permit, &sibling_headers).is_none());
        socket.close(None).await?;
        Ok::<_, anyhow::Error>(())
    }.await;
    app.shutdown().await;
    server.abort();
    let _ = server.await;
    result
}
