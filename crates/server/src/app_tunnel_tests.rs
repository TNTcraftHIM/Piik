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

fn app_at(dir: &Path) -> Arc<App> {
    Arc::new(fixture_app(dir, 0, Sites::open(dir).unwrap()))
}

fn saved(channel: Uuid, id: &str, retiring: bool) -> Registration {
    Registration::Owned {
        channel,
        key: protocol::generate_channel_key().unwrap(),
        origin: Some(format!("http://{id}.localhost")),
        retiring,
    }
}

fn request(value: Value) -> Request {
    serde_json::from_value(value).unwrap()
}

#[tokio::test]
async fn detach_keeps_the_address_without_an_obsolete_connection_failure() {
    let control = Control::default();
    let server = "http://localhost:8080";
    for retiring in [false, true] {
        let record = saved(Uuid::new_v4(), "aaaaaaaaaaaaaaaa", retiring);
        let failed = record.describe(server, "unavailable", Some("transport"));
        control.view.send_replace(Some(failed.clone()));
        control.detach().await;
        let expected = if retiring {
            failed
        } else {
            record.describe(server, "offline", None)
        };
        assert_eq!(control.snapshot(), Some(expected));
    }
    let record = saved(Uuid::new_v4(), "aaaaaaaaaaaaaaaa", false);
    let mut active = record.describe(server, "active", None);
    active["check"] = json!("unverified");
    control.view.send_replace(Some(active));
    control.detach().await;
    assert_eq!(
        control.snapshot(),
        Some(record.describe(server, "offline", None))
    );
    control.view.send_replace(Some(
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
                Some(Registration::Owned { retiring: true, .. })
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
            retiring: false,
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
            retiring: false,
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
        retiring,
        channel,
    }) = app.sites.lock().await.tunnel(&server)?
    else {
        panic!("expected renewed Owned record");
    };
    assert_ne!(key, old_key);
    assert!(origin.is_none());
    assert!(!retiring);
    assert_eq!(channel, domain.identity().0);

    // Exact #3282 reason contract verification.
    assert_eq!(reason(&TunnelError::InvalidJoinKey), "join_key");
    assert_eq!(reason(&TunnelError::CredentialInvalid), "credential");
    assert_eq!(reason(&TunnelError::Retired), "retired");
    assert_eq!(reason(&TunnelError::VersionRetired), "version_retired");
    assert_eq!(reason(&TunnelError::Superseded), "superseded");
    assert_eq!(reason(&TunnelError::RateLimited(None)), "rate_limited");
    assert_eq!(reason(&TunnelError::CapacityFull(None)), "capacity");
    assert_eq!(reason(&TunnelError::InvalidOrigin("bad".into())), "invalid_origin");
    assert_eq!(reason(&TunnelError::ProtocolRejected(400)), "transport");
    assert_eq!(reason(&TunnelError::Transport(anyhow::anyhow!("net"))), "transport");

    app.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn permanent_retired_or_credential_persists_paused_so_detach_and_restart_hide_dead_url() -> Result<()> {
    for (status, problem_type, expected_reason) in [
        (StatusCode::GONE, PROBLEM_RETIRED, "retired"),
        (StatusCode::UNAUTHORIZED, PROBLEM_CREDENTIAL, "credential"),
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
                    .is_some_and(|v| v["state"] == "unavailable" && v["reason"] == expected_reason)
                {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await?;

        let live_view = app.tunnel.snapshot().unwrap();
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
            Some(Registration::Owned { origin: None, retiring: false, .. })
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
                    Some(Registration::Owned { retiring: true, .. })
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
