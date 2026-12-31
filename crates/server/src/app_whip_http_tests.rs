use super::*;
use axum::body::{to_bytes, Body};
use tower::ServiceExt;

const ORIGIN: &str = "https://approved.example";
const HOST: &str = "127.0.0.1:39721";

fn fixture() -> (
    tempfile::TempDir,
    Router,
    Arc<Permit>,
    watch::Sender<Option<piik_core::wire::Snapshot>>,
    mpsc::Receiver<Request>,
) {
    fixture_with_diagnostic_hosts(&[])
}

fn fixture_with_diagnostic_hosts(sites: &[&str]) -> (
    tempfile::TempDir,
    Router,
    Arc<Permit>,
    watch::Sender<Option<piik_core::wire::Snapshot>>,
    mpsc::Receiver<Request>,
) {
    let directory = tempfile::tempdir().unwrap();
    let app = Arc::new(App {
        quit_settings: false,
        terminal_active: Default::default(),
        trust: Default::default(),
        config: Config {
            data_root: directory.path().into(),
            assets: directory.path().into(),
            open_browser: false,
            terminal_notice: None,
            page_player: None,
            website_permission_reset: None,
            window_navigation: None,
            cloudflared: PathBuf::new(),
            ice_servers: vec![],
        },
        port: 39721,
        token: "fixture".into(),
        host_creation: Default::default(),
        sites: Arc::new(Mutex::new(sites::Sites::open(directory.path()).unwrap())),
        permission_tasks: Default::default(),
        registry: Mutex::new(Registry {
            approvals: BTreeMap::from([(ORIGIN.into(), Arc::new(Permission::new(Uuid::new_v4())))]),
            hosts: sites.iter().map(|&site| {
                ((site.to_owned(), Uuid::new_v4(), Uuid::new_v4()), Host {
                    preparation: watch::channel(vec![]).1,
                    relay_capacity: watch::channel(None).1,
                    credential: String::new(),
                    commands: mpsc::channel(1).0,
                    ready: watch::channel(None).1,
                    stop: watch::channel(true).0,
                    task: futures_util::future::pending().boxed().shared(),
                })
            }).collect(),
            local: None,
        }),
        tunnel: Default::default(),
        closing: watch::channel(false).0,
        launch: Mutex::new(None),
        desktop: Desktop::new(),
        external_inputs: Inputs::default(),
        capture_targets: Default::default(),
        capture_microphones: Default::default(),
        voice_shortcuts: Default::default(),
    });
    let binding = Uuid::new_v4();
    let state = serde_json::from_value(json!({
        "channel":{"id":Uuid::new_v4(),"name":"Fixture","icon":"couch","ownerId":null,"userCount":1,"historyWindow":100,
            "hostingMode":"lightweight","roomCreationPolicy":"ordinary","askUnnamedMemberName":false,"managedRoomIds":[],
            "rooms":[{"id":"room","name":"Room","icon":"couch","creatorId":Uuid::new_v4(),"access":"private","hidden":false,
                "hasPassword":false,"voiceBitrate":64000,"relayCapacity":2,"relayOverride":null,"can":["read"],"available":true,"reading":false,
                "lastMessageSeq":0,"participantSessionIds":[],"fileActivity":[],"capabilities":{"attachments":true},
                "delivery":{"hostSessionId":Uuid::new_v4(),"bindingId":binding}}]},
        "files":[],"users":[],"sessions":[],"publications":[],"voice":[],"subscriptions":[],"pairs":[],"iceServers":[],
        "watchActivities":[],"watchSubscriptions":[],"watchBytes":[]
    })).unwrap();
    let (snapshot, observed) = watch::channel(Some(state));
    let (requests, incoming) = mpsc::channel(8);
    let publication = Uuid::new_v4();
    let permit = app.external_inputs.permit(
        requests,
        piik_native::peer::InputAuthority {
            scope: piik_native::peer::CaptureScope {
                publication_id: publication,
                room_id: "room".into(),
                binding_id: binding,
            },
            snapshot: observed,
        },
    );
    let router = routes()
        .route("/health", get(health))
        .route("/api/app-launcher/debug/export", post(diagnostics::export).layer(DefaultBodyLimit::max(MAX_PAGE_REPORT_BYTES)))
        .layer(DefaultBodyLimit::max(MAX_REQUEST_BYTES))
        .layer(middleware::from_fn_with_state(app.clone(), access))
        .with_state(app);
    (directory, router, permit, snapshot, incoming)
}

async fn call(
    router: &Router,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
    body: &str,
) -> Response {
    let mut request = HttpRequest::builder()
        .method(method)
        .uri(path)
        .header(header::HOST, HOST)
        .body(Body::from(body.to_owned()))
        .unwrap();
    for (name, value) in headers {
        request.headers_mut().insert(
            axum::http::HeaderName::from_bytes(name.as_bytes()).unwrap(),
            value.parse().unwrap(),
        );
    }
    tokio::time::timeout(Duration::from_secs(2), router.clone().oneshot(request))
        .await
        .unwrap()
        .unwrap()
}

#[tokio::test]
async fn metadata_keeps_bearer_and_current_page_authority() {
    let (_directory, router, permit, snapshot, mut requests) = fixture();
    let endpoint = format!("/whip/{}", permit.id);
    let generation = Uuid::new_v4();
    let session = format!("{endpoint}/{generation}");
    let bearer = format!("Bearer {}", permit.token);
    for method in ["GET", "HEAD", "OPTIONS"] {
        let response = call(
            &router,
            method,
            &endpoint,
            &[("authorization", &bearer)],
            "",
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()["accept-post"], "application/sdp");
        assert!(to_bytes(response.into_body(), 0).await.unwrap().is_empty());
        for path in [&endpoint, &session] {
            assert_eq!(
                call(&router, method, path, &[], "").await.status(),
                StatusCode::UNAUTHORIZED
            );
            assert_eq!(
                call(
                    &router,
                    method,
                    path,
                    &[("authorization", "Bearer wrong")],
                    ""
                )
                .await
                .status(),
                StatusCode::UNAUTHORIZED
            );
        }
    }
    for method in ["GET", "OPTIONS"] {
        let headers = [("authorization", bearer.as_str())];
        let request = call(&router, method, &session, &headers, "");
        let inspect = async {
            let Request::Inspect {
                permit: current,
                generation: resource,
                response,
            } = requests.recv().await.unwrap()
            else {
                panic!("metadata changed the input")
            };
            assert!(Arc::ptr_eq(&current, &permit));
            assert_eq!(resource, generation);
            response.send(Ok(())).unwrap();
        };
        let (response, ()) = tokio::join!(request, inspect);
        assert_eq!(response.status(), StatusCode::OK);
        assert!(to_bytes(response.into_body(), 0).await.unwrap().is_empty());
    }
    let headers = [("authorization", bearer.as_str())];
    let request = call(&router, "GET", &session, &headers, "");
    let missing = async {
        let Request::Inspect { response, .. } = requests.recv().await.unwrap() else {
            panic!("metadata changed the input")
        };
        response.send(Err(StatusCode::NOT_FOUND)).unwrap();
    };
    let (response, ()) = tokio::join!(request, missing);
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    assert!(requests.try_recv().is_err());
    snapshot.send_replace(None);
    for path in [&endpoint, &session] {
        assert_eq!(
            call(&router, "GET", path, &headers, "").await.status(),
            StatusCode::UNAUTHORIZED
        );
    }
    assert!(requests.try_recv().is_err());
}

#[tokio::test]
async fn preflight_describes_only_approved_origin_methods_without_granting_a_permit() {
    let (_directory, router, permit, _snapshot, mut requests) = fixture();
    let endpoint = format!("/whip/{}", permit.id);
    let session = format!("{endpoint}/{}", Uuid::new_v4());
    let bearer = format!("Bearer {}", permit.token);
    for (path, method, methods) in [
        (&endpoint, "POST", "GET, HEAD, POST, OPTIONS"),
        (&session, "DELETE", "GET, HEAD, DELETE, OPTIONS"),
    ] {
        let headers = [
            ("origin", ORIGIN),
            ("access-control-request-method", method),
            (
                "access-control-request-headers",
                "authorization,content-type",
            ),
            ("access-control-request-private-network", "true"),
        ];
        let response = call(&router, "OPTIONS", path, &headers, "").await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN],
            ORIGIN
        );
        assert_eq!(
            response.headers()[header::ACCESS_CONTROL_ALLOW_METHODS],
            methods
        );
        assert_eq!(
            response.headers()[header::ACCESS_CONTROL_ALLOW_HEADERS],
            "Authorization, Content-Type"
        );
        assert_eq!(
            response.headers()["access-control-allow-private-network"],
            "true"
        );
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        assert!(!response.headers().contains_key(header::AUTHORIZATION));
        assert!(!response
            .headers()
            .contains_key(header::ACCESS_CONTROL_ALLOW_CREDENTIALS));
        assert!(to_bytes(response.into_body(), 0).await.unwrap().is_empty());
        assert_eq!(
            call(&router, method, path, &[("origin", ORIGIN)], "")
                .await
                .status(),
            StatusCode::UNAUTHORIZED
        );
        for origin in ["https://unapproved.example", "null"] {
            let denied = call(
                &router,
                "OPTIONS",
                path,
                &[
                    ("origin", origin),
                    ("access-control-request-method", method),
                ],
                "",
            )
            .await;
            assert_eq!(denied.status(), StatusCode::FORBIDDEN);
            assert!(!denied
                .headers()
                .contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN));
            assert_eq!(
                call(
                    &router,
                    method,
                    path,
                    &[("origin", origin), ("authorization", &bearer)],
                    ""
                )
                .await
                .status(),
                StatusCode::FORBIDDEN
            );
        }
    }
    assert!(
        requests.try_recv().is_err(),
        "preflights must not enter the page's operation queue"
    );
    let denied = call(
        &router,
        "OPTIONS",
        &endpoint,
        &[
            ("host", "remote.example"),
            ("origin", ORIGIN),
            ("access-control-request-method", "POST"),
        ],
        "",
    )
    .await;
    assert_eq!(denied.status(), StatusCode::FORBIDDEN);
    let health = call(
        &router,
        "OPTIONS",
        "/health",
        &[
            ("origin", ORIGIN),
            ("access-control-request-method", "POST"),
        ],
        "",
    )
    .await;
    assert_eq!(health.status(), StatusCode::NO_CONTENT);
    assert_eq!(
        health.headers()[header::ACCESS_CONTROL_ALLOW_METHODS],
        "GET"
    );
    let unsupported = call(
        &router,
        "OPTIONS",
        &endpoint,
        &[
            ("origin", ORIGIN),
            ("access-control-request-method", "PATCH"),
            ("access-control-request-headers", "X-Arbitrary"),
        ],
        "",
    )
    .await;
    assert!(!unsupported.headers()[header::ACCESS_CONTROL_ALLOW_METHODS]
        .to_str()
        .unwrap()
        .contains("PATCH"));
    assert!(!unsupported.headers()[header::ACCESS_CONTROL_ALLOW_HEADERS]
        .to_str()
        .unwrap()
        .contains("X-Arbitrary"));
    permit.revoke();
    assert_eq!(
        call(
            &router,
            "GET",
            &endpoint,
            &[("origin", ORIGIN), ("authorization", &bearer)],
            ""
        )
        .await
        .status(),
        StatusCode::UNAUTHORIZED
    );
    assert!(requests.try_recv().is_err());
}

#[tokio::test]
async fn post_and_delete_keep_existing_authenticated_page_requests_and_expose_only_location() {
    let (_directory, router, permit, _snapshot, mut requests) = fixture();
    let endpoint = format!("/whip/{}", permit.id);
    let generation = Uuid::new_v4();
    let session = format!("{endpoint}/{generation}");
    let bearer = format!("bearer  {}", permit.token);
    let headers = [
        ("origin", ORIGIN),
        ("authorization", bearer.as_str()),
        ("content-type", "Application/SDP"),
    ];
    let unsupported = call(
        &router,
        "POST",
        &endpoint,
        &[("authorization", &bearer), ("content-type", "text/plain")],
        "fixture SDP",
    )
    .await;
    assert_eq!(unsupported.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);
    let request = call(&router, "POST", &endpoint, &headers, "fixture SDP");
    let offer = async {
        let Request::Offer {
            permit: current,
            offer,
            response,
        } = requests.recv().await.unwrap()
        else {
            panic!("expected offer")
        };
        assert!(Arc::ptr_eq(&current, &permit));
        assert_eq!(offer, "fixture SDP");
        response
            .send(Ok((generation, "fixture answer".into())))
            .unwrap();
    };
    let (response, ()) = tokio::join!(request, offer);
    assert_eq!(response.status(), StatusCode::CREATED);
    assert_eq!(response.headers()[header::LOCATION], session);
    assert_eq!(
        response.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN],
        ORIGIN
    );
    assert_eq!(
        response.headers()[header::ACCESS_CONTROL_EXPOSE_HEADERS],
        "Location"
    );
    assert_eq!(
        to_bytes(response.into_body(), 100).await.unwrap(),
        "fixture answer"
    );
    let request = call(&router, "DELETE", &session, &headers, "");
    let delete = async {
        let Request::Delete {
            permit: current,
            generation: resource,
            response,
        } = requests.recv().await.unwrap()
        else {
            panic!("expected delete")
        };
        assert!(Arc::ptr_eq(&current, &permit));
        assert_eq!(resource, generation);
        response.send_replace(Some(StatusCode::OK));
    };
    let (response, ()) = tokio::join!(request, delete);
    assert_eq!(response.status(), StatusCode::OK);
    assert!(to_bytes(response.into_body(), 0).await.unwrap().is_empty());
    assert!(!permit.stopped());
    assert!(requests.try_recv().is_err());
}

#[tokio::test]
async fn diagnostics_archive_is_local_only_and_linked_exports_require_current_exact_scope() {
    const OTHER: &str = "https://another-site.example";
    let (dir, router, _permit, _snapshot, _requests) = fixture_with_diagnostic_hosts(&[ORIGIN, OTHER]);
    let records = dir.path().join("diagnostics");
    std::fs::create_dir_all(&records).unwrap();
    std::fs::write(records.join("previous-session.json"), br#"{"startedAtMs":2}"#).unwrap();
    std::fs::write(records.join("previous-session-2.json"),
        br#"{"startedAtMs":1,"remote_address":"192.0.2.7:7000","token":"private"}"#).unwrap();
    let path = "/api/app-launcher/debug/export";
    let report = |source| json!({"source":source,"page":{"partial":true},"options":{"includeNetworkAddresses":true}}).to_string();
    let linked = report(json!({"mode":"linked","scope":ORIGIN}));
    for remote in [ORIGIN, OTHER] {
        let response = call(&router, "POST", path, &[("origin", remote), ("content-type", "application/json")], &linked).await;
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert!(!response.headers().contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN));
        assert_eq!(call(&router, "POST", "/diagnostics/export", &[("origin", remote)], &linked).await.status(), StatusCode::NOT_FOUND);
    }
    let headers = [("origin", "http://127.0.0.1:39721"), ("content-type", "application/json")];
    for invalid in [json!({"mode":"linked"}), json!({"mode":"linked","scope":null}), Value::Null] {
        assert_eq!(call(&router, "POST", path, &headers, &report(invalid)).await.status(), StatusCode::BAD_REQUEST);
    }
    for stale in [OTHER, "https://approved.example:9443", "https://approved.example/path"] {
        let denied = report(json!({"mode":"linked","scope":stale}));
        assert_eq!(call(&router, "POST", path, &headers, &denied).await.status(), StatusCode::FORBIDDEN);
    }
    let malformed = format!("{}{{", " ".repeat(MAX_REQUEST_BYTES));
    assert_eq!(call(&router, "POST", path, &headers, &malformed).await.status(), StatusCode::BAD_REQUEST);
    let oversized = " ".repeat(MAX_PAGE_REPORT_BYTES + 1);
    assert_eq!(call(&router, "POST", path, &headers, &oversized).await.status(), StatusCode::PAYLOAD_TOO_LARGE);

    for (body, expected, older) in [
        (linked, vec![ORIGIN], false),
        (report(json!({"mode":"local"})), vec![OTHER, ORIGIN], true),
    ] {
        let response = call(&router, "POST", path, &headers, &body).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()["x-piik-diagnostic-partial"], "true");
        assert!(!response.headers().contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN));
        let bytes = to_bytes(response.into_body(), MAX_PAGE_REPORT_BYTES).await.unwrap();
        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
        assert_eq!(serde_json::from_reader::<_, Value>(archive.by_name("page-report.json").unwrap()).unwrap(), json!({"partial":true}));
        assert!(archive.by_name("previous-session.json").is_ok());
        if older {
            let run: Value = serde_json::from_reader(archive.by_name("previous-session-2.json").unwrap()).unwrap();
            assert_eq!(run, json!({"startedAtMs":1,"remote_address":"192.0.2.7:7000"}));
        } else {
            assert!(archive.by_name("previous-session-2.json").is_err());
        }
        let state: Value = serde_json::from_reader(archive.by_name("app-state.json").unwrap()).unwrap();
        let mut origins: Vec<_> = state["nativeHosts"].as_array().unwrap().iter()
            .map(|host| url::Url::parse(host["origin"].as_str().unwrap()).unwrap().origin().ascii_serialization())
            .collect();
        origins.sort_unstable();
        assert_eq!(origins, expected);
    }
    // A broken newest record cannot rename or suppress an older run.
    std::fs::write(records.join("previous-session.json"), b"{").unwrap();
    let body = json!({"source":{"mode":"local"},"page":{},"options":{}}).to_string();
    let response = call(&router, "POST", path, &headers, &body).await;
    assert_eq!(response.headers()["x-piik-diagnostic-partial"], "true");
    let bytes = to_bytes(response.into_body(), MAX_PAGE_REPORT_BYTES).await.unwrap();
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
    assert!(archive.by_name("previous-session.json").is_err());
    let projected: Value = serde_json::from_reader(archive.by_name("previous-session-2.json").unwrap()).unwrap();
    assert_eq!(projected, json!({"startedAtMs":1}));
}

mod linked_diagnostics {
    use super::*;
    use futures_util::{SinkExt, StreamExt};
    use std::net::SocketAddr;
    use tokio_tungstenite::{
        connect_async, tungstenite::{client::IntoClientRequest, Error, Message as Frame},
        MaybeTlsStream, WebSocketStream,
    };

    type Socket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

    fn handshake(address: SocketAddr, origin: Option<&str>) -> HttpRequest<()> {
        let mut request = format!("ws://{address}/api/app-launcher/debug/linked").into_client_request().unwrap();
        request.headers_mut().insert("sec-fetch-site", "same-origin".parse().unwrap());
        if let Some(origin) = origin {
            request.headers_mut().insert(header::ORIGIN, origin.parse().unwrap());
        }
        request
    }

    async fn send(socket: &mut Socket, value: Value) {
        socket.send(Frame::Text(value.to_string().into())).await.unwrap();
    }

    async fn read(socket: &mut Socket) -> Frame {
        timeout(IO_TIMEOUT, socket.next()).await.unwrap().unwrap().unwrap()
    }

    async fn control(socket: &mut Socket) -> Value {
        let Frame::Text(text) = read(socket).await else { panic!("expected a diagnostic control message") };
        serde_json::from_str(&text).unwrap()
    }

    async fn linked(address: SocketAddr, scope: &str) -> Socket {
        let (mut socket, _) = connect_async(handshake(address, Some(&format!("http://{address}")))).await.unwrap();
        send(&mut socket, json!({"scope":scope})).await;
        socket
    }

    async fn admitted(address: SocketAddr, app: &App) -> (Socket, Uuid) {
        let mut socket = linked(address, ORIGIN).await;
        let instance = app.registry.lock().await.permission(ORIGIN).unwrap().diagnostic_instance;
        assert!(control(&mut socket).await["diagnosticInstance"] == instance.to_string());
        (socket, instance)
    }

    async fn download(socket: &mut Socket) {
        let page = json!({"partial":true});
        send(socket, json!({"page":page, "options":{"includeNetworkAddresses":false}})).await;
        assert_eq!(control(socket).await["partial"], true);
        let mut bytes = Vec::new();
        loop {
            match read(socket).await {
                Frame::Binary(chunk) => bytes.extend_from_slice(&chunk),
                Frame::Text(text) => {
                    assert_eq!(serde_json::from_str::<Value>(&text).unwrap()["complete"], true);
                    break;
                }
                _ => panic!("incomplete diagnostic archive"),
            }
        }
        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
        assert!(serde_json::from_reader::<_, Value>(archive.by_name("page-report.json").unwrap()).unwrap() == page);
        assert!(archive.by_name("app-state.json").is_ok());
    }

    #[tokio::test]
    async fn linked_download_rechecks_permission_and_changes_instance_on_port_reuse() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let site = directory.path();
        sites::Sites::open(site)?.approve(ORIGIN, true, false)?;
        let mut address = SocketAddr::from(([127, 0, 0, 1], 0));
        let mut previous = None;
        for _ in 0..2 {
            // Reopen the same data directory on the same port through the actual App router.
            let listener = TcpListener::bind(address).await?;
            address = listener.local_addr()?;
            let quit = QuitCheck::default();
            let (ready, started) = oneshot::channel();
            let (stop, stopped) = oneshot::channel();
            let config = Config {
                data_root: site.into(), assets: site.join("web"), open_browser: false, terminal_notice: None,
                page_player: None, website_permission_reset: None, window_navigation: None,
                cloudflared: PathBuf::new(), ice_servers: vec![],
            };
            std::fs::create_dir_all(&config.assets)?;
            std::fs::write(config.assets.join("index.html"), "Piik test")?;
            let service = tokio::spawn(serve_with_shell(listener, config, async { let _ = stopped.await; },
                Some(ready), Some(quit.clone()), SiteTrust::default()));
            timeout(IO_TIMEOUT, started).await??;
            let app = quit.0.get().unwrap().0.upgrade().unwrap();
            if let Some(old) = previous {
                let (socket, current) = admitted(address, &app).await;
                // The launcher compares this receipt before handing over any page data.
                assert!(current != old);
                drop(socket);
            } else {
                for origin in [None, Some(ORIGIN)] {
                    let result = connect_async(handshake(address, origin)).await;
                    assert!(matches!(result, Err(Error::Http(reply)) if reply.status() == StatusCode::FORBIDDEN));
                }
                for scope in ["https://unapproved.example", "https://approved.example/path"] {
                    let mut denied = linked(address, scope).await;
                    assert_eq!(control(&mut denied).await["error"], 403);
                }
                for body in [json!({"page":[], "options":{}}), json!({"page":{}, "options":{}, "source":{"mode":"local"}})] {
                    let (mut invalid, _) = admitted(address, &app).await;
                    send(&mut invalid, body).await;
                    assert_eq!(control(&mut invalid).await["error"], 400);
                }

                let (mut pending, old) = admitted(address, &app).await;
                app.revoke_site(ORIGIN).await?;
                app.grant_site(ORIGIN).await?;
                assert_eq!(control(&mut pending).await["error"], 403);
                let (mut current, renewed) = admitted(address, &app).await;
                assert!(renewed != old);
                download(&mut current).await;
                previous = Some(renewed);
            }
            drop(app);
            let _ = stop.send(());
            let result = timeout(IO_TIMEOUT, service).await??;
            result?;
        }
        Ok(())
    }
}
