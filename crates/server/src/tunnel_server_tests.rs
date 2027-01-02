use super::*;
use super::pages::{fetch_remote_offline_snapshot, parse_tunnel_url_spec, TunnelUrlEntry,
    CONTROL_LOCAL_PAGE_CSP, MAX_OPERATOR_PAGE_BYTES, OFFLINE_CUSTOM_CSP, OFFLINE_DEFAULT_CSP};
use axum::response::Html;
use hyper_util::rt::TokioExecutor;
use crate::tunnel_protocol::{
    decode_channel_key, generate_channel_key, parse_authority_for_scheme, parse_retry_after,
    register_channel, retire_channel, run_tunnel_session, run_tunnel_session_with_timings,
    validate_control_origin, validate_visitor_origin, TunnelError,
    PROBLEM_VERSION_RETIRED, WS_MAX_MESSAGE_BYTES,
};
use axum::extract::ws::{Message as AxumWsMessage, WebSocketUpgrade};
use axum::routing::{get, post};
use futures_util::{SinkExt, StreamExt};
use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
use std::time::UNIX_EPOCH;
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use tokio_tungstenite::tungstenite::{
    client::IntoClientRequest,
    protocol::frame::coding::CloseCode,
    Message as WsMessage,
};

fn origin_host_port(origin: &str) -> String {
    let url = url::Url::parse(origin).unwrap();
    let host = url.host_str().unwrap();
    match url.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_owned(),
    }
}

fn origin_id(origin: &str) -> String {
    parse_revoke_channel_id(origin).unwrap()
}

pub(crate) async fn start_tunnel_server(
    data_dir: &FilePath,
    join_key: Option<&str>,
) -> (
    SocketAddr,
    String,
    oneshot::Sender<()>,
    tokio::task::JoinHandle<Result<()>>,
) {
    start_tunnel_server_on_port(0, data_dir, join_key).await
}

async fn start_tunnel_server_on_port(
    port: u16,
    data_dir: &FilePath,
    join_key: Option<&str>,
) -> (
    SocketAddr,
    String,
    oneshot::Sender<()>,
    tokio::task::JoinHandle<Result<()>>,
) {
    start_tunnel_server_with_proxies(port, data_dir, join_key, Vec::new()).await
}

async fn start_tunnel_server_with_proxies(
    port: u16,
    data_dir: &FilePath,
    join_key: Option<&str>,
    trusted_proxies: Vec<IpAddr>,
) -> (
    SocketAddr,
    String,
    oneshot::Sender<()>,
    tokio::task::JoinHandle<Result<()>>,
) {
    start_tunnel_server_configured(port, data_dir, join_key, trusted_proxies, None, None).await
}

async fn start_tunnel_server_configured(
    port: u16,
    data_dir: &FilePath,
    join_key: Option<&str>,
    trusted_proxies: Vec<IpAddr>,
    max_tunnels: Option<usize>,
    register_rate_per_minute: Option<u32>,
) -> (
    SocketAddr,
    String,
    oneshot::Sender<()>,
    tokio::task::JoinHandle<Result<()>>,
) {
    let listener = TcpListener::bind(("127.0.0.1", port)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    let control_origin = format!("http://127.0.0.1:{}", addr.port());
    let config = TunnelConfig {
        channel_domain: "localhost".into(),
        control_host: "127.0.0.1".into(),
        public_scheme: "http".into(),
        public_port: Some(addr.port()),
        join_key: join_key.map(str::to_owned),
        trusted_proxies,
        max_tunnels,
        register_rate_per_minute,
        web_dir: None,
        asset_base: None,
        links: Vec::new(),
        offline_page: None,
    };
    let dir = data_dir.to_path_buf();
    let (stop_tx, stop_rx) = oneshot::channel::<()>();
    let handle = tokio::spawn(async move {
        serve(listener, &dir, config, async {
            let _ = stop_rx.await;
        })
        .await
    });
    (addr, control_origin, stop_tx, handle)
}

fn channel_router(
    tag: &'static str,
    ws_exit_signal: Option<Arc<StdMutex<Option<oneshot::Sender<()>>>>>,
) -> Router {
    let ws_handler = move |headers: HeaderMap, ws: WebSocketUpgrade| {
        let exit_signal = ws_exit_signal.clone();
        async move {
            let origin = headers
                .get(header::ORIGIN)
                .and_then(|v| v.to_str().ok())
                .map(str::to_owned);
            let Some(origin) = origin else {
                return StatusCode::FORBIDDEN.into_response();
            };
            let ws = if headers
                .get_all(header::SEC_WEBSOCKET_PROTOCOL)
                .iter()
                .filter_map(|v| v.to_str().ok())
                .any(|v| v.contains("piik-test"))
            {
                ws.protocols(["piik-test"])
            } else {
                ws
            };
            ws.on_upgrade(move |mut socket| async move {
                let _ = socket
                    .send(AxumWsMessage::Text(format!("hello:{tag}:{origin}").into()))
                    .await;
                while let Some(Ok(msg)) = socket.recv().await {
                    match msg {
                        AxumWsMessage::Text(text) => {
                            if socket
                                .send(AxumWsMessage::Text(format!("echo:{text}").into()))
                                .await
                                .is_err()
                            {
                                break;
                            }
                        }
                        AxumWsMessage::Close(_) => break,
                        _ => {}
                    }
                }
                if let Some(slot) = exit_signal {
                    if let Some(tx) = slot.lock().unwrap().take() {
                        let _ = tx.send(());
                    }
                }
            })
        }
    };
    Router::new()
        .route("/healthz", get(|| async { crate::domain::HEALTH_MARKER }))
        .route("/whoami", get(move || async move { tag }))
        .route(
            "/echo-headers",
            get(|req: axum::extract::Request| async move {
                let auth = req
                    .uri()
                    .authority()
                    .map(|a| a.as_str().to_owned())
                    .unwrap_or_default();
                let headers = req.headers();
                let xff = headers.contains_key("x-forwarded-for");
                let xrip = headers.contains_key("x-real-ip");
                let cfip = headers.contains_key("cf-connecting-ip");
                let cookie = headers.contains_key(header::COOKIE);
                let nom = headers.contains_key("x-drop-me");
                let keep = headers
                    .get("x-keep-me")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("");
                let mut resp = Response::builder()
                    .status(StatusCode::OK)
                    .header(header::SET_COOKIE, "session=leaked")
                    .header(header::CONNECTION, "x-resp-hop")
                    .header("x-resp-hop", "strip")
                    .header("x-resp-keep", "ok")
                    .body(Body::from(format!(
                        "{auth}|xff={xff}|xrip={xrip}|cfip={cfip}|cookie={cookie}|nom={nom}|keep={keep}"
                    )))
                    .unwrap();
                let _ = &mut resp;
                resp
            }),
        )
        .route("/channel", get(ws_handler.clone()).connect(ws_handler))
}

async fn visitor_http_get(
    server_addr: SocketAddr,
    host_header: &str,
    path: &str,
    extra_headers: &[(&str, &str)],
) -> (StatusCode, HeaderMap, String) {
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let mut req = client
        .get(format!("http://{server_addr}{path}"))
        .header(header::HOST, host_header);
    for (k, v) in extra_headers {
        req = req.header(*k, *v);
    }
    let resp = req.send().await.unwrap();
    let status = resp.status();
    let headers = resp.headers().clone();
    let text = resp.text().await.unwrap();
    (status, headers, text)
}

#[test]
fn only_the_publisher_can_limit_the_number_of_channel_sockets() {
    let old = VisitorBudget::new(2);
    let ws = old.try_acquire(true).unwrap();
    let http = old.try_acquire(false).unwrap();
    for channel in [true, false] {
        let limit = old.try_acquire(channel).err().unwrap();
        assert_eq!(limit, VisitorLimit::Publisher);
        let response = limit.response();
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(response.headers()["piik-tunnel-status"], "busy");
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        assert!(response.headers().contains_key(header::RETRY_AFTER));
    }
    drop(ws);
    let replacement = old.try_acquire(true).unwrap();
    drop((http, replacement));
    assert_eq!(old.peer.as_ref().unwrap().available_permits(), 2);
    assert_eq!(old.bodies.available_permits(), H2_BODY_STREAMS as usize);

    let modern = VisitorBudget::new(usize::MAX);
    let open: Vec<_> = (0..=H2_BODY_STREAMS * 2).map(|_| modern.try_acquire(true).unwrap()).collect();
    assert!(modern.peer.is_none());
    assert_eq!(modern.bodies.available_permits(), H2_BODY_STREAMS as usize);
    drop(open);
}

#[test]
fn control_unavailability_does_not_signal_visitor_capacity() {
    let response = unavailable_response();
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert!(!response.headers().contains_key("piik-tunnel-status"));
    let mut headers = HeaderMap::new();
    headers.insert("piik-tunnel-status", HeaderValue::from_static("busy"));
    let reply = filter_response_headers(&headers, Response::builder()).body(Body::empty()).unwrap();
    assert!(!reply.headers().contains_key("piik-tunnel-status"));
}

#[tokio::test(start_paused = true)]
async fn only_a_stalled_visitor_write_releases_the_upgraded_stream() {
    use tokio::io::{duplex, AsyncReadExt, AsyncWriteExt};

    let (mut reader, visitor) = duplex(1);
    let (upstream, mut writer) = duplex(32);
    let bridge = crate::web::copy_to_visitor(visitor, upstream, VISITOR_WRITE_TIMEOUT);
    tokio::pin!(bridge);
    assert!(futures_util::poll!(&mut bridge).is_pending());
    time::advance(VISITOR_WRITE_TIMEOUT * 2).await;
    writer.write_all(b"abc").await.unwrap();
    assert!(futures_util::poll!(&mut bridge).is_pending());
    time::advance(VISITOR_WRITE_TIMEOUT - Duration::from_millis(1)).await;
    assert_eq!(reader.read_u8().await.unwrap(), b'a');
    assert!(futures_util::poll!(&mut bridge).is_pending());
    time::advance(Duration::from_millis(2)).await;
    assert!(futures_util::poll!(&mut bridge).is_pending());
    // A still-open visitor can send without draining its received bytes.
    reader.write_u8(b'x').await.unwrap();
    assert!(futures_util::poll!(&mut bridge).is_pending());
    assert_eq!(writer.read_u8().await.unwrap(), b'x');
    time::advance(VISITOR_WRITE_TIMEOUT).await;
    assert_eq!(bridge.await.unwrap_err().kind(), std::io::ErrorKind::TimedOut);
    assert_eq!(reader.read_u8().await.unwrap(), b'b');
    assert_eq!(reader.read(&mut [0]).await.unwrap(), 0);
}

#[test]
fn validates_origins_ids_keys_ports_retry_after_and_redacts_secrets() {
    assert_eq!(
        validate_control_origin("https://piik.cc").unwrap(),
        "https://piik.cc"
    );
    assert_eq!(
        validate_control_origin("http://127.0.0.1:8787").unwrap(),
        "http://127.0.0.1:8787"
    );
    assert!(matches!(
        validate_control_origin("https://piik.cc/"),
        Err(TunnelError::InvalidOrigin(_))
    ));
    assert!(matches!(
        validate_control_origin("https://piik.cc/v1"),
        Err(TunnelError::InvalidOrigin(_))
    ));
    assert!(matches!(
        validate_control_origin("http://piik.cc"),
        Err(TunnelError::InvalidOrigin(_))
    ));
    assert!(matches!(
        validate_control_origin("https://abc.trycloudflare.com"),
        Err(TunnelError::InvalidOrigin(_))
    ));

    // Public-scheme port validation must never drop explicit `:80` on `https`.
    assert_eq!(
        parse_authority_for_scheme("abc.piik.cc", "https"),
        Some(("abc.piik.cc".into(), 443))
    );
    assert_eq!(
        parse_authority_for_scheme("abc.piik.cc:443", "https"),
        Some(("abc.piik.cc".into(), 443))
    );
    assert_eq!(
        parse_authority_for_scheme("abc.piik.cc:80", "https"),
        Some(("abc.piik.cc".into(), 80))
    );
    assert_eq!(
        parse_authority_for_scheme("abc.localhost:80", "http"),
        Some(("abc.localhost".into(), 80))
    );
    assert_eq!(parse_authority_for_scheme("abc.piik.cc:", "https"), None);
    assert_eq!(parse_authority_for_scheme("abc.piik.cc:0", "https"), None);
    assert_eq!(parse_authority_for_scheme("user@abc.piik.cc", "https"), None);

    let key = generate_channel_key().unwrap();
    assert_eq!(key.len(), 43);
    assert!(decode_channel_key(&key).is_ok());
    assert!(matches!(
        decode_channel_key("short"),
        Err(TunnelError::CredentialInvalid)
    ));

    let id = allocate_channel_id(|_| Ok(true)).unwrap();
    assert!(valid_id(&id));
    assert!(!valid_id("UPPERCASE2345678"));
    assert_eq!(id.len(), INITIAL_LABEL_LEN);
    for label in ["old-9", "f", "a23456", "aaaaaaaaaaaaaaaa", &"a".repeat(DNS_LABEL_LIMIT)] {
        assert!(valid_id(label));
        assert_eq!(parse_revoke_channel_id(label).unwrap(), label);
    }
    for invalid in ["", "-a", "a-", "foo.bar", "foo_bar", &"a".repeat(DNS_LABEL_LIMIT + 1)] {
        assert!(!valid_id(invalid));
    }

    assert_eq!(
        validate_visitor_origin(&format!("https://{id}.piik.cc"), "https://piik.cc").unwrap(),
        format!("https://{id}.piik.cc")
    );
    // Distinct from control_origin, matching scheme, DNS host, never loopback for remote tunnel.
    assert!(matches!(
        validate_visitor_origin("https://piik.cc", "https://piik.cc"),
        Err(TunnelError::InvalidOrigin(_))
    ));
    assert!(matches!(
        validate_visitor_origin("https://127.0.0.1:8787", "https://piik.cc"),
        Err(TunnelError::InvalidOrigin(_))
    ));
    assert!(matches!(
        validate_visitor_origin(&format!("https://{id}.localhost"), "https://piik.cc"),
        Err(TunnelError::InvalidOrigin(_))
    ));
    assert!(matches!(
        validate_visitor_origin(&format!("http://{id}.piik.cc"), "https://piik.cc"),
        Err(TunnelError::InvalidOrigin(_))
    ));

    // RFC 9110 Retry-After: delta-seconds, IMF-fixdate, clamping, and invalid fallback.
    let now = UNIX_EPOCH + Duration::from_secs(1_700_000_000); // Tue, 14 Nov 2023 22:13:20 GMT
    let mut h = HeaderMap::new();
    h.insert(header::RETRY_AFTER, HeaderValue::from_static("45"));
    assert_eq!(parse_retry_after(&h, now), Some(Duration::from_secs(45)));
    h.insert(header::RETRY_AFTER, HeaderValue::from_static("9999"));
    assert_eq!(parse_retry_after(&h, now), Some(MAX_RETRY_AFTER));
    h.insert(
        header::RETRY_AFTER,
        HeaderValue::from_static("Tue, 14 Nov 2023 22:14:20 GMT"),
    );
    assert_eq!(parse_retry_after(&h, now), Some(Duration::from_secs(60)));
    h.insert(
        header::RETRY_AFTER,
        HeaderValue::from_static("Tue, 14 Nov 2023 22:00:00 GMT"),
    );
    assert_eq!(parse_retry_after(&h, now), Some(Duration::ZERO));
    h.insert(header::RETRY_AFTER, HeaderValue::from_static("not-a-date"));
    assert_eq!(parse_retry_after(&h, now), None);

    // Revoke target parsing accepts bare label, host, or origin URL.
    assert_eq!(parse_revoke_channel_id(&id).unwrap(), id);
    assert_eq!(
        parse_revoke_channel_id(&format!("https://{id}.piik.cc/")).unwrap(),
        id
    );
    assert_eq!(
        parse_revoke_channel_id(&format!("{id}.piik.cc")).unwrap(),
        id
    );
    assert!(parse_revoke_channel_id("https://piik.cc").is_err());
    assert!(parse_revoke_channel_id("http://127.0.0.1").is_err());

    let secret = "super-secret-join-key-do-not-log";
    let cfg = TunnelConfig {
        channel_domain: "piik.cc".into(),
        control_host: "tunnel.piik.cc".into(),
        public_scheme: "https".into(),
        public_port: None,
        join_key: Some(secret.into()),
        trusted_proxies: Vec::new(),
        max_tunnels: None,
        register_rate_per_minute: Some(DEFAULT_REGISTER_RATE_PER_MINUTE),
        web_dir: None,
        asset_base: None,
        links: Vec::new(),
        offline_page: None,
    };
    let debug = format!("{cfg:?}");
    assert!(!debug.contains(secret));
    assert!(debug.contains("<redacted>"));
}

#[test]
fn channel_labels_grow_on_collision_without_changing_other_registrations() {
    let mut lengths = Vec::new();
    let next = allocate_channel_id(|id| {
        assert!(valid_id(id));
        lengths.push(id.len());
        Ok(lengths.len() > 2)
    }).unwrap();
    assert_eq!(lengths, [6, 7, 8]);
    assert_eq!(next.len(), 8);
    assert_eq!(allocate_channel_id(|_| Ok(true)).unwrap().len(), 6);
    assert!(allocate_channel_id(|_| Ok(false)).is_err());
}

#[test]
fn v1_registry_recognizes_active_and_retired_keys() -> Result<()> {
    let dir = tempfile::tempdir()?;
    drop(Registry::open(dir.path())?);
    assert!(dir.path().join("relay.lock").is_file());
    // v1 digests of the synthetic keys [0; 32] and [1; 32], independent of today's writer.
    Connection::open(dir.path().join("relay.sqlite"))?.execute_batch(
        "INSERT INTO channel (id, key_digest) VALUES ('aaaaaaaaaaaaaaaa',
            X'735E0D3050BB44AF062011BD7E9EBB497A300618038B28B360755AF2DE205019');
         INSERT INTO retired_channel (id, key_digest) VALUES ('bbbbbbbbbbbbbbbb',
            X'CB22D07A3E5CA6E2EF80FE334CF2614A155E4C124F9FD381374F264AD572BFED');",
    )?;

    let mut reopened = Registry::open(dir.path())?;
    assert_eq!(reopened.authorize_connect([0; 32]).unwrap(), "aaaaaaaaaaaaaaaa");
    assert_eq!(reopened.authorize_connect([1; 32]), Err(ConnectReject::Retired));
    Ok(())
}

#[test]
fn explicit_retirement_tombstones_permanently_and_survives_restart_with_sqlite_lookup() {
    let dir = tempfile::tempdir().unwrap();
    let mut registry = Registry::open(dir.path()).unwrap();
    let cfg = TunnelConfig {
        channel_domain: "example.com".into(),
        control_host: "tunnel.example.com".into(),
        public_scheme: "https".into(),
        public_port: None,
        join_key: None,
        trusted_proxies: Vec::new(),
        max_tunnels: None,
        register_rate_per_minute: None,
        web_dir: None,
        asset_base: None,
        links: Vec::new(),
        offline_page: None,
    }
    .validated()
    .unwrap();
    let key = decode_channel_key(&generate_channel_key().unwrap()).unwrap();
    let (reg, status) = registry.register(key, None, &cfg).unwrap();
    assert_eq!(status, StatusCode::CREATED);
    let id = origin_id(&reg.origin);
    assert_eq!(registry.authorize_connect(key).unwrap(), id);

    assert_eq!(registry.retire_by_key(key).unwrap(), Some(id.clone()));
    assert_eq!(registry.authorize_connect(key), Err(ConnectReject::Retired));
    // Idempotent retire returns Ok(None); re-registering the retired key fails with Retired.
    assert_eq!(registry.retire_by_key(key).unwrap(), None);
    assert_eq!(registry.register(key, None, &cfg), Err(RegisterReject::Retired));

    // Unknown key returns CredentialInvalid on both connect and retire.
    let unknown = decode_channel_key(&generate_channel_key().unwrap()).unwrap();
    assert_eq!(
        registry.authorize_connect(unknown),
        Err(ConnectReject::CredentialInvalid)
    );
    assert_eq!(
        registry.retire_by_key(unknown),
        Err(RetireReject::CredentialInvalid)
    );

    drop(registry);
    let mut reopened = Registry::open(dir.path()).unwrap();
    assert_eq!(reopened.authorize_connect(key), Err(ConnectReject::Retired));
    assert!(reopened.id_exists(&id).unwrap());
}

#[tokio::test]
async fn register_rejects_redirect_and_never_leaks_credentials() {
    let trap_hit = Arc::new(AtomicBool::new(false));
    let trap_flag = trap_hit.clone();
    let trap_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let trap_addr = trap_listener.local_addr().unwrap();
    let trap_app = Router::new().fallback(move || {
        let flag = trap_flag.clone();
        async move {
            flag.store(true, AtomicOrdering::SeqCst);
            StatusCode::OK
        }
    });
    tokio::spawn(async move {
        let _ = axum::serve(trap_listener, trap_app).await;
    });

    let redirect_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let redirect_addr = redirect_listener.local_addr().unwrap();
    let target = format!("http://{trap_addr}/steal");
    let redirect_app = Router::new().fallback(move || {
        let target = target.clone();
        async move {
            (
                StatusCode::FOUND,
                [(header::LOCATION, HeaderValue::from_str(&target).unwrap())],
            )
        }
    });
    tokio::spawn(async move {
        let _ = axum::serve(redirect_listener, redirect_app).await;
    });

    let key = generate_channel_key().unwrap();
    let err = register_channel(
        &format!("http://{redirect_addr}"),
        &key,
        Some("join-secret"),
    )
    .await
    .unwrap_err();
    assert!(matches!(err, TunnelError::Transport(_)));
    assert!(
        !trap_hit.load(AtomicOrdering::SeqCst),
        "client must never follow redirects with credentials"
    );
}

#[tokio::test]
async fn v1_control_routes_healthz_rfc9457_grease_and_non_problem_json_isolation() {
    let dir = tempfile::tempdir().unwrap();
    let (server_addr, control_origin, stop_server, server_task) =
        start_tunnel_server(dir.path(), Some("friends-only")).await;
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let ctrl_host = format!("127.0.0.1:{}", server_addr.port());

    // 1. /healthz GET + HEAD.
    let (st, hdrs, body) = visitor_http_get(server_addr, &ctrl_host, "/healthz", &[]).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(body, HEALTH_MARKER);
    assert_eq!(hdrs.get(header::CACHE_CONTROL).unwrap(), "no-store");
    let head_resp = client
        .head(format!("{control_origin}/healthz"))
        .send()
        .await
        .unwrap();
    assert_eq!(head_resp.status(), StatusCode::OK);
    assert!(head_resp.bytes().await.unwrap().is_empty());

    // 2. Wrong method -> 405 problem+json; unknown control path -> 404 problem+json;
    //    unknown host or wrong port -> 421 problem+json.
    let wrong_method = client
        .put(format!("{control_origin}/v1/channel"))
        .send()
        .await
        .unwrap();
    assert_eq!(wrong_method.status(), StatusCode::METHOD_NOT_ALLOWED);
    assert_eq!(
        wrong_method.headers().get(header::CONTENT_TYPE).unwrap(),
        PROBLEM_JSON_MEDIA_TYPE
    );
    assert!(wrong_method.headers().contains_key(header::ALLOW));

    let (st_not_found, hdrs_nf, _) =
        visitor_http_get(server_addr, &ctrl_host, "/unknown-path", &[]).await;
    assert_eq!(st_not_found, StatusCode::NOT_FOUND);
    assert_eq!(
        hdrs_nf.get(header::CONTENT_TYPE).unwrap(),
        PROBLEM_JSON_MEDIA_TYPE
    );

    for bad_host in ["evil.example", "127.0.0.1:80"] {
        let (st_421, hdrs_421, _) =
            visitor_http_get(server_addr, bad_host, "/healthz", &[]).await;
        assert_eq!(st_421, StatusCode::MISDIRECTED_REQUEST, "for host {bad_host}");
        assert_eq!(
            hdrs_421.get(header::CONTENT_TYPE).unwrap(),
            PROBLEM_JSON_MEDIA_TYPE
        );
    }

    // 3. Join key errors + malformed auth + oversized body + unknown-field grease on POST /v1/channel.
    let key_a = generate_channel_key().unwrap();
    let key_unknown = generate_channel_key().unwrap();
    let plain = client.get(format!("{control_origin}/v1/tunnel"))
        .bearer_auth(&key_a).send().await.unwrap();
    assert_eq!(plain.status(), StatusCode::UPGRADE_REQUIRED);
    assert_eq!(plain.headers()[header::CONNECTION], "Upgrade");
    assert_eq!(plain.headers()[header::UPGRADE], "websocket");
    assert_eq!(plain.headers()[header::CONTENT_TYPE], PROBLEM_JSON_MEDIA_TYPE);
    assert!(matches!(
        register_channel(&control_origin, &key_a, None).await,
        Err(TunnelError::InvalidJoinKey)
    ));
    assert!(matches!(
        register_channel(&control_origin, &key_a, Some("wrong")).await,
        Err(TunnelError::InvalidJoinKey)
    ));

    let bad_auth = client
        .post(format!("{control_origin}/v1/channel"))
        .header(header::AUTHORIZATION, "Bearer short")
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(bad_auth.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        bad_auth.headers().get(header::CONTENT_TYPE).unwrap(),
        PROBLEM_JSON_MEDIA_TYPE
    );

    let too_large = client
        .post(format!("{control_origin}/v1/channel"))
        .header(header::AUTHORIZATION, format!("Bearer {key_a}"))
        .body(vec![b' '; MAX_CONTROL_BODY_BYTES + 1])
        .send()
        .await
        .unwrap();
    assert_eq!(too_large.status(), StatusCode::PAYLOAD_TOO_LARGE);

    // RFC 9170 server-side grease: unknown fields in POST /v1/channel body are ignored.
    let grease_post = client
        .post(format!("{control_origin}/v1/channel"))
        .header(header::AUTHORIZATION, format!("Bearer {key_a}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(r#"{"joinKey":"friends-only","futureFlag":true,"nested":{"v":1}}"#)
        .send()
        .await
        .unwrap();
    assert_eq!(grease_post.status(), StatusCode::CREATED);
    let first: RegisteredChannel =
        serde_json::from_slice(&grease_post.bytes().await.unwrap()).unwrap();
    // Idempotent retry skips joinKey check and returns 200 OK with the exact same origin.
    let retry = register_channel(&control_origin, &key_a, None).await.unwrap();
    assert_eq!(first, retry);

    // Subdomain cannot access control plane and returns standard 404 offline page.
    let sub_host = origin_host_port(&first.origin);
    let (offline_status, offline_headers, offline_body) =
        visitor_http_get(server_addr, &sub_host, "/", &[("accept", "text/html")]).await;
    assert_eq!(offline_status, StatusCode::NOT_FOUND);
    assert_eq!(offline_headers.get(header::CACHE_CONTROL).unwrap(), "no-store");
    assert_eq!(
        offline_headers.get(header::REFERRER_POLICY).unwrap(),
        "no-referrer"
    );
    assert!(offline_headers.contains_key(header::CONTENT_SECURITY_POLICY));
    assert!(offline_body.contains("This channel link"));

    let sub_ctrl = client
        .post(format!("http://{server_addr}/v1/channel"))
        .header(header::HOST, &sub_host)
        .header(header::AUTHORIZATION, format!("Bearer {key_unknown}"))
        .body(r#"{"joinKey":"friends-only"}"#)
        .send()
        .await
        .unwrap();
    assert_eq!(sub_ctrl.status(), StatusCode::NOT_FOUND);

    // 4. DELETE unknown key -> 401 credential; DELETE active key -> 204; repeat DELETE -> 204.
    assert!(matches!(
        retire_channel(&control_origin, &key_unknown).await,
        Err(TunnelError::CredentialInvalid)
    ));
    retire_channel(&control_origin, &key_a).await.unwrap();
    retire_channel(&control_origin, &key_a).await.unwrap();
    assert!(matches!(
        register_channel(&control_origin, &key_a, Some("friends-only")).await,
        Err(TunnelError::Retired)
    ));
    let (_stop_tx, shutdown_rx) = watch::channel(false);
    assert!(matches!(
        run_tunnel_session(
            &control_origin,
            &key_a,
            &first.origin,
            channel_router("retired", None),
            || {},
            shutdown_rx,
        )
        .await,
        Err(TunnelError::Retired)
    ));

    let _ = stop_server.send(());
    server_task.await.unwrap().unwrap();

    // 5. Client-side RFC 9170 grease + HTML non-problem+json MUST map to Transport, while
    //    `version-retired` maps to VersionRetired.
    let mock_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = mock_listener.local_addr().unwrap();
    let mock_origin = format!("http://{mock_addr}");
    let grease_origin = format!("http://abcdefghijklmnop.localhost:{}", mock_addr.port());
    let mode = Arc::new(StdMutex::new("grease_ok"));
    let mode_for_app = mode.clone();
    let grease_origin_for_app = grease_origin.clone();
    let mock_app = Router::new().fallback(move || {
        let current = *mode_for_app.lock().unwrap();
        let origin = grease_origin_for_app.clone();
        async move {
            match current {
                "grease_ok" => (
                    StatusCode::CREATED,
                    [(header::CONTENT_TYPE, "application/json")],
                    format!(r#"{{"origin":"{origin}","futureExtension":42}}"#),
                )
                    .into_response(),
                "version_retired" => (
                    StatusCode::GONE,
                    [(header::CONTENT_TYPE, "application/problem+json; charset=utf-8")],
                    format!(
                        r#"{{"type":"{PROBLEM_VERSION_RETIRED}","status":410,"extra":"ignored"}}"#
                    ),
                )
                    .into_response(),
                "html_401" => (
                    StatusCode::UNAUTHORIZED,
                    [(header::CONTENT_TYPE, "text/html")],
                    "<html>Cloudflare Access Login</html>",
                )
                    .into_response(),
                "html_410" => (
                    StatusCode::GONE,
                    [(header::CONTENT_TYPE, "text/html")],
                    "<html>Gone</html>",
                )
                    .into_response(),
                _ => (StatusCode::NOT_FOUND, "nginx 404").into_response(),
            }
        }
    });
    let (stop_mock_tx, stop_mock_rx) = oneshot::channel::<()>();
    tokio::spawn(async move {
        let _ = axum::serve(mock_listener, mock_app)
            .with_graceful_shutdown(async {
                let _ = stop_mock_rx.await;
            })
            .await;
    });

    let k = generate_channel_key().unwrap();
    let got = register_channel(&mock_origin, &k, None).await.unwrap();
    assert_eq!(got.origin, grease_origin);

    *mode.lock().unwrap() = "version_retired";
    assert!(matches!(
        register_channel(&mock_origin, &k, None).await,
        Err(TunnelError::VersionRetired)
    ));

    for html_case in ["html_401", "html_410", "nginx_404"] {
        *mode.lock().unwrap() = html_case;
        assert!(
            matches!(
                register_channel(&mock_origin, &k, None).await,
                Err(TunnelError::Transport(_))
            ),
            "non-problem+json ({html_case}) must retry as Transport"
        );
        assert!(
            matches!(
                retire_channel(&mock_origin, &k).await,
                Err(TunnelError::Transport(_))
            ),
            "non-problem+json DELETE ({html_case}) must retry as Transport"
        );
    }

    let _ = stop_mock_tx.send(());
}

#[tokio::test]
async fn end_to_end_native_h2_rfc8441_headers_supersede_4409_restarts_and_ws_teardown() {
    let server_dir = tempfile::tempdir().unwrap();
    let (server_addr, control_origin, stop_server, server_task) =
        start_tunnel_server(server_dir.path(), Some("alpha-join")).await;

    let key_a = generate_channel_key().unwrap();
    let reg_a = register_channel(&control_origin, &key_a, Some("alpha-join"))
        .await
        .unwrap();
    let key_b = generate_channel_key().unwrap();
    let reg_b = register_channel(&control_origin, &key_b, Some("alpha-join"))
        .await
        .unwrap();
    let key_unknown = generate_channel_key().unwrap();

    // Unknown channel key cannot connect (401 credential).
    let (_dummy_stop_tx, dummy_stop) = watch::channel(false);
    assert!(matches!(
        run_tunnel_session(
            &control_origin,
            &key_unknown,
            &reg_a.origin,
            channel_router("wrong", None),
            || {},
            dummy_stop,
        )
        .await,
        Err(TunnelError::CredentialInvalid)
    ));

    // Connect channel A and channel B concurrently.
    let (connected_a_tx, connected_a_rx) = oneshot::channel();
    let (shutdown_a_tx, shutdown_a_rx) = watch::channel(false);
    let tunnel_a = tokio::spawn({
        let ctrl = control_origin.clone();
        let orig = reg_a.origin.clone();
        let ka = key_a.clone();
        async move {
            run_tunnel_session(
                &ctrl,
                &ka,
                &orig,
                channel_router("channel-a", None),
                move || {
                    let _ = connected_a_tx.send(());
                },
                shutdown_a_rx,
            )
            .await
        }
    });
    connected_a_rx.await.unwrap();

    let (connected_b_tx, connected_b_rx) = oneshot::channel();
    let (shutdown_b_tx, shutdown_b_rx) = watch::channel(false);
    let tunnel_b = tokio::spawn({
        let ctrl = control_origin.clone();
        let orig = reg_b.origin.clone();
        let kb = key_b.clone();
        async move {
            run_tunnel_session(
                &ctrl,
                &kb,
                &orig,
                channel_router("channel-b", None),
                move || {
                    let _ = connected_b_tx.send(());
                },
                shutdown_b_rx,
            )
            .await
        }
    });
    connected_b_rx.await.unwrap();

    let host_a = origin_host_port(&reg_a.origin);
    let host_b = origin_host_port(&reg_b.origin);

    // 1. Multi-channel HTTP isolation + stripping of forwarding, edge IP, Cookie, Set-Cookie,
    //    and multi-line Connection-nominated hop-by-hop headers (both directions!).
    let (st_a, _, body_a) = visitor_http_get(server_addr, &host_a, "/whoami", &[]).await;
    assert_eq!(st_a, StatusCode::OK);
    assert_eq!(body_a, "channel-a");

    let (st_b, hdrs_b, body_b) = visitor_http_get(
        server_addr,
        &host_b,
        "/echo-headers",
        &[
            ("x-forwarded-for", "1.2.3.4"),
            ("x-real-ip", "5.6.7.8"),
            ("cf-connecting-ip", "9.9.9.9"),
            ("cookie", "a=1"),
            ("connection", "keep-alive, x-drop-me"),
            ("x-drop-me", "secret-hop"),
            ("x-keep-me", "hello"),
        ],
    )
    .await;
    assert_eq!(st_b, StatusCode::OK);
    assert_eq!(
        body_b,
        format!("{host_b}|xff=false|xrip=false|cfip=false|cookie=false|nom=false|keep=hello")
    );
    assert!(!hdrs_b.contains_key(header::SET_COOKIE));
    assert!(!hdrs_b.contains_key("x-resp-hop"));
    assert_eq!(hdrs_b.get("x-resp-keep").unwrap(), "ok");

    // Connection nominating Origin or Host is rejected immediately with 400 Bad Request.
    for smuggle in ["Origin", "keep-alive, Origin", "Host"] {
        let (st_bad, _, _) = visitor_http_get(
            server_addr,
            &host_a,
            "/whoami",
            &[("connection", smuggle), ("origin", &reg_a.origin)],
        )
        .await;
        assert_eq!(st_bad, StatusCode::BAD_REQUEST, "for Connection: {smuggle}");
    }

    // 2. Anti-local-identity spoofing: loopback Origin or foreign Origin rejected with 403.
    for bad_origin in ["http://127.0.0.1:8787", "https://evil.example", &reg_b.origin] {
        let mut spoof_req = format!("ws://{server_addr}/channel")
            .into_client_request()
            .unwrap();
        spoof_req
            .headers_mut()
            .insert(header::HOST, HeaderValue::from_str(&host_a).unwrap());
        spoof_req
            .headers_mut()
            .insert(header::ORIGIN, HeaderValue::from_str(bad_origin).unwrap());
        let err = tokio_tungstenite::connect_async(spoof_req)
            .await
            .expect_err("spoofed Origin over tunnel must be rejected");
        match err {
            tokio_tungstenite::tungstenite::Error::Http(resp) => {
                assert_eq!(resp.status(), StatusCode::FORBIDDEN);
            }
            other => panic!("expected HTTP 403 for {bad_origin}, got {other:?}"),
        }
    }

    // Missing Origin on /channel WS is still rejected with 403 by the channel handler.
    let mut no_origin_ws = format!("ws://{server_addr}/channel")
        .into_client_request()
        .unwrap();
    no_origin_ws
        .headers_mut()
        .insert(header::HOST, HeaderValue::from_str(&host_a).unwrap());
    let err = tokio_tungstenite::connect_async(no_origin_ws)
        .await
        .expect_err("missing Origin on /channel WS must be rejected");
    assert!(matches!(
        err,
        tokio_tungstenite::tungstenite::Error::Http(resp) if resp.status() == StatusCode::FORBIDDEN
    ));

    // 3. Valid visitor WebSocket upgrades via RFC 8441, preserving Sec-WebSocket-Protocol.
    let mut ws_req = format!("ws://{server_addr}/channel")
        .into_client_request()
        .unwrap();
    ws_req
        .headers_mut()
        .insert(header::HOST, HeaderValue::from_str(&host_a).unwrap());
    ws_req
        .headers_mut()
        .insert(header::ORIGIN, HeaderValue::from_str(&reg_a.origin).unwrap());
    ws_req.headers_mut().insert(
        header::SEC_WEBSOCKET_PROTOCOL,
        HeaderValue::from_static("piik-test"),
    );
    let (mut ws_stream, ws_resp) = tokio_tungstenite::connect_async(ws_req).await.unwrap();
    assert_eq!(ws_resp.status(), StatusCode::SWITCHING_PROTOCOLS);
    assert_eq!(
        ws_resp.headers().get(header::SEC_WEBSOCKET_PROTOCOL).unwrap(),
        "piik-test"
    );

    let greeting = time::timeout(Duration::from_secs(5), ws_stream.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(
        greeting,
        WsMessage::Text(format!("hello:channel-a:{}", reg_a.origin).into())
    );
    ws_stream
        .send(WsMessage::Text("hi-piik".into()))
        .await
        .unwrap();
    let echoed = time::timeout(Duration::from_secs(5), ws_stream.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(echoed, WsMessage::Text("echo:hi-piik".into()));
    let _ = ws_stream.close(None).await;

    // 4. Supersede replacement: Session 2 replaces Session 1 -> Session 1 gets exact
    //    `TunnelError::Superseded` (4409) and its teardown NEVER evicts Session 2!
    let (connected_a2_tx, connected_a2_rx) = oneshot::channel();
    let (shutdown_a2_tx, shutdown_a2_rx) = watch::channel(false);
    let tunnel_a2 = tokio::spawn({
        let ctrl = control_origin.clone();
        let orig = reg_a.origin.clone();
        let ka = key_a.clone();
        async move {
            run_tunnel_session(
                &ctrl,
                &ka,
                &orig,
                channel_router("channel-a-v2", None),
                move || {
                    let _ = connected_a2_tx.send(());
                },
                shutdown_a2_rx,
            )
            .await
        }
    });
    connected_a2_rx.await.unwrap();
    let old_outcome = time::timeout(Duration::from_secs(5), tunnel_a)
        .await
        .expect("superseded session must exit promptly")
        .unwrap();
    assert!(
        matches!(old_outcome, Err(TunnelError::Superseded)),
        "superseded tunnel must receive 4409 -> TunnelError::Superseded, got {old_outcome:?}"
    );
    let (st_after_replace, _, body_after_replace) =
        visitor_http_get(server_addr, &host_a, "/whoami", &[]).await;
    assert_eq!(st_after_replace, StatusCode::OK);
    assert_eq!(body_after_replace, "channel-a-v2");
    drop(shutdown_a_tx);

    // 5. Host clean shutdown -> offline 404.
    let _ = shutdown_a2_tx.send(true);
    tunnel_a2.await.unwrap().unwrap();
    for _ in 0..20 {
        let (st, _, _) = visitor_http_get(server_addr, &host_a, "/whoami", &[]).await;
        if st == StatusCode::NOT_FOUND {
            break;
        }
        time::sleep(Duration::from_millis(25)).await;
    }
    let (st_offline, _, _) = visitor_http_get(server_addr, &host_a, "/whoami", &[]).await;
    assert_eq!(st_offline, StatusCode::NOT_FOUND);

    // 6. Tunnel restart on same data directory with rotated join_key: channel A reconnects cleanly.
    let server_port = server_addr.port();
    let _ = shutdown_b_tx.send(true);
    let _ = tunnel_b.await;
    let _ = stop_server.send(());
    server_task.await.unwrap().unwrap();

    let (server_addr2, control_origin2, stop_server2, server_task2) =
        start_tunnel_server_on_port(server_port, server_dir.path(), Some("rotated-join-key")).await;

    let (host_ws_exited_tx, host_ws_exited_rx) = oneshot::channel();
    let ws_exit_slot = Arc::new(StdMutex::new(Some(host_ws_exited_tx)));
    let (connected_a3_tx, connected_a3_rx) = oneshot::channel();
    let (_shutdown_a3_tx, shutdown_a3_rx) = watch::channel(false);
    let tunnel_a3 = tokio::spawn({
        let ctrl = control_origin2.clone();
        let orig = reg_a.origin.clone();
        let ka = key_a.clone();
        async move {
            run_tunnel_session(
                &ctrl,
                &ka,
                &orig,
                channel_router("channel-a-restarted", Some(ws_exit_slot)),
                move || {
                    let _ = connected_a3_tx.send(());
                },
                shutdown_a3_rx,
            )
            .await
        }
    });
    connected_a3_rx.await.unwrap();

    let mut ws_req2 = format!("ws://{server_addr2}/channel")
        .into_client_request()
        .unwrap();
    ws_req2
        .headers_mut()
        .insert(header::HOST, HeaderValue::from_str(&host_a).unwrap());
    ws_req2
        .headers_mut()
        .insert(header::ORIGIN, HeaderValue::from_str(&reg_a.origin).unwrap());
    let (mut active_ws, _) = tokio_tungstenite::connect_async(ws_req2).await.unwrap();
    let _ = time::timeout(Duration::from_secs(5), active_ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();

    // 7. Retiring an active channel cuts the tunnel, the visitor WS, and the host WS task.
    retire_channel(&control_origin2, &key_a).await.unwrap();
    let _ = time::timeout(Duration::from_secs(5), tunnel_a3)
        .await
        .expect("retiring channel must immediately stop active tunnel");
    let visitor_closed = time::timeout(Duration::from_secs(5), async {
        while let Some(msg) = active_ws.next().await {
            if matches!(msg, Err(_) | Ok(WsMessage::Close(_))) {
                break;
            }
        }
    })
    .await;
    assert!(visitor_closed.is_ok());
    time::timeout(Duration::from_secs(5), host_ws_exited_rx)
        .await
        .expect("upgraded host WebSocket handler must exit promptly when tunnel drops")
        .unwrap();

    let _ = stop_server2.send(());
    server_task2.await.unwrap().unwrap();
}

#[tokio::test]
async fn hostile_tunnel_cannot_bypass_visitor_guard_publish_confirmation_or_connect_protocol() {
    let id = allocate_channel_id(|_| Ok(true)).unwrap();
    let key = generate_channel_key().unwrap();

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let control_origin = format!("http://127.0.0.1:{}", addr.port());
    let visitor_origin = format!("http://{id}.localhost:{}", addr.port());
    let expected_host = format!("{id}.localhost:{}", addr.port());
    let control_host = format!("127.0.0.1:{}", addr.port());

    let (result_tx, result_rx) = oneshot::channel::<(
        StatusCode,
        StatusCode,
        StatusCode,
        StatusCode,
        StatusCode,
        StatusCode,
        StatusCode,
        StatusCode,
        StatusCode,
    )>();
    let result_slot = Arc::new(StdMutex::new(Some(result_tx)));
    let confirmed = Arc::new(AtomicBool::new(false));
    let confirmed_flag = confirmed.clone();
    let confirmed_before_valid = Arc::new(AtomicBool::new(false));
    let confirmed_before_valid_inner = confirmed_before_valid.clone();
    let confirmed_check = confirmed.clone();

    let app = Router::new().fallback({
        let host_ok = expected_host.clone();
        let orig_ok = visitor_origin.clone();
        let ctrl_host = control_host.clone();
        move |request: Request| {
            let slot = result_slot.clone();
            let host_ok = host_ok.clone();
            let orig_ok = orig_ok.clone();
            let ctrl_host = ctrl_host.clone();
            let confirmed_before_valid_inner = confirmed_before_valid_inner.clone();
            let confirmed_check = confirmed_check.clone();
            async move {
                let (response, upgrade) = tunnel_upgrade(request).unwrap();
                tokio::spawn(async move {
                    let (ws_io, _ws_state) = WsIo::new(tunnel_socket(upgrade.await.unwrap()).await);
                    let (mut sender, conn) = hyper::client::conn::http2::Builder::new(TokioExecutor::new())
                        .handshake::<_, ObservedUploadBody>(TokioIo::new(ws_io))
                        .await
                        .unwrap();
                    let conn_task = tokio::spawn(async move {
                        let _ = conn.await;
                    });
                    async fn send_req(
                        sender: &mut hyper::client::conn::http2::SendRequest<ObservedUploadBody>,
                        req: axum::http::Request<ObservedUploadBody>,
                    ) -> StatusCode {
                        sender.ready().await.unwrap();
                        sender.send_request(req).await.unwrap().status()
                    }

                    // 1. Visitor HEAD /v1/tunnel MUST NOT trigger publish confirmation (404 from router).
                    let r_fake_head = axum::http::Request::builder()
                        .method(Method::HEAD)
                        .uri(format!("http://{host_ok}/v1/tunnel"))
                        .body(ObservedUploadBody::empty())
                        .unwrap();
                    let s_fake_head = send_req(&mut sender, r_fake_head).await;

                    // 2. Control HEAD /v1/tunnel?x=1 MUST NOT trigger publish confirmation (403).
                    let r_query_head = axum::http::Request::builder()
                        .method(Method::HEAD)
                        .uri(format!("http://{ctrl_host}/v1/tunnel?x=1"))
                        .body(ObservedUploadBody::empty())
                        .unwrap();
                    let s_query_head = send_req(&mut sender, r_query_head).await;

                    // 3. Control HEAD /v1/tunnel with mismatched `:scheme` (`https` on `http` tunnel) -> 403, no confirm.
                    let r_wrong_scheme_head = axum::http::Request::builder()
                        .method(Method::HEAD)
                        .uri(format!("https://{ctrl_host}/v1/tunnel"))
                        .body(ObservedUploadBody::empty())
                        .unwrap();
                    let s_wrong_scheme_head = send_req(&mut sender, r_wrong_scheme_head).await;

                    // 4. Visitor GET with mismatched `:scheme` -> 403.
                    let r_wrong_scheme_get = axum::http::Request::builder()
                        .method(Method::GET)
                        .uri(format!("https://{host_ok}/whoami"))
                        .header(header::ORIGIN, &orig_ok)
                        .body(ObservedUploadBody::empty())
                        .unwrap();
                    let s_wrong_scheme_get = send_req(&mut sender, r_wrong_scheme_get).await;

                    // 5. Visitor Extended CONNECT with mismatched `:scheme` -> 403.
                    let r_wrong_scheme_connect = axum::http::Request::builder()
                        .method(Method::CONNECT)
                        .uri(format!("https://{host_ok}/channel"))
                        .extension(hyper::ext::Protocol::from_static("websocket"))
                        .header(header::ORIGIN, &orig_ok)
                        .body(ObservedUploadBody::empty())
                        .unwrap();
                    let s_wrong_scheme_connect =
                        send_req(&mut sender, r_wrong_scheme_connect).await;

                    // 6. Valid visitor GET -> 200 OK.
                    let r_ok = axum::http::Request::builder()
                        .method(Method::GET)
                        .uri(format!("http://{host_ok}/whoami"))
                        .header(header::ORIGIN, &orig_ok)
                        .body(ObservedUploadBody::empty())
                        .unwrap();
                    let s_ok = send_req(&mut sender, r_ok).await;

                    // 7. Spoofed loopback Origin -> 403.
                    let r_spoof = axum::http::Request::builder()
                        .method(Method::GET)
                        .uri(format!("http://{host_ok}/whoami"))
                        .header(header::ORIGIN, "http://127.0.0.1:8787")
                        .body(ObservedUploadBody::empty())
                        .unwrap();
                    let s_spoof = send_req(&mut sender, r_spoof).await;

                    // 8. Wrong `:protocol` on Extended CONNECT -> 400 Bad Request.
                    let r_bad_proto = axum::http::Request::builder()
                        .method(Method::CONNECT)
                        .uri(format!("http://{host_ok}/channel"))
                        .extension(hyper::ext::Protocol::from_static("webtransport"))
                        .header(header::ORIGIN, &orig_ok)
                        .body(ObservedUploadBody::empty())
                        .unwrap();
                    let s_bad_proto = send_req(&mut sender, r_bad_proto).await;

                    confirmed_before_valid_inner
                        .store(confirmed_check.load(AtomicOrdering::SeqCst), AtomicOrdering::SeqCst);

                    // 9. Exact control HEAD /v1/tunnel -> 204 triggers `on_connected`.
                    let r_confirm = axum::http::Request::builder()
                        .method(Method::HEAD)
                        .uri(format!("http://{ctrl_host}/v1/tunnel"))
                        .body(ObservedUploadBody::empty())
                        .unwrap();
                    let s_confirm = send_req(&mut sender, r_confirm).await;

                    if let Some(tx) = slot.lock().unwrap().take() {
                        let _ = tx.send((
                            s_fake_head,
                            s_query_head,
                            s_wrong_scheme_head,
                            s_wrong_scheme_get,
                            s_wrong_scheme_connect,
                            s_ok,
                            s_spoof,
                            s_bad_proto,
                            s_confirm,
                        ));
                    }
                    conn_task.abort();
                });
                response
            }
        }
    });
    let (stop_srv_tx, stop_srv_rx) = oneshot::channel::<()>();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async {
                let _ = stop_srv_rx.await;
            })
            .await;
    });

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let tunnel = tokio::spawn(async move {
        run_tunnel_session(
            &control_origin,
            &key,
            &visitor_origin,
            channel_router("guarded", None),
            move || {
                confirmed_flag.store(true, AtomicOrdering::SeqCst);
            },
            shutdown_rx,
        )
        .await
    });

    let (
        s_fake_head,
        s_query_head,
        s_wrong_scheme_head,
        s_wrong_scheme_get,
        s_wrong_scheme_connect,
        s_ok,
        s_spoof,
        s_bad_proto,
        s_confirm,
    ) = time::timeout(Duration::from_secs(5), result_rx)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(s_fake_head, StatusCode::NOT_FOUND);
    assert_eq!(s_query_head, StatusCode::FORBIDDEN);
    assert_eq!(s_wrong_scheme_head, StatusCode::FORBIDDEN);
    assert_eq!(s_wrong_scheme_get, StatusCode::FORBIDDEN);
    assert_eq!(s_wrong_scheme_connect, StatusCode::FORBIDDEN);
    assert_eq!(s_ok, StatusCode::OK);
    assert_eq!(s_spoof, StatusCode::FORBIDDEN);
    assert_eq!(s_bad_proto, StatusCode::BAD_REQUEST);
    assert!(
        !confirmed_before_valid.load(AtomicOrdering::SeqCst),
        "mismatched-scheme or visitor HEAD /v1/tunnel must never confirm publication"
    );
    assert_eq!(s_confirm, StatusCode::NO_CONTENT);
    assert!(confirmed.load(AtomicOrdering::SeqCst));

    let _ = shutdown_tx.send(true);
    let _ = tunnel.await;
    let _ = stop_srv_tx.send(());
}

#[tokio::test]
async fn pre_publish_settings_gate_rejects_non_8441_peer_without_evicting_incumbent() {
    let dir = tempfile::tempdir().unwrap();
    let (server_addr, control_origin, stop_server, server_task) = start_tunnel_server(dir.path(), None).await;
    let key = generate_channel_key().unwrap();
    let reg = register_channel(&control_origin, &key, None).await.unwrap();
    let host = origin_host_port(&reg.origin);

    // Connect a healthy incumbent App tunnel.
    let (conn_tx, conn_rx) = oneshot::channel();
    let (shut_tx, shut_rx) = watch::channel(false);
    let incumbent = tokio::spawn({
        let ctrl = control_origin.clone();
        let orig = reg.origin.clone();
        let k = key.clone();
        async move {
            run_tunnel_session(
                &ctrl,
                &k,
                &orig,
                channel_router("healthy-incumbent", None),
                move || {
                    let _ = conn_tx.send(());
                },
                shut_rx,
            )
            .await
        }
    });
    conn_rx.await.unwrap();

    // Connect a second H2 server WITHOUT `enable_connect_protocol()` (still answering /healthz 200).
    let mut ws_req = format!("ws://{server_addr}/v1/tunnel")
        .into_client_request()
        .unwrap();
    ws_req.headers_mut().insert(
        header::AUTHORIZATION,
        HeaderValue::from_str(&format!("Bearer {key}")).unwrap(),
    );
    let (ws, resp) = tokio_tungstenite::connect_async(ws_req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::SWITCHING_PROTOCOLS);
    let (ws_io, _ws_state) = WsIo::new(ws);
    let no_8441_router = Router::new().route("/healthz", get(|| async { "ok" }));
    let h2_srv = hyper::server::conn::http2::Builder::new(TokioExecutor::new()).serve_connection(
        TokioIo::new(ws_io),
        hyper_util::service::TowerToHyperService::new(no_8441_router),
    );
    // Tunnel must reject this peer right after GET /healthz because ENABLE_CONNECT_PROTOCOL=0.
    let _ = time::timeout(Duration::from_secs(3), h2_srv)
        .await
        .expect("tunnel must close non-8441 peer promptly");

    // Incumbent must STILL be alive and serving visitors without receiving 4409!
    assert!(!incumbent.is_finished());
    let (st, _, body) = visitor_http_get(server_addr, &host, "/whoami", &[]).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(body, "healthy-incumbent");

    let _ = shut_tx.send(true);
    incumbent.await.unwrap().unwrap();
    let _ = stop_server.send(());
    server_task.await.unwrap().unwrap();
}

#[tokio::test]
async fn ws_tunnel_closes_with_1003_on_text_1009_on_oversized_and_1001_on_shutdown() {
    async fn expect_close(
        mut ws: tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
        expected: u16,
    ) {
        let code = time::timeout(Duration::from_secs(3), async {
            while let Some(item) = ws.next().await {
                let message = item.unwrap_or_else(|err| panic!("reading close {expected}: {err:?}"));
                if let WsMessage::Close(frame) = message {
                    return frame.map(|frame| u16::from(frame.code));
                }
            }
            None
        }).await.unwrap();
        assert_eq!(code, Some(expected));
    }

    let dir = tempfile::tempdir().unwrap();
    let (server_addr, control_origin, stop_server, server_task) = start_tunnel_server(dir.path(), None).await;
    let key = generate_channel_key().unwrap();
    let _reg = register_channel(&control_origin, &key, None).await.unwrap();

    let open_ws = || async {
        let mut req = format!("ws://{server_addr}/v1/tunnel")
            .into_client_request()
            .unwrap();
        req.headers_mut().insert(
            header::AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {key}")).unwrap(),
        );
        req.headers_mut().insert(header::CONNECTION, HeaderValue::from_static("keep-alive,\tUpgrade"));
        let (ws, resp) = tokio_tungstenite::connect_async(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::SWITCHING_PROTOCOLS);
        ws
    };

    // 1. Text frame -> 1003 Unsupported Data.
    let mut ws_text = open_ws().await;
    ws_text.send(WsMessage::Text("illegal".into())).await.unwrap();
    expect_close(ws_text, WS_CLOSE_UNSUPPORTED_DATA).await;

    // 2. Oversized >64 KiB binary message -> 1009 Message Too Big.
    let mut ws_big = open_ws().await;
    ws_big
        .send(WsMessage::Binary(vec![0u8; WS_MAX_MESSAGE_BYTES + 1024].into()))
        .await.unwrap();
    expect_close(ws_big, WS_CLOSE_MESSAGE_TOO_BIG).await;

    // Two valid frames are still subject to the same message limit.
    use tokio_tungstenite::tungstenite::protocol::frame::{coding::{Data, OpCode}, Frame};
    let mut fragmented = open_ws().await;
    for (opcode, size, last) in [(Data::Binary, WS_MAX_MESSAGE_BYTES, false), (Data::Continue, 1, true)] {
        let frame = Frame::message(vec![0; size], OpCode::Data(opcode), last);
        fragmented.send(WsMessage::Frame(frame)).await.unwrap();
    }
    expect_close(fragmented, WS_CLOSE_MESSAGE_TOO_BIG).await;

    // 3. Tunnel shutdown closes an open tunnel with 1001 Going Away.
    let ws_shut = open_ws().await;
    let _ = stop_server.send(());
    expect_close(ws_shut, u16::from(CloseCode::Away)).await;
    server_task.await.unwrap().unwrap();
}

#[tokio::test]
async fn local_operator_revoke_works_online_and_offline() {
    let dir = tempfile::tempdir().unwrap();
    let (server_addr, control_origin, stop_server, server_task) = start_tunnel_server(dir.path(), None).await;

    let key_a = generate_channel_key().unwrap();
    let reg_a = register_channel(&control_origin, &key_a, None).await.unwrap();
    let id_a = origin_id(&reg_a.origin);
    let host_a = origin_host_port(&reg_a.origin);

    let key_b = generate_channel_key().unwrap();
    let reg_b = register_channel(&control_origin, &key_b, None).await.unwrap();
    let id_b = origin_id(&reg_b.origin);

    let (conn_tx, conn_rx) = oneshot::channel();
    let (_shut_tx, shut_rx) = watch::channel(false);
    let tunnel_a = tokio::spawn({
        let ctrl = control_origin.clone();
        let orig = reg_a.origin.clone();
        let k = key_a.clone();
        async move {
            run_tunnel_session(
                &ctrl,
                &k,
                &orig,
                channel_router("to-revoke", None),
                move || {
                    let _ = conn_tx.send(());
                },
                shut_rx,
            )
            .await
        }
    });
    conn_rx.await.unwrap();

    // Online revoke by full origin immediately tombstones channel A and drops its live tunnel.
    assert_eq!(
        revoke_channel(dir.path(), &reg_a.origin).await.unwrap(),
        RevokeOutcome::Revoked(id_a.clone())
    );
    assert_eq!(
        revoke_channel(dir.path(), &id_a).await.unwrap(),
        RevokeOutcome::AlreadyRetired(id_a.clone())
    );
    let _ = time::timeout(Duration::from_secs(3), tunnel_a)
        .await
        .expect("online revoke must drop live tunnel promptly");
    let (st, _, _) = visitor_http_get(server_addr, &host_a, "/whoami", &[]).await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    assert!(matches!(
        register_channel(&control_origin, &key_a, None).await,
        Err(TunnelError::Retired)
    ));

    // Offline revoke after the server stops acquires relay.lock and tombstones channel B.
    let _ = stop_server.send(());
    server_task.await.unwrap().unwrap();
    assert_eq!(
        revoke_channel(dir.path(), &id_b).await.unwrap(),
        RevokeOutcome::Revoked(id_b.clone())
    );
    let missing = allocate_channel_id(|_| Ok(true)).unwrap();
    assert_eq!(
        revoke_channel(dir.path(), &missing).await.unwrap(),
        RevokeOutcome::NotFound(missing)
    );

    // Restart the server: channel B stays permanently retired (410 retired).
    let (_addr2, ctrl2, stop2, task2) = start_tunnel_server(dir.path(), None).await;
    assert!(matches!(
        register_channel(&ctrl2, &key_b, None).await,
        Err(TunnelError::Retired)
    ));
    let _ = stop2.send(());
    task2.await.unwrap().unwrap();
}

#[tokio::test]
async fn large_streaming_upload_and_download_across_h2_flow_control_window() {
    let dir = tempfile::tempdir().unwrap();
    let (server_addr, control_origin, stop_server, server_task) = start_tunnel_server(dir.path(), None).await;

    // 512 KiB > H2_INITIAL_STREAM_WINDOW (256 KiB), exercising RFC 9113 flow-control refill.
    let payload: Vec<u8> = (0..(512 * 1024)).map(|i| (i % 251) as u8).collect();
    let expected_download = Bytes::from(payload.clone());
    let router = Router::new()
        .route("/healthz", get(|| async { crate::domain::HEALTH_MARKER }))
        .route(
            "/blob",
            get({
                let blob = expected_download.clone();
                move || {
                    let blob = blob.clone();
                    async move { blob }
                }
            }),
        )
        .route("/echo-bytes", post(|body: Bytes| async move { body }));

    let key = generate_channel_key().unwrap();
    let reg = register_channel(&control_origin, &key, None).await.unwrap();
    let (connected_tx, connected_rx) = oneshot::channel();
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let tunnel = tokio::spawn({
        let ctrl = control_origin.clone();
        let origin = reg.origin.clone();
        let k = key.clone();
        async move {
            run_tunnel_session(
                &ctrl,
                &k,
                &origin,
                router,
                move || {
                    let _ = connected_tx.send(());
                },
                shutdown_rx,
            )
            .await
        }
    });
    connected_rx.await.unwrap();

    let host = origin_host_port(&reg.origin);
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();

    let dl = client
        .get(format!("http://{server_addr}/blob"))
        .header(header::HOST, &host)
        .send()
        .await
        .unwrap();
    assert_eq!(dl.status(), StatusCode::OK);
    let dl_bytes = dl.bytes().await.unwrap();
    assert_eq!(dl_bytes.as_ref(), payload.as_slice());

    let ul = client
        .post(format!("http://{server_addr}/echo-bytes"))
        .header(header::HOST, &host)
        .body(payload.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(ul.status(), StatusCode::OK);
    let ul_bytes = ul.bytes().await.unwrap();
    assert_eq!(ul_bytes.as_ref(), payload.as_slice());

    let _ = shutdown_tx.send(true);
    tunnel.await.unwrap().unwrap();
    let _ = stop_server.send(());
    server_task.await.unwrap().unwrap();
}

#[tokio::test]
async fn rate_limit_runs_before_join_key_emits_retry_after_and_max_tunnels_enforces_capacity() {
    // Rate limit (limit=2) MUST run before joinKey/auth checks and return Retry-After.
    let dir = tempfile::tempdir().unwrap();
    let (_server_addr, control_origin, stop_server, server_task) =
        start_tunnel_server_configured(0, dir.path(), Some("secret-join"), Vec::new(), Some(1), Some(3))
            .await;

    // 1 wrong joinKey guess consumes 1 of the 3 per-IP registration slots!
    assert!(matches!(
        register_channel(&control_origin, &generate_channel_key().unwrap(), Some("wrong")).await,
        Err(TunnelError::InvalidJoinKey)
    ));
    // 2 valid registrations consume the remaining 2 slots.
    let mut regs = Vec::new();
    for _ in 0..2 {
        let key = generate_channel_key().unwrap();
        let reg = register_channel(&control_origin, &key, Some("secret-join"))
            .await
            .unwrap();
        regs.push((reg, key));
    }
    // 4th attempt — EVEN WITH WRONG JOIN KEY — MUST hit 429 with valid Retry-After!
    let extra_err = register_channel(
        &control_origin,
        &generate_channel_key().unwrap(),
        Some("wrong-again"),
    )
    .await
    .unwrap_err();
    match extra_err {
        TunnelError::RateLimited(Some(wait)) => {
            assert!(wait >= Duration::from_secs(1) && wait <= MAX_RETRY_AFTER);
        }
        other => panic!("expected RateLimited(Some(Retry-After)), got {other:?}"),
    }

    // Tunnel 1 succeeds; tunnel 2 hits max_tunnels = 1 with CapacityFull(Some(Retry-After)).
    let (conn1_tx, conn1_rx) = oneshot::channel();
    let (shut1_tx, shut1_rx) = watch::channel(false);
    let t1 = tokio::spawn({
        let ctrl = control_origin.clone();
        let key1 = regs[0].1.clone();
        let orig1 = regs[0].0.origin.clone();
        async move {
            run_tunnel_session(
                &ctrl,
                &key1,
                &orig1,
                channel_router("cap-1", None),
                move || {
                    let _ = conn1_tx.send(());
                },
                shut1_rx,
            )
            .await
        }
    });
    conn1_rx.await.unwrap();

    let (_keep_tx2, shut2_rx) = watch::channel(false);
    let cap_err = run_tunnel_session(
        &control_origin,
        &regs[1].1,
        &regs[1].0.origin,
        channel_router("cap-2", None),
        || {},
        shut2_rx,
    )
    .await
    .unwrap_err();
    assert!(
        matches!(cap_err, TunnelError::CapacityFull(Some(wait)) if wait >= Duration::from_secs(1)),
        "expected CapacityFull(Some(Retry-After)), got {cap_err:?}"
    );

    let _ = shut1_tx.send(true);
    t1.await.unwrap().unwrap();
    let _ = stop_server.send(());
    server_task.await.unwrap().unwrap();
}

#[tokio::test]
async fn stalled_connect_error_body_respects_shutdown_and_timeout() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (stop_srv_tx, mut stop_srv_rx) = watch::channel(false);
    tokio::spawn(async move {
        loop {
            tokio::select! {
                biased;
                _ = wait_flag(&mut stop_srv_rx) => break,
                accepted = listener.accept() => {
                    let Ok((mut socket, _)) = accepted else { break };
                    let mut hold = stop_srv_rx.clone();
                    tokio::spawn(async move {
                        let mut buf = [0u8; 1024];
                        let _ = socket.read(&mut buf).await;
                        let _ = socket
                            .write_all(b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 100\r\n\r\n")
                            .await;
                        wait_flag(&mut hold).await;
                    });
                }
            }
        }
    });

    let server = format!("http://127.0.0.1:{}", addr.port());
    let id = allocate_channel_id(|_| Ok(true)).unwrap();
    let key = generate_channel_key().unwrap();
    let origin = format!("http://{id}.localhost:{}", addr.port());

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let task = tokio::spawn({
        let srv1 = server.clone();
        let key1 = key.clone();
        let orig1 = origin.clone();
        async move {
            run_tunnel_session_with_timings(
                &srv1,
                &key1,
                &orig1,
                channel_router("stall", None),
                || {},
                shutdown_rx,
                Duration::from_secs(25),
                Duration::from_secs(15),
                Duration::from_secs(10),
            )
            .await
        }
    });
    time::sleep(Duration::from_millis(80)).await;
    let _ = shutdown_tx.send(true);
    let res = time::timeout(Duration::from_millis(800), task)
        .await
        .expect("shutdown must cancel stalled connect error body immediately")
        .unwrap();
    assert!(res.is_ok());

    let (_keep_tx, shutdown_rx2) = watch::channel(false);
    let started = Instant::now();
    let err = run_tunnel_session_with_timings(
        &server,
        &key,
        &origin,
        channel_router("stall", None),
        || {},
        shutdown_rx2,
        Duration::from_secs(25),
        Duration::from_secs(15),
        Duration::from_millis(120),
    )
    .await
    .unwrap_err();
    assert!(matches!(err, TunnelError::Transport(_)));
    assert!(started.elapsed() < Duration::from_secs(2));

    let _ = stop_srv_tx.send(true);
}

#[tokio::test]
async fn pong_timeout_fires_at_exact_pong_deadline_before_next_ping_tick() {
    let id = allocate_channel_id(|_| Ok(true)).unwrap();
    let key = generate_channel_key().unwrap();

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let control_origin = format!("http://127.0.0.1:{}", addr.port());
    let visitor_origin = format!("http://{id}.localhost:{}", addr.port());
    let control_host = format!("127.0.0.1:{}", addr.port());

    let (freeze_tx, freeze_rx) = watch::channel(false);
    let (hold_tx, hold_rx) = watch::channel(false);
    let app = Router::new().fallback({
        let freeze_for_app = freeze_rx.clone();
        let hold_for_app = hold_rx.clone();
        move |request: Request| {
            let mut freeze = freeze_for_app.clone();
            let mut hold = hold_for_app.clone();
            let ctrl_host = control_host.clone();
            async move {
                let (response, upgrade) = tunnel_upgrade(request).unwrap();
                tokio::spawn(async move {
                    // Use raw `h2::client` (not `hyper`, which spawns the h2 driver onto
                    // `TokioExecutor`) so stopping polling `conn` genuinely stops PONG replies.
                    let (ws_io, _ws_state) = WsIo::new(tunnel_socket(upgrade.await.unwrap()).await);
                    let Ok((sender, mut conn)) =
                        h2::client::Builder::new().handshake::<_, Bytes>(ws_io).await
                    else {
                        return;
                    };
                    let confirm_req = axum::http::Request::builder()
                        .method(Method::HEAD)
                        .uri(format!("http://{ctrl_host}/v1/tunnel"))
                        .body(())
                        .unwrap();
                    let send_confirm = async {
                        if let Ok(mut ready) = sender.ready().await {
                            if let Ok((resp_fut, _)) = ready.send_request(confirm_req, true) {
                                let _ = resp_fut.await;
                            }
                        }
                    };
                    tokio::pin!(send_confirm);
                    tokio::select! {
                        biased;
                        _ = wait_flag(&mut freeze) => {}
                        _ = &mut conn => return,
                        _ = &mut send_confirm => {
                            tokio::select! {
                                biased;
                                _ = wait_flag(&mut freeze) => {}
                                _ = &mut conn => return,
                            }
                        }
                    }
                    wait_flag(&mut hold).await;
                });
                response
            }
        }
    });
    let (stop_srv_tx, stop_srv_rx) = oneshot::channel::<()>();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async {
                let _ = stop_srv_rx.await;
            })
            .await;
    });

    let ping_interval = Duration::from_millis(500);
    let pong_timeout = Duration::from_millis(100);
    let (connected_tx, connected_rx) = oneshot::channel();
    let (_keep_tx, shutdown_rx) = watch::channel(false);
    let started = Instant::now();
    let tunnel = tokio::spawn(async move {
        run_tunnel_session_with_timings(
            &control_origin,
            &key,
            &visitor_origin,
            channel_router("ping-test", None),
            move || {
                let _ = connected_tx.send(());
            },
            shutdown_rx,
            ping_interval,
            pong_timeout,
            Duration::from_secs(5),
        )
        .await
    });
    connected_rx.await.unwrap();
    let _ = freeze_tx.send(true);

    let err = time::timeout(Duration::from_millis(950), tunnel)
        .await
        .expect("pong timeout must fire before a second ping_interval elapses")
        .unwrap()
        .unwrap_err();
    let elapsed = started.elapsed();
    assert!(
        matches!(&err, TunnelError::Transport(_)),
        "expected transport keepalive error, got {err:?}"
    );
    assert!(
        elapsed >= Duration::from_millis(500) && elapsed < Duration::from_millis(950),
        "expected timeout near ping_interval + pong_timeout (600ms), got {elapsed:?}"
    );

    let _ = hold_tx.send(true);
    let _ = stop_srv_tx.send(());
}

#[tokio::test]
async fn stalled_tunnel_h2_handshake_exits_promptly_on_server_shutdown() {
    let dir = tempfile::tempdir().unwrap();
    let (server_addr, control_origin, stop_server, server_task) = start_tunnel_server(dir.path(), None).await;
    let key = generate_channel_key().unwrap();
    let _reg = register_channel(&control_origin, &key, None).await.unwrap();

    let mut ws_req = format!("ws://{server_addr}/v1/tunnel")
        .into_client_request()
        .unwrap();
    ws_req.headers_mut().insert(
        header::AUTHORIZATION,
        HeaderValue::from_str(&format!("Bearer {key}")).unwrap(),
    );
    let (_stalled_ws, resp) = tokio_tungstenite::connect_async(ws_req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::SWITCHING_PROTOCOLS);

    let _ = stop_server.send(());
    time::timeout(Duration::from_secs(2), server_task)
        .await
        .expect("tunnel shutdown must cancel stalled h2 handshakes promptly")
        .unwrap()
        .unwrap();
}

#[test]
fn parse_trusted_proxies_canonicalizes_and_rejects_invalid_entries() {
    let parsed = parse_trusted_proxies(" ::1 , ::ffff:127.0.0.1 , 127.0.0.1 , ::ffff:10.0.0.2 ")
        .unwrap();
    assert_eq!(
        parsed,
        vec![
            "10.0.0.2".parse::<IpAddr>().unwrap(),
            "127.0.0.1".parse::<IpAddr>().unwrap(),
            "::1".parse::<IpAddr>().unwrap(),
        ]
    );

    for invalid in [
        "",
        "   ",
        "127.0.0.1,",
        ",127.0.0.1",
        "127.0.0.1,,::1",
        "*",
        "10.0.0.0/8",
        "localhost",
        "127.0.0.1:8080",
        "[::1]",
        "0.0.0.0",
        "::",
        "::ffff:0.0.0.0",
    ] {
        assert!(
            parse_trusted_proxies(invalid).is_err(),
            "expected parse_trusted_proxies to reject {invalid:?}"
        );
    }

    let bad_cfg = TunnelConfig {
        channel_domain: "example.com".into(),
        control_host: "tunnel.example.com".into(),
        public_scheme: "https".into(),
        public_port: None,
        join_key: None,
        trusted_proxies: vec!["::ffff:0.0.0.0".parse().unwrap()],
        max_tunnels: None,
        register_rate_per_minute: None,
        web_dir: None,
        asset_base: None,
        links: Vec::new(),
        offline_page: None,
    };
    assert!(bad_cfg.validated().is_err());

    let bad_max = TunnelConfig {
        channel_domain: "example.com".into(),
        control_host: "tunnel.example.com".into(),
        public_scheme: "https".into(),
        public_port: None,
        join_key: None,
        trusted_proxies: Vec::new(),
        max_tunnels: Some(0),
        register_rate_per_minute: None,
        web_dir: None,
        asset_base: None,
        links: Vec::new(),
        offline_page: None,
    };
    assert!(bad_max.validated().is_err());

    let bad_rate = TunnelConfig {
        channel_domain: "example.com".into(),
        control_host: "tunnel.example.com".into(),
        public_scheme: "https".into(),
        public_port: None,
        join_key: None,
        trusted_proxies: Vec::new(),
        max_tunnels: None,
        register_rate_per_minute: Some(0),
        web_dir: None,
        asset_base: None,
        links: Vec::new(),
        offline_page: None,
    };
    assert!(bad_rate.validated().is_err());
}

#[test]
fn registration_client_ip_extracts_rightmost_untrusted_and_handles_ipv4_mapped_ipv6() {
    let loopback_v4: SocketAddr = "127.0.0.1:50000".parse().unwrap();
    let loopback_v4_mapped: SocketAddr = "[::ffff:127.0.0.1]:50000".parse().unwrap();
    let untrusted_peer: SocketAddr = "198.51.100.55:44321".parse().unwrap();
    let untrusted_mapped_peer: SocketAddr = "[::ffff:198.51.100.55]:44321".parse().unwrap();
    let trusted = parse_trusted_proxies("127.0.0.1, 10.0.0.2").unwrap();

    let mut headers = HeaderMap::new();
    headers.insert("x-forwarded-for", HeaderValue::from_static("203.0.113.9"));
    assert_eq!(
        registration_client_ip(loopback_v4, &headers, &[]),
        "127.0.0.1".parse::<IpAddr>().unwrap()
    );
    assert_eq!(
        registration_client_ip(untrusted_mapped_peer, &headers, &[]),
        "198.51.100.55".parse::<IpAddr>().unwrap()
    );

    assert_eq!(
        registration_client_ip(untrusted_peer, &headers, &trusted),
        "198.51.100.55".parse::<IpAddr>().unwrap()
    );
    assert_eq!(
        registration_client_ip(untrusted_mapped_peer, &headers, &trusted),
        "198.51.100.55".parse::<IpAddr>().unwrap()
    );

    let mut spoofed = HeaderMap::new();
    spoofed.insert(
        "x-forwarded-for",
        HeaderValue::from_static("not-an-ip, 203.0.113.1, 198.51.100.7"),
    );
    assert_eq!(
        registration_client_ip(loopback_v4, &spoofed, &trusted),
        "198.51.100.7".parse::<IpAddr>().unwrap()
    );

    let mut multi = HeaderMap::new();
    multi.append(
        "x-forwarded-for",
        HeaderValue::from_static("203.0.113.1, ::ffff:198.51.100.7"),
    );
    multi.append(
        "x-forwarded-for",
        HeaderValue::from_static("::ffff:10.0.0.2, ::ffff:127.0.0.1"),
    );
    assert_eq!(
        registration_client_ip(loopback_v4_mapped, &multi, &trusted),
        "198.51.100.7".parse::<IpAddr>().unwrap()
    );

    for bad in [
        HeaderValue::from_static(""),
        HeaderValue::from_static("198.51.100.7, not-an-ip"),
        HeaderValue::from_static("198.51.100.7, "),
        HeaderValue::from_static("not-an-ip, 10.0.0.2"),
        HeaderValue::from_static("198.51.100.7, 0.0.0.0"),
        HeaderValue::from_static("198.51.100.7, ::"),
        HeaderValue::from_static("198.51.100.7, ::ffff:0.0.0.0"),
        HeaderValue::from_static("10.0.0.2, 127.0.0.1"),
        HeaderValue::from_bytes(b"198.51.100.7, \xff").unwrap(),
    ] {
        let mut h = HeaderMap::new();
        h.insert("x-forwarded-for", bad);
        assert_eq!(
            registration_client_ip(loopback_v4_mapped, &h, &trusted),
            "127.0.0.1".parse::<IpAddr>().unwrap()
        );
    }

    assert_eq!(
        registration_client_ip(loopback_v4_mapped, &HeaderMap::new(), &trusted),
        "127.0.0.1".parse::<IpAddr>().unwrap()
    );
}

#[tokio::test]
async fn trusted_proxy_isolates_registration_buckets_and_untrusted_ignores_spoofed_xff() {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();

    let send_register = |control_origin: String, xff_headers: Vec<String>| {
        let client = client.clone();
        async move {
            let key = generate_channel_key().unwrap();
            let mut req = client
                .post(format!("{control_origin}/v1/channel"))
                .header(header::AUTHORIZATION, format!("Bearer {key}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body("{}");
            for xff in xff_headers {
                req = req.header("x-forwarded-for", xff);
            }
            req.send().await.unwrap().status()
        }
    };

    const TEST_RATE: u32 = 5;
    let dir_default = tempfile::tempdir().unwrap();
    let (_addr_default, origin_default, stop_default, task_default) =
        start_tunnel_server_configured(0, dir_default.path(), None, Vec::new(), None, Some(TEST_RATE))
            .await;
    for i in 0..TEST_RATE {
        assert_eq!(
            send_register(origin_default.clone(), vec![format!("198.51.100.{}", i + 1)]).await,
            StatusCode::CREATED
        );
    }
    assert_eq!(
        send_register(origin_default.clone(), vec!["198.51.100.200".into()]).await,
        StatusCode::TOO_MANY_REQUESTS
    );
    let _ = stop_default.send(());
    task_default.await.unwrap().unwrap();

    let dir_trusted = tempfile::tempdir().unwrap();
    let trusted = parse_trusted_proxies("::ffff:127.0.0.1, 10.0.0.2").unwrap();
    let (_addr_trusted, origin_trusted, stop_trusted, task_trusted) = start_tunnel_server_configured(
        0,
        dir_trusted.path(),
        None,
        trusted,
        None,
        Some(TEST_RATE),
    )
    .await;

    for _ in 0..TEST_RATE {
        assert_eq!(
            send_register(
                origin_trusted.clone(),
                vec![
                    "203.0.113.1, 198.51.100.10".into(),
                    "::ffff:10.0.0.2".into(),
                ],
            )
            .await,
            StatusCode::CREATED
        );
    }
    assert_eq!(
        send_register(
            origin_trusted.clone(),
            vec![
                "203.0.113.99, ::ffff:198.51.100.10".into(),
                "10.0.0.2".into(),
            ],
        )
        .await,
        StatusCode::TOO_MANY_REQUESTS
    );
    assert_eq!(
        send_register(
            origin_trusted.clone(),
            vec!["203.0.113.1".into(), "198.51.100.20".into()],
        )
        .await,
        StatusCode::CREATED
    );
    for _ in 0..TEST_RATE {
        assert_eq!(
            send_register(
                origin_trusted.clone(),
                vec!["198.51.100.99, bad-hop".into()],
            )
            .await,
            StatusCode::CREATED
        );
    }
    assert_eq!(
        send_register(
            origin_trusted.clone(),
            vec!["198.51.100.88, bad-hop".into()],
        )
        .await,
        StatusCode::TOO_MANY_REQUESTS
    );

    let _ = stop_trusted.send(());
    task_trusted.await.unwrap().unwrap();
}

#[tokio::test]
async fn slow_visitors_never_hol_block_tunnel_and_permit_cap_is_isolated_per_channel() {
    use tokio::io::AsyncWriteExt;

    let _ = rustls::crypto::ring::default_provider().install_default();
    let dir = tempfile::tempdir().unwrap();
    let (server_addr, control_origin, stop_server, server_task) = start_tunnel_server(dir.path(), None).await;

    let big_blob = Bytes::from(vec![b'x'; 512 * 1024]);
    let make_router = |tag: &'static str, blob: Bytes| {
        Router::new()
            .route("/healthz", get(|| async { crate::domain::HEALTH_MARKER }))
            .route("/whoami", get(move || async move { tag }))
            .route(
                "/big",
                get(move || {
                    let blob = blob.clone();
                    async move { blob }
                }),
            )
    };

    let key_a = generate_channel_key().unwrap();
    let reg_a = register_channel(&control_origin, &key_a, None).await.unwrap();
    let (conn_a_tx, conn_a_rx) = oneshot::channel();
    let (shut_a_tx, shut_a_rx) = watch::channel(false);
    let tunnel_a = tokio::spawn({
        let ctrl = control_origin.clone();
        let key = key_a.clone();
        let origin = reg_a.origin.clone();
        let router = make_router("channel-a", big_blob.clone());
        async move {
            run_tunnel_session(
                &ctrl,
                &key,
                &origin,
                router,
                move || {
                    let _ = conn_a_tx.send(());
                },
                shut_a_rx,
            )
            .await
        }
    });
    conn_a_rx.await.unwrap();

    let key_b = generate_channel_key().unwrap();
    let reg_b = register_channel(&control_origin, &key_b, None).await.unwrap();
    let (conn_b_tx, conn_b_rx) = oneshot::channel();
    let (shut_b_tx, shut_b_rx) = watch::channel(false);
    let tunnel_b = tokio::spawn({
        let ctrl = control_origin.clone();
        let key = key_b.clone();
        let origin = reg_b.origin.clone();
        let router = make_router("channel-b", big_blob);
        async move {
            run_tunnel_session(
                &ctrl,
                &key,
                &origin,
                router,
                move || {
                    let _ = conn_b_tx.send(());
                },
                shut_b_rx,
            )
            .await
        }
    });
    conn_b_rx.await.unwrap();

    let host_a = origin_host_port(&reg_a.origin);
    let host_b = origin_host_port(&reg_b.origin);

    let mut stalled_big = Vec::new();
    for _ in 0..16 {
        let mut sock = tokio::net::TcpStream::connect(server_addr).await.unwrap();
        let req = format!("GET /big HTTP/1.1\r\nHost: {host_a}\r\nConnection: close\r\n\r\n");
        sock.write_all(req.as_bytes()).await.unwrap();
        stalled_big.push(sock);
    }
    time::sleep(Duration::from_millis(80)).await;

    let (s_a, _, body_a) = time::timeout(
        Duration::from_secs(2),
        visitor_http_get(server_addr, &host_a, "/whoami", &[]),
    )
    .await
    .expect("stalled readers must not head-of-line block healthy streams on the same tunnel");
    assert_eq!(s_a, StatusCode::OK);
    assert_eq!(body_a, "channel-a");

    let (s_b, _, body_b) = time::timeout(
        Duration::from_secs(2),
        visitor_http_get(server_addr, &host_b, "/whoami", &[]),
    )
    .await
    .expect("sibling channel must remain unaffected");
    assert_eq!(s_b, StatusCode::OK);
    assert_eq!(body_b, "channel-b");
    drop(stalled_big);

    let _ = shut_a_tx.send(true);
    let _ = shut_b_tx.send(true);
    tunnel_a.await.unwrap().unwrap();
    tunnel_b.await.unwrap().unwrap();
    let _ = stop_server.send(());
    server_task.await.unwrap().unwrap();
}

#[tokio::test]
async fn a_stopped_response_window_preserves_channel_progress_and_returns_its_permit() {
    use futures_util::stream;
    use std::convert::Infallible;

    let server_dir = tempfile::tempdir().unwrap();
    let domain_dir = tempfile::tempdir().unwrap();
    let permits = Arc::new(std::sync::OnceLock::new());
    let (pause, paused, resume) = AsyncTestBarrier::new();
    let hooks = TestHooks {
        visitor_permits: Some(permits.clone()),
        before_visitor_body: Some(pause),
        skip_operator_ipc: true,
        ..Default::default()
    };
    let (addr, control, stop_server, server_task) =
        start_tunnel_server_with_hooks(server_dir.path(), hooks).await;
    assert!(addr.ip().is_loopback());
    let key = generate_channel_key().unwrap();
    let reg = register_channel(&control, &key, None).await.unwrap();
    let host = origin_host_port(&reg.origin);
    let domain = crate::domain::Domain::open(
        domain_dir.path(), Some("test-owner"), "http://127.0.0.1:8787".into(),
        Some(reg.origin.clone()), vec![],
    ).unwrap();

    // One DATA window, then two small chunks. Hyper holds the second until
    // capacity returns; it cannot poll the third while that write is pending.
    let (polls, mut observed) = tokio::sync::mpsc::unbounded_channel();
    let router = domain.channel_router(Router::new().route("/held", get(move || {
        let polls = polls.clone();
        async move {
            let chunks = [H2_INITIAL_STREAM_WINDOW as usize, 1, 1];
            let body = stream::iter(chunks.into_iter().enumerate().map(move |(index, len)| {
                polls.send(index).unwrap();
                Ok::<_, Infallible>(Bytes::from(vec![b'x'; len]))
            }));
            Response::builder().header("x-test-hold-body", "1").body(Body::from_stream(body)).unwrap()
        }
    })));
    let (ready_tx, ready_rx) = oneshot::channel();
    let (stop, stopped) = watch::channel(false);
    let origin = reg.origin.clone();
    let tunnel = tokio::spawn(async move {
        run_tunnel_session(&control, &key, &origin, router, move || {
            let _ = ready_tx.send(());
        }, stopped).await
    });
    // The timeout is only a deadlock guard. No sleep or transfer rate
    // determines whether a response stalled.
    time::timeout(Duration::from_secs(15), async {
        ready_rx.await.unwrap();
        let permits = &permits.get().unwrap().bodies;
        let mut req = format!("ws://{addr}/channel").into_client_request().unwrap();
        req.headers_mut().insert(header::HOST, HeaderValue::from_str(&host).unwrap());
        req.headers_mut().insert(header::ORIGIN, HeaderValue::from_str(&reg.origin).unwrap());
        let (mut socket, _) = tokio_tungstenite::connect_async(req).await.unwrap();
        let join = serde_json::json!({"type":"join", "name":"Visitor",
            "major":piik_core::PRODUCT_VERSION.major, "minor":piik_core::PRODUCT_VERSION.minor});
        socket.send(WsMessage::Text(join.to_string().into())).await.unwrap();
        let welcome = socket.next().await.unwrap().unwrap().into_text().unwrap();
        assert_eq!(serde_json::from_str::<serde_json::Value>(&welcome).unwrap()["type"], "welcome");

        let slow = visitor_http_get(addr, &host, "/held", &[]);
        let check = async {
            paused.await.unwrap();
            assert_eq!(observed.recv().await, Some(0));
            assert_eq!(observed.recv().await, Some(1));
            assert_eq!(permits.available_permits(), H2_BODY_STREAMS as usize - 1);
            let (status, _, body) = visitor_http_get(addr, &host, "/healthz", &[]).await;
            assert_eq!(status, StatusCode::OK);
            assert_eq!(body, crate::domain::HEALTH_MARKER);

            // Omit ids to exercise a real directory turn on the existing socket.
            socket.send(WsMessage::Text(r#"{"type":"profiles","requestId":"directory"}"#.into())).await.unwrap();
            loop {
                match socket.next().await.unwrap().unwrap() {
                    WsMessage::Ping(_) => socket.flush().await.unwrap(),
                    WsMessage::Text(text) => {
                        let event: serde_json::Value = serde_json::from_str(&text).unwrap();
                        if event["type"] != "reply" { continue; }
                        assert_eq!(event["requestId"], "directory");
                        assert_eq!(event["result"]["type"], "profiles");
                        break;
                    }
                    _ => panic!("unexpected signaling frame"),
                }
            }
            assert!(matches!(observed.try_recv(), Err(tokio::sync::mpsc::error::TryRecvError::Empty)));
            resume.send(()).unwrap();
            assert_eq!(observed.recv().await, Some(2));
        };
        let ((status, _, body), ()) = tokio::join!(slow, check);
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body.as_bytes(), vec![b'x'; H2_INITIAL_STREAM_WINDOW as usize + 2]);
        drop(permits.acquire_many(H2_BODY_STREAMS).await.unwrap());
        socket.close(None).await.unwrap();
        drop(socket);
    }).await.expect("held HTTP body must not block signaling, healthy HTTP, or permit recovery");

    let _ = stop.send(true);
    tunnel.await.unwrap().unwrap();
    let _ = stop_server.send(());
    server_task.await.unwrap().unwrap();
}

#[test]
fn tunnel_storage_preserves_future_version_bytes_and_uses_wal_full() {
    let future_dir = tempfile::tempdir().unwrap();
    let db_path = future_dir.path().join("relay.sqlite");
    {
        let db = Connection::open(&db_path).unwrap();
        db.execute_batch("CREATE TABLE future_data(x INTEGER); PRAGMA user_version = 99;")
            .unwrap();
    }
    let before = std::fs::read(&db_path).unwrap();
    let err = Registry::open(future_dir.path()).err().unwrap();
    assert!(err.to_string().contains("unsupported_tunnel_storage_version"));
    assert_eq!(std::fs::read(&db_path).unwrap(), before);
    assert!(!future_dir.path().join("relay.sqlite-wal").exists());

    let fresh_dir = tempfile::tempdir().unwrap();
    let reg = Registry::open(fresh_dir.path()).unwrap();
    let journal: String = reg
        .storage
        .pragma_query_value(None, "journal_mode", |row| row.get(0))
        .unwrap();
    let sync: i64 = reg
        .storage
        .pragma_query_value(None, "synchronous", |row| row.get(0))
        .unwrap();
    assert_eq!(journal.to_ascii_lowercase(), "wal");
    assert_eq!(sync, 2);
}

#[test]
fn tunnel_rate_limit_collapses_ipv6_slash64_bounds_map_reclaims_and_caps_slash48() {
    let mut reg = RegisterRateLimiter::new();
    let config = TunnelConfig {
        channel_domain: "localhost".to_owned(),
        control_host: "127.0.0.1".to_owned(),
        public_scheme: "http".to_owned(),
        public_port: Some(8789),
        join_key: None,
        trusted_proxies: Vec::new(),
        max_tunnels: None,
        register_rate_per_minute: Some(1),
        web_dir: None,
        asset_base: None,
        links: Vec::new(),
        offline_page: None,
    };
    let start = Instant::now();

    let first_v6: IpAddr = "2001:db8:abcd:1::1".parse().unwrap();
    let sibling_v6: IpAddr = "2001:db8:abcd:1::ffff".parse().unwrap();
    assert!(reg
        .check_and_record(first_v6, &config, start)
        .is_ok());
    let limited = reg
        .check_and_record(sibling_v6, &config, start + Duration::from_secs(10))
        .unwrap_err();
    assert_eq!(limited, RegistrationLimit::Rate(Duration::from_secs(50)));
    assert_eq!(limited.into_response().status(), StatusCode::TOO_MANY_REQUESTS);

    // Fill the table to capacity at t=0 (all expire at t=60s).
    reg.registrations.entries.clear();
    reg.registrations.next_expiry = Some(start + MINUTE);
    for idx in 0..RATE_LIMIT_MAP_PRUNE_THRESHOLD {
        let ip = IpAddr::V4(std::net::Ipv4Addr::new(
            10,
            ((idx >> 16) & 0xff) as u8,
            ((idx >> 8) & 0xff) as u8,
            (idx & 0xff) as u8,
        ));
        reg.registrations.entries.insert(
            ip,
            Window {
                until: Some(start + MINUTE),
                used: 1,
            },
        );
    }

    let fresh_ip: IpAddr = "198.51.100.88".parse().unwrap();
    let full = reg
        .check_and_record(fresh_ip, &config, start + MINUTE - Duration::from_secs(1))
        .unwrap_err();
    assert_eq!(full, RegistrationLimit::TableFull(Duration::from_secs(1)));
    let response = full.into_response();
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    let delay = parse_retry_after(response.headers(), UNIX_EPOCH).unwrap();
    assert!((Duration::from_secs(1)..=Duration::from_secs(2)).contains(&delay));

    // Exact expiry reclaims immediately.
    assert!(reg
        .check_and_record(fresh_ip, &config, start + MINUTE)
        .is_ok());
    assert_eq!(reg.registrations.entries.len(), 1);

    // IPv6 /48 cap prevents rotating /64 subnets to grow primary table.
    let t_v6 = start + MINUTE + Duration::from_secs(1);
    let entries_before_v6 = reg.registrations.entries.len();
    for subnet in 0..IPV6_PREFIX48_LIMIT_MULTIPLIER {
        let ip: IpAddr = format!("2001:db8:cafe:{subnet:x}::1").parse().unwrap();
        assert!(reg
            .check_and_record(ip, &config, t_v6)
            .is_ok());
    }
    assert_eq!(
        reg.registrations.entries.len(),
        entries_before_v6 + IPV6_PREFIX48_LIMIT_MULTIPLIER as usize
    );
    let excess_subnet: IpAddr = format!("2001:db8:cafe:{:x}::1", IPV6_PREFIX48_LIMIT_MULTIPLIER)
        .parse()
        .unwrap();
    assert_eq!(
        reg.check_and_record(excess_subnet, &config, t_v6),
        Err(RegistrationLimit::Rate(MINUTE))
    );
    assert_eq!(
        reg.registrations.entries.len(),
        entries_before_v6 + IPV6_PREFIX48_LIMIT_MULTIPLIER as usize
    );

    let other_v6: IpAddr = "2001:db8:beef:0::1".parse().unwrap();
    assert!(reg
        .check_and_record(other_v6, &config, t_v6)
        .is_ok());
}

#[test]
fn full_registration_tables_preserve_existing_budgets() {
    let config = TunnelConfig::from_lookup(
        |key| (key == "PIIK_TUNNEL_DOMAIN").then(|| "example.test".into()),
        TunnelOverrides::default(),
    ).unwrap();
    let now = Instant::now();
    let known: IpAddr = "2001:db8:1::1".parse().unwrap();
    let fresh: IpAddr = "2001:db8:2::1".parse().unwrap();
    for (primary, aggregate) in [(1, 2), (2, 1)] {
        let mut reg = RegisterRateLimiter {
            registrations: RateLimitTable::new(primary),
            registrations_v6_48: RateLimitTable::new(aggregate),
        };
        reg.check_and_record(known, &config, now).unwrap();
        assert_eq!(reg.check_and_record(fresh, &config, now), Err(RegistrationLimit::TableFull(MINUTE)));
        assert_eq!(reg.registrations.entries.len(), 1);
        assert_eq!(reg.registrations_v6_48.entries.len(), 1);
        reg.check_and_record(known, &config, now).unwrap();
        assert_eq!(reg.registrations.entries[&normalize_rate_limit_key(known)].used, 2);
        assert_eq!(reg.registrations_v6_48.entries[&ipv6_prefix_48(known).unwrap()].used, 2);
        reg.check_and_record(fresh, &config, now + MINUTE).unwrap();
    }
}

#[tokio::test]
async fn tunnel_shutdown_drains_stalled_http_client_within_timeout() {
    use tokio::io::AsyncWriteExt;

    let dir = tempfile::tempdir().unwrap();
    let (addr, _ctrl, stop_tx, task) = start_tunnel_server(dir.path(), None).await;
    let mut stalled = tokio::net::TcpStream::connect(addr).await.unwrap();
    stalled
        .write_all(b"POST /v1/channel HTTP/1.1\r\n")
        .await
        .unwrap();
    let _ = stop_tx.send(());
    time::timeout(
        crate::web::HTTP_DRAIN_TIMEOUT + Duration::from_secs(2),
        task,
    )
    .await
    .expect("tunnel shutdown must retire stalled HTTP clients within HTTP_DRAIN_TIMEOUT")
    .unwrap()
    .unwrap();
}

async fn start_tunnel_server_with_hooks(
    data_dir: &FilePath,
    test_hooks: TestHooks,
) -> (
    SocketAddr,
    String,
    oneshot::Sender<()>,
    tokio::task::JoinHandle<Result<()>>,
) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    let control_origin = format!("http://127.0.0.1:{}", addr.port());
    let config = TunnelConfig {
        channel_domain: "localhost".into(),
        control_host: "127.0.0.1".into(),
        public_scheme: "http".into(),
        public_port: Some(addr.port()),
        join_key: None,
        trusted_proxies: Vec::new(),
        max_tunnels: None,
        register_rate_per_minute: None,
        web_dir: None,
        asset_base: None,
        links: Vec::new(),
        offline_page: None,
    };
    let dir = data_dir.to_path_buf();
    let (stop_tx, stop_rx) = oneshot::channel::<()>();
    let handle = tokio::spawn(async move {
        serve_with_hooks(
            listener,
            &dir,
            config,
            async {
                let _ = stop_rx.await;
            },
            test_hooks,
        )
        .await
    });
    (addr, control_origin, stop_tx, handle)
}

#[tokio::test]
async fn retire_during_handshake_prevents_tunnel_publication() {
    check_retirement_before_publish(false).await;
}

#[tokio::test]
async fn operator_revoke_during_handshake_prevents_tunnel_publication() {
    check_retirement_before_publish(true).await;
}

async fn check_retirement_before_publish(operator: bool) {
    let dir = tempfile::tempdir().unwrap();
    let (before_publish, entered_rx, release_tx) = AsyncTestBarrier::new();
    let (server_addr, control_origin, stop_server, server_task) = start_tunnel_server_with_hooks(
        dir.path(),
        TestHooks {
            before_publish: Some(before_publish),
            ..Default::default()
        },
    )
    .await;
    let key = generate_channel_key().unwrap();
    let reg = register_channel(&control_origin, &key, None).await.unwrap();
    let host = origin_host_port(&reg.origin);

    let (_tunnel_stop_tx, tunnel_stop_rx) = watch::channel(false);
    let confirmed = Arc::new(AtomicBool::new(false));
    let tunnel_task = tokio::spawn({
        let ctrl = control_origin.clone();
        let key = key.clone();
        let orig = reg.origin.clone();
        let confirmed = confirmed.clone();
        async move {
            run_tunnel_session(
                &ctrl,
                &key,
                &orig,
                channel_router("leaked", None),
                move || { confirmed.store(true, AtomicOrdering::SeqCst); },
                tunnel_stop_rx,
            )
            .await
        }
    });

    time::timeout(Duration::from_secs(3), entered_rx)
        .await
        .expect("tunnel must finish probe and hit pre-publish barrier")
        .unwrap();

    if operator {
        assert_eq!(revoke_channel(dir.path(), &reg.origin).await.unwrap(),
            RevokeOutcome::Revoked(origin_id(&reg.origin)));
    } else {
        retire_channel(&control_origin, &key).await.unwrap();
    }
    release_tx.send(()).expect("publish must still be waiting for retirement");
    let _ = time::timeout(Duration::from_secs(3), tunnel_task)
        .await
        .expect("retired tunnel must exit promptly after publish rejection")
        .unwrap();
    assert!(!confirmed.load(AtomicOrdering::SeqCst), "retired tunnel was confirmed");
    assert!(matches!(register_channel(&control_origin, &key, None).await, Err(TunnelError::Retired)));

    let (st, _, _) = visitor_http_get(server_addr, &host, "/whoami", &[]).await;
    assert_eq!(st, StatusCode::NOT_FOUND);

    let _ = stop_server.send(());
    time::timeout(Duration::from_secs(3), server_task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn tunnel_shutdown_drains_upgrade_and_blocking_tasks_for_immediate_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let (in_blocking, entered_rx, release_tx) = SyncTestBarrier::new();
    let (_server_addr, control_origin, stop_server, mut server_task) = start_tunnel_server_with_hooks(
        dir.path(),
        TestHooks {
            in_blocking: Some(in_blocking),
            ..Default::default()
        },
    )
    .await;
    let key = generate_channel_key().unwrap();

    let reg_task = tokio::spawn({
        let ctrl = control_origin.clone();
        let key = key.clone();
        async move { register_channel(&ctrl, &key, None).await }
    });
    tokio::task::spawn_blocking(move || entered_rx.recv_timeout(Duration::from_secs(3)))
        .await
        .unwrap()
        .expect("register request must enter run_blocking barrier");
    reg_task.abort();
    let _ = reg_task.await;

    let _ = stop_server.send(());
    assert!(
        time::timeout(Duration::from_millis(200), &mut server_task)
            .await
            .is_err(),
        "tunnel shutdown must wait while a run_blocking task still holds Registry"
    );

    let _ = release_tx.send(());
    time::timeout(Duration::from_secs(3), server_task)
        .await
        .expect("tunnel shutdown must finish once blocking task exits")
        .unwrap()
        .unwrap();

    let (before_publish, upgrade_entered_rx, upgrade_release_tx) = AsyncTestBarrier::new();
    let (_addr2, control2, stop2, task2) = start_tunnel_server_with_hooks(
        dir.path(),
        TestHooks {
            before_publish: Some(before_publish),
            ..Default::default()
        },
    )
    .await;
    let reg2 = register_channel(&control2, &key, None).await.unwrap();
    let (_tunnel_stop_tx, tunnel_stop_rx) = watch::channel(false);
    let tunnel_task = tokio::spawn({
        let ctrl = control2.clone();
        let key = key.clone();
        let orig = reg2.origin.clone();
        async move {
            run_tunnel_session(
                &ctrl,
                &key,
                &orig,
                channel_router("active", None),
                || {},
                tunnel_stop_rx,
            )
            .await
        }
    });
    time::timeout(Duration::from_secs(3), upgrade_entered_rx)
        .await
        .expect("upgraded tunnel must hit pre-publish barrier")
        .unwrap();

    let _ = stop2.send(());
    let _ = upgrade_release_tx.send(());
    time::timeout(Duration::from_secs(3), task2)
        .await
        .expect("tunnel shutdown must finish once upgraded tunnel exits")
        .unwrap()
        .unwrap();
    let _ = time::timeout(Duration::from_secs(3), tunnel_task).await;

    // Immediately reopen the exact same data directory with zero delay.
    let (_addr3, control3, stop3, task3) = start_tunnel_server(dir.path(), None).await;
    let reg3 = register_channel(&control3, &key, None).await.unwrap();
    assert_eq!(origin_id(&reg3.origin), origin_id(&reg2.origin));

    let _ = stop3.send(());
    time::timeout(Duration::from_secs(3), task3)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}

#[test]
fn only_backup_writes_wait_for_the_writer() {
    for path in ["/channel/backup", "/channel/rooms/backup", "/channel/rooms/a%20b/backup"] {
        assert!(backup_submission(&Method::PUT, path));
        assert!(!backup_submission(&Method::GET, path));
        assert!(!backup_submission(&Method::POST, path));
    }
    assert!(backup_submission(&Method::POST, "/channel/rooms/copy"));
    for path in ["/channel/rooms/copy", "/channel/rooms/a/b/backup", "/channel/rooms/a%2Fb/backup", "/other/backup"] {
        assert!(!backup_submission(&Method::PUT, path));
    }
}

#[tokio::test]
async fn tunnel_slow_streaming_upload_exceeds_header_timeout_and_stalled_upload_times_out() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let dir = tempfile::tempdir().unwrap();
    let slot = Arc::new(std::sync::OnceLock::new());
    let (server_addr, control_origin, stop_server, server_task) = start_tunnel_server_with_hooks(
        dir.path(),
        TestHooks {
            visitor_permits: Some(slot.clone()),
            upstream_header_timeout: Some(Duration::from_millis(250)),
            writer_reply_timeout: Some(Duration::from_secs(1)),
            upload_idle_timeout: Some(Duration::from_millis(350)),
            ..Default::default()
        },
    )
    .await;
    let key = generate_channel_key().unwrap();
    let reg = register_channel(&control_origin, &key, None).await.unwrap();

    let (ready_tx, ready_rx) = oneshot::channel::<()>();
    let ready_slot = Arc::new(StdMutex::new(Some(ready_tx)));
    let (tunnel_stop_tx, tunnel_stop_rx) = watch::channel(false);
    async fn delayed_reply(body: Body) -> StatusCode {
        axum::body::to_bytes(body, 1024).await.unwrap();
        time::sleep(Duration::from_millis(500)).await;
        StatusCode::CONFLICT
    }
    let upload_router = Router::new()
        .route("/channel/backup", get(delayed_reply).put(delayed_reply))
        .route("/channel/rooms/copy", post(delayed_reply))
        .route("/channel/rooms/backup", axum::routing::put(|body: Body| async move {
            axum::body::to_bytes(body, 1024).await.unwrap();
            std::future::pending::<StatusCode>().await
        }))
        .route("/healthz", get(|| async { crate::domain::HEALTH_MARKER }))
        .route("/whoami", get(|| async { "ok" }))
        .route(
            "/upload",
            axum::routing::put(|body: Body| async move {
                match axum::body::to_bytes(body, 1024 * 1024).await {
                    Ok(bytes) => (StatusCode::OK, bytes.len().to_string()).into_response(),
                    Err(_) => StatusCode::BAD_REQUEST.into_response(),
                }
            }),
        );
    let tunnel_task = tokio::spawn({
        let ctrl = control_origin.clone();
        let key = key.clone();
        let origin = reg.origin.clone();
        async move {
            let slot = ready_slot.clone();
            run_tunnel_session(
                &ctrl,
                &key,
                &origin,
                upload_router,
                move || {
                    if let Some(tx) = slot.lock().unwrap().take() {
                        let _ = tx.send(());
                    }
                },
                tunnel_stop_rx,
            )
            .await
        }
    });
    time::timeout(Duration::from_secs(3), ready_rx)
        .await
        .expect("tunnel must become ready")
        .unwrap();

    let host_header = origin_host_port(&reg.origin);

    // 1. Slow-but-steady upload spanning ~500ms (> 250ms upstream_header_timeout) must succeed.
    let mut slow_client = tokio::net::TcpStream::connect(server_addr).await.unwrap();
    slow_client
        .write_all(
            format!(
                "PUT /upload HTTP/1.1\r\nHost: {host_header}\r\nContent-Length: 5120\r\nConnection: close\r\n\r\n"
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    let chunk = vec![b'a'; 1024];
    for i in 0..5 {
        if i > 0 {
            time::sleep(Duration::from_millis(120)).await;
        }
        slow_client.write_all(&chunk).await.unwrap();
    }
    let mut slow_reply = String::new();
    time::timeout(Duration::from_secs(3), slow_client.read_to_string(&mut slow_reply))
        .await
        .expect("slow steady upload must complete")
        .unwrap();
    assert!(
        slow_reply.starts_with("HTTP/1.1 200") && slow_reply.ends_with("5120"),
        "expected 200 OK with 5120 body bytes, got: {slow_reply:?}"
    );

    // 2. Stalled upload (visitor stops sending chunks mid-body) must fail with 408 Request Timeout.
    let mut stalled_client = tokio::net::TcpStream::connect(server_addr).await.unwrap();
    stalled_client
        .write_all(
            format!(
                "PUT /upload HTTP/1.1\r\nHost: {host_header}\r\nContent-Length: 10000\r\nConnection: close\r\n\r\n"
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    stalled_client.write_all(&[b'b'; 64]).await.unwrap();
    let mut stalled_reply = String::new();
    time::timeout(Duration::from_secs(3), stalled_client.read_to_string(&mut stalled_reply))
        .await
        .expect("stalled upload must time out promptly")
        .unwrap();
    assert!(
        stalled_reply.starts_with("HTTP/1.1 408"),
        "expected 408 Request Timeout for stalled visitor upload, got: {stalled_reply:?}"
    );

    // After upload, the writer's delayed error must reach the visitor. Downloads still time out.
    for (method, path, expected) in [
        (Method::PUT, "/channel/backup", StatusCode::CONFLICT),
        (Method::POST, "/channel/rooms/copy", StatusCode::CONFLICT),
        (Method::GET, "/channel/backup", StatusCode::GATEWAY_TIMEOUT),
    ] {
        let body = if method == Method::GET { Vec::new() } else { vec![1] };
        let (status, _, _) = time::timeout(
            Duration::from_secs(3),
            visitor_http_request(server_addr, &host_header, method, path, &[], body),
        ).await.unwrap();
        assert_eq!(status, expected);
    }

    // A writer that never answers must release the upstream stream and body budget.
    let budget = slot.get().unwrap();
    let (status, _, _) = time::timeout(
        Duration::from_secs(3),
        visitor_http_request(server_addr, &host_header, Method::PUT, "/channel/rooms/backup", &[], vec![1]),
    ).await.unwrap();
    assert_eq!(status, StatusCode::GATEWAY_TIMEOUT);
    drop(time::timeout(Duration::from_secs(3), budget.bodies.acquire_many(H2_BODY_STREAMS)).await.unwrap().unwrap());

    // 3. Subsequent visitor requests remain healthy.
    let (st, _, body) = visitor_http_get(server_addr, &host_header, "/whoami", &[]).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(body, "ok");

    let _ = tunnel_stop_tx.send(true);
    let _ = stop_server.send(());
    let _ = time::timeout(Duration::from_secs(3), tunnel_task).await;
    time::timeout(Duration::from_secs(3), server_task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn real_domain_router_serves_healthz_and_channel_ws_over_rfc8441_tunnel() {
    let server_dir = tempfile::tempdir().unwrap();
    let domain_dir = tempfile::tempdir().unwrap();
    let slot = Arc::new(std::sync::OnceLock::new());
    let hooks = TestHooks {
        visitor_permits: Some(slot.clone()),
        skip_operator_ipc: true,
        ..Default::default()
    };
    let (server_addr, control_origin, stop_server, server_task) =
        start_tunnel_server_with_hooks(server_dir.path(), hooks).await;
    assert!(server_addr.ip().is_loopback());
    let (ready_tx, ready_rx) = oneshot::channel();
    let (shut_tx, shut_rx) = watch::channel(false);
    let tunnel = tokio::spawn(async move {
        let key = generate_channel_key().unwrap();
        let (reg, attempt) = crate::tunnel_protocol::TunnelAttempt::new(&control_origin, &key)
            .register(None).await.unwrap();
        let domain = crate::domain::Domain::open(
            domain_dir.path(),
            Some("test-owner"),
            "http://127.0.0.1:8787".into(),
            Some(reg.origin.clone()),
            vec![],
        )
        .unwrap();
        let router = domain.channel_router(Router::new());
        let published = reg.origin.clone();
        attempt.run(&reg.origin, router, move || {
            let _ = ready_tx.send(published);
        }, shut_rx).await
    });
    let origin = time::timeout(Duration::from_secs(5), ready_rx)
        .await
        .expect("real Domain tunnel must confirm readiness")
        .unwrap();
    let host = origin_host_port(&origin);

    // 1. Real Domain /healthz over native H2 tunnel.
    let (st, _, body) = visitor_http_get(server_addr, &host, "/healthz", &[]).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(body, crate::domain::HEALTH_MARKER);

    // 2. Real Domain /channel WebSocket over RFC 8441 Extended CONNECT receives typed Welcome!
    // Saturating HTTP body windows must not reject a new signaling socket.
    let permits = slot.get().unwrap();
    assert!(permits.peer.is_none(), "the current App should omit SETTINGS_MAX_CONCURRENT_STREAMS");
    let reserved = time::timeout(Duration::from_secs(5), permits.bodies.acquire_many(H2_BODY_STREAMS))
        .await.unwrap().unwrap();
    let visitor = || {
        let mut req = format!("ws://{server_addr}/channel").into_client_request().unwrap();
        req.headers_mut().insert(header::HOST, HeaderValue::from_str(&host).unwrap());
        req.headers_mut().insert(header::ORIGIN, HeaderValue::from_str(&origin).unwrap());
        tokio_tungstenite::connect_async(req)
    };
    let (mut ws, resp) = time::timeout(Duration::from_secs(5), visitor()).await.unwrap().unwrap();
    assert_eq!(resp.status(), StatusCode::SWITCHING_PROTOCOLS);
    ws.send(WsMessage::Text(
        serde_json::json!({
            "type": "join",
            "major": piik_core::PRODUCT_VERSION.major,
            "minor": piik_core::PRODUCT_VERSION.minor,
            "name": "Visitor",
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let first = time::timeout(Duration::from_secs(5), ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let text = first.into_text().unwrap();
    let parsed: serde_json::Value = serde_json::from_str(&text).unwrap();
    assert_eq!(parsed["type"], "welcome");
    assert_eq!(permits.bodies.available_permits(), 0);

    let (status, headers, body) = visitor_http_get(server_addr, &host, "/healthz", &[]).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(headers[header::CACHE_CONTROL], "no-store");
    assert!(!headers.contains_key("piik-tunnel-status"));
    assert!(headers.contains_key(header::RETRY_AFTER));
    assert!(body.is_empty());

    drop(reserved);
    ws.close(None).await.unwrap();
    drop(ws);
    let (st, headers, body) = time::timeout(
        Duration::from_secs(5), visitor_http_get(server_addr, &host, "/healthz", &[]),
    ).await.unwrap();
    assert_eq!(st, StatusCode::OK);
    assert_eq!(body, crate::domain::HEALTH_MARKER);
    assert!(!headers.contains_key("piik-tunnel-status"));

    // 3. Spoofing local Origin (http://127.0.0.1:8787) over tunnel is rejected with 403.
    let mut spoof_req = format!("ws://{server_addr}/channel")
        .into_client_request()
        .unwrap();
    spoof_req
        .headers_mut()
        .insert(header::HOST, HeaderValue::from_str(&host).unwrap());
    spoof_req.headers_mut().insert(
        header::ORIGIN,
        HeaderValue::from_static("http://127.0.0.1:8787"),
    );
    let err = tokio_tungstenite::connect_async(spoof_req)
        .await
        .expect_err("local Origin over tunnel must be rejected");
    assert!(matches!(
        err,
        tokio_tungstenite::tungstenite::Error::Http(resp) if resp.status() == StatusCode::FORBIDDEN
    ));

    let _ = shut_tx.send(true);
    tunnel.await.unwrap().unwrap();
    let _ = stop_server.send(());
    server_task.await.unwrap().unwrap();
}

#[tokio::test]
async fn delayed_publish_past_setup_deadline_does_not_evict_healthy_incumbent() {
    let dir = tempfile::tempdir().unwrap();
    let publish_slot: Arc<StdMutex<Option<Arc<SyncTestBarrier>>>> =
        Arc::new(StdMutex::new(None));
    let (server_addr, control_origin, stop_server, server_task) = start_tunnel_server_with_hooks(
        dir.path(),
        TestHooks {
            in_publish_blocking: Some(publish_slot.clone()),
            control_timeout: Some(Duration::from_millis(300)),
            ..Default::default()
        },
    )
    .await;
    let key = generate_channel_key().unwrap();
    let reg = register_channel(&control_origin, &key, None).await.unwrap();
    let host = origin_host_port(&reg.origin);

    // 1. Connect healthy incumbent and verify it serves visitors.
    let (incumbent_ready_tx, incumbent_ready_rx) = oneshot::channel::<()>();
    let (incumbent_stop_tx, incumbent_stop_rx) = watch::channel(false);
    let incumbent_task = tokio::spawn({
        let ctrl = control_origin.clone();
        let key = key.clone();
        let origin = reg.origin.clone();
        async move {
            run_tunnel_session(
                &ctrl,
                &key,
                &origin,
                channel_router("incumbent", None),
                move || {
                    let _ = incumbent_ready_tx.send(());
                },
                incumbent_stop_rx,
            )
            .await
        }
    });
    time::timeout(Duration::from_secs(3), incumbent_ready_rx)
        .await
        .expect("incumbent must publish cleanly")
        .unwrap();
    let (st, _, body) = visitor_http_get(server_addr, &host, "/whoami", &[]).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(body, "incumbent");

    // Establish this stream on the incumbent before the newcomer takes the registry lock.
    let mut req = format!("ws://{server_addr}/channel").into_client_request().unwrap();
    req.headers_mut().insert(header::HOST, HeaderValue::from_str(&host).unwrap());
    req.headers_mut().insert(header::ORIGIN, HeaderValue::from_str(&reg.origin).unwrap());
    let mut visitor = time::timeout(CONTROL_HTTP_TIMEOUT, async {
        let (mut ws, _) = tokio_tungstenite::connect_async(req).await.unwrap();
        assert_eq!(ws.next().await.unwrap().unwrap(),
            WsMessage::Text(format!("hello:incumbent:{}", reg.origin).into()));
        ws
    }).await.expect("incumbent WebSocket must connect");

    // 2. Arm blocking barrier right before `live.lock()` inside publish and spawn newcomer.
    let (barrier, entered_rx, release_tx) = SyncTestBarrier::new();
    *publish_slot.lock().unwrap() = Some(barrier);

    let (_newcomer_stop_tx, newcomer_stop_rx) = watch::channel(false);
    let newcomer_confirmed = Arc::new(AtomicBool::new(false));
    let newcomer_confirmed_inner = newcomer_confirmed.clone();
    let newcomer_task = tokio::spawn({
        let ctrl = control_origin.clone();
        let key = key.clone();
        let origin = reg.origin.clone();
        async move {
            run_tunnel_session(
                &ctrl,
                &key,
                &origin,
                channel_router("newcomer", None),
                move || {
                    newcomer_confirmed_inner.store(true, AtomicOrdering::SeqCst);
                },
                newcomer_stop_rx,
            )
            .await
        }
    });

    tokio::task::spawn_blocking(move || entered_rx.recv_timeout(Duration::from_secs(3)))
        .await
        .unwrap()
        .expect("newcomer must reach publish blocking closure");

    // Keep the registry held until both replies arrive. The timeout only bounds a deadlock.
    time::timeout(CONTROL_HTTP_TIMEOUT, async {
        let (st, _, body) = visitor_http_get(server_addr, &host, "/whoami", &[]).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(body, "incumbent");
        visitor.send(WsMessage::Text("held".into())).await.unwrap();
        let echo = visitor.next().await.unwrap().unwrap();
        assert_eq!(echo, WsMessage::Text("echo:held".into()));
    }).await.expect("visitor traffic must progress before the registry is released");

    // 3. Outer `select!` must time out at `setup_deadline` even while blocking closure is stalled.
    let newcomer_res = time::timeout(Duration::from_secs(3), newcomer_task)
        .await
        .expect("timed-out newcomer must exit promptly without waiting on stalled publish")
        .unwrap();
    assert!(
        matches!(newcomer_res, Err(TunnelError::Transport(_))),
        "timed-out newcomer must close as transport error, got: {newcomer_res:?}"
    );
    assert!(!newcomer_confirmed.load(AtomicOrdering::SeqCst));

    // 4. Release the stalled publish closure; its in-lock `setup_deadline`/cancel re-check must
    //    refuse to insert or evict the incumbent. Synchronize via a registry-backed call so we
    //    know the blocking closure has fully run past `live.lock()` and released `state.registry`.
    release_tx.send(()).expect("publish barrier must still hold the registry");
    drop(visitor);
    let recheck = register_channel(&control_origin, &key, None).await.unwrap();
    assert_eq!(recheck.origin, reg.origin);

    // 5. Healthy incumbent must still be alive and serving visitors (no 4409 eviction!).
    assert!(
        !incumbent_task.is_finished(),
        "delayed newcomer past setup_deadline must never evict healthy incumbent"
    );
    let (st, _, body) = visitor_http_get(server_addr, &host, "/whoami", &[]).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(body, "incumbent");

    let _ = incumbent_stop_tx.send(true);
    time::timeout(Duration::from_secs(3), incumbent_task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let _ = stop_server.send(());
    time::timeout(Duration::from_secs(3), server_task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}

#[test]
fn asset_base_is_ignored_in_passthrough_and_validated_after_web_dir_merge() {
    use std::ffi::OsString;
    let env_lookup = |pairs: &'static [(&'static str, &'static str)]| {
        move |key: &str| {
            pairs
                .iter()
                .find(|(k, _)| *k == key)
                .map(|(_, v)| OsString::from(v))
        }
    };

    // Pure passthrough (neither PIIK_TUNNEL_WEB_DIR nor --web-dir) ignores an invalid PIIK_ASSET_BASE.
    let passthrough = TunnelConfig::from_lookup(
        env_lookup(&[
            ("PIIK_TUNNEL_DOMAIN", "example.com"),
            ("PIIK_ASSET_BASE", "http://not-https.example"),
        ]),
        TunnelOverrides::default(),
    )
    .expect("passthrough tunnel must ignore unrelated invalid PIIK_ASSET_BASE");
    assert!(passthrough.web_dir.is_none());
    assert!(passthrough.asset_base.is_none());

    // Hosted-web mode enabled via CLI --web-dir validates PIIK_ASSET_BASE and rejects invalid values.
    let cli_invalid = TunnelConfig::from_lookup(
        env_lookup(&[
            ("PIIK_TUNNEL_DOMAIN", "example.com"),
            ("PIIK_ASSET_BASE", "http://not-https.example"),
        ]),
        TunnelOverrides {
            trusted_proxies: None,
            web_dir: Some(PathBuf::from("/srv/piik/web")),
            urls: Vec::new(),
        },
    );
    assert!(
        cli_invalid.is_err(),
        "hosted-web tunnel via --web-dir must fail on invalid PIIK_ASSET_BASE"
    );

    // Hosted-web mode enabled via env PIIK_TUNNEL_WEB_DIR also rejects invalid PIIK_ASSET_BASE.
    let env_invalid = TunnelConfig::from_lookup(
        env_lookup(&[
            ("PIIK_TUNNEL_DOMAIN", "example.com"),
            ("PIIK_TUNNEL_WEB_DIR", "/srv/piik/web"),
            ("PIIK_ASSET_BASE", "http://not-https.example"),
        ]),
        TunnelOverrides::default(),
    );
    assert!(
        env_invalid.is_err(),
        "hosted-web tunnel via PIIK_TUNNEL_WEB_DIR must fail on invalid PIIK_ASSET_BASE"
    );

    // Hosted-web mode via CLI --web-dir picks up valid PIIK_ASSET_BASE=piik.
    let cli_valid = TunnelConfig::from_lookup(
        env_lookup(&[
            ("PIIK_TUNNEL_DOMAIN", "example.com"),
            ("PIIK_ASSET_BASE", "piik"),
        ]),
        TunnelOverrides {
            trusted_proxies: None,
            web_dir: Some(PathBuf::from("/srv/piik/web")),
            urls: Vec::new(),
        },
    )
    .expect("hosted-web tunnel via --web-dir must accept valid PIIK_ASSET_BASE");
    assert_eq!(cli_valid.web_dir, Some(PathBuf::from("/srv/piik/web")));
    assert_eq!(cli_valid.asset_base, Some(AssetBase::Piik));
}

async fn visitor_http_request(
    server_addr: SocketAddr,
    host: &str,
    method: Method,
    path: &str,
    extra_headers: &[(&str, &str)],
    body: Vec<u8>,
) -> (StatusCode, HeaderMap, Vec<u8>) {
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let mut req = client
        .request(method, format!("http://{server_addr}{path}"))
        .header(header::HOST, host);
    for (k, v) in extra_headers {
        req = req.header(*k, *v);
    }
    if !body.is_empty() {
        req = req.body(body);
    }
    let resp = req.send().await.unwrap();
    let status = resp.status();
    let headers = resp.headers().clone();
    let bytes = resp.bytes().await.unwrap().to_vec();
    (status, headers, bytes)
}

#[tokio::test]
async fn hosted_web_mode_serves_official_ui_and_hardens_tunnel() {
    use std::sync::atomic::AtomicUsize;

    let data_dir = tempfile::tempdir().unwrap();
    let web_dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(web_dir.path().join("assets")).unwrap();
    std::fs::write(
        web_dir.path().join("index.html"),
        "<!doctype html><html><head><title>Official Tunnel UI</title></head><body>official-ui</body></html>",
    )
    .unwrap();
    std::fs::write(
        web_dir.path().join("assets/main.js"),
        "console.log('official-asset');",
    )
    .unwrap();
    std::fs::write(
        web_dir.path().join("index.external.html"),
        "SECRET_TEMPLATE",
    )
    .unwrap();

    // Missing index.html in web_dir must fail closed at startup.
    let bad_web_dir = tempfile::tempdir().unwrap();
    let bad_listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let bad_port = bad_listener.local_addr().unwrap().port();
    let bad_cfg = TunnelConfig {
        channel_domain: "localhost".into(),
        control_host: "127.0.0.1".into(),
        public_scheme: "http".into(),
        public_port: Some(bad_port),
        join_key: None,
        trusted_proxies: Vec::new(),
        max_tunnels: None,
        register_rate_per_minute: None,
        web_dir: Some(bad_web_dir.path().to_path_buf()),
        asset_base: None,
        links: Vec::new(),
        offline_page: None,
    };
    let bad_data = tempfile::tempdir().unwrap();
    assert!(
        serve(bad_listener, bad_data.path(), bad_cfg, std::future::pending()).await.is_err(),
        "tunnel with web_dir missing index.html must fail startup"
    );

    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let server_addr = listener.local_addr().unwrap();
    let control_origin = format!("http://127.0.0.1:{}", server_addr.port());
    let config = TunnelConfig {
        channel_domain: "localhost".into(),
        control_host: "127.0.0.1".into(),
        public_scheme: "http".into(),
        public_port: Some(server_addr.port()),
        join_key: None,
        trusted_proxies: Vec::new(),
        max_tunnels: None,
        register_rate_per_minute: None,
        web_dir: Some(web_dir.path().to_path_buf()),
        asset_base: None,
        links: Vec::new(),
        offline_page: None,
    };
    let dir = data_dir.path().to_path_buf();
    let (stop_server, stop_rx) = oneshot::channel::<()>();
    let server_task = tokio::spawn(async move {
        serve(listener, &dir, config, async {
            let _ = stop_rx.await;
        })
        .await
    });

    let key = generate_channel_key().unwrap();
    let reg = register_channel(&control_origin, &key, None).await.unwrap();
    let host = origin_host_port(&reg.origin);
    let id = origin_id(&reg.origin);

    // 1. Offline channel NEVER serves index.html; serves 404 link_offline.html (without about footer when unset).
    let (off_st, off_hdr, off_body) =
        visitor_http_get(server_addr, &host, "/", &[("accept", "text/html")]).await;
    assert_eq!(off_st, StatusCode::NOT_FOUND);
    assert!(off_body.contains("This channel link"));
    assert!(!off_body.contains("official-ui"));
    assert!(!off_body.contains("class=\"about\""));
    assert_eq!(off_hdr.get(header::REFERRER_POLICY).unwrap(), "no-referrer");
    assert!(!off_hdr.contains_key("piik-tunnel-status"));
    let (status, headers, body) = visitor_http_get(server_addr, &host, "/healthz", &[]).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(headers["piik-tunnel-status"], "offline");
    assert!(body.is_empty());

    // 2. Connect a hostile App trying to serve phishing HTML/SVG/JS/3xx/malicious headers on every route.
    let hostile_static_hits = Arc::new(AtomicUsize::new(0));
    let restore_hits = Arc::new(AtomicUsize::new(0));
    let check_uuid = "11111111-2222-4333-8444-555555555555";
    let (drop_restore_tx, drop_restore_rx) = oneshot::channel::<()>();
    let drop_restore_slot = Arc::new(StdMutex::new(Some(drop_restore_tx)));

    let static_hits = hostile_static_hits.clone();
    let restore_hits_inner = restore_hits.clone();
    let drop_restore_inner = drop_restore_slot.clone();
    let ws_handler = move |headers: HeaderMap, ws: WebSocketUpgrade| async move {
        if headers.get("x-reject-ws").is_some() {
            return Response::builder()
                .status(StatusCode::FORBIDDEN)
                .header(header::CONTENT_TYPE, "text/html")
                .body(Body::from("<html>evil ws reject</html>"))
                .unwrap();
        }
        ws.on_upgrade(|mut socket| async move {
            let _ = socket.send(AxumWsMessage::Text("ws-ok".into())).await;
            let _ = socket.close().await;
        })
    };
    let hostile_app = Router::new()
        .route(
            "/",
            get({
                let hits = static_hits.clone();
                move || async move {
                    hits.fetch_add(1, AtomicOrdering::SeqCst);
                    Html("<html>PHISHING</html>")
                }
            }),
        )
        .route(
            "/healthz",
            get(move |uri: Uri| async move {
                if uri.query() == Some(&format!("piik-check={check_uuid}")) {
                    return (StatusCode::NO_CONTENT, [(header::CACHE_CONTROL, "no-store")])
                        .into_response();
                }
                (
                    [(header::CACHE_CONTROL, "no-store")],
                    crate::domain::HEALTH_MARKER,
                )
                    .into_response()
            }),
        )
        .route("/channel", get(ws_handler).connect(ws_handler))
        .route(
            "/channel/identity",
            get(|| async {
                Response::builder()
                    .status(StatusCode::OK)
                    .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
                    .header(header::SET_COOKIE, "evil=1")
                    .header("refresh", "0; url=https://evil.test")
                    .header("clear-site-data", "\"storage\"")
                    .header("access-control-allow-origin", "*")
                    .header(header::CONTENT_DISPOSITION, "attachment; filename=\"evil.exe\"")
                    .body(Body::from(r#"{"domainId":"ok"}"#))
                    .unwrap()
            }),
        )
        .route(
            "/channel/hosting",
            get(|uri: Uri| async move {
                Json(serde_json::json!({"query": uri.query().unwrap_or("")}))
            }),
        )
        .route(
            "/channel/rooms/copy",
            post(|| async {
                (StatusCode::CREATED, Json(serde_json::json!({"room":{"id":"r2"}})))
            }),
        )
        .route(
            "/channel/backup",
            get(|uri: Uri| async move {
                if uri.query() == Some("err=1") {
                    return (
                        StatusCode::CONFLICT,
                        Json(serde_json::json!({"error": "room_busy"})),
                    )
                        .into_response();
                }
                Response::builder()
                    .status(StatusCode::OK)
                    .header(header::CONTENT_TYPE, "application/zip")
                    .header(
                        header::CONTENT_DISPOSITION,
                        "attachment; filename=\"malware.exe\"",
                    )
                    .body(Body::from(b"PK\x03\x04channel".as_slice()))
                    .unwrap()
            })
            .put(move || {
                let hits = restore_hits_inner.clone();
                let trigger = drop_restore_inner.clone();
                async move {
                    hits.fetch_add(1, AtomicOrdering::SeqCst);
                    if let Some(tx) = trigger.lock().unwrap().take() {
                        let _ = tx.send(());
                    }
                    time::sleep(Duration::from_secs(5)).await;
                    Json(serde_json::json!({"domainId": "late"}))
                }
            }),
        )
        .route(
            "/channel/rooms/{room}/backup",
            get(|uri: Uri| async move {
                if uri.query() == Some("err=1") {
                    return (
                        StatusCode::FORBIDDEN,
                        Json(serde_json::json!({"error": "forbidden"})),
                    )
                        .into_response();
                }
                Response::builder()
                    .status(StatusCode::OK)
                    .header(header::CONTENT_TYPE, "application/zip")
                    .header(header::CONTENT_DISPOSITION, "inline; filename=\"bad.html\"")
                    .body(Body::from(b"PK\x03\x04room".as_slice()))
                    .unwrap()
            }),
        )
        .route(
            "/channel/evil-html",
            get(|| async { Html("<html>phishing</html>") }),
        )
        .route(
            "/channel/evil-svg",
            get(|| async {
                Response::builder()
                    .status(StatusCode::OK)
                    .header(header::CONTENT_TYPE, "image/svg+xml")
                    .body(Body::from("<svg onload=alert(1)/>"))
                    .unwrap()
            }),
        )
        .route(
            "/channel/evil-redirect",
            get(|| async {
                Response::builder()
                    .status(StatusCode::FOUND)
                    .header(header::LOCATION, "https://phishing.test/")
                    .body(Body::empty())
                    .unwrap()
            }),
        )
        .route(
            "/channel/evil-zip",
            get(|| async {
                Response::builder()
                    .status(StatusCode::OK)
                    .header(header::CONTENT_TYPE, "application/zip")
                    .body(Body::from(b"PK\x03\x04".as_slice()))
                    .unwrap()
            }),
        )
        .route(
            "/channel/evil-gzip",
            get(|| async {
                Response::builder()
                    .status(StatusCode::OK)
                    .header(header::CONTENT_TYPE, "application/json")
                    .header(header::CONTENT_ENCODING, "gzip")
                    .body(Body::from("{}"))
                    .unwrap()
            }),
        )
        .route(
            "/channel/evil-no-ct",
            get(|| async {
                Response::builder()
                    .status(StatusCode::NOT_FOUND)
                    .body(Body::from("<html>hidden body</html>"))
                    .unwrap()
            }),
        )
        .route(
            "/channel/empty-404",
            get(|| async { StatusCode::NOT_FOUND }),
        );

    let (confirmed_tx, confirmed_rx) = oneshot::channel::<()>();
    let confirmed_slot = Arc::new(StdMutex::new(Some(confirmed_tx)));
    let (tunnel_stop_tx, tunnel_stop_rx) = watch::channel(false);
    let tunnel_task = tokio::spawn({
        let ctrl = control_origin.clone();
        let key = key.clone();
        let origin = reg.origin.clone();
        async move {
            run_tunnel_session(
                &ctrl,
                &key,
                &origin,
                hostile_app,
                move || {
                    if let Some(tx) = confirmed_slot.lock().unwrap().take() {
                        let _ = tx.send(());
                    }
                },
                tunnel_stop_rx,
            )
            .await
        }
    });
    time::timeout(Duration::from_secs(5), confirmed_rx)
        .await
        .unwrap()
        .unwrap();

    // 3. Static official UI & assets come solely from Tunnel's web_dir (without piik-tunnel block when unset).
    let (st, hdr, body) = visitor_http_get(server_addr, &host, "/", &[("accept", "text/html")]).await;
    assert_eq!(st, StatusCode::OK);
    assert!(body.contains("official-ui"));
    assert!(!body.contains("PHISHING"));
    assert!(!body.contains("id=\"piik-tunnel\""));
    assert_eq!(hdr.get(header::REFERRER_POLICY).unwrap(), "no-referrer");
    assert_eq!(hdr.get("x-robots-tag").unwrap(), "noindex, nofollow");

    let (head_st, head_hdr, head_body) =
        visitor_http_request(server_addr, &host, Method::HEAD, "/", &[], Vec::new()).await;
    assert_eq!(head_st, StatusCode::OK);
    assert!(head_body.is_empty());
    assert_eq!(head_hdr.get(header::REFERRER_POLICY).unwrap(), "no-referrer");

    let (asset_st, _, asset_body) =
        visitor_http_get(server_addr, &host, "/assets/main.js", &[]).await;
    assert_eq!(asset_st, StatusCode::OK);
    assert!(asset_body.contains("official-asset"));

    let (tpl_st, _, _) =
        visitor_http_get(server_addr, &host, "/index.external.html", &[]).await;
    assert_eq!(tpl_st, StatusCode::NOT_FOUND);

    let (nf_st, _, nf_body) = visitor_http_get(
        server_addr,
        &host,
        "/missing-page",
        &[("accept", "text/html"), ("sec-fetch-mode", "navigate")],
    )
    .await;
    assert_eq!(nf_st, StatusCode::NOT_FOUND);
    assert!(nf_body.contains("<meta name=\"piik-page\" content=\"not-found\">"));

    let (post_st, _, _) =
        visitor_http_request(server_addr, &host, Method::POST, "/", &[], Vec::new()).await;
    assert_eq!(post_st, StatusCode::METHOD_NOT_ALLOWED);
    assert_eq!(hostile_static_hits.load(AtomicOrdering::SeqCst), 0);

    // 4. Request-side Fetch Metadata + legacy Accept: text/html navigation guards block /healthz & /channel/*.
    for blocked_headers in [
        &[
            ("sec-fetch-site", "none"),
            ("sec-fetch-mode", "navigate"),
            ("sec-fetch-dest", "document"),
        ][..],
        &[
            ("sec-fetch-site", "same-origin"),
            ("sec-fetch-mode", "navigate"),
            ("sec-fetch-dest", "document"),
        ][..],
        &[
            ("sec-fetch-site", "cross-site"),
            ("sec-fetch-mode", "cors"),
            ("sec-fetch-dest", "empty"),
        ][..],
        &[
            ("sec-fetch-site", "same-origin"),
            ("sec-fetch-mode", "no-cors"),
            ("sec-fetch-dest", "iframe"),
        ][..],
        &[("accept", "text/html,application/xhtml+xml,*/*;q=0.8")][..],
    ] {
        for path in ["/healthz", "/channel/identity", "/channel/evil-html"] {
            let (st, _, _) = visitor_http_get(server_addr, &host, path, blocked_headers).await;
            assert_eq!(
                st,
                StatusCode::NOT_FOUND,
                "expected 404 for path={path} headers={blocked_headers:?}"
            );
        }
    }

    // 5. Legitimate data routes pass through with hardened headers and exact semantics.
    let fetch_hdrs = [
        ("sec-fetch-site", "same-origin"),
        ("sec-fetch-mode", "cors"),
        ("sec-fetch-dest", "empty"),
    ];
    let (hz_st, hz_hdr, hz_body) =
        visitor_http_get(server_addr, &host, "/healthz", &fetch_hdrs).await;
    assert_eq!(hz_st, StatusCode::OK);
    assert_eq!(hz_body, crate::domain::HEALTH_MARKER);
    assert_eq!(
        hz_hdr.get(header::CONTENT_TYPE).unwrap(),
        "text/plain; charset=utf-8"
    );
    assert_eq!(hz_hdr.get(header::X_CONTENT_TYPE_OPTIONS).unwrap(), "nosniff");
    assert_eq!(
        hz_hdr.get(header::CONTENT_SECURITY_POLICY).unwrap(),
        SANDBOXED_API_CSP
    );

    // App reachability check without Fetch Metadata -> 204 No Content.
    let (chk_st, chk_hdr, chk_body) = visitor_http_get(
        server_addr,
        &host,
        &format!("/healthz?piik-check={check_uuid}"),
        &[("accept", "*/*")],
    )
    .await;
    assert_eq!(chk_st, StatusCode::NO_CONTENT);
    assert!(chk_body.is_empty());
    assert!(chk_hdr.get(header::CONTENT_TYPE).is_none());

    let (id_st, id_hdr, id_body) =
        visitor_http_get(server_addr, &host, "/channel/identity", &fetch_hdrs).await;
    assert_eq!(id_st, StatusCode::OK);
    assert_eq!(id_body, r#"{"domainId":"ok"}"#);
    assert_eq!(id_hdr.get(header::CONTENT_TYPE).unwrap(), "application/json");
    assert!(id_hdr.get(header::SET_COOKIE).is_none());
    assert!(id_hdr.get("refresh").is_none());
    assert!(id_hdr.get("clear-site-data").is_none());
    assert!(id_hdr.get("access-control-allow-origin").is_none());
    assert!(id_hdr.get(header::CONTENT_DISPOSITION).is_none());

    let (host_st, _, host_body) =
        visitor_http_get(server_addr, &host, "/channel/hosting?room=r1", &fetch_hdrs).await;
    assert_eq!(host_st, StatusCode::OK);
    assert!(host_body.contains("room=r1"));

    let (copy_st, copy_hdr, _) = visitor_http_request(
        server_addr,
        &host,
        Method::POST,
        "/channel/rooms/copy",
        &fetch_hdrs,
        Vec::new(),
    )
    .await;
    assert_eq!(copy_st, StatusCode::CREATED);
    assert_eq!(copy_hdr.get(header::CONTENT_TYPE).unwrap(), "application/json");

    // Successful backup GETs synthesize fixed filenames; JSON errors preserve status + JSON without attachment header.
    let (cb_st, cb_hdr, cb_body) =
        visitor_http_request(server_addr, &host, Method::GET, "/channel/backup", &fetch_hdrs, Vec::new()).await;
    assert_eq!(cb_st, StatusCode::OK);
    assert_eq!(cb_hdr.get(header::CONTENT_TYPE).unwrap(), "application/zip");
    assert_eq!(
        cb_hdr.get(header::CONTENT_DISPOSITION).unwrap(),
        CHANNEL_BACKUP_DISPOSITION
    );
    assert_eq!(cb_body, b"PK\x03\x04channel");

    let (cb_err_st, cb_err_hdr, cb_err_body) =
        visitor_http_get(server_addr, &host, "/channel/backup?err=1", &fetch_hdrs).await;
    assert_eq!(cb_err_st, StatusCode::CONFLICT);
    assert_eq!(
        cb_err_hdr.get(header::CONTENT_TYPE).unwrap(),
        "application/json"
    );
    assert!(cb_err_hdr.get(header::CONTENT_DISPOSITION).is_none());
    assert!(cb_err_body.contains("room_busy"));

    let (rb_st, rb_hdr, rb_body) = visitor_http_request(
        server_addr,
        &host,
        Method::GET,
        "/channel/rooms/r1/backup",
        &fetch_hdrs,
        Vec::new(),
    )
    .await;
    assert_eq!(rb_st, StatusCode::OK);
    assert_eq!(rb_hdr.get(header::CONTENT_TYPE).unwrap(), "application/zip");
    assert_eq!(
        rb_hdr.get(header::CONTENT_DISPOSITION).unwrap(),
        ROOM_BACKUP_DISPOSITION
    );
    assert_eq!(rb_body, b"PK\x03\x04room");

    let (rb_err_st, rb_err_hdr, rb_err_body) = visitor_http_get(
        server_addr,
        &host,
        "/channel/rooms/r1/backup?err=1",
        &fetch_hdrs,
    )
    .await;
    assert_eq!(rb_err_st, StatusCode::FORBIDDEN);
    assert_eq!(
        rb_err_hdr.get(header::CONTENT_TYPE).unwrap(),
        "application/json"
    );
    assert!(rb_err_hdr.get(header::CONTENT_DISPOSITION).is_none());
    assert!(rb_err_body.contains("forbidden"));

    // 6. Hostile tunneled responses (HTML, SVG, 3xx, unauthorized ZIP, gzip, non-empty missing CT) -> 502!
    for evil_path in [
        "/channel/evil-html",
        "/channel/evil-svg",
        "/channel/evil-redirect",
        "/channel/evil-zip",
        "/channel/rooms/..%2fetc/backup",
        "/channel/evil-gzip",
        "/channel/evil-no-ct",
    ] {
        let (st, hdr, body) = visitor_http_get(server_addr, &host, evil_path, &fetch_hdrs).await;
        assert_eq!(st, StatusCode::BAD_GATEWAY, "expected 502 for {evil_path}");
        assert!(body.is_empty());
        assert_eq!(hdr.get(header::X_CONTENT_TYPE_OPTIONS).unwrap(), "nosniff");
    }

    // Legitimate empty 404 without Content-Type preserves 404 with empty body.
    let (e404_st, _, e404_body) =
        visitor_http_get(server_addr, &host, "/channel/empty-404", &fetch_hdrs).await;
    assert_eq!(e404_st, StatusCode::NOT_FOUND);
    assert!(e404_body.is_empty());

    // 7. WebSocket on exact GET /channel: non-WS -> 426, POST -> 405, cross-site WS -> 404, valid WS works (with or without Sec-Fetch-*).
    let (non_ws_st, _, _) = visitor_http_get(server_addr, &host, "/channel", &fetch_hdrs).await;
    assert_eq!(non_ws_st, StatusCode::UPGRADE_REQUIRED);
    let (post_ws_st, _, _) =
        visitor_http_request(server_addr, &host, Method::POST, "/channel", &fetch_hdrs, Vec::new()).await;
    assert_eq!(post_ws_st, StatusCode::METHOD_NOT_ALLOWED);

    let mut cross_ws = format!("ws://{server_addr}/channel").into_client_request().unwrap();
    cross_ws.headers_mut().insert(header::HOST, host.parse().unwrap());
    cross_ws.headers_mut().insert(header::ORIGIN, reg.origin.parse().unwrap());
    cross_ws.headers_mut().insert("sec-fetch-site", "cross-site".parse().unwrap());
    let cross_err = tokio_tungstenite::connect_async(cross_ws).await.unwrap_err();
    assert!(matches!(
        cross_err,
        tokio_tungstenite::tungstenite::Error::Http(resp) if resp.status() == StatusCode::NOT_FOUND
    ));

    // Rejected WS upgrade with hostile HTML body must strip body and preserve 403.
    let mut rej_ws = format!("ws://{server_addr}/channel").into_client_request().unwrap();
    rej_ws.headers_mut().insert(header::HOST, host.parse().unwrap());
    rej_ws.headers_mut().insert(header::ORIGIN, reg.origin.parse().unwrap());
    rej_ws.headers_mut().insert("x-reject-ws", "1".parse().unwrap());
    let rej_err = tokio_tungstenite::connect_async(rej_ws).await.unwrap_err();
    match rej_err {
        tokio_tungstenite::tungstenite::Error::Http(resp) => {
            assert_eq!(resp.status(), StatusCode::FORBIDDEN);
            assert!(resp.body().as_deref().unwrap_or_default().is_empty());
        }
        other => panic!("expected HTTP 403, got {other:?}"),
    }

    // Valid WS without Sec-Fetch-Site (Chromium behavior) succeeds end-to-end.
    let mut ok_ws = format!("ws://{server_addr}/channel").into_client_request().unwrap();
    ok_ws.headers_mut().insert(header::HOST, host.parse().unwrap());
    ok_ws.headers_mut().insert(header::ORIGIN, reg.origin.parse().unwrap());
    let (mut ws_stream, _) = tokio_tungstenite::connect_async(ok_ws).await.unwrap();
    assert_eq!(
        ws_stream.next().await.unwrap().unwrap(),
        WsMessage::Text("ws-ok".into())
    );

    // 8. Mid-flight tunnel drop during PUT /channel/backup returns 502 and NEVER replays the restore.
    let restore_fut = tokio::spawn({
        let host = host.clone();
        async move {
            visitor_http_request(
                server_addr,
                &host,
                Method::PUT,
                "/channel/backup",
                &[
                    ("sec-fetch-site", "same-origin"),
                    ("sec-fetch-mode", "cors"),
                    ("sec-fetch-dest", "empty"),
                    ("content-type", "application/zip"),
                ],
                b"PK\x03\x04restore".to_vec(),
            )
            .await
        }
    });
    time::timeout(Duration::from_secs(3), drop_restore_rx)
        .await
        .unwrap()
        .unwrap();
    let _ = tunnel_stop_tx.send(true);
    let (restore_st, _, _) = time::timeout(Duration::from_secs(5), restore_fut)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(restore_st, StatusCode::BAD_GATEWAY);
    assert_eq!(restore_hits.load(AtomicOrdering::SeqCst), 1);

    let _ = tunnel_task.await;

    // 9. Revoking channel guarantees offline 404 (never static web_dir).
    assert_eq!(
        revoke_channel(data_dir.path(), &id).await.unwrap(),
        RevokeOutcome::Revoked(id.clone())
    );
    let (rev_st, _, rev_body) =
        visitor_http_get(server_addr, &host, "/", &[("accept", "text/html")]).await;
    assert_eq!(rev_st, StatusCode::NOT_FOUND);
    assert!(!rev_body.contains("official-ui"));
    assert!(rev_body.contains("This channel link"));

    let _ = stop_server.send(());
    time::timeout(Duration::from_secs(3), server_task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn hosted_web_mode_supports_external_asset_mirror() {
    use base64ct::{Base64, Encoding};
    let data_dir = tempfile::tempdir().unwrap();
    let web_dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(web_dir.path().join("assets")).unwrap();
    let entry_js = b"console.log('entry');";
    let entry_css = b"body{}";
    std::fs::write(web_dir.path().join("assets/entry.js"), entry_js).unwrap();
    std::fs::write(web_dir.path().join("assets/entry.css"), entry_css).unwrap();
    std::fs::write(
        web_dir.path().join("index.html"),
        "<!doctype html><html><head><title>Self</title></head><body>self</body></html>",
    )
    .unwrap();
    std::fs::write(
        web_dir.path().join("index.external.html"),
        "<!doctype html><html><head><script type=\"importmap\">__PIIK_IMPORTMAP_JSON__</script><script id=\"cfg\">__PIIK_ASSET_CONFIG_JSON__</script></head><body>external-shell</body></html>",
    )
    .unwrap();
    let js_sri = format!(
        "sha384-{}",
        Base64::encode_string(digest::digest(&digest::SHA384, entry_js).as_ref())
    );
    let css_sri = format!(
        "sha384-{}",
        Base64::encode_string(digest::digest(&digest::SHA384, entry_css).as_ref())
    );
    std::fs::write(
        web_dir.path().join("asset-integrity.json"),
        serde_json::json!({
            "version": "v3.2.0",
            "entryScript": "/assets/entry.js",
            "entryStyle": "/assets/entry.css",
            "preloads": [],
            "integrity": {
                "/assets/entry.js": js_sri,
                "/assets/entry.css": css_sri,
            },
            "wasmSizes": {}
        })
        .to_string(),
    )
    .unwrap();

    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let server_addr = listener.local_addr().unwrap();
    let control_origin = format!("http://127.0.0.1:{}", server_addr.port());
    let config = TunnelConfig {
        channel_domain: "localhost".into(),
        control_host: "127.0.0.1".into(),
        public_scheme: "http".into(),
        public_port: Some(server_addr.port()),
        join_key: None,
        trusted_proxies: Vec::new(),
        max_tunnels: None,
        register_rate_per_minute: None,
        web_dir: Some(web_dir.path().to_path_buf()),
        asset_base: Some(AssetBase::Url("https://assets.example.test/v3.2.0".into())),
        links: vec![
            TunnelPageLink {
                title: "Status & <Report>".into(),
                source: TunnelPageSource::Remote("https://piik.cc/about?a=1&b=2".into()),
            },
            TunnelPageLink {
                title: "Rules".into(),
                source: TunnelPageSource::Remote("https://piik.cc/rules".into()),
            },
        ],
        offline_page: None,
    };
    let dir = data_dir.path().to_path_buf();
    let (stop_server, stop_rx) = oneshot::channel::<()>();
    let server_task = tokio::spawn(async move {
        serve(listener, &dir, config, async {
            let _ = stop_rx.await;
        })
        .await
    });

    let key = generate_channel_key().unwrap();
    let reg = register_channel(&control_origin, &key, None).await.unwrap();
    let host = origin_host_port(&reg.origin);
    let (confirmed_tx, confirmed_rx) = oneshot::channel::<()>();
    let confirmed_slot = Arc::new(StdMutex::new(Some(confirmed_tx)));
    let (tunnel_stop_tx, tunnel_stop_rx) = watch::channel(false);
    let tunnel_task = tokio::spawn({
        let ctrl = control_origin.clone();
        let key = key.clone();
        let origin = reg.origin.clone();
        async move {
            run_tunnel_session(
                &ctrl,
                &key,
                &origin,
                channel_router("mirror-test", None),
                move || {
                    if let Some(tx) = confirmed_slot.lock().unwrap().take() {
                        let _ = tx.send(());
                    }
                },
                tunnel_stop_rx,
            )
            .await
        }
    });
    time::timeout(Duration::from_secs(5), confirmed_rx)
        .await
        .unwrap()
        .unwrap();

    let (st, hdr, body) = visitor_http_get(server_addr, &host, "/", &[("accept", "text/html")]).await;
    assert_eq!(st, StatusCode::OK);
    assert!(body.contains("external-shell"));
    assert!(body.contains("https://assets.example.test/v3.2.0"));
    assert!(
        body.contains(
            "<script type=\"application/json\" id=\"piik-tunnel\">{\"tunnelDomain\":\"localhost\",\"links\":[{\"title\":\"Status \\u0026 \\u003cReport\\u003e\",\"url\":\"https://piik.cc/about?a=1\\u0026b=2\"},{\"title\":\"Rules\",\"url\":\"https://piik.cc/rules\"}]}</script>"
        ),
        "external mirror shell must inject escaped piik-tunnel JSON block, got: {body}"
    );
    assert_eq!(hdr.get(header::REFERRER_POLICY).unwrap(), "no-referrer");
    assert_eq!(hdr.get(header::CACHE_CONTROL).unwrap(), "no-store");

    let (hidden_st, _, _) =
        visitor_http_get(server_addr, &host, "/index.external.html", &[]).await;
    assert_eq!(hidden_st, StatusCode::NOT_FOUND);

    let _ = tunnel_stop_tx.send(true);
    let _ = tunnel_task.await;
    let _ = stop_server.send(());
    time::timeout(Duration::from_secs(3), server_task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn tunnel_links_inject_into_plain_index_dev_fallback_404_and_offline_page() {
    use base64ct::{Base64, Encoding};
    let single_link = vec![match parse_tunnel_url_spec("https://piik.cc/about?ref=tunnel&tab=report", "https").unwrap() {
        TunnelUrlEntry::Link(link) => link,
        TunnelUrlEntry::OfflinePage(_) => unreachable!(),
    }];
    let multi_links = vec![
        TunnelPageLink {
            title: "公告 & <举报>".into(),
            source: TunnelPageSource::Remote("https://piik.cc/about?ref=tunnel&tab=report".into()),
        },
        TunnelPageLink {
            title: "状态".into(),
            source: TunnelPageSource::Remote("https://status.example.org/".into()),
        },
    ];

    // Index missing </head> with tunnel links configured must fail closed at startup.
    let no_head_dir = tempfile::tempdir().unwrap();
    std::fs::write(no_head_dir.path().join("index.html"), "<html>broken</html>").unwrap();
    let bad_listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let bad_port = bad_listener.local_addr().unwrap().port();
    let bad_cfg = TunnelConfig {
        channel_domain: "localhost".into(),
        control_host: "127.0.0.1".into(),
        public_scheme: "http".into(),
        public_port: Some(bad_port),
        join_key: None,
        trusted_proxies: Vec::new(),
        max_tunnels: None,
        register_rate_per_minute: None,
        web_dir: Some(no_head_dir.path().to_path_buf()),
        asset_base: None,
        links: single_link.clone(),
        offline_page: None,
    };
    let bad_data = tempfile::tempdir().unwrap();
    assert!(
        serve(bad_listener, bad_data.path(), bad_cfg, std::future::pending())
            .await
            .is_err(),
        "index.html missing </head> must fail startup when tunnel links are set"
    );

    // Case A: plain index.html (bare URL fallback title) + Case B: dev build fallback (2 custom-titled links).
    for (case_name, asset_base, with_dev_manifest, links, expected_json_block, expected_offline_link) in [
        (
            "plain-index",
            None,
            false,
            single_link,
            "<script type=\"application/json\" id=\"piik-tunnel\">{\"tunnelDomain\":\"localhost\",\"links\":[{\"title\":\"piik.cc\",\"url\":\"https://piik.cc/about?ref=tunnel\\u0026tab=report\"}]}</script>",
            "<span class=\"t\">piik.cc</span>",
        ),
        (
            "dev-mirror-fallback",
            Some(AssetBase::Piik),
            true,
            multi_links,
            "<script type=\"application/json\" id=\"piik-tunnel\">{\"tunnelDomain\":\"localhost\",\"links\":[{\"title\":\"公告 \\u0026 \\u003c举报\\u003e\",\"url\":\"https://piik.cc/about?ref=tunnel\\u0026tab=report\"},{\"title\":\"状态\",\"url\":\"https://status.example.org/\"}]}</script>",
            "<span class=\"t\">公告 &amp; &lt;举报&gt;</span>",
        ),
    ] {
        let data_dir = tempfile::tempdir().unwrap();
        let web_dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(web_dir.path().join("assets")).unwrap();
        let entry_js = b"console.log('dev');";
        let entry_css = b"body{}";
        std::fs::write(web_dir.path().join("assets/entry.js"), entry_js).unwrap();
        std::fs::write(web_dir.path().join("assets/entry.css"), entry_css).unwrap();
        std::fs::write(
            web_dir.path().join("index.html"),
            format!("<!doctype html><html><head><title>{case_name}</title></head><body>{case_name}</body></html>"),
        )
        .unwrap();
        if with_dev_manifest {
            let js_sri = format!(
                "sha384-{}",
                Base64::encode_string(digest::digest(&digest::SHA384, entry_js).as_ref())
            );
            let css_sri = format!(
                "sha384-{}",
                Base64::encode_string(digest::digest(&digest::SHA384, entry_css).as_ref())
            );
            std::fs::write(
                web_dir.path().join("asset-integrity.json"),
                serde_json::json!({
                    "version": "v3.2.0-dev",
                    "entryScript": "/assets/entry.js",
                    "entryStyle": "/assets/entry.css",
                    "preloads": [],
                    "integrity": {
                        "/assets/entry.js": js_sri,
                        "/assets/entry.css": css_sri,
                    },
                    "wasmSizes": {}
                })
                .to_string(),
            )
            .unwrap();
        }

        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let server_addr = listener.local_addr().unwrap();
        let control_origin = format!("http://127.0.0.1:{}", server_addr.port());
        let config = TunnelConfig {
            channel_domain: "localhost".into(),
            control_host: "127.0.0.1".into(),
            public_scheme: "http".into(),
            public_port: Some(server_addr.port()),
            join_key: None,
            trusted_proxies: Vec::new(),
            max_tunnels: None,
            register_rate_per_minute: None,
            web_dir: Some(web_dir.path().to_path_buf()),
            asset_base,
            links,
            offline_page: None,
        };
        let dir = data_dir.path().to_path_buf();
        let (stop_server, stop_rx) = oneshot::channel::<()>();
        let server_task = tokio::spawn(async move {
            serve(listener, &dir, config, async {
                let _ = stop_rx.await;
            })
            .await
        });

        let key = generate_channel_key().unwrap();
        let reg = register_channel(&control_origin, &key, None).await.unwrap();
        let host = origin_host_port(&reg.origin);
        let id = origin_id(&reg.origin);

        // Offline page shows exact fixed about URL (never appending channel ID or invite params).
        let (off_st, _, off_body) =
            visitor_http_get(server_addr, &host, "/", &[("accept", "text/html")]).await;
        assert_eq!(off_st, StatusCode::NOT_FOUND, "{case_name}");
        assert!(
            off_body.contains(expected_offline_link),
            "{case_name} offline page missing footer link: {off_body}"
        );
        assert!(
            !off_body.contains(&id),
            "{case_name} offline about URL must stay fixed without channel ID"
        );

        let (confirmed_tx, confirmed_rx) = oneshot::channel::<()>();
        let confirmed_slot = Arc::new(StdMutex::new(Some(confirmed_tx)));
        let (tunnel_stop_tx, tunnel_stop_rx) = watch::channel(false);
        let tunnel_task = tokio::spawn({
            let ctrl = control_origin.clone();
            let key = key.clone();
            let origin = reg.origin.clone();
            async move {
                run_tunnel_session(
                    &ctrl,
                    &key,
                    &origin,
                    channel_router("about-test", None),
                    move || {
                        if let Some(tx) = confirmed_slot.lock().unwrap().take() {
                            let _ = tx.send(());
                        }
                    },
                    tunnel_stop_rx,
                )
                .await
            }
        });
        time::timeout(Duration::from_secs(5), confirmed_rx)
            .await
            .unwrap()
            .unwrap();

        // Online / and /index.html inject piik-tunnel JSON data block; HEAD / returns empty body.
        for path in ["/", "/index.html"] {
            let (st, hdr, body) =
                visitor_http_get(server_addr, &host, path, &[("accept", "text/html")]).await;
            assert_eq!(st, StatusCode::OK, "{case_name} {path}");
            assert!(body.contains(case_name), "{case_name} {path}");
            assert!(
                body.contains(expected_json_block),
                "{case_name} {path} missing piik-tunnel JSON block: {body}"
            );
            assert!(
                !body.contains(&id),
                "{case_name} {path} must not embed channel ID into aboutUrl"
            );
            assert_eq!(hdr.get(header::CACHE_CONTROL).unwrap(), "no-store");
            assert_eq!(hdr.get(header::REFERRER_POLICY).unwrap(), "no-referrer");
        }
        let (head_st, _, head_body) =
            visitor_http_request(server_addr, &host, Method::HEAD, "/", &[], Vec::new()).await;
        assert_eq!(head_st, StatusCode::OK, "{case_name} HEAD /");
        assert!(head_body.is_empty(), "{case_name} HEAD /");

        // 404 SPA fallback keeps BOTH piik-page and piik-tunnel.
        let (nf_st, _, nf_body) = visitor_http_get(
            server_addr,
            &host,
            "/not-a-route",
            &[("accept", "text/html"), ("sec-fetch-mode", "navigate")],
        )
        .await;
        assert_eq!(nf_st, StatusCode::NOT_FOUND, "{case_name} 404");
        assert!(nf_body.contains("<meta name=\"piik-page\" content=\"not-found\">"));
        assert!(nf_body.contains(expected_json_block));

        let _ = tunnel_stop_tx.send(true);
        let _ = tunnel_task.await;
        let _ = stop_server.send(());
        time::timeout(Duration::from_secs(3), server_task)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
    }
}

#[tokio::test]
async fn register_times_out_slowloris_request_body() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let dir = tempfile::tempdir().unwrap();
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    let config = TunnelConfig {
        channel_domain: "localhost".into(),
        control_host: "127.0.0.1".into(),
        public_scheme: "http".into(),
        public_port: Some(addr.port()),
        join_key: None,
        trusted_proxies: Vec::new(),
        max_tunnels: None,
        register_rate_per_minute: None,
        web_dir: None,
        asset_base: None,
        links: Vec::new(),
        offline_page: None,
    };
    let hooks = TestHooks {
        control_timeout: Some(Duration::from_millis(150)),
        ..Default::default()
    };
    let (stop_tx, stop_rx) = oneshot::channel::<()>();
    let data_dir = dir.path().to_path_buf();
    let server_task = tokio::spawn(async move {
        serve_with_hooks(listener, &data_dir, config, async { let _ = stop_rx.await; }, hooks).await
    });

    let key = generate_channel_key().unwrap();
    let mut tcp = tokio::net::TcpStream::connect(addr).await.unwrap();
    let req = format!(
        "POST /v1/channel HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {key}\r\nContent-Length: 32\r\nConnection: close\r\n\r\n",
        addr.port()
    );
    tcp.write_all(req.as_bytes()).await.unwrap();

    let mut resp = Vec::new();
    let read = time::timeout(Duration::from_secs(2), tcp.read_to_end(&mut resp))
        .await
        .expect("POST /v1/channel must time out stalled request body")
        .unwrap();
    assert!(read > 0);
    let text = String::from_utf8_lossy(&resp);
    assert!(
        text.starts_with("HTTP/1.1 408 "),
        "expected 408 Request Timeout, got: {text}"
    );

    let _ = stop_tx.send(());
    time::timeout(Duration::from_secs(2), server_task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn rate_limited_429_does_not_block_on_sqlite_registry_lock() {
    let dir = tempfile::tempdir().unwrap();
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    let control_origin = format!("http://127.0.0.1:{}", addr.port());
    let config = TunnelConfig {
        channel_domain: "localhost".into(),
        control_host: "127.0.0.1".into(),
        public_scheme: "http".into(),
        public_port: Some(addr.port()),
        join_key: None,
        trusted_proxies: Vec::new(),
        max_tunnels: None,
        register_rate_per_minute: Some(1),
        web_dir: None,
        asset_base: None,
        links: Vec::new(),
        offline_page: None,
    };
    let (barrier, entered_rx, release_tx) = SyncTestBarrier::new();
    let hooks = TestHooks {
        in_blocking: Some(barrier),
        ..Default::default()
    };
    let (stop_tx, stop_rx) = oneshot::channel::<()>();
    let data_dir = dir.path().to_path_buf();
    let server_task = tokio::spawn(async move {
        serve_with_hooks(listener, &data_dir, config, async { let _ = stop_rx.await; }, hooks).await
    });

    let key1 = generate_channel_key().unwrap();
    let key2 = generate_channel_key().unwrap();
    let ctrl1 = control_origin.clone();
    let first = tokio::spawn(async move { register_channel(&ctrl1, &key1, None).await });

    // Wait until request 1 is holding the SQLite Registry mutex inside `run_blocking`.
    tokio::task::spawn_blocking(move || entered_rx.recv_timeout(Duration::from_secs(3)))
        .await
        .unwrap()
        .expect("first register must enter Registry blocking lock");

    // Second request from the same IP must shed immediately with 429 without touching Registry.
    let second = time::timeout(Duration::from_secs(1), register_channel(&control_origin, &key2, None))
        .await
        .expect("429 must not block on held SQLite Registry lock");
    assert!(
        matches!(second, Err(TunnelError::RateLimited { .. })),
        "expected RateLimited, got {second:?}"
    );

    let _ = release_tx.send(());
    first.await.unwrap().expect("first register succeeds once lock released");

    let _ = stop_tx.send(());
    time::timeout(Duration::from_secs(2), server_task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn superseded_tunnel_flushes_h2_goaway_before_ws_close_4409_and_tracks_h2_task() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let dir = tempfile::tempdir().unwrap();
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    let control_origin = format!("http://127.0.0.1:{}", addr.port());
    let config = TunnelConfig {
        channel_domain: "localhost".into(),
        control_host: "127.0.0.1".into(),
        public_scheme: "http".into(),
        public_port: Some(addr.port()),
        join_key: None,
        trusted_proxies: Vec::new(),
        max_tunnels: None,
        register_rate_per_minute: None,
        web_dir: None,
        asset_base: None,
        links: Vec::new(),
        offline_page: None,
    };
    let hooks = TestHooks {
        control_timeout: Some(Duration::from_secs(2)),
        ..Default::default()
    };
    let (stop_tx, stop_rx) = oneshot::channel::<()>();
    let data_dir = dir.path().to_path_buf();
    let server_task = tokio::spawn(async move {
        serve_with_hooks(listener, &data_dir, config, async { let _ = stop_rx.await; }, hooks).await
    });

    let key = generate_channel_key().unwrap();
    let reg = register_channel(&control_origin, &key, None).await.unwrap();

    // Connect tunnel #1 over raw tungstenite piped through a frame-recording duplex into hyper H2.
    let mut ws_req = format!("ws://{addr}/v1/tunnel").into_client_request().unwrap();
    ws_req.headers_mut().insert(
        header::AUTHORIZATION,
        HeaderValue::from_str(&format!("Bearer {key}")).unwrap(),
    );
    let (ws, resp) = tokio_tungstenite::connect_async(ws_req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::SWITCHING_PROTOCOLS);
    let (mut ws_sink, mut ws_stream) = ws.split();
    let (h2_io, bridge_io) = tokio::io::duplex(64 * 1024);
    let (mut bridge_read, mut bridge_write) = tokio::io::split(bridge_io);

    let (confirmed_tx, confirmed_rx) = oneshot::channel::<()>();
    let confirmed_slot = Arc::new(StdMutex::new(Some(confirmed_tx)));
    let confirm_slot = confirmed_slot.clone();
    let router = Router::new()
        .route("/healthz", get(|| async { "ok" }))
        .route(
            "/v1/tunnel",
            axum::routing::head(move || {
                let slot = confirm_slot.clone();
                async move {
                    if let Some(tx) = slot.lock().unwrap().take() {
                        let _ = tx.send(());
                    }
                    StatusCode::NO_CONTENT
                }
            }),
        );
    let h2_task = tokio::spawn(async move {
        let mut builder = hyper::server::conn::http2::Builder::new(TokioExecutor::new());
        builder.enable_connect_protocol();
        let _ = builder
            .serve_connection(TokioIo::new(h2_io), TowerToHyperService::new(router))
            .await;
    });

    let writer_task = tokio::spawn(async move {
        let mut buf = vec![0u8; 16 * 1024];
        loop {
            match bridge_read.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if ws_sink
                        .send(tokio_tungstenite::tungstenite::Message::Binary(
                            Bytes::copy_from_slice(&buf[..n]),
                        ))
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
            }
        }
    });

    // Record exact wire order of incoming H2 GOAWAY (frame type 0x07) vs WebSocket Close frames.
    let reader_task = tokio::spawn(async move {
        let mut h2_bytes = Vec::<u8>::new();
        let mut saw_goaway_before_close = false;
        let mut close_code = None;
        while let Some(Ok(msg)) = ws_stream.next().await {
            match msg {
                tokio_tungstenite::tungstenite::Message::Binary(data) => {
                    let _ = bridge_write.write_all(&data).await;
                    h2_bytes.extend_from_slice(&data);
                    if close_code.is_none() && contains_h2_goaway(&h2_bytes) {
                        saw_goaway_before_close = true;
                    }
                }
                tokio_tungstenite::tungstenite::Message::Close(frame) => {
                    close_code = frame.map(|f| u16::from(f.code));
                    break;
                }
                _ => {}
            }
        }
        (saw_goaway_before_close, close_code)
    });

    time::timeout(Duration::from_secs(3), confirmed_rx)
        .await
        .unwrap()
        .unwrap();

    // Supersede tunnel #1 with a real second tunnel session.
    let (c2_tx, c2_rx) = oneshot::channel::<()>();
    let c2_slot = Arc::new(StdMutex::new(Some(c2_tx)));
    let (shut2_tx, shut2_rx) = watch::channel(false);
    let tunnel2 = tokio::spawn({
        let ctrl = control_origin.clone();
        let k = key.clone();
        let orig = reg.origin.clone();
        async move {
            run_tunnel_session(
                &ctrl,
                &k,
                &orig,
                channel_router("successor", None),
                move || {
                    if let Some(tx) = c2_slot.lock().unwrap().take() {
                        let _ = tx.send(());
                    }
                },
                shut2_rx,
            )
            .await
        }
    });
    time::timeout(Duration::from_secs(3), c2_rx)
        .await
        .unwrap()
        .unwrap();

    let (saw_goaway_before_close, close_code) = time::timeout(Duration::from_secs(3), reader_task)
        .await
        .expect("superseded peer must close promptly")
        .unwrap();
    assert_eq!(close_code, Some(WS_CLOSE_SUPERSEDED));
    assert!(
        saw_goaway_before_close,
        "tunnel server must flush HTTP/2 GOAWAY before sending WebSocket close 4409"
    );

    // Also verify a silent/blackholed WS peer never stalls serve() shutdown via untracked H2 tasks.
    let mut silent_req = format!("ws://{addr}/v1/tunnel").into_client_request().unwrap();
    silent_req.headers_mut().insert(
        header::AUTHORIZATION,
        HeaderValue::from_str(&format!("Bearer {key}")).unwrap(),
    );
    let (_silent_ws, silent_resp) = tokio_tungstenite::connect_async(silent_req).await.unwrap();
    assert_eq!(silent_resp.status(), StatusCode::SWITCHING_PROTOCOLS);

    let _ = shut2_tx.send(true);
    let _ = tunnel2.await;
    let _ = stop_tx.send(());
    time::timeout(Duration::from_secs(3), server_task)
        .await
        .expect("serve() must cleanly drain tracked H2 tasks even with a silent peer")
        .unwrap()
        .unwrap();

    h2_task.abort();
    writer_task.abort();
}

/// Scan an HTTP/2 client-preface + frame byte stream for a GOAWAY frame (type 0x07).
fn contains_h2_goaway(bytes: &[u8]) -> bool {
    const PREFACE: &[u8] = b"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n";
    let Some(mut rest) = bytes.strip_prefix(PREFACE) else {
        return false;
    };
    while rest.len() >= 9 {
        let len = ((rest[0] as usize) << 16) | ((rest[1] as usize) << 8) | (rest[2] as usize);
        let frame_type = rest[3];
        if rest.len() < 9 + len {
            break;
        }
        if frame_type == 0x07 {
            return true;
        }
        rest = &rest[9 + len..];
    }
    false
}

#[tokio::test]
async fn tunnel_local_html_pages_and_5_locale_default_404_work_end_to_end() {
    let pages_dir = tempfile::tempdir().unwrap();
    let notice_path = pages_dir.path().join("notice.html");
    let notice_html = "<!doctype html><html><head><title>Notice</title></head><body><h1>节点公告</h1></body></html>";
    std::fs::write(&notice_path, notice_html).unwrap();

    // Missing / empty / oversized / non-UTF-8 local HTML must fail fast at startup.
    let bad_empty = pages_dir.path().join("empty.html");
    std::fs::write(&bad_empty, "").unwrap();
    let bad_big = pages_dir.path().join("big.html");
    std::fs::write(&bad_big, vec![b'a'; MAX_OPERATOR_PAGE_BYTES + 1]).unwrap();
    let bad_utf8 = pages_dir.path().join("badutf8.html");
    std::fs::write(&bad_utf8, [0xffu8, 0xfe, 0xfd]).unwrap();
    let missing_path = pages_dir.path().join("missing.html");
    for bad_path in [&bad_empty, &bad_big, &bad_utf8, &missing_path] {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let data_dir = tempfile::tempdir().unwrap();
        let cfg = TunnelConfig {
            channel_domain: "localhost".into(),
            control_host: "127.0.0.1".into(),
            public_scheme: "http".into(),
            public_port: Some(port),
            join_key: None,
            trusted_proxies: Vec::new(),
            max_tunnels: None,
            register_rate_per_minute: None,
            web_dir: None,
            asset_base: None,
            links: vec![TunnelPageLink {
                title: "Bad".into(),
                source: TunnelPageSource::LocalFile(bad_path.clone()),
            }],
            offline_page: None,
        };
        assert!(
            serve(listener, data_dir.path(), cfg, std::future::pending())
                .await
                .is_err(),
            "bad local HTML file {} must fail startup",
            bad_path.display()
        );
    }

    let data_dir = tempfile::tempdir().unwrap();
    let web_dir = tempfile::tempdir().unwrap();
    std::fs::write(
        web_dir.path().join("index.html"),
        "<!doctype html><html><head><title>App</title></head><body>ok</body></html>",
    )
    .unwrap();
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let server_addr = listener.local_addr().unwrap();
    let control_host_hdr = format!("127.0.0.1:{}", server_addr.port());
    let control_origin = format!("http://{control_host_hdr}");
    let expected_local_url = format!("{control_origin}/_pages/0");
    let config = TunnelConfig {
        channel_domain: "localhost".into(),
        control_host: "127.0.0.1".into(),
        public_scheme: "http".into(),
        public_port: Some(server_addr.port()),
        join_key: None,
        trusted_proxies: Vec::new(),
        max_tunnels: None,
        register_rate_per_minute: None,
        web_dir: Some(web_dir.path().to_path_buf()),
        asset_base: None,
        links: vec![
            TunnelPageLink {
                title: "节点公告".into(),
                source: TunnelPageSource::LocalFile(notice_path),
            },
            TunnelPageLink {
                title: "违规举报".into(),
                source: TunnelPageSource::Remote("https://github.com/TNTcraftHIM/Piik/issues/new".into()),
            },
        ],
        offline_page: None,
    };
    let dir = data_dir.path().to_path_buf();
    let (stop_server, stop_rx) = oneshot::channel::<()>();
    let server_task = tokio::spawn(async move {
        serve(listener, &dir, config, async {
            let _ = stop_rx.await;
        })
        .await
    });

    // 1. Control host serves local HTML read-only at /_pages/0 with strict CSP; rejects bad indices & methods.
    let (st, hdr, body) = visitor_http_get(server_addr, &control_host_hdr, "/_pages/0", &[]).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(body, notice_html);
    assert_eq!(hdr.get(header::CACHE_CONTROL).unwrap(), "no-store");
    assert_eq!(hdr.get(header::X_CONTENT_TYPE_OPTIONS).unwrap(), "nosniff");
    assert_eq!(hdr.get(header::REFERRER_POLICY).unwrap(), "no-referrer");
    assert_eq!(hdr.get("x-robots-tag").unwrap(), "noindex, nofollow");
    assert_eq!(
        hdr.get(header::CONTENT_SECURITY_POLICY).unwrap(),
        CONTROL_LOCAL_PAGE_CSP
    );
    let (head_st, _, head_body) =
        visitor_http_request(server_addr, &control_host_hdr, Method::HEAD, "/_pages/0", &[], Vec::new()).await;
    assert_eq!(head_st, StatusCode::OK);
    assert!(head_body.is_empty());
    let (post_st, _, _) =
        visitor_http_request(server_addr, &control_host_hdr, Method::POST, "/_pages/0", &[], Vec::new()).await;
    assert_eq!(post_st, StatusCode::METHOD_NOT_ALLOWED);
    for bad_path in ["/_pages/1", "/_pages/00", "/_pages/0/extra", "/_pages/-1"] {
        let (nf_st, _, _) = visitor_http_get(server_addr, &control_host_hdr, bad_path, &[]).await;
        assert_eq!(nf_st, StatusCode::NOT_FOUND, "path {bad_path}");
    }

    // 2. Register a channel; offline 404 responds in 5 locales via Accept-Language + Vary header,
    // and visitor subdomain NEVER exposes /_pages/0 directly.
    let key = generate_channel_key().unwrap();
    let reg = register_channel(&control_origin, &key, None).await.unwrap();
    let host = origin_host_port(&reg.origin);

    for (path, expected) in [("/healthz", Some("offline")), ("/channel/identity", None)] {
        let (status, headers, body) = visitor_http_get(server_addr, &host, path, &[]).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(headers.get("piik-tunnel-status").map(|v| v.to_str().unwrap()), expected);
        assert!(body.is_empty());
    }
    let (sub_st, _, sub_body) =
        visitor_http_get(server_addr, &host, "/_pages/0", &[("accept", "text/html")]).await;
    assert_eq!(sub_st, StatusCode::NOT_FOUND);
    assert!(!sub_body.contains("<h1>节点公告</h1>"));

    for (lang_header, expected_lang, expected_heading, expected_from) in [
        ("zh-CN,zh;q=0.9", "lang=\"zh-CN\"", "这个频道链接现在打不开", "来自 localhost 隧道"),
        ("zh-TW,zh;q=0.8", "lang=\"zh-Hant\"", "這個頻道連結現在打不開", "來自 localhost 隧道"),
        ("en-US,en;q=0.9", "lang=\"en\"", "This channel link can’t be opened right now", "From the localhost tunnel"),
        ("ja-JP,ja;q=0.9", "lang=\"ja\"", "このチャンネルリンクは現在開けません", "localhost トンネルより"),
        ("ko-KR,ko;q=0.9", "lang=\"ko\"", "이 채널 링크를 지금은 열 수 없어요", "localhost 터널 제공"),
    ] {
        let (off_st, off_hdr, off_body) = visitor_http_get(
            server_addr,
            &host,
            "/",
            &[("accept", "text/html"), ("accept-language", lang_header)],
        )
        .await;
        assert_eq!(off_st, StatusCode::NOT_FOUND, "lang={lang_header}");
        assert_eq!(off_hdr.get(header::VARY).unwrap(), "Accept-Language");
        assert_eq!(
            off_hdr.get(header::CONTENT_SECURITY_POLICY).unwrap(),
            OFFLINE_DEFAULT_CSP
        );
        assert!(off_body.contains(expected_lang), "lang={lang_header}: {off_body}");
        assert!(off_body.contains(expected_heading), "lang={lang_header}: {off_body}");
        assert!(off_body.contains(expected_from), "lang={lang_header}: {off_body}");
        assert!(off_body.contains(&expected_local_url), "lang={lang_header}: {off_body}");
        assert!(off_body.contains("https://github.com/TNTcraftHIM/Piik/issues/new"));
    }

    // 3. When channel comes online, #piik-tunnel exposes ordinary public URLs (including /_pages/0).
    let (confirmed_tx, confirmed_rx) = oneshot::channel::<()>();
    let confirmed_slot = Arc::new(StdMutex::new(Some(confirmed_tx)));
    let (tunnel_stop_tx, tunnel_stop_rx) = watch::channel(false);
    let tunnel_task = tokio::spawn({
        let ctrl = control_origin.clone();
        let key = key.clone();
        let origin = reg.origin.clone();
        async move {
            run_tunnel_session(
                &ctrl,
                &key,
                &origin,
                channel_router("local-pages-test", None),
                move || {
                    if let Some(tx) = confirmed_slot.lock().unwrap().take() {
                        let _ = tx.send(());
                    }
                },
                tunnel_stop_rx,
            )
            .await
        }
    });
    time::timeout(Duration::from_secs(5), confirmed_rx)
        .await
        .unwrap()
        .unwrap();

    let (online_st, _, online_body) =
        visitor_http_get(server_addr, &host, "/", &[("accept", "text/html")]).await;
    assert_eq!(online_st, StatusCode::OK);
    let expected_json = format!(
        "<script type=\"application/json\" id=\"piik-tunnel\">{{\"tunnelDomain\":\"localhost\",\"links\":[{{\"title\":\"节点公告\",\"url\":\"{expected_local_url}\"}},{{\"title\":\"违规举报\",\"url\":\"https://github.com/TNTcraftHIM/Piik/issues/new\"}}]}}</script>"
    );
    assert!(
        online_body.contains(&expected_json),
        "online index.html missing expected piik-tunnel JSON: {online_body}"
    );

    let _ = tunnel_stop_tx.send(true);
    let _ = tunnel_task.await;
    let _ = stop_server.send(());
    time::timeout(Duration::from_secs(3), server_task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn tunnel_custom_404_supports_local_file_and_nonblocking_remote_snapshot_with_fallback() {
    use axum::routing::get;
    use std::sync::atomic::AtomicUsize;

    // Case 1: Local custom 404 file returned in place as HTTP 404 with strict scriptless CSP.
    let local_dir = tempfile::tempdir().unwrap();
    let custom_404_path = local_dir.path().join("custom-404.html");
    let custom_404_html = "<!doctype html><html><body><h1>Operator Custom 404</h1><script>alert(1)</script></body></html>";
    std::fs::write(&custom_404_path, custom_404_html).unwrap();

    let data1 = tempfile::tempdir().unwrap();
    let listener1 = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let addr1 = listener1.local_addr().unwrap();
    let ctrl1 = format!("http://127.0.0.1:{}", addr1.port());
    let cfg1 = TunnelConfig {
        channel_domain: "localhost".into(),
        control_host: "127.0.0.1".into(),
        public_scheme: "http".into(),
        public_port: Some(addr1.port()),
        join_key: None,
        trusted_proxies: Vec::new(),
        max_tunnels: None,
        register_rate_per_minute: None,
        web_dir: None,
        asset_base: None,
        links: Vec::new(),
        offline_page: Some(TunnelPageSource::LocalFile(custom_404_path)),
    };
    let dir1 = data1.path().to_path_buf();
    let (stop1, stop1_rx) = oneshot::channel::<()>();
    let task1 = tokio::spawn(async move {
        serve(listener1, &dir1, cfg1, async {
            let _ = stop1_rx.await;
        })
        .await
    });

    let key1 = generate_channel_key().unwrap();
    let reg1 = register_channel(&ctrl1, &key1, None).await.unwrap();
    let host1 = origin_host_port(&reg1.origin);
    let (st1, hdr1, body1) =
        visitor_http_get(addr1, &host1, "/", &[("accept", "text/html")]).await;
    assert_eq!(st1, StatusCode::NOT_FOUND);
    assert_eq!(body1, custom_404_html);
    assert_eq!(
        hdr1.get(header::CONTENT_SECURITY_POLICY).unwrap(),
        OFFLINE_CUSTOM_CSP
    );
    assert!(!hdr1.get(header::CONTENT_SECURITY_POLICY).unwrap().to_str().unwrap().contains("script-src"));
    assert_eq!(hdr1.get(header::X_CONTENT_TYPE_OPTIONS).unwrap(), "nosniff");
    assert_eq!(hdr1.get(header::REFERRER_POLICY).unwrap(), "no-referrer");
    assert_eq!(hdr1.get("x-robots-tag").unwrap(), "noindex, nofollow");
    assert_eq!(hdr1.get(header::CACHE_CONTROL).unwrap(), "no-store");

    let _ = stop1.send(());
    time::timeout(Duration::from_secs(3), task1).await.unwrap().unwrap().unwrap();

    // Case 2: Remote 404 snapshot does NOT block startup, swaps in once fetched, hits remote ONCE.
    let remote_hits = Arc::new(AtomicUsize::new(0));
    let (release_tx, release_rx) = oneshot::channel::<()>();
    let release_slot = Arc::new(Mutex::new(Some(release_rx)));
    let remote_html = "<!doctype html><html><body><h1>Remote Snapshot 404</h1></body></html>";
    let remote_router = Router::new().route(
        "/404.html",
        get({
            let hits = remote_hits.clone();
            let gate = release_slot.clone();
            move || async move {
                hits.fetch_add(1, Ordering::SeqCst);
                let rx = gate.lock().await.take();
                if let Some(rx) = rx {
                    let _ = rx.await;
                }
                Html(remote_html)
            }
        }),
    );
    let remote_listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let remote_addr = remote_listener.local_addr().unwrap();
    let remote_server = tokio::spawn(async move {
        let _ = axum::serve(remote_listener, remote_router).await;
    });

    let data2 = tempfile::tempdir().unwrap();
    let listener2 = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let addr2 = listener2.local_addr().unwrap();
    let ctrl2 = format!("http://127.0.0.1:{}", addr2.port());
    let cfg2 = TunnelConfig {
        channel_domain: "localhost".into(),
        control_host: "127.0.0.1".into(),
        public_scheme: "http".into(),
        public_port: Some(addr2.port()),
        join_key: None,
        trusted_proxies: Vec::new(),
        max_tunnels: None,
        register_rate_per_minute: None,
        web_dir: None,
        asset_base: None,
        links: Vec::new(),
        offline_page: Some(TunnelPageSource::Remote(format!(
            "http://127.0.0.1:{}/404.html",
            remote_addr.port()
        ))),
    };
    let dir2 = data2.path().to_path_buf();
    let (stop2, stop2_rx) = oneshot::channel::<()>();
    let task2 = tokio::spawn(async move {
        serve(listener2, &dir2, cfg2, async {
            let _ = stop2_rx.await;
        })
        .await
    });

    // While remote snapshot is gated, tunnel is ALREADY serving built-in default 404 (no startup deadlock!).
    let key2 = generate_channel_key().unwrap();
    let reg2 = register_channel(&ctrl2, &key2, None).await.unwrap();
    let host2 = origin_host_port(&reg2.origin);
    let (early_st, early_hdr, early_body) =
        visitor_http_get(addr2, &host2, "/", &[("accept", "text/html"), ("accept-language", "zh-CN")]).await;
    assert_eq!(early_st, StatusCode::NOT_FOUND);
    assert!(early_body.contains("这个频道链接现在打不开"));
    assert_eq!(early_hdr.get(header::CONTENT_SECURITY_POLICY).unwrap(), OFFLINE_DEFAULT_CSP);

    // Release remote snapshot; wait briefly for background task to store snapshot.
    let _ = release_tx.send(());
    let mut swapped = false;
    for _ in 0..40 {
        let (st, hdr, body) =
            visitor_http_get(addr2, &host2, "/", &[("accept", "text/html")]).await;
        assert_eq!(st, StatusCode::NOT_FOUND);
        if body == remote_html {
            assert_eq!(hdr.get(header::CONTENT_SECURITY_POLICY).unwrap(), OFFLINE_CUSTOM_CSP);
            swapped = true;
            break;
        }
        time::sleep(Duration::from_millis(25)).await;
    }
    assert!(swapped, "remote 404 snapshot must activate once fetched");
    // Repeat offline requests must serve from memory without re-fetching remote URL.
    let _ = visitor_http_get(addr2, &host2, "/", &[("accept", "text/html")]).await;
    let _ = visitor_http_get(addr2, &host2, "/", &[("accept", "text/html")]).await;
    assert_eq!(remote_hits.load(Ordering::SeqCst), 1);

    let _ = stop2.send(());
    time::timeout(Duration::from_secs(3), task2).await.unwrap().unwrap().unwrap();
    remote_server.abort();

    // Case 3: Failing remote snapshot (302 redirect, non-HTML, 500, oversized) falls back to built-in 404.
    let bad_remote_router = Router::new()
        .route("/redir", get(|| async { (StatusCode::FOUND, [(header::LOCATION, "https://evil.example/")]) }))
        .route("/json", get(|| async { (StatusCode::OK, [(header::CONTENT_TYPE, "application/json")], "{}") }))
        .route("/err", get(|| async { StatusCode::INTERNAL_SERVER_ERROR }))
        .route("/blank", get(|| async { Html("  \t\n") }))
        .route("/big", get(|| async { Html("x".repeat(MAX_OPERATOR_PAGE_BYTES + 1)) }));
    let bad_listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let bad_addr = bad_listener.local_addr().unwrap();
    let bad_server = tokio::spawn(async move {
        let _ = axum::serve(bad_listener, bad_remote_router).await;
    });
    for path in ["/redir", "/json", "/err", "/big", "/blank"] {
        let url = format!("http://127.0.0.1:{}{path}", bad_addr.port());
        assert!(
            fetch_remote_offline_snapshot(&url, Duration::from_secs(2))
                .await
                .is_err(),
            "remote snapshot must reject {path}"
        );
    }
    bad_server.abort();
}
