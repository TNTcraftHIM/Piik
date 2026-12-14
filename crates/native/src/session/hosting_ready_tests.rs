use super::*;
use anyhow::{ensure, Context as _};
use piik_core::{wire::Request, Authority};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request as UpgradeRequest};

async fn local_endpoint(commands: &mpsc::Sender<HostCommand>) -> Result<Option<Uuid>> {
    request(commands.reserve().await, HostCommand::LocalEndpoint).await
}

async fn set_capacity(commands: &mpsc::Sender<HostCommand>, session_id: Uuid, capacity: u32) -> Result<RelayCapacityState> {
    request(commands.reserve().await, |result| HostCommand::RelayCapacity {
        request: RelayCapacityRequest::Set { session_id, capacity: Some(capacity) }, result,
    }).await?.map_err(anyhow::Error::msg)
}

#[tokio::test]
async fn host_request_reports_unavailable_before_or_after_handoff() {
    let (commands, mut host) = mpsc::channel(1);
    let response = request(commands.reserve().await, HostCommand::LocalEndpoint);
    drop(host.try_recv().unwrap());
    assert_eq!(response.await.unwrap_err().to_string(), "hosting_unavailable");
    drop(host);
    assert_eq!(local_endpoint(&commands).await.unwrap_err().to_string(), "hosting_unavailable");
}

#[tokio::test]
async fn current_host_readiness_retires_between_actual_admissions_and_on_stop() -> Result<()> {
    check_readmission(true).await
}

#[tokio::test]
async fn fresh_admission_resolves_registration_for_an_absent_room() -> Result<()> {
    check_readmission(false).await
}

async fn check_readmission(room_in_domain: bool) -> Result<()> {
    let directory = tempfile::tempdir()?;
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let mut authority = Authority::new("owned-ready".into(), vec![]).map_err(anyhow::Error::msg)?;
    let identity = authority.identity();
    // No ICE peers or public discovery. The fixed loopback entry bypasses router lookup.
    let udp = crate::peer::server_udp::ServerUdp::bind(&[("127.0.0.1:0".parse()?, None)])?;
    let (commands, requests) = mpsc::channel(4);
    let (ready, mut status) = watch::channel(None);
    let (stop, stopped) = oneshot::channel();
    let task = tokio::spawn(run_host(
        Routing::OwnedListener,
        Config {
            url: format!("ws://{}/channel", listener.local_addr()?),
            origin: "http://owned.invalid".into(),
            name: "Owned readiness".into(),
            owner_key: Some("owned-ready".into()),
            credential: None,
            server_udp: Some(udp),
        },
        vec![],
        Some(Hosting {
            preparation: None,
            relay_capacity: None,
            directory: directory.path().into(),
            identity,
            commands: requests,
            ready,
            desktop: None,
        }),
        None,
        async move {
            let _ = stopped.await;
        },
    ));
    let observed = async {
        let (stream, _) = listener.accept().await?;
        ensure!(status.borrow().is_none());
        let refused = tokio_tungstenite::accept_hdr_async(stream, |_: &UpgradeRequest, _| {
            let mut response = ErrorResponse::new(None);
            *response.status_mut() = tokio_tungstenite::tungstenite::http::StatusCode::SERVICE_UNAVAILABLE;
            Err(response)
        })
        .await;
        ensure!(refused.is_err());
        status
            .wait_for(|value| matches!(value, Some(Err(code)) if code == "hosting_unavailable"))
            .await?;
        ensure!(local_endpoint(&commands).await?.is_none());

        // The same Host stays alive and dials again after the refused upgrade.
        let connection = Uuid::new_v4();
        let (stream, _) = listener.accept().await?;
        let mut first = tokio_tungstenite::accept_async(stream).await?;
        let join = first.next().await.context("first join missing")??;
        let effects = authority.handle(
            connection,
            Request::parse(join.to_text()?).map_err(|error| anyhow!("join: {error:?}"))?,
            0,
        );
        ensure!(local_endpoint(&commands).await?.is_none());
        let mut first_id = None;
        for (recipient, event) in effects.events {
            if recipient != connection {
                continue;
            }
            if let Event::Welcome { session_id, .. } = &event {
                first_id = Some(*session_id);
            }
            first
                .send(Message::Text(serde_json::to_string(&event)?.into()))
                .await?;
        }
        status
            .wait_for(|value| matches!(value, Some(Ok(_))))
            .await?;
        let (answer, response) = oneshot::channel();
        commands
            .send(HostCommand::Describe(answer))
            .await
            .map_err(|_| anyhow!("host command closed"))?;
        ensure!(
            response.await?.map_err(anyhow::Error::msg)?.session_id
                == first_id.context("first welcome missing")?
        );
        ensure!(local_endpoint(&commands).await? == first_id);

        // The first registration of a copied room must already have durable history.
        use piik_core::{
            backup::{DeletedHistoryRow, HistoryRow, RoomMetadata},
            RoomBackup,
        };
        let id = Uuid::new_v4().to_string();
        let policy = RoomState::new(
            id.clone(),
            "Copy".into(),
            Default::default(),
            identity.1,
            RoomAccess::Public,
            false,
            None,
        )
        .map_err(anyhow::Error::msg)?;
        let permit = Arc::new(tokio::sync::Semaphore::new(1));
        let mut retry_response = None;
        for seq in [7, 9] {
            let staging = tempfile::tempdir()?;
            let row = HistoryRow::Deleted(DeletedHistoryRow {
                seq,
                retry_key: "a".repeat(64),
            });
            let room = RoomBackup::stage(
                &staging.path().join("room.sqlite"),
                RoomMetadata {
                    version: RoomMetadata::VERSION,
                    domain_id: identity.0,
                    policy: policy.clone(),
                    own_credential: None,
                    retained_files: vec![],
                },
                [Ok(row)],
            )
            .map_err(anyhow::Error::from_boxed)?;
            let (result, response) = oneshot::channel();
            commands
                .send(HostCommand::CreateCopy {
                    snapshot: RoomSnapshot {
                        room,
                        directory: staging,
                    },
                    result,
                    scratch: permit.clone().acquire_owned().await?,
                })
                .await
                .map_err(|_| anyhow!("host command closed"))?;
            let registration = first.next().await.context("missing registration")??;
            let request = Request::parse(registration.to_text()?).map_err(|e| anyhow!("{e:?}"))?;
            ensure!(matches!(request.command, Command::HostRegister { .. }));
            let read = tempfile::tempdir()?;
            let copy = RoomBackup::snapshot_readonly(
                &directory.path().join(format!("{id}.sqlite")),
                &read.path().join("read.sqlite"),
                identity.0,
                &id,
                identity.1,
                None,
                || false,
            )
            .map_err(anyhow::Error::from_boxed)?;
            let mut rows = vec![];
            copy.for_each_row(|row| {
                rows.push(row.seq());
                Ok(())
            })
            .map_err(anyhow::Error::from_boxed)?;
            ensure!(rows == [seq]);
            if seq == 7 {
                first
                    .send(Message::Text(
                        serde_json::to_string(&Event::Reply { request_id: request.request_id.unwrap(), room_id: None, result: ReplyResult::Error { code: "fixture_denied".into() } })?
                        .into(),
                    ))
                    .await?;
                ensure!(response.await?.err().as_ref().map(OpenRoomError::reason) == Some("fixture_denied"));
                let entries = std::fs::read_dir(directory.path())?
                    .map(|entry| entry.map(|entry| entry.file_name()))
                    .collect::<std::io::Result<Vec<_>>>()?;
                ensure!(entries == [std::ffi::OsString::from(format!("{id}.sqlite.lock"))]);
                let lock = std::fs::OpenOptions::new()
                    .read(true)
                    .write(true)
                    .open(directory.path().join(&entries[0]))?;
                crate::hosted_room::try_lock_file(&lock)?;
            } else if room_in_domain {
                retry_response = Some(response);
            } else {
                first.send(Message::Text(serde_json::to_string(&Event::Reply {
                        request_id: request.request_id.unwrap(), room_id: None, result: ReplyResult::Unknown,
                    })?.into())).await?;
                ensure!(response.await?.err().as_ref().map(OpenRoomError::reason) == Some("room_created_connection_failed"));
                ensure!(directory.path().join(format!("{id}.sqlite")).try_exists()?);
            }
        }

        if room_in_domain {
            let admitted = authority.handle(
                connection,
                Request {
                    request_id: None,
                    command: Command::AdmitRoom {
                        room: RoomSummary::from_policy(&policy),
                    },
                },
                1,
            );
            ensure!(
                !admitted
                    .events
                    .iter()
                    .any(|(_, event)| matches!(event, Event::Error { .. })),
                "{:?}",
                serde_json::to_string(&admitted.events)?
            );
        }
        first.close(None).await?;
        status.wait_for(Option::is_none).await?;
        ensure!(
            local_endpoint(&commands).await? == first_id,
            "temporary admission loss erased retained local provenance"
        );
        let retained = first_id.context("missing retained session")?;
        ensure!(set_capacity(&commands, Uuid::new_v4(), 0).await.unwrap_err().to_string() == "app_context_changed");
        ensure!(set_capacity(&commands, retained, 0).await?.relay_override == Some(0));
        authority.disconnect(connection, 1);
        authority.expire(piik_core::RECOVERY_MS + 2);
        let next_connection = Uuid::new_v4();
        let (stream, _) = listener.accept().await?;
        let mut next = tokio_tungstenite::accept_async(stream).await?;
        let join = next.next().await.context("replacement join missing")??;
        let effects = authority.handle(
            next_connection,
            Request::parse(join.to_text()?).map_err(|error| anyhow!("join: {error:?}"))?,
            piik_core::RECOVERY_MS + 3,
        );
        ensure!(
            status.borrow().is_none(),
            "prior success survived before current Welcome"
        );
        ensure!(local_endpoint(&commands).await? == first_id);
        ensure!(set_capacity(&commands, retained, 2).await?.relay_override == Some(2));
        ensure!(status.borrow().is_none());
        let (answer, response) = oneshot::channel();
        commands
            .send(HostCommand::Describe(answer))
            .await
            .map_err(|_| anyhow!("host command closed"))?;
        ensure!(
            matches!(response.await?, Err(code) if code == "hosting_unavailable"),
            "nonadmitted actor changed its command semantics"
        );
        let mut next_id = None;
        for (recipient, event) in effects.events {
            if recipient != next_connection {
                continue;
            }
            if let Event::Welcome { session_id, .. } = &event {
                next_id = Some(*session_id);
            }
            next.send(Message::Text(serde_json::to_string(&event)?.into()))
                .await?;
        }
        // The limit set while unadmitted differs from the one this Join declared.
        let limit = next.next().await.context("missing current forwarding limit")??;
        let limit = Request::parse(limit.to_text()?).map_err(|e| anyhow!("{e:?}"))?;
        ensure!(matches!(limit.command, Command::SetAppForwardingLimit { limit: Some(2), .. }));
        if room_in_domain {
            let retry = next
                .next()
                .await
                .context("missing copy re-registration")??;
            let retry = Request::parse(retry.to_text()?).map_err(|e| anyhow!("{e:?}"))?;
            ensure!(matches!(retry.command, Command::HostRegister { .. }));
            next.send(Message::Text(
                serde_json::to_string(&Event::Reply { request_id: retry.request_id.unwrap(), room_id: None, result: ReplyResult::Error { code: "fixture_denied".into() } })?
                .into(),
            ))
            .await?;
        }
        status
            .wait_for(|value| matches!(value, Some(Ok(_))))
            .await?;
        let (answer, response) = oneshot::channel();
        commands
            .send(HostCommand::Describe(answer))
            .await
            .map_err(|_| anyhow!("host command closed"))?;
        let description = response.await?.map_err(anyhow::Error::msg)?;
        ensure!(Some(description.session_id) == next_id && next_id != first_id);
        ensure!(local_endpoint(&commands).await? == next_id);
        if let Some(response) = retry_response {
            ensure!(response.await?.err().as_ref().map(OpenRoomError::reason) == Some("room_created_connection_failed"));
        }
        ensure!(directory.path().join(format!("{id}.sqlite")).try_exists()?);
        Ok::<_, anyhow::Error>(())
    };
    let result = time::timeout(Duration::from_secs(5), observed).await;
    let _ = stop.send(());
    let ended = time::timeout(Duration::from_secs(2), task).await???;
    let _ = ended;
    result??;
    ensure!(
        matches!(&*status.borrow(), Some(Err(code)) if code == "hosting_stopped"),
        "terminal Native owner left success latched"
    );
    Ok(())
}

#[tokio::test]
async fn linked_app_restore_completes_reserved_room_copy_against_real_authority() -> Result<()> {
    use piik_core::{backup::RoomMetadata, RoomBackup};
    use serde_json::json;

    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let url = format!("ws://{}", listener.local_addr()?);
    let (client, server) = tokio::join!(tokio_tungstenite::connect_async(&url), async {
        tokio_tungstenite::accept_async(listener.accept().await?.0).await
    });
    let (mut socket, _) = client?;
    let mut remote = server?;

    let mut authority = Authority::new("owner-key".into(), vec![]).map_err(anyhow::Error::msg)?;
    let (domain_id, _) = authority.identity();
    let (browser_conn, app_conn) = (Uuid::new_v4(), Uuid::new_v4());
    let join_browser = authority.handle(
        browser_conn,
        Request::parse(&json!({
            "type":"join","name":"Creator","requestId":"j1",
            "major": piik_core::PRODUCT_VERSION.major, "minor": piik_core::PRODUCT_VERSION.minor,
            "canUsePeerTransport": true
        }).to_string()).unwrap(),
        0,
    );
    let (mut browser_state, credential) = join_browser
        .events
        .into_iter()
        .find_map(|(c, e)| match e {
            Event::Welcome { state, credential, .. } if c == browser_conn => Some((state, credential)),
            _ => None,
        })
        .unwrap();
    let join_app = authority.handle(
        app_conn,
        Request::parse(&json!({
            "type":"join","name":"Creator","credential":credential,"requestId":"j2",
            "major": piik_core::PRODUCT_VERSION.major, "minor": piik_core::PRODUCT_VERSION.minor,
            "canUsePeerTransport": true
        }).to_string()).unwrap(),
        1,
    );
    let app_welcome = join_app
        .events
        .into_iter()
        .find_map(|(c, e)| (c == app_conn && matches!(e, Event::Welcome { .. })).then_some(e))
        .unwrap();
    let (app_session, creator_id) = match &app_welcome {
        Event::Welcome { session_id, state, .. } => (
            *session_id,
            state.sessions.iter().find(|s| s.id == *session_id).unwrap().user_id,
        ),
        _ => unreachable!(),
    };

    let directory = tempfile::tempdir()?;
    let (_commands, received) = mpsc::channel(4);
    let mut session = Session {
        release_error: None,
        ingress: signaling_budget(),
        turn: None,
        local_slots: None,
        forwarding_limit: None,
        forwarding_seq: 0,
        last_decrease_seq: 0,
        min_valid_seq: 0,
        service_admission: None,
        signaling_retry: Duration::from_secs(1),
        starting_service: false,
        config: Config {
            url,
            origin: "http://127.0.0.1".into(),
            name: "Creator".into(),
            owner_key: None,
            credential: Some(credential),
            server_udp: None,
        },
        files: vec![],
        live: None,
        hosting: Some(Hosting {
            preparation: None,
            relay_capacity: None,
            directory: directory.path().into(),
            identity: (domain_id, creator_id),
            commands: received,
            ready: watch::channel(None).0,
            desktop: None,
        }),
        opening: BTreeMap::new(),
        #[cfg(feature = "capture")]
        retained: Default::default(),
        pending_captures: BTreeMap::new(),
        snapshot_jobs: Vec::new(),
        room_discovery: None,
    };
    session.event(app_welcome, &mut socket).await?;
    session.flush_tests(&mut socket).await?;

    // Browser allocates a room reservation (exact path used by importRoomCopy).
    let created = authority.handle(
        browser_conn,
        Request::parse(&json!({
            "type": "create_room",
            "room": {"name": "Copied", "icon": "couch", "access": "private", "hidden": true},
            "hasPassword": false,
            "requestId": "reserve-copy"
        }).to_string()).unwrap(),
        2,
    );
    let reserved = created
        .events
        .into_iter()
        .find_map(|(c, e)| match e {
            Event::Reply { result: ReplyResult::RoomCreated { room }, .. } if c == browser_conn => Some(room),
            _ => None,
        })
        .unwrap();
    ensure!(
        !session.live.as_ref().unwrap().room.snapshot.borrow().as_ref().unwrap().channel.rooms.iter().any(|r| r.id == reserved.id),
        "reserved rooms stay hidden from channel.rooms until HostRegister"
    );

    // App restores a room backup staged for that reserved room ID.
    let staging = tempfile::tempdir()?;
    let policy = reserved.new_policy(None, None, None).map_err(anyhow::Error::msg)?;
    let backup = RoomBackup::stage(
        &staging.path().join("room.sqlite"),
        RoomMetadata {
            version: RoomMetadata::VERSION,
            domain_id,
            policy,
            own_credential: None,
            retained_files: vec![],
        },
        std::iter::empty(),
    )
    .map_err(anyhow::Error::from_boxed)?;
    let (result, mut response) = oneshot::channel();
    session
        .restore_room(
            RestoreRoom {
                accept_installation: None,
                scratch: None,
                existing: None,
                snapshot: RoomSnapshot {
                    room: backup,
                    directory: staging,
                },
                result,
            },
            &mut socket,
        )
        .await?;

    // Pump commands between Native Session and real Authority until restore completes
    // and the first writer HostOutput makes the room available to Browser.
    let mut now = 3u64;
    let mut restored_summary = None;
    for _ in 0..16 {
        session.flush_tests(&mut socket).await?;
        if let Ok(outcome) = response.try_recv() {
            restored_summary = Some(outcome.map_err(|e| anyhow!("restore failed: {}", e.reason()))?);
        }
        let browser_ready = browser_state
            .channel
            .rooms
            .iter()
            .any(|r| {
                r.id == reserved.id
                    && r.available
                    && r.delivery.as_ref().is_some_and(|d| d.host_session_id == app_session)
            });
        if restored_summary.is_some() && browser_ready {
            break;
        }
        let frame = time::timeout(Duration::from_secs(2), remote.next())
            .await?
            .ok_or_else(|| anyhow!("native socket closed before restore completed"))??;
        let request = Request::parse(frame.to_text()?).map_err(|e| anyhow!("{e:?}"))?;
        let effects = authority.handle(app_conn, request, now);
        now += 1;
        for (recipient, event) in effects.events {
            if recipient == app_conn {
                session.event(event, &mut socket).await?;
            } else if recipient == browser_conn {
                if let Event::State { state } = event {
                    browser_state = state;
                }
            }
        }
    }
    let summary = restored_summary.ok_or_else(|| anyhow!("restore never resolved"))?;
    ensure!(summary.id == reserved.id);
    ensure!(
        browser_state.channel.rooms.iter().any(|r| {
            r.id == reserved.id
                && r.available
                && r.delivery.as_ref().is_some_and(|d| d.host_session_id == app_session)
        }),
        "restored copy must become live and hosted by the linked App session"
    );

    // An unreserved, unknown room ID for the same non-owner still fails via AdmitRoom without writing disk.
    let unknown_id = Uuid::new_v4().to_string();
    let unknown_staging = tempfile::tempdir()?;
    let unknown_policy = RoomState::new(
        unknown_id.clone(),
        "Unknown".into(),
        Default::default(),
        creator_id,
        RoomAccess::Private,
        true,
        None,
    )
    .map_err(anyhow::Error::msg)?;
    let unknown_backup = RoomBackup::stage(
        &unknown_staging.path().join("room.sqlite"),
        RoomMetadata {
            version: RoomMetadata::VERSION,
            domain_id,
            policy: unknown_policy,
            own_credential: None,
            retained_files: vec![],
        },
        std::iter::empty(),
    )
    .map_err(anyhow::Error::from_boxed)?;
    let (result, mut rejected) = oneshot::channel();
    session
        .restore_room(
            RestoreRoom {
                accept_installation: None,
                scratch: None,
                existing: None,
                snapshot: RoomSnapshot {
                    room: unknown_backup,
                    directory: unknown_staging,
                },
                result,
            },
            &mut socket,
        )
        .await?;
    session.flush_tests(&mut socket).await?;
    let frame = time::timeout(Duration::from_secs(2), remote.next())
        .await?
        .ok_or_else(|| anyhow!("missing AdmitRoom for unknown room"))??;
    let request = Request::parse(frame.to_text()?).map_err(|e| anyhow!("{e:?}"))?;
    ensure!(matches!(request.command, Command::AdmitRoom { .. }));
    let effects = authority.handle(app_conn, request, now);
    for (recipient, event) in effects.events {
        if recipient == app_conn {
            session.event(event, &mut socket).await?;
        }
    }
    let denied = rejected.try_recv()?.err().context("expected unknown room denial")?;
    ensure!(denied.reason() == "room_not_in_domain", "got {}", denied.reason());
    ensure!(!stored_rooms(directory.path())?.contains_key(&unknown_id));
    session.release().await?;
    Ok(())
}
