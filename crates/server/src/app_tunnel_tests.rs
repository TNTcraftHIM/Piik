use super::*;
use crate::{
    app::{lifecycle_tests::fixture_app, sites::Sites},
    tunnel_protocol::{
        PROBLEM_ABOUT_BLANK, PROBLEM_CREDENTIAL, PROBLEM_JSON_MEDIA_TYPE, PROBLEM_RETIRED,
    },
};
use axum::{
    http::header,
    response::IntoResponse,
    routing::{delete, get, post},
};
use std::path::Path;
use tokio::{net::TcpListener, time::timeout};

#[tokio::test]
async fn registration_reuses_only_the_first_upgrade_connection() -> Result<()> {
    use axum::extract::ConnectInfo;
    use std::net::SocketAddr;
    use tokio::sync::mpsc;

    for close in [false, true] {
        let dir = tempfile::tempdir()?;
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let server = format!("http://{}", listener.local_addr()?);
        let origin = "http://aaaaaaaaaaaaaaaa.localhost";
        let (events, mut calls) = mpsc::unbounded_channel();
        let registration = events.clone();
        let router = Router::new()
            .route("/v1/channel", post(move |ConnectInfo(peer): ConnectInfo<SocketAddr>, body: axum::body::Bytes| async move {
                let sent: protocol::RegisterRequest = serde_json::from_slice(&body).unwrap();
                assert_eq!(sent.join_key.as_deref(), Some("fixture"));
                registration.send(("register", peer)).unwrap();
                let mut reply = (StatusCode::CREATED, Json(json!({"origin":origin}))).into_response();
                if close { reply.headers_mut().insert(header::CONNECTION, header::HeaderValue::from_static("close")); }
                reply
            }))
            .route("/v1/tunnel", get(move |ConnectInfo(peer): ConnectInfo<SocketAddr>, headers: axum::http::HeaderMap| async move {
                assert_eq!(headers[header::UPGRADE], "websocket");
                events.send(("upgrade", peer)).unwrap();
                // A terminal response leaves the socket reusable without contacting a visitor origin.
                (StatusCode::FORBIDDEN, [(header::CONTENT_TYPE, PROBLEM_JSON_MEDIA_TYPE)], "{}")
            }));
        let node = tokio_util::task::AbortOnDropHandle::new(tokio::spawn(async move {
            axum::serve(listener, router.into_make_service_with_connect_info::<SocketAddr>()).await.unwrap()
        }));
        let domain = Domain::open(&dir.path().join("domain"), Some("test"), "http://127.0.0.1:8080".into(), None, vec![])?;
        let app = app_at(dir.path());
        let mut view = app.tunnel.subscribe();
        app.tunnel.attach(&app, server.clone(), Some("fixture".into()), domain, Router::new()).await?;
        for retry in [false, true] {
            if retry {
                apply(&app, request(json!({"action":"retry","tunnelServer":server,"url":origin})), None).await.unwrap();
            }
            drop(timeout(Duration::from_secs(5), view.wait_for(|state| {
                state.as_ref().is_some_and(|s| s.status["reason"] == "rejected")
            })).await??);
        }
        let (first, post_peer) = calls.try_recv()?;
        let (second, upgrade_peer) = calls.try_recv()?;
        let (third, retry_peer) = calls.try_recv()?;
        assert_eq!((first, second, third), ("register", "upgrade", "upgrade"));
        assert_eq!(post_peer == upgrade_peer, !close);
        assert_ne!(upgrade_peer, retry_peer);
        app.tunnel.detach().await;
        node.abort();
        let _ = node.await;
    }
    Ok(())
}

#[tokio::test(start_paused = true)]
async fn fixed_address_rechecks_only_a_missing_response_and_only_once() {
    use hosted::AddressCheck::{DifferentChannel, Unverified, Verified};
    let (_stop, stopped) = watch::channel(false);
    let draining = CancellationToken::new();
    for (answers, expected) in [
        (vec![Some(Verified)], vec![Verified]),
        (vec![Some(DifferentChannel)], vec![DifferentChannel]),
        (vec![Some(Unverified)], vec![Unverified]),
        (vec![None, None], vec![Unverified]),
        (vec![None, Some(Unverified)], vec![Unverified]),
        (vec![None, Some(Verified)], vec![Unverified, Verified]),
        (vec![None, Some(DifferentChannel)], vec![Unverified, DifferentChannel]),
    ] {
        let start = Instant::now();
        let retry = answers.len() == 2;
        let mut replies = answers.into_iter();
        let mut shown = Vec::new();
        check_fixed_address(stopped.clone(), &draining,
            || std::future::ready(replies.next().expect("unexpected probe")),
            |value| shown.push(value),
        ).await;
        assert!(replies.next().is_none());
        assert_eq!(shown, expected);
        assert_eq!(start.elapsed() >= STABLE_CONNECTION, retry);
    }
}

#[tokio::test(start_paused = true)]
async fn fixed_address_stop_and_drain_cancel_delayed_or_inflight_checks() {
    use std::cell::Cell;
    for (stop_at, expected_calls) in [(0, 0), (1, 1), (2, 2), (3, 2)] {
        let (stop, stopped) = watch::channel(false);
        let draining = CancellationToken::new();
        if stop_at == 0 { stop.send_replace(true); }
        let calls = Cell::new(0);
        let mut shown = Vec::new();
        let start = Instant::now();
        let check = check_fixed_address(stopped, &draining, || async {
            calls.set(calls.get() + 1);
            if calls.get() > 1 { std::future::pending::<()>().await; }
            None
        }, |value| shown.push(value));
        let cancel = async {
            if stop_at == 1 {
                tokio::time::sleep(Duration::from_secs(1)).await;
                stop.send_replace(true);
            } else if stop_at == 2 {
                tokio::time::sleep(STABLE_CONNECTION + Duration::from_secs(1)).await;
                draining.cancel();
            }
        };
        tokio::join!(check, cancel);
        assert_eq!(calls.get(), expected_calls);
        assert_eq!(shown.len(), usize::from(stop_at != 0));
        let bound = STABLE_CONNECTION + super::super::EXTERNAL_OPEN_TIMEOUT;
        if stop_at == 3 { assert!(start.elapsed() >= bound); }
        else { assert!(start.elapsed() < bound); }
    }
}

fn app_at(dir: &Path) -> Arc<App> {
    Arc::new(fixture_app(dir, 0, Sites::open(dir).unwrap()))
}

fn saved(channel: Uuid, id: &str, retiring: bool) -> Registration {
    Registration::Owned {
        channel,
        key: protocol::generate_channel_key().unwrap(),
        origin: Some(format!("http://{id}.localhost")),
        intent: if retiring { Intent::Retire } else { Intent::Keep },
    }
}

#[test]
fn diagnostics_distinguish_registration_from_connecting_without_an_address_in_the_report() {
    let channel = Uuid::new_v4();
    let new = Registration::fresh(channel).unwrap();
    let known = saved(channel, "registered", false);
    let view = |record: &Registration| record.describe("https://example.test", "connecting", None);
    assert_eq!(diagnostic(&view(&new)), json!({"state":"registering"}));
    assert_eq!(diagnostic(&view(&known)), json!({"state":"connecting"}));
}

#[tokio::test]
async fn retry_keeps_only_the_fixed_address_already_published_by_this_channel() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let app = app_at(dir.path());
    let domain = Domain::open(&dir.path().join("channel"), Some("channel"),
        "http://127.0.0.1:8081".into(), None, vec![])?;
    let id = domain.identity().0;
    let current = saved(id, "aaaaaaaaaaaaaaaa", false);
    let url = current.origin().unwrap();
    assert!(!current.still_published(&domain));
    assert!(!domain.allows_origin(url));

    domain.set_invitation(Invitation::Available(url.to_owned()))?;
    assert!(current.still_published(&domain));
    assert!(!Registration::Paused.still_published(&domain));
    assert!(!saved(id, "aaaaaaaaaaaaaaaa", true).still_published(&domain));
    assert!(!saved(id, "bbbbbbbbbbbbbbbb", false).still_published(&domain));
    assert!(!saved(Uuid::new_v4(), "aaaaaaaaaaaaaaaa", false).still_published(&domain));
    let mut replacing = current.clone();
    if let Registration::Owned { intent, .. } = &mut replacing {
        *intent = Intent::Replace;
    }
    assert!(!replacing.still_published(&domain));

    let mut runtime = Runtime {
        site: Some(Site {
            app: Arc::downgrade(&app), domain: domain.clone(),
            router: Router::new(), draining: CancellationToken::new(),
        }),
        ..Runtime::default()
    };
    runtime.stop_worker().await;
    assert!(domain.allows_origin(url));
    runtime.stop().await;
    assert!(!domain.allows_origin(url));
    assert!(domain.allows_origin("http://127.0.0.1:8081"));
    app.shutdown().await;
    Ok(())
}

fn request(value: Value) -> Request {
    serde_json::from_value(value).unwrap()
}

#[tokio::test(start_paused = true)]
async fn retry_deadlines_follow_the_current_observation_and_never_move_on_read() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let app = app_at(dir.path());
    let server = "http://localhost:8080";
    let record = saved(Uuid::new_v4(), "aaaaaaaaaaaaaaaa", false);
    app.sites.lock().await.set_tunnel(server, &record)?;
    app.tunnel.runtime.lock().await.server = Some(server.into());
    let status = record.describe(server, "unavailable", Some("rate_limited"));
    let manual_at = retry_after(&TunnelError::RateLimited(Some(Duration::from_secs(3))));
    let retry_at = Some(Instant::now() + Duration::from_secs(4));
    app.tunnel.update(Some(Published { status, retry_at, manual_at }));
    let mut channel = hosted::ChannelAddress::Tunnel(app.tunnel.subscribe());
    let snapshot = app.tunnel.snapshot().unwrap();
    assert_eq!(snapshot["retryAfterMs"], 4000);
    assert_eq!(snapshot["manualRetryAfterMs"], 3000);
    assert_eq!(diagnostic(&snapshot), json!({"state":"unavailable","reason":"rate_limited"}));
    tokio::time::advance(Duration::from_micros(1_999_999)).await;
    let event = channel.event(false).into_value();
    assert_eq!(event["address"]["retryAfterMs"], 2001);
    assert_eq!(event["address"]["manualRetryAfterMs"], 1001);
    let request = request(json!({"action":"retry","tunnelServer":server,"url":record.origin()}));
    let reply = change(State(app.clone()), Json(request)).await;
    assert_eq!(reply.status(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(reply.headers()[header::RETRY_AFTER], "2");
    assert!(app.tunnel.runtime.lock().await.worker.is_none());
    tokio::time::advance(Duration::from_micros(1_000_001)).await;
    let snapshot = app.tunnel.snapshot().unwrap();
    assert_eq!(snapshot["manualRetryAfterMs"], 0);
    assert_eq!(snapshot["retryAfterMs"], 1000);
    app.tunnel.detach().await;
    let offline = app.tunnel.snapshot().unwrap();
    assert_eq!(offline["state"], "offline");
    assert!(offline.get("retryAfterMs").is_none() && offline.get("manualRetryAfterMs").is_none());
    app.shutdown().await;
    Ok(())
}

#[tokio::test(start_paused = true)]
async fn reattaching_preserves_a_rejected_delete_deadline() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let app = app_at(dir.path());
    let server = "http://localhost:8080";
    let domain = Domain::open(&dir.path().join("channel"), Some("channel"),
        "http://127.0.0.1:8081".into(), None, vec![])?;
    let record = saved(domain.identity().0, "aaaaaaaaaaaaaaaa", true);
    app.sites.lock().await.set_tunnel(server, &record)?;
    // Fence off actual network work even when running against the broken version.
    app.tunnel.runtime.lock().await.retirements.insert(
        server.to_owned(), tokio::spawn(std::future::pending::<()>()),
    );
    let status = record.describe(server, "unavailable", Some("rate_limited"));
    app.tunnel.update(Some(Published {
        status, retry_at: None, manual_at: Some(Instant::now() + Duration::from_secs(10)),
    }));
    app.tunnel.detach().await;
    app.tunnel.attach(&app, server.into(), None, domain.clone(), Router::new()).await?;
    let view = app.tunnel.snapshot().unwrap();
    assert_eq!(view["state"], "unavailable");
    assert!(view["manualRetryAfterMs"].as_u64().unwrap() > 0);
    assert!(view.get("retryAfterMs").is_none());
    assert!(domain.invitation_origin().is_none());
    let ask = request(json!({"action":"retire","tunnelServer":server,"url":record.origin()}));
    assert_eq!(apply(&app, ask, None).await.unwrap_err().0, StatusCode::TOO_MANY_REQUESTS);
    app.shutdown().await;
    Ok(())
}

#[tokio::test(start_paused = true)]
async fn automatic_backoff_does_not_block_manual_retry_without_a_server_minimum() {
    let control = Control::default();
    let mut status = json!({"state":"unavailable","reason":"transport","url":"https://private.example"});
    control.update(Some(Published { status: status.clone(), retry_at: Some(Instant::now() + RECONNECT_INITIAL), manual_at: None }));
    let current = control.snapshot().unwrap();
    assert_eq!(current["manualRetryAfterMs"], 0);
    assert_eq!(current["retryAfterMs"], 1000);
    assert_eq!(diagnostic(&current), json!({"state":"unavailable","reason":"transport"}));
    status["reason"] = json!("rejected");
    control.publish(Some(status.clone()));
    assert_eq!(control.snapshot(), Some(status));
}

#[tokio::test]
async fn detach_keeps_the_address_without_an_obsolete_connection_failure() {
    let control = Control::default();
    let server = "http://localhost:8080";
    for retiring in [false, true] {
        let record = saved(Uuid::new_v4(), "aaaaaaaaaaaaaaaa", retiring);
        let failed = record.describe(server, "unavailable", Some("transport"));
        control.publish(Some(failed.clone()));
        control.detach().await;
        let expected = if retiring {
            failed
        } else {
            record.describe(server, "offline", None)
        };
        let mut channel = hosted::ChannelAddress::Tunnel(control.subscribe());
        let event = channel.event(false).into_value();
        assert_eq!(event["address"].get("url").is_none(), retiring);
        assert_eq!(control.snapshot(), Some(expected));
    }
    let record = saved(Uuid::new_v4(), "aaaaaaaaaaaaaaaa", false);
    let mut active = record.describe(server, "active", None);
    active["check"] = json!("unverified");
    control.publish(Some(active.clone()));
    let mut channel = hosted::ChannelAddress::Tunnel(control.subscribe());
    assert_eq!(channel.event(false).into_value()["address"], active);
    assert!(channel.event(true).into_value()["address"].is_null());
    control.detach().await;
    assert_eq!(
        control.snapshot(),
        Some(record.describe(server, "offline", None))
    );
    control.publish(Some(
        json!({"server":server,"state":"unavailable","reason":"join_key"}),
    ));
    control.detach().await;
    assert_eq!(control.snapshot(), None);
}

#[tokio::test]
async fn stale_tabs_cannot_retire_renew_or_send_a_join_key_elsewhere() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let app = app_at(dir.path());
    let server = "http://localhost:8080";
    let record = saved(Uuid::new_v4(), "aaaaaaaaaaaaaaaa", false);
    app.sites.lock().await.set_tunnel(server, &record)?;
    app.tunnel.runtime.lock().await.server = Some(server.into());
    for stale in [
        json!({"action":"retire","tunnelServer":server,"url":"http://bbbbbbbbbbbbbbbb.localhost"}),
        json!({"action":"retire","tunnelServer":server}),
        json!({"action":"renew","tunnelServer":server,"url":"http://bbbbbbbbbbbbbbbb.localhost"}),
        json!({"action":"retry","tunnelServer":"http://localhost:8081","tunnelJoinKey":"old"}),
    ] {
        let (status, body) = apply(&app, request(stale), None).await.unwrap_err();
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(body["reason"], "tunnel_changed");
    }
    assert!(app.sites.lock().await.pending_retirements()?.is_empty());
    assert!(app.tunnel.runtime.lock().await.retirements.is_empty());
    Ok(())
}

#[tokio::test]
async fn restart_retires_old_servers_without_touching_current_channel() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let server = format!("http://{}", listener.local_addr()?);
    let current = "http://localhost:8081";
    let id = "abcdefghijklmnop";
    let sites = Sites::open(dir.path())?;
    let old = saved(Uuid::new_v4(), id, true);
    let active = saved(Uuid::new_v4(), "bbbbbbbbbbbbbbbb", false);
    sites.set_tunnel(&server, &old)?;
    sites.set_tunnel(current, &active)?;
    sites.set_started(
        8080.try_into()?,
        &serde_json::from_value(json!({
            "mode":"external","publicOrigin":"https://public.example","tunnelServer":current
        }))?,
        None,
    )?;
    drop(sites);
    let router = Router::new().route(
        "/v1/channel",
        delete(|| async { StatusCode::NO_CONTENT }),
    );
    let service = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let app = app_at(dir.path());
    app.tunnel.resume(&app).await?;
    timeout(Duration::from_secs(5), async {
        loop {
            if matches!(
                app.sites.lock().await.tunnel(&server).unwrap(),
                Some(Registration::Paused)
            ) {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await?;
    let state = app.tunnel.snapshot().unwrap();
    assert_eq!(state["state"], "offline");
    assert_eq!(state["server"], current);
    assert_eq!(state["url"], active.origin().unwrap());
    assert!(app.sites.lock().await.pending_retirements()?.is_empty());
    app.shutdown().await;
    service.abort();
    let _ = service.await;
    Ok(())
}

#[tokio::test]
async fn retire_clears_only_on_204_or_401_credential_problem_json() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let app = app_at(dir.path());

    // 1. Generic 401 HTML or 401 about:blank MUST preserve `retiring: true`.
    for (content_type, body) in [
        ("text/html", "<html>401 proxy auth</html>"),
        (
            PROBLEM_JSON_MEDIA_TYPE,
            &format!(r#"{{"type":"{PROBLEM_ABOUT_BLANK}","status":401}}"#),
        ),
    ] {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let server = format!("http://{}", listener.local_addr()?);
        let ct = content_type.to_owned();
        let body = body.to_owned();
        let router = Router::new().route(
            "/v1/channel",
            delete(move || {
                let ct = ct.clone();
                let body = body.clone();
                async move {
                    (
                        StatusCode::UNAUTHORIZED,
                        [(header::CONTENT_TYPE, ct)],
                        body,
                    )
                        .into_response()
                }
            }),
        );
        let srv = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let record = saved(Uuid::new_v4(), "aaaaaaaaaaaaaaaa", true);
        app.sites.lock().await.set_tunnel(&server, &record)?;
        {
            let mut runtime = app.tunnel.runtime.lock().await;
            runtime.server = Some(server.clone());
            runtime.retire(&app, server.clone(), record);
        }
        timeout(Duration::from_secs(5), async {
            while app.tunnel.runtime.lock().await.retirements.contains_key(&server) {
                tokio::task::yield_now().await;
            }
        })
        .await?;
        assert!(
            matches!(
                app.sites.lock().await.tunnel(&server)?,
                Some(Registration::Owned { intent: Intent::Retire, .. })
            ),
            "non-credential 401 ({content_type}) must not clear retiring record"
        );
        srv.abort();
        let _ = srv.await;
    }

    // 2. Explicit 401 problem+json (`type: credential`) finishes retiring locally -> Paused.
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let server = format!("http://{}", listener.local_addr()?);
    let router = Router::new().route(
        "/v1/channel",
        delete(|| async {
            (
                StatusCode::UNAUTHORIZED,
                [(header::CONTENT_TYPE, PROBLEM_JSON_MEDIA_TYPE)],
                format!(r#"{{"type":"{PROBLEM_CREDENTIAL}","status":401}}"#),
            )
                .into_response()
        }),
    );
    let srv = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let record = saved(Uuid::new_v4(), "bbbbbbbbbbbbbbbb", true);
    app.sites.lock().await.set_tunnel(&server, &record)?;
    {
        let mut runtime = app.tunnel.runtime.lock().await;
        runtime.server = Some(server.clone());
        runtime.retire(&app, server.clone(), record);
    }
    timeout(Duration::from_secs(5), async {
        loop {
            if matches!(
                app.sites.lock().await.tunnel(&server).unwrap(),
                Some(Registration::Paused)
            ) {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await?;
    srv.abort();
    let _ = srv.await;
    app.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn an_offline_retirement_cannot_silently_register_at_restart() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let app = app_at(dir.path());
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let server = format!("http://{}", listener.local_addr()?);
    let domain = Domain::open(
        &dir.path().join("domain"),
        Some("test"),
        "http://127.0.0.1:8080".into(),
        None,
        vec![],
    )?;
    let record = saved(domain.identity().0, "aaaaaaaaaaaaaaaa", false);
    app.sites.lock().await.set_tunnel(&server, &record)?;
    app.tunnel.runtime.lock().await.server = Some(server.clone());
    apply(
        &app,
        request(json!({
            "action":"retire","tunnelServer":server,"url":record.origin().unwrap()
        })),
        None,
    )
    .await
    .unwrap();
    let (stream, _) = timeout(Duration::from_secs(5), listener.accept()).await??;
    app.tunnel.detach().await;
    assert_eq!(app.tunnel.snapshot().unwrap()["state"], "retiring");
    assert_eq!(
        app.sites.lock().await.pending_retirements()?.len(),
        1
    );
    app.tunnel.shutdown().await;
    drop(stream);
    drop(app);
    let app = app_at(dir.path());
    app.sites.lock().await.set_tunnel(&server, &Registration::Paused)?;
    app.tunnel
        .attach(&app, server.clone(), None, domain.clone(), Router::new())
        .await?;
    assert_eq!(
        app.tunnel.snapshot(),
        Some(json!({"server":server,"state":"offline"}))
    );
    assert!(app.tunnel.runtime.lock().await.worker.is_none());
    assert!(domain.invitation_origin().is_none());

    // A tab that never saw the address may still submit a retry after revocation.
    let (status, body) = apply(
        &app,
        request(json!({"action":"retry","tunnelServer":server,"tunnelJoinKey":"stale"})),
        None,
    )
    .await
    .unwrap_err();
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["reason"], "tunnel_changed");
    assert!(matches!(
        app.sites.lock().await.tunnel(&server)?,
        Some(Registration::Paused)
    ));
    assert!(app.tunnel.runtime.lock().await.worker.is_none());
    app.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn restored_channel_never_receives_another_channels_registered_url() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let server = format!("http://{}", listener.local_addr()?);
    let app = app_at(dir.path());
    let old = saved(Uuid::new_v4(), "aaaaaaaaaaaaaaaa", false);
    app.sites.lock().await.set_tunnel(&server, &old)?;
    let other = Domain::open(&dir.path().join("other"), Some("other"),
        "http://127.0.0.1:8081".into(), None, vec![])?;
    app.tunnel.attach(&app, server.clone(), None, other.clone(), Router::new()).await?;
    let mut view = hosted::ChannelAddress::Tunnel(app.tunnel.subscribe());
    assert!(view.event(false).into_value()["address"].is_null());
    assert!(other.invitation_origin().is_none());
    assert!(app.tunnel.runtime.lock().await.worker.is_none());
    let launcher = app.tunnel.snapshot().unwrap();
    assert_eq!(launcher["state"], "offline");
    assert_eq!(launcher["url"], json!(old.origin()));
    assert!(app.sites.lock().await.tunnel(&server)?.as_ref() == Some(&old));
    app.tunnel.detach().await;
    assert!(view.event(false).into_value()["address"].is_null());
    assert_eq!(app.tunnel.snapshot().unwrap()["url"], json!(old.origin()));
    app.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn retry_after_restoring_another_channel_uses_a_new_key() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let app = app_at(dir.path());
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let server = format!("http://{}", listener.local_addr()?);
    let old_key = protocol::generate_channel_key()?;
    app.sites.lock().await.set_tunnel(
        &server,
        &Registration::Owned {
            channel: Uuid::new_v4(),
            key: old_key.clone(),
            origin: None,
            intent: Intent::Keep,
        },
    )?;
    let domain = Domain::open(
        &dir.path().join("domain"),
        Some("test"),
        "http://127.0.0.1:8080".into(),
        None,
        vec![],
    )?;
    app.tunnel
        .attach(&app, server.clone(), None, domain.clone(), Router::new())
        .await?;
    apply(
        &app,
        request(json!({"action":"retry","tunnelServer":server})),
        None,
    )
    .await
    .unwrap();
    let (_stream, _) = timeout(Duration::from_secs(5), listener.accept()).await??;
    let Some(Registration::Owned { key, channel, .. }) =
        app.sites.lock().await.tunnel(&server)?
    else {
        panic!("missing fresh registration")
    };
    assert!(key != old_key);
    assert_eq!(channel, domain.identity().0);
    app.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn a_failed_fixed_address_retry_records_the_local_reason_without_the_address() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let app = app_at(dir.path());
    let server = "http://localhost:8080";
    let domain = Domain::open(&dir.path().join("channel"), Some("channel"),
        "http://127.0.0.1:8081".into(), None, vec![])?;
    // The saved row parses but fails local validation before a worker can be spawned.
    let record = Registration::Owned {
        channel: domain.identity().0, key: String::new(), origin: None, intent: Intent::Keep,
    };
    assert!(record.validate(server).is_err());
    app.sites.lock().await.set_tunnel(server, &record)?;
    {
        let mut runtime = app.tunnel.runtime.lock().await;
        runtime.server = Some(server.into());
        runtime.site = Some(Site { app: Arc::downgrade(&app), domain, router: Router::new(), draining: CancellationToken::new() });
    }
    let mut previous = record.describe(server, "unavailable", Some("transport"));
    previous["check"] = json!("unverified");
    app.tunnel.publish(Some(previous));
    piik_native::diagnostics::install()?;
    let since = piik_native::diagnostics::current_sequence();
    let ask = request(json!({"action":"retry","tunnelServer":server}));
    assert!(apply(&app, ask, None).await.is_err());
    assert!(app.tunnel.runtime.lock().await.worker.is_none());
    assert_eq!(app.tunnel.snapshot(), Some(record.describe(server, "unavailable", Some("storage"))));
    let expected = json!({"event":"tunnel_address","tunnel":{"state":"unavailable","reason":"storage"}});
    assert!(piik_native::diagnostics::recent_events(128).iter().any(|entry|
        entry.sequence > since && serde_json::from_str::<Value>(&entry.message).ok().as_ref() == Some(&expected)));
    app.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn failed_renew_write_cannot_leave_an_active_address_without_its_worker() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let app = app_at(dir.path());
    let server = "http://localhost:8080";
    let domain = Domain::open(&dir.path().join("channel"), Some("channel"),
        "http://127.0.0.1:8081".into(), None, vec![])?;
    let old = saved(domain.identity().0, "aaaaaaaaaaaaaaaa", false);
    app.sites.lock().await.set_tunnel(server, &old)?;
    rusqlite::Connection::open(dir.path().join("app.sqlite"))?.execute_batch(
        "CREATE TRIGGER reject_renew BEFORE UPDATE OF value ON app_setting
         WHEN NEW.key GLOB 'relay:*'
         BEGIN SELECT RAISE(ABORT, 'synthetic storage failure'); END;"
    )?;
    domain.set_invitation(Invitation::Available(old.origin().unwrap().into()))?;
    {
        let mut runtime = app.tunnel.runtime.lock().await;
        runtime.server = Some(server.into());
        runtime.site = Some(Site {
            app: Arc::downgrade(&app), domain: domain.clone(),
            router: Router::new(), draining: CancellationToken::new(),
        });
        let (stop, mut stopped) = watch::channel(false);
        let task = tokio::spawn(async move { let _ = stopped.changed().await; });
        runtime.worker = Some(Worker { stop, task });
    }
    app.tunnel.publish(Some(old.describe(server, "active", None)));
    let ask = request(json!({"action":"renew","tunnelServer":server,"url":old.origin()}));
    assert!(apply(&app, ask, None).await.is_err());
    assert!(app.tunnel.runtime.lock().await.worker.is_none());
    assert!(domain.invitation_origin().is_none());
    assert!(app.sites.lock().await.tunnel(server)?.as_ref() == Some(&old));
    assert_eq!(app.tunnel.snapshot(), Some(old.describe(server, "unavailable", Some("storage"))));
    app.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn renew_mints_fresh_key_in_one_step_and_unknown_actions_and_fields_behave_per_contract() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let app = app_at(dir.path());
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let server = format!("http://{}", listener.local_addr()?);
    let domain = Domain::open(
        &dir.path().join("domain"),
        Some("test"),
        "http://127.0.0.1:8080".into(),
        None,
        vec![],
    )?;
    let old_key = protocol::generate_channel_key()?;
    let old_origin = "http://aaaaaaaaaaaaaaaa.localhost".to_owned();
    app.sites.lock().await.set_tunnel(
        &server,
        &Registration::Owned {
            channel: domain.identity().0,
            key: old_key.clone(),
            origin: Some(old_origin.clone()),
            intent: Intent::Keep,
        },
    )?;
    app.tunnel
        .attach(&app, server.clone(), None, domain.clone(), Router::new())
        .await?;
    // Accept and drop the initial tunnel dial so the worker is running.
    let (_s1, _) = timeout(Duration::from_secs(5), listener.accept()).await??;

    // Unknown action in launcher Request returns `unsupported` cleanly and ignores extra fields.
    let unknown_req = request(json!({
        "action": "future_action",
        "tunnelServer": server,
        "url": old_origin,
        "futureExtraField": true
    }));
    assert!(unknown_req.is_unknown());
    let (status, body) = apply(&app, unknown_req, None).await.unwrap_err();
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["detail"], "unsupported");

    // Channel control WebSocket path maps unknown `tunnel_address` action to `Operation::Unknown` (-> unsupported).
    let control_msg = json!({
        "id": "ctrl-unknown",
        "type": "tunnel_address",
        "action": "future_action",
        "tunnelServer": server,
        "futureField": 123
    });
    let parsed = crate::app::control_request(&control_msg.to_string())?.unwrap();
    assert!(matches!(parsed.operation, crate::app::Operation::Unknown));

    // Renew with extra unknown fields succeeds, mints a brand new key, clears `origin`, and starts registering.
    let renew_req = request(json!({
        "action": "renew",
        "tunnelServer": server,
        "url": old_origin,
        "futureExtraField": "ignored"
    }));
    apply(&app, renew_req, None).await.unwrap();
    let (_s2, _) = timeout(Duration::from_secs(5), listener.accept()).await??;
    let Some(Registration::Owned {
        key,
        origin,
        intent: Intent::Keep,
        channel,
    }) = app.sites.lock().await.tunnel(&server)?
    else {
        panic!("expected renewed Owned record");
    };
    assert_ne!(key, old_key);
    assert!(origin.is_none());
    assert_eq!(channel, domain.identity().0);

    assert_eq!(reason(&TunnelError::InvalidJoinKey), "join_key");
    assert_eq!(reason(&TunnelError::CredentialInvalid), "credential");
    assert_eq!(reason(&TunnelError::Retired), "retired");
    assert_eq!(reason(&TunnelError::VersionRetired), "version_retired");
    assert_eq!(reason(&TunnelError::Superseded), "superseded");
    assert_eq!(reason(&TunnelError::RateLimited(None)), "rate_limited");
    assert_eq!(reason(&TunnelError::CapacityFull(None)), "capacity");
    assert_eq!(reason(&TunnelError::InvalidOrigin("bad".into())), "invalid_origin");
    assert_eq!(reason(&TunnelError::ProtocolRejected(400)), "rejected");
    assert_eq!(reason(&TunnelError::Transport(anyhow::anyhow!("net"))), "transport");

    app.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn permanent_retired_or_credential_persists_paused_so_detach_and_restart_hide_dead_url() -> Result<()> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    for (status, problem_type, expected_reason, fail_write) in [
        (StatusCode::GONE, PROBLEM_RETIRED, "retired", false),
        (StatusCode::UNAUTHORIZED, PROBLEM_CREDENTIAL, "credential", false),
        (StatusCode::GONE, PROBLEM_RETIRED, "retired", true),
        (StatusCode::UNAUTHORIZED, PROBLEM_CREDENTIAL, "credential", true),
    ] {
        let dir = tempfile::tempdir()?;
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let server = format!("http://{}", listener.local_addr()?);
        let router = Router::new().route(
            "/v1/tunnel",
            get(move || async move {
                (
                    status,
                    [(header::CONTENT_TYPE, PROBLEM_JSON_MEDIA_TYPE)],
                    format!(r#"{{"type":"{problem_type}","status":{}}}"#, status.as_u16()),
                )
                    .into_response()
            }),
        );
        let srv = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });

        let domain = Domain::open(
            &dir.path().join("domain"),
            Some("test"),
            "http://127.0.0.1:8080".into(),
            None,
            vec![],
        )?;
        let app = app_at(dir.path());
        let dead = saved(domain.identity().0, "aaaaaaaaaaaaaaaa", false);
        app.sites.lock().await.set_tunnel(&server, &dead)?;
        if fail_write {
            rusqlite::Connection::open(dir.path().join("app.sqlite"))?.execute_batch(
                r#"CREATE TRIGGER reject_pause BEFORE UPDATE OF value ON app_setting
                   WHEN NEW.key GLOB 'relay:*' AND NEW.value = '"Paused"'
                   BEGIN SELECT RAISE(ABORT, 'synthetic storage failure'); END;"#
            )?;
        }
        app.sites.lock().await.set_started(
            8080.try_into()?,
            &serde_json::from_value(json!({
                "mode":"tunnel","tunnelServer":server
            }))?,
            None,
        )?;
        app.tunnel
            .attach(&app, server.clone(), None, domain.clone(), Router::new())
            .await?;

        timeout(Duration::from_secs(5), async {
            loop {
                if app
                    .tunnel
                    .snapshot()
                    .is_some_and(|v| v["state"] == "unavailable")
                {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await?;

        let live_view = app.tunnel.snapshot().unwrap();
        assert_eq!(live_view["reason"], expected_reason);
        if fail_write {
            assert!(app.sites.lock().await.tunnel(&server)?.as_ref() == Some(&dead));
            assert!(live_view.get("url").is_none());
            let mut channel = hosted::ChannelAddress::Tunnel(app.tunnel.subscribe());
            assert_eq!(channel.event(false).into_value()["address"], live_view);
            app.tunnel.detach().await;
            assert!(domain.invitation_origin().is_none());
            assert!(app.tunnel.snapshot().is_none());
            app.shutdown().await;
            srv.abort();
            let _ = srv.await;
            continue;
        }
        assert!(
            live_view.get("url").is_none(),
            "{expected_reason} must clear dead url from live view: {live_view}"
        );
        assert!(
            matches!(
                app.sites.lock().await.tunnel(&server)?,
                Some(Registration::Paused)
            ),
            "{expected_reason} must persist Paused"
        );

        // Detaching after permanent failure must NOT revive the dead address as offline.
        app.tunnel.detach().await;
        assert_eq!(app.tunnel.snapshot(), None);
        app.shutdown().await;
        drop(app);

        // Restarting App (`resume`) and re-attaching must stay Paused without reviving dead url.
        let restarted = app_at(dir.path());
        restarted.tunnel.resume(&restarted).await?;
        assert_eq!(restarted.tunnel.snapshot(), None);
        restarted
            .tunnel
            .attach(&restarted, server.clone(), None, domain.clone(), Router::new())
            .await?;
        assert_eq!(
            restarted.tunnel.snapshot(),
            Some(json!({"server": server, "state": "offline"}))
        );
        assert!(restarted.tunnel.runtime.lock().await.worker.is_none());

        // Explicit `renew` from the Paused state (with no `url` field) succeeds and mints a fresh key.
        apply(
            &restarted,
            request(json!({"action": "renew", "tunnelServer": server})),
            None,
        )
        .await
        .unwrap();
        assert!(matches!(
            restarted.sites.lock().await.tunnel(&server)?,
            Some(Registration::Owned { origin: None, intent: Intent::Keep, .. })
        ));

        restarted.shutdown().await;
        srv.abort();
        let _ = srv.await;
    }
    Ok(())
}

#[tokio::test]
async fn concurrent_renew_from_paused_keeps_first_key_while_registration_in_flight() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let server = format!("http://{addr}");
    let registered_origin = format!("http://aaaaaaaaaaaaaaaa.localhost:{}", addr.port());

    let (entered_tx, entered_rx) = tokio::sync::oneshot::channel::<()>();
    let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
    let entered_slot = Arc::new(std::sync::Mutex::new(Some(entered_tx)));
    let release_slot = Arc::new(Mutex::new(Some(release_rx)));
    let origin_reply = registered_origin.clone();

    let router = Router::new().route(
        "/v1/channel",
        post(move || {
            let entered_slot = entered_slot.clone();
            let release_slot = release_slot.clone();
            let origin_reply = origin_reply.clone();
            async move {
                if let Some(tx) = entered_slot.lock().unwrap().take() {
                    let _ = tx.send(());
                }
                if let Some(rx) = release_slot.lock().await.take() {
                    let _ = rx.await;
                }
                (
                    StatusCode::CREATED,
                    Json(json!({"origin": origin_reply})),
                )
            }
        }),
    );
    let srv = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });

    let domain = Domain::open(
        &dir.path().join("domain"),
        Some("test"),
        "http://127.0.0.1:8080".into(),
        None,
        vec![],
    )?;
    let app = app_at(dir.path());
    app.sites.lock().await.set_tunnel(&server, &Registration::Paused)?;
    app.tunnel
        .attach(&app, server.clone(), None, domain.clone(), Router::new())
        .await?;
    assert_eq!(
        app.tunnel.snapshot(),
        Some(json!({"server": server, "state": "offline"}))
    );

    // Tab 1 sends `renew` from `Paused`; mints K1 and blocks in-flight on POST /v1/channel.
    apply(
        &app,
        request(json!({"action": "renew", "tunnelServer": server})),
        None,
    )
    .await
    .unwrap();
    timeout(Duration::from_secs(5), entered_rx)
        .await
        .expect("first renew must start POST /v1/channel")?;

    let Some(Registration::Owned {
        key: first_key,
        origin: None,
        ..
    }) = app.sites.lock().await.tunnel(&server)?
    else {
        panic!("expected pending Owned key after first renew");
    };

    // Tab 2 sends a concurrent URL-less `renew` from its stale `Paused` view: must be rejected
    // with 409 `tunnel_changed` without replacing K1 or interrupting the in-flight request.
    let (status, body) = apply(
        &app,
        request(json!({"action": "renew", "tunnelServer": server})),
        None,
    )
    .await
    .unwrap_err();
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["reason"], "tunnel_changed");

    let Some(Registration::Owned {
        key: key_after_second,
        origin: None,
        ..
    }) = app.sites.lock().await.tunnel(&server)?
    else {
        panic!("first renew key must remain intact after rejected second renew");
    };
    assert_eq!(key_after_second, first_key);

    // Release POST /v1/channel reply and verify K1 persists the returned origin cleanly.
    let _ = release_tx.send(());
    timeout(Duration::from_secs(5), async {
        loop {
            if matches!(
                app.sites.lock().await.tunnel(&server).unwrap(),
                Some(Registration::Owned { ref key, origin: Some(ref orig), .. })
                    if key == &first_key && orig == &registered_origin
            ) {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await?;

    app.shutdown().await;
    srv.abort();
    let _ = srv.await;
    Ok(())
}

#[tokio::test]
async fn permanent_error_pause_preserves_racing_retire_and_completes_before_detach() -> Result<()> {
    use std::sync::atomic::{AtomicUsize, Ordering};

    // Case 1: Worker receives permanent `410 retired` and blocks right before `pause_if_current`
    // writes SQLite. Meanwhile `Action::Retire` persists `retiring: true` and awaits `stop()`.
    // Conditional `sites_io` must NOT overwrite `retiring: true`, `Action::Retire` must NOT
    // trigger `POST /v1/channel`, and restarting App must NOT revive the dead address.
    {
        let dir = tempfile::tempdir()?;
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let server = format!("http://{}", listener.local_addr()?);
        let post_count = Arc::new(AtomicUsize::new(0));
        let delete_count = Arc::new(AtomicUsize::new(0));
        let post_counter = post_count.clone();
        let delete_counter = delete_count.clone();
        let router = Router::new()
            .route(
                "/v1/tunnel",
                get(|| async {
                    (
                        StatusCode::GONE,
                        [(header::CONTENT_TYPE, PROBLEM_JSON_MEDIA_TYPE)],
                        format!(r#"{{"type":"{PROBLEM_RETIRED}","status":410}}"#),
                    )
                        .into_response()
                }),
            )
            .route(
                "/v1/channel",
                post(move || {
                    let post_counter = post_counter.clone();
                    async move {
                        post_counter.fetch_add(1, Ordering::SeqCst);
                        StatusCode::INTERNAL_SERVER_ERROR
                    }
                })
                .delete(move || {
                    let delete_counter = delete_counter.clone();
                    async move {
                        delete_counter.fetch_add(1, Ordering::SeqCst);
                        StatusCode::NO_CONTENT
                    }
                }),
            );
        let srv = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });

        let domain = Domain::open(
            &dir.path().join("domain"),
            Some("test"),
            "http://127.0.0.1:8080".into(),
            None,
            vec![],
        )?;
        let app = app_at(dir.path());
        let old = saved(domain.identity().0, "aaaaaaaaaaaaaaaa", false);
        let old_url = old.origin().unwrap().to_owned();
        app.sites.lock().await.set_tunnel(&server, &old)?;
        app.sites.lock().await.set_started(
            8080.try_into()?,
            &serde_json::from_value(json!({
                "mode":"tunnel","tunnelServer":server
            }))?,
            None,
        )?;

        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        *app.tunnel.before_permanent_pause.lock().unwrap() = Some((entered_tx, release_rx));

        app.tunnel
            .attach(&app, server.clone(), None, domain.clone(), Router::new())
            .await?;
        timeout(Duration::from_secs(5), entered_rx)
            .await
            .expect("worker must reach pause_if_current barrier after 410 retired")?;

        let retire_app = app.clone();
        let retire_server = server.clone();
        let retire_url = old_url.clone();
        let retire_task = tokio::spawn(async move {
            apply(
                &retire_app,
                request(json!({
                    "action": "retire",
                    "tunnelServer": retire_server,
                    "url": retire_url
                })),
                None,
            )
            .await
        });

        // Wait until `Action::Retire` has persisted `retiring: true` and is awaiting `stop()`.
        timeout(Duration::from_secs(5), async {
            loop {
                if matches!(
                    app.sites.lock().await.tunnel(&server).unwrap(),
                    Some(Registration::Owned { intent: Intent::Retire, .. })
                ) {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await?;

        // Release worker: conditional CAS sees `retiring: true` and refuses to overwrite with Paused.
        let _ = release_tx.send(());
        timeout(Duration::from_secs(5), retire_task)
            .await
            .expect("retire must finish once worker exits")?
            .unwrap();

        // Wait until retirement DELETE finishes and transitions storage cleanly to Paused.
        timeout(Duration::from_secs(5), async {
            loop {
                if matches!(
                    app.sites.lock().await.tunnel(&server).unwrap(),
                    Some(Registration::Paused)
                ) && app.tunnel.runtime.lock().await.retirements.is_empty()
                {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await?;

        assert_eq!(
            post_count.load(Ordering::SeqCst),
            0,
            "racing Retire must never fall through into POST /v1/channel"
        );
        assert_eq!(delete_count.load(Ordering::SeqCst), 1);
        app.shutdown().await;
        drop(app);

        // Restarting App must never revive the retired address.
        let restarted = app_at(dir.path());
        restarted.tunnel.resume(&restarted).await?;
        assert_eq!(restarted.tunnel.snapshot(), None);
        restarted
            .tunnel
            .attach(&restarted, server.clone(), None, domain.clone(), Router::new())
            .await?;
        assert_eq!(
            restarted.tunnel.snapshot(),
            Some(json!({"server": server, "state": "offline"}))
        );
        assert!(restarted.tunnel.runtime.lock().await.worker.is_none());
        assert_eq!(post_count.load(Ordering::SeqCst), 0);

        restarted.shutdown().await;
        srv.abort();
        let _ = srv.await;
    }

    // A permanent rejection can land while detach or retry waits for the worker to stop.
    // Both must respect the worker's final write, including after an App restart.
    for retry in [false, true] {
        let dir = tempfile::tempdir()?;
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let server = format!("http://{}", listener.local_addr()?);
        let router = Router::new().route(
            "/v1/tunnel",
            get(|| async {
                (
                    StatusCode::GONE,
                    [(header::CONTENT_TYPE, PROBLEM_JSON_MEDIA_TYPE)],
                    format!(r#"{{"type":"{PROBLEM_RETIRED}","status":410}}"#),
                )
                    .into_response()
            }),
        );
        let srv = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });

        let domain = Domain::open(
            &dir.path().join("domain"),
            Some("test"),
            "http://127.0.0.1:8080".into(),
            None,
            vec![],
        )?;
        let app = app_at(dir.path());
        let old = saved(domain.identity().0, "bbbbbbbbbbbbbbbb", false);
        app.sites.lock().await.set_tunnel(&server, &old)?;
        app.sites.lock().await.set_started(
            8080.try_into()?,
            &serde_json::from_value(json!({
                "mode":"tunnel","tunnelServer":server
            }))?,
            None,
        )?;

        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        *app.tunnel.before_permanent_pause.lock().unwrap() = Some((entered_tx, release_rx));

        app.tunnel
            .attach(&app, server.clone(), None, domain.clone(), Router::new())
            .await?;
        timeout(Duration::from_secs(5), entered_rx)
            .await
            .expect("worker must reach pause_if_current barrier after 410 retired")?;

        let mut stopped = {
            let runtime = app.tunnel.runtime.lock().await;
            runtime.worker.as_ref().unwrap().stop.subscribe()
        };
        let target = app.clone();
        let retry_request = request(json!({
            "action":"retry", "tunnelServer":server, "url":old.origin()
        }));
        let task = tokio::spawn(async move {
            if retry {
                apply(&target, retry_request, None).await.unwrap();
            } else {
                target.tunnel.detach().await;
            }
        });

        timeout(Duration::from_secs(5), stopped.changed()).await??;
        let _ = release_tx.send(());
        timeout(Duration::from_secs(5), task).await??;

        let offline = json!({"server":server,"state":"offline"});
        assert_eq!(app.tunnel.snapshot(), retry.then_some(offline));
        assert!(app.tunnel.runtime.lock().await.worker.is_none());
        assert!(matches!(
            app.sites.lock().await.tunnel(&server)?,
            Some(Registration::Paused)
        ));
        app.shutdown().await;
        drop(app);

        let restarted = app_at(dir.path());
        restarted.tunnel.resume(&restarted).await?;
        assert_eq!(restarted.tunnel.snapshot(), None);
        restarted
            .tunnel
            .attach(&restarted, server.clone(), None, domain.clone(), Router::new())
            .await?;
        assert_eq!(
            restarted.tunnel.snapshot(),
            Some(json!({"server": server, "state": "offline"}))
        );
        assert!(restarted.tunnel.runtime.lock().await.worker.is_none());

        restarted.shutdown().await;
        srv.abort();
        let _ = srv.await;
    }

    Ok(())
}

#[test]
fn replace_preserves_legacy_intent_and_is_launcher_only() -> Result<()> {
    let channel = Uuid::new_v4();
    let key = protocol::generate_channel_key()?;
    let origin = "http://aaaaaaaaaaaaaaaa.localhost";
    let legacy = |retiring: bool| json!({"Owned": {
        "channel": channel, "key": key, "origin": origin, "retiring": retiring
    }});
    assert!(matches!(serde_json::from_value::<Registration>(legacy(false))?,
        Registration::Owned { intent: Intent::Keep, .. }));
    assert!(matches!(serde_json::from_value::<Registration>(legacy(true))?,
        Registration::Owned { intent: Intent::Retire, .. }));
    let record = Registration::Owned {
        channel, key: key.clone(), origin: Some(origin.into()), intent: Intent::Replace,
    };
    let mut expected = legacy(true);
    expected["Owned"]["replacing"] = json!(true);
    assert!(serde_json::to_value(&record)? == expected);
    expected["Owned"]["retiring"] = json!(false);
    assert!(serde_json::from_value::<Registration>(expected).is_err());
    let action = json!({"id":"fixture", "type":"tunnel_address", "action":"replace",
        "tunnelServer":"http://127.0.0.1:8080", "url":origin});
    assert!(request(action.clone()).launcher_only());
    Ok(())
}

// Only the two control methods are served. No tunnel can open on this listener.
struct ControlCall {
    method: axum::http::Method,
    authorization: String,
    reply: tokio::sync::oneshot::Sender<axum::response::Response>,
}

async fn next_call(
    calls: &mut tokio::sync::mpsc::Receiver<ControlCall>,
    method: axum::http::Method,
) -> Result<ControlCall> {
    let call = timeout(Duration::from_secs(5), calls.recv()).await?.expect("node stopped");
    assert_eq!(call.method, method);
    Ok(call)
}

#[tokio::test]
async fn replace_waits_for_confirmed_retirement_and_keeps_the_new_key_until_registered() -> Result<()> {
    use axum::http::Method;
    use tokio::sync::{mpsc, oneshot};

    for case in ["confirmed", "credential", "stopped", "switched", "switched-failure", "restart", "lost-reply", "retry-retire"] {
        let dir = tempfile::tempdir()?;
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let server = format!("http://{addr}");
        let (send, mut calls) = mpsc::channel(4);
        let control = move |method: Method, headers: axum::http::HeaderMap| {
            let send = send.clone();
            async move {
                let (reply, answer) = oneshot::channel();
                let authorization = headers[header::AUTHORIZATION].to_str().unwrap().to_owned();
                let _ = send.send(ControlCall { method, authorization, reply }).await;
                answer.await.unwrap_or_else(|_| StatusCode::SERVICE_UNAVAILABLE.into_response())
            }
        };
        let router = Router::new().route("/v1/channel", post(control.clone()).delete(control));
        let node = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let domain = Domain::open(&dir.path().join("domain"), Some("test"),
            "http://127.0.0.1:8080".into(), None, vec![])?;
        let channel = domain.identity().0;
        let old = saved(channel, "aaaaaaaaaaaaaaaa", false);
        let Registration::Owned { key: old_key, .. } = &old else { unreachable!() };
        let action = |name: &str| request(json!({
            "action":name, "tunnelServer":server, "url":old.origin().unwrap()
        }));
        let mut app = app_at(dir.path());
        app.sites.lock().await.set_tunnel(&server, &old)?;
        app.tunnel.attach(&app, server.clone(), None, domain.clone(), Router::new()).await?;

        for bad in [
            json!({"action":"replace", "tunnelServer":server, "url":"http://cccccccccccccccc.localhost"}),
            json!({"action":"replace", "tunnelServer":"http://127.0.0.1:1", "url":old.origin()}),
        ] {
            assert_eq!(apply(&app, request(bad), None).await.unwrap_err().0, StatusCode::CONFLICT);
        }
        let mut with_key = action("replace");
        with_key.tunnel_join_key = Some("fixture".into());
        assert_eq!(apply(&app, with_key, None).await.unwrap_err().0, StatusCode::BAD_REQUEST);

        let permission = Arc::new(crate::app::Permission::new(Uuid::new_v4()));
        let denied = from_channel(app.clone(), permission, channel, action("replace")).await.unwrap_err();
        assert_eq!(denied.to_string(), "unsupported");

        // Drop the caller while the actor is waiting for its lock.
        let guard = app.tunnel.runtime.lock().await;
        {
            let mut caller = Box::pin(submit(app.clone(), action("replace"), None));
            assert!(futures_util::poll!(caller.as_mut()).is_pending());
        }
        drop(guard);
        let delete = next_call(&mut calls, Method::DELETE).await?;
        assert!(delete.authorization == format!("Bearer {old_key}"));
        assert!(matches!(app.sites.lock().await.tunnel(&server)?,
            Some(Registration::Owned { intent: Intent::Replace, ref key, .. }) if key == old_key));
        assert_eq!(app.tunnel.snapshot().unwrap()["replacing"], true);
        assert!(domain.invitation_origin().is_none());
        let (status, _) = apply(&app, action("replace"), None).await.unwrap_err();
        assert_eq!(status, StatusCode::CONFLICT);
        assert!(calls.try_recv().is_err());

        let wait = |owner: Arc<App>| {
            let server = server.clone();
            async move {
                timeout(Duration::from_secs(5), async {
                    while owner.tunnel.runtime.lock().await.retirements.contains_key(&server) {
                        tokio::task::yield_now().await;
                    }
                }).await
            }
        };
        let delete = if case == "restart" || case == "retry-retire" {
            assert!(delete.reply.send((StatusCode::UNAUTHORIZED, "proxy error").into_response()).is_ok());
            wait(app.clone()).await?;
            assert!(app.tunnel.runtime.lock().await.worker.is_none());
            assert_eq!(app.sites.lock().await.pending_retirements()?.len(), 1);
            assert!(calls.try_recv().is_err());
            if case == "restart" {
                app.shutdown().await;
                drop(app);
                app = app_at(dir.path());
                app.tunnel.resume(&app).await?;
            } else {
                apply(&app, action("retire"), None).await.unwrap();
            }
            let retry = next_call(&mut calls, Method::DELETE).await?;
            assert!(retry.authorization == format!("Bearer {old_key}"));
            if case == "restart" {
                app.tunnel.attach(&app, server.clone(), None, domain.clone(), Router::new()).await?;
            }
            retry
        } else {
            delete
        };
        let other = if matches!(case, "switched" | "switched-failure") {
            let other = Domain::open(&dir.path().join("other"), Some("other"),
                "http://127.0.0.1:8081".into(), None, vec![])?;
            app.tunnel.detach().await;
            app.tunnel.attach(&app, server.clone(), None, other.clone(), Router::new()).await?;
            Some(other)
        } else { None };
        let mut control = hosted::ChannelAddress::Tunnel(app.tunnel.subscribe());
        let check_retiring = |control: &mut hosted::ChannelAddress, state: &str| {
            let event = control.event(false).into_value();
            let mut launcher = app.tunnel.snapshot().unwrap();
            assert_eq!(launcher["state"], state);
            assert_eq!(launcher["replacing"], true);
            assert_eq!(launcher["retiring"], true);
            assert_eq!(launcher.as_object_mut().unwrap().remove("url"), Some(json!(old.origin())));
            assert_eq!(event["address"], launcher);
        };
        check_retiring(&mut control, "retiring");
        let delete = if case == "switched-failure" {
            assert!(delete.reply.send(StatusCode::SERVICE_UNAVAILABLE.into_response()).is_ok());
            wait(app.clone()).await?;
            check_retiring(&mut control, "unavailable");
            assert_eq!(app.sites.lock().await.pending_retirements()?.len(), 1);
            assert!(calls.try_recv().is_err());
            apply(&app, action("retire"), None).await.unwrap();
            let retry = next_call(&mut calls, Method::DELETE).await?;
            assert!(retry.authorization == format!("Bearer {old_key}"));
            check_retiring(&mut control, "retiring");
            retry
        } else {
            delete
        };
        if case == "stopped" { app.tunnel.begin_drain().await; }
        let response = if case == "credential" {
            (StatusCode::UNAUTHORIZED, [(header::CONTENT_TYPE, PROBLEM_JSON_MEDIA_TYPE)],
                format!(r#"{{"type":"{PROBLEM_CREDENTIAL}","status":401}}"#)).into_response()
        } else {
            StatusCode::NO_CONTENT.into_response()
        };
        assert!(delete.reply.send(response).is_ok());
        wait(app.clone()).await?;
        let Some(Registration::Owned { channel: owner, key, origin: None, intent: Intent::Keep }) =
            app.sites.lock().await.tunnel(&server)? else { panic!("expected pending replacement: {case}") };
        assert_eq!(owner, channel);
        assert!(key != *old_key);
        if case == "stopped" || other.is_some() {
            assert!(control.event(false).into_value()["address"].get("url").is_none());
            assert!(app.tunnel.runtime.lock().await.worker.is_none());
            assert!(calls.try_recv().is_err());
            if let Some(other) = other {
                assert!(other.invitation_origin().is_none());
            }
        } else {
            let mut post = next_call(&mut calls, Method::POST).await?;
            assert!(post.authorization == format!("Bearer {key}"));
            if case == "lost-reply" {
                // A stopped registration gets no reply. The next attach must replay the same key.
                app.tunnel.detach().await;
                drop(post);
                app.tunnel.attach(&app, server.clone(), None, domain.clone(), Router::new()).await?;
                post = next_call(&mut calls, Method::POST).await?;
                assert!(post.authorization == format!("Bearer {key}"));
            }
            let origin = format!("http://bbbbbbbbbbbbbbbb.localhost:{}", addr.port());
            assert!(post.reply.send((StatusCode::CREATED, Json(json!({"origin":origin}))).into_response()).is_ok());
            timeout(Duration::from_secs(5), async {
                loop {
                    if matches!(app.sites.lock().await.tunnel(&server).unwrap(),
                        Some(Registration::Owned { key: ref live, origin: Some(ref url), intent: Intent::Keep, .. })
                            if live == &key && url == &origin)
                        && control.event(false).into_value()["address"]["url"] == origin
                    {
                        break;
                    }
                    tokio::task::yield_now().await;
                }
            }).await?;
        }
        assert!(app.sites.lock().await.pending_retirements()?.is_empty());
        app.shutdown().await;
        assert!(calls.try_recv().is_err());
        node.abort();
        let _ = node.await;
    }
    Ok(())
}
