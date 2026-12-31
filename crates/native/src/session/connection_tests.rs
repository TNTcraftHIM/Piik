use super::*;

#[tokio::test(start_paused = true)]
async fn native_channel_writes_share_the_wire_deadline() {
    let limit = piik_core::wire::WS_WRITE_TIMEOUT;
    for delay in [limit / 2, limit + Duration::from_secs(1)] {
        let mut sink = Box::pin(futures_util::sink::unfold((), move |(), _: Message| async move {
            time::sleep(delay).await;
            Ok::<(), SocketError>(())
        }));
        let started = Instant::now();
        let result = write_frame(&mut sink, Message::Text("test".into())).await;
        if delay < limit {
            result.unwrap();
        } else {
            assert!(matches!(
                result.unwrap_err().downcast_ref::<SocketError>(),
                Some(SocketError::Io(error)) if error.kind() == std::io::ErrorKind::TimedOut
            ));
            assert_eq!(started.elapsed(), limit);
        }
    }
}

#[test]
fn signaling_retries_spread_and_stay_capped() {
    let mut window = Duration::from_secs(1);
    for upper in [1, 2, 4, 8, 8, 8] {
        let limit = Duration::from_secs(upper);
        assert!((limit / 2..=limit).contains(&signaling_retry_delay(&mut window)));
    }
}

#[test]
fn signaling_stability_excludes_handshake_and_drain() {
    let welcome = Instant::now();
    assert!(!stable_signaling(None, welcome));
    assert!(!stable_signaling(Some(welcome), welcome + Duration::from_millis(4999)));
    assert!(stable_signaling(Some(welcome), welcome + Duration::from_secs(5)));
    assert!(!stable_signaling(Some(welcome + Duration::from_secs(6)), welcome));
}

#[tokio::test]
async fn reader_preserves_rejection_and_malformed_frame_before_close() {
    use tokio_tungstenite::tungstenite::protocol::Role;
    let (major, minor) = (PRODUCT_VERSION.major, PRODUCT_VERSION.minor);
    for (text, expected, direction) in [
        (
            r#"{"type":"error","code":"forbidden"}"#.to_owned(),
            "admission failed: forbidden",
            None,
        ),
        (
            serde_json::json!({"type":"incompatible_version","major":major+1,"minor":minor}).to_string(),
            "Update the App",
            Some("app-update"),
        ),
        (
            serde_json::json!({"type":"incompatible_version","major":major-1,"minor":minor}).to_string(),
            "Ask the channel administrator to update the Piik App or Server that hosts this channel.",
            Some("domain_update_required"),
        ),
        (
            serde_json::json!({"type":"welcome","major":major+1,"minor":minor}).to_string(),
            "Update the App",
            Some("app-update"),
        ),
        ("not-json".to_owned(), "invalid_channel_event", None),
    ] {
        let (local, remote) = tokio::io::duplex(4096);
        let mut socket = WebSocketStream::from_raw_socket(local, Role::Client, None).await;
        let mut peer = WebSocketStream::from_raw_socket(remote, Role::Server, None).await;
        let mut session = connection_session("ws://memory.invalid".into());
        let join = Command::Join {
            app_forwarding_limit: None,
        app_forwarding_seq: 0,
            snapshot_form: Default::default(),
            can_patch_state: false,
            can_page_room_removals: false,
            version: piik_core::PRODUCT_VERSION,
            name: "Memory client".into(),
            avatar: None,
            credential: None,
            owner_key: None,
            session_id: None,
            can_use_peer_transport: true,
            can_forward_strict_video: false,
            can_prepare_udp: false,
            can_receive_large_h264: false,
            can_receive_video_layers: false,
        };
        peer.send(Message::Text(text.into())).await.unwrap();
        peer.close(None).await.unwrap();
        let mut stop = std::pin::pin!(std::future::pending());
        let error = session
            .connected(&mut socket, join, &mut stop)
            .await
            .unwrap_err();
        assert!(format!("{error:#}").contains(expected), "{error:#}");
        if let Some(code) = direction {
            assert_eq!(error.to_string(), code);
        }
    }
}

#[tokio::test]
async fn reader_reports_transport_failure_after_preserving_accepted_frames() {
    use tokio_tungstenite::tungstenite::{error::ProtocolError, protocol::Role, Error};

    let (local, remote) = tokio::io::duplex(4096);
    let mut socket = WebSocketStream::from_raw_socket(local, Role::Client, None).await;
    let mut peer = WebSocketStream::from_raw_socket(remote, Role::Server, None).await;
    let text = r#"{"type":"ack","requestId":"accepted"}"#;
    peer.send(Message::Text(text.into())).await.unwrap();
    drop(peer); // An abrupt transport end has no WebSocket close handshake.

    let (sender, mut incoming) = mpsc::channel(1);
    let result = read_messages(&mut socket, sender).await;
    assert_eq!(incoming.recv().await.unwrap().text, text);
    assert!(incoming.recv().await.is_none());
    let error = result.expect_err("transport failure must not become a successful reader exit");
    assert!(matches!(
        error.downcast_ref::<Error>(),
        Some(Error::Protocol(ProtocolError::ResetWithoutClosingHandshake))
    ));
}

#[tokio::test]
async fn reader_keeps_invalid_utf8_on_carrier_recovery_path() {
    use tokio_tungstenite::tungstenite::protocol::{
        frame::{
            coding::{Data, OpCode},
            Frame,
        },
        Role,
    };

    let (local, remote) = tokio::io::duplex(4096);
    let mut socket = WebSocketStream::from_raw_socket(local, Role::Client, None).await;
    let mut peer = WebSocketStream::from_raw_socket(remote, Role::Server, None).await;
    peer.send(Message::Frame(Frame::message(
        vec![0xf0, 0x9f],
        OpCode::Data(Data::Text),
        false,
    )))
    .await
    .unwrap();
    peer.send(Message::Frame(Frame::message(
        Vec::<u8>::new(),
        OpCode::Data(Data::Continue),
        true,
    )))
    .await
    .unwrap();

    let mut session = connection_session("ws://memory.invalid".into());
    let join = Command::Join {
        app_forwarding_limit: None,
        app_forwarding_seq: 0,
        snapshot_form: Default::default(),
        can_patch_state: false,
        can_page_room_removals: false,
        version: piik_core::PRODUCT_VERSION,
        name: "Memory client".into(),
        avatar: None,
        credential: None,
        owner_key: None,
        session_id: None,
        can_use_peer_transport: true,
        can_forward_strict_video: false,
        can_prepare_udp: false,
        can_receive_large_h264: false,
        can_receive_video_layers: false,
    };
    let mut stop = std::pin::pin!(std::future::pending());
    assert!(!session
        .connected(&mut socket, join, &mut stop)
        .await
        .unwrap());
}

#[tokio::test(start_paused = true)]
async fn reader_services_ping_while_business_has_not_consumed_its_frame() {
    use tokio_tungstenite::tungstenite::protocol::Role;
    let (local, remote) = tokio::io::duplex(4096);
    let mut socket = WebSocketStream::from_raw_socket(local, Role::Client, None).await;
    let mut peer = WebSocketStream::from_raw_socket(remote, Role::Server, None).await;
    let (sender, mut incoming) = mpsc::channel(1);
    let (stop, stopped) = oneshot::channel();
    let task = tokio::spawn(async move {
        tokio::select! {
            _ = stopped => {},
            result = read_messages(&mut socket, sender) => panic!("reader ended: {result:?}"),
        }
    });
    peer.send(Message::Text(
        r#"{"type":"ack","requestId":"pending"}"#.into(),
    ))
    .await
    .unwrap();
    for delay in [8, 21, 8] {
        time::advance(Duration::from_secs(delay)).await;
        peer.send(Message::Ping(vec![1].into())).await.unwrap();
        assert!(
            matches!(peer.next().await, Some(Ok(Message::Pong(bytes))) if bytes.as_ref() == [1])
        );
        assert!(!task.is_finished());
    }
    assert_eq!(incoming.len(), 1, "business work remains queued");
    stop.send(()).unwrap();
    task.await.unwrap();
    let message = incoming.recv().await.unwrap();
    assert!(message.text.contains("pending"));
    let budget = message._budget.semaphore().clone();
    drop(message);
    assert_eq!(
        budget.available_permits(),
        SIGNALING_QUEUE_BYTES + std::mem::size_of::<Incoming>()
    );
}

#[tokio::test(start_paused = true)]
async fn a_full_ingress_budget_keeps_its_own_deadline() {
    let budget = Arc::new(tokio::sync::Semaphore::new(0));
    let (tx, mut rx) = mpsc::channel(1);
    let mut wire = futures_util::stream::iter([Ok(Message::Text("{}".into()))])
        .chain(futures_util::stream::pending());
    let started = Instant::now();
    let result = read_budgeted(&mut wire, tx, budget).await;
    assert!(result.unwrap_err().is::<time::error::Elapsed>());
    assert_eq!(started.elapsed(), Duration::from_secs(20));
    assert!(rx.try_recv().is_err());
}

#[tokio::test(start_paused = true)]
async fn reader_resumes_a_valid_frame_when_the_previous_turn_releases_its_bytes() {
    let a = r#"{"type":"ack","requestId":"a"}"#;
    let b = r#"{"type":"ack","requestId":"b"}"#;
    let capacity = a.len() + std::mem::size_of::<Incoming>();
    let budget = Arc::new(tokio::sync::Semaphore::new(capacity));
    let mut wire = futures_util::stream::iter([a, b].map(|s| Ok(Message::Text(s.into()))))
        .chain(futures_util::stream::pending());
    let (tx, mut rx) = mpsc::channel(2);
    let mut reader = Box::pin(read_budgeted(&mut wire, tx, budget.clone()));

    assert!(futures_util::poll!(&mut reader).is_pending());
    let observed = Instant::now();
    let first = rx.try_recv().unwrap();
    assert_eq!(first.text, a);
    time::advance(SIGNALING_IDLE_TIMEOUT / 2).await;
    assert!(futures_util::poll!(&mut reader).is_pending());
    assert!(rx.try_recv().is_err());
    drop(first);
    assert!(futures_util::poll!(&mut reader).is_pending());
    assert_eq!(rx.try_recv().unwrap().text, b);
    assert_eq!(budget.available_permits(), capacity);

    // Local queue progress cannot renew the physical carrier deadline.
    time::advance(SIGNALING_IDLE_TIMEOUT / 2).await;
    assert!(reader.await.unwrap_err().is::<time::error::Elapsed>());
    assert_eq!(observed.elapsed(), SIGNALING_IDLE_TIMEOUT);
}

fn connection_session(url: String) -> Session {
    Session {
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
            origin: "http://localhost".into(),
            name: "Pending capability".into(),
            owner_key: None,
            credential: None,
            server_udp: None,
        },
        files: vec![],
        live: None,
        hosting: None,
        opening: BTreeMap::new(),
        #[cfg(feature = "capture")]
        retained: Default::default(),
        pending_captures: BTreeMap::new(),
        snapshot_jobs: Vec::new(),
        room_discovery: None,
    }
}

#[tokio::test]
async fn slow_websocket_upgrade_reaches_join_on_the_first_connection() -> Result<()> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let mut session = connection_session(format!("ws://{}", listener.local_addr()?));
    let mut stopped = std::pin::pin!(std::future::pending());
    let server = async {
        let (tcp, _) = listener.accept().await?;
        time::pause();
        time::advance(Duration::from_secs(6)).await;
        time::resume();
        let mut socket = tokio_tungstenite::accept_async(tcp).await?;
        let packet = socket.next().await.ok_or_else(|| anyhow!("missing Join"))??;
        let request = piik_core::wire::Request::parse(packet.to_text()?).unwrap();
        assert!(matches!(request.command, Command::Join { .. }));
        Ok(())
    };
    tokio::select! {
        result = time::timeout(Duration::from_secs(12), server) => result?,
        result = session.drive(&mut stopped, Routing::OwnedListener) => panic!("session ended before Join: {result:?}"),
    }
}

#[tokio::test]
async fn stalled_handshake_can_be_stopped() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut session = connection_session(format!("ws://{}", listener.local_addr().unwrap()));
    let (stop, stopped) = oneshot::channel();
    let mut stopped = std::pin::pin!(async { stopped.await.unwrap() });
    let mut drive = std::pin::pin!(session.drive(&mut stopped, Routing::Configured));
    let _tcp = tokio::select! {
        tcp = time::timeout(Duration::from_secs(2), listener.accept()) => tcp.unwrap().unwrap(),
        result = &mut drive => panic!("session ended before handshake: {result:?}"),
    };
    stop.send(()).unwrap();
    time::timeout(Duration::from_secs(2), drive)
        .await
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn join_advertises_udp_preparation_for_ordinary_native() -> Result<()> {
    for (fixed, service) in [(false, false), (true, false), (true, true)] {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let mut session = connection_session(format!("ws://{}", listener.local_addr()?));
        let (admission, _requests) = mpsc::channel(1);
        if service {
            session.service_admission = Some(admission);
            session.starting_service = true;
            session.config.owner_key = Some("owner".into());
        }
        if fixed {
            session.config.server_udp = Some(crate::peer::server_udp::ServerUdp::bind(&[(
                "127.0.0.1:0".parse()?,
                None,
            )])?);
        }
        let mut stopped = std::pin::pin!(std::future::pending());
        let server = async {
            let mut socket = tokio_tungstenite::accept_async(listener.accept().await.unwrap().0)
                .await
                .unwrap();
            let packet = socket.next().await.unwrap().unwrap();
            piik_core::wire::Request::parse(packet.to_text().unwrap()).unwrap()
        };
        let start = Instant::now();
        let request = tokio::select! {
            request = time::timeout(Duration::from_secs(2), server) => request?,
            result = session.drive(&mut stopped, Routing::Configured) => panic!("session ended before Join: {result:?}"),
        };
        assert!(
            matches!(request.command, Command::Join {
                can_prepare_udp, can_page_room_removals, can_patch_state: false, ..
            } if can_prepare_udp != fixed && can_page_room_removals == service)
        );
        eprintln!("received Join fixed={fixed} after {:?}", start.elapsed());
    }
    Ok(())
}

#[tokio::test]
async fn stalled_handshake_drains_peer_events_and_keeps_the_endpoint_for_join() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut session = connection_session(format!("ws://{}", listener.local_addr().unwrap()));
    let directory = tempfile::tempdir().unwrap();
    let (host_commands, requests) = mpsc::channel(4);
    session.hosting = Some(Hosting {
        preparation: None,
        relay_capacity: None,
        directory: directory.path().into(),
        identity: (Uuid::new_v4(), Uuid::new_v4()),
        commands: requests,
        ready: watch::channel(None).0,
        desktop: None,
    });
    let local_endpoint = || async {
        let (result, response) = oneshot::channel();
        host_commands
            .send(HostCommand::LocalEndpoint(result))
            .await
            .unwrap();
        response.await.unwrap()
    };
    let previous = Uuid::new_v4();
    let (commands, events) = mpsc::channel(1);
    let probe = commands.clone();
    session.live = Some(Live {
        screen_copy: None,
        room_open_failures: Default::default(),
        forwarding_budget: Default::default(),
        local_retained: None,
        confirmed_retained: None,
        session: previous,
        room: RoomTurns {
            retained_forwarding: None,
            local: previous,
            rooms: BTreeMap::new().into(),
            snapshot: watch::channel(None).0,
        },
        peers: NativePeers::new(previous, vec![], commands),
        events: PeerEvents::new(events),
    });
    let (complete, handshake) = oneshot::channel();
    let server = async {
        let tcp = listener.accept().await.unwrap().0;
        handshake.await.unwrap();
        let mut socket = tokio_tungstenite::accept_async(tcp).await.unwrap();
        let packet = socket.next().await.unwrap().unwrap();
        let request = piik_core::wire::Request::parse(packet.to_text().unwrap()).unwrap();
        (socket, request)
    };
    let (stop, stopped) = oneshot::channel();
    let mut stopped = std::pin::pin!(async {
        let _ = stopped.await;
    });
    {
        let mut server = std::pin::pin!(server);
        let mut drive = std::pin::pin!(session.drive(&mut stopped, Routing::Configured));
        tokio::select! {
            _ = async {
                for _ in 0..2 {
                    probe.send(NativeEvent::CaptureEnded { publication_id: Uuid::new_v4(), error: None }).await.unwrap();
                }
                assert_eq!(local_endpoint().await, Some(previous));
            } => {},
            result = &mut drive => panic!("session ended during handshake: {result:?}"),
            _ = time::sleep(Duration::from_secs(2)) => panic!("peer events blocked before handshake"),
        }
        complete.send(()).unwrap();
        let (socket, request) = tokio::select! {
            result = &mut server => result,
            result = &mut drive => panic!("session ended before Join: {result:?}"),
            _ = time::sleep(Duration::from_secs(2)) => panic!("late handshake did not resume Join"),
        };
        assert!(
            matches!(
                request.command,
                Command::Join {
                    session_id: Some(id),
                    can_use_peer_transport: true,
                    can_forward_strict_video: true,
                    can_prepare_udp: true,
                    ..
                } if id == previous.to_string()
            ),
            "late handshake lost the running endpoint or advertised false capability"
        );
        drop(socket);
        stop.send(()).unwrap();
        time::timeout(Duration::from_secs(2), &mut drive)
            .await
            .unwrap()
            .unwrap();
    }
    session.release().await.unwrap();
}

#[cfg(not(feature = "capture"))]
#[tokio::test]
async fn unsupported_software_execution_rejects_before_room_or_capture_effects() {
    use crate::capture::{EncodingExecution, Settings, Target, TargetKind, VideoCodecMode};
    use futures_util::FutureExt;

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}", listener.local_addr().unwrap());
    let (client, remote) = tokio::join!(tokio_tungstenite::connect_async(&url), async {
        tokio_tungstenite::accept_async(listener.accept().await.unwrap().0).await
    });
    let mut socket = client.unwrap().0;
    let mut remote = remote.unwrap();
    let mut session = connection_session(url);
    let previous = Uuid::new_v4();
    let (commands, mut events) = mpsc::channel(8);
    session.live = Some(Live {
        screen_copy: None,
        room_open_failures: Default::default(),
        forwarding_budget: Default::default(),
        local_retained: None,
        confirmed_retained: None,
        session: previous,
        room: RoomTurns {
            retained_forwarding: None,
            local: previous,
            rooms: BTreeMap::new().into(),
            snapshot: watch::channel(None).0,
        },
        peers: NativePeers::new(previous, vec![], commands),
        events: PeerEvents::new(mpsc::channel(1).1),
    });
    for codec_mode in [
        VideoCodecMode::Auto,
        VideoCodecMode::H264,
        VideoCodecMode::Vp8,
    ] {
        let (result, response) = oneshot::channel();
        session
            .prepare_capture(
                PrepareCapture {
                    publication_id: Uuid::new_v4(),
                    room_id: "room".into(),
                    options: CaptureOptions {
                        target: Target {
                            kind: TargetKind::Picker,
                            source_id: "not-opened".into(),
                            title: "No device should open".into(),
                            pid: 0,
                            creation_time: None,
                        },
                        settings: Settings {
                            degradation_preference: crate::capture::DegradationPreference::Balanced,
                            width: 640,
                            height: 360,
                            fps: 30,
                            bitrate: 1_000_000,
                        },
                        codec_mode,
                        encoding_execution: EncodingExecution::Software,
                        audio: true,
                        show_capture_border: false,
                        show_cursor: None,
                        exclude_audio: None,
                        audio_process: Ok(None),
                        render_endpoint_id: None,
                    },
                    replaces: None,
                    result,
                },
                &mut socket,
            )
            .await
            .unwrap();
        assert_eq!(
            time::timeout(Duration::from_secs(2), response)
                .await
                .expect("unsupported request must reject without room confirmation")
                .unwrap()
                .err()
                .unwrap(),
            "unsupported_encoding_execution"
        );
        assert!(session.pending_captures.is_empty());
        assert!(
            remote.next().now_or_never().is_none(),
            "unsupported request entered room authority"
        );
        assert!(session
            .live
            .as_ref()
            .unwrap()
            .peers
            .capture_publications()
            .await
            .unwrap()
            .is_empty());
        assert!(events.try_recv().is_err());
    }
    session.release().await.unwrap();
}

#[tokio::test]
async fn refused_rejoin_retires_the_existing_endpoint_without_another_attempt() -> Result<()> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let mut session = connection_session(format!("ws://{}", listener.local_addr()?));
    let previous = Uuid::new_v4();
    let (commands, events) = mpsc::channel(4);
    session.live = Some(Live {
        screen_copy: None,
        room_open_failures: Default::default(),
        forwarding_budget: Default::default(),
        local_retained: None,
        confirmed_retained: None,
        session: previous,
        room: RoomTurns {
            retained_forwarding: None,
            local: previous,
            rooms: BTreeMap::new().into(),
            snapshot: watch::channel(None).0,
        },
        peers: NativePeers::new(previous, vec![], commands),
        events: PeerEvents::new(events),
    });
    let server = async {
        let mut socket = tokio_tungstenite::accept_async(listener.accept().await?.0).await?;
        let frame = socket.next().await.ok_or_else(|| anyhow!("missing Join"))??;
        let join = piik_core::wire::Request::parse(frame.to_text()?).map_err(|(_, reason)| anyhow!(reason))?;
        assert!(matches!(join.command, Command::Join { session_id: Some(id), .. } if id == previous.to_string()));
        socket.send(Message::Text(r#"{"type":"error","code":"invalid_name"}"#.into())).await?;
        socket.close(None).await?;
        Ok::<(), anyhow::Error>(())
    };
    let mut stop = std::pin::pin!(std::future::pending());
    let (reply, result) = time::timeout(Duration::from_secs(3), async {
        tokio::join!(server, session.drive(&mut stop, Routing::Configured))
    }).await?;
    reply?;
    assert!(format!("{:#}", result.unwrap_err()).contains("admission failed: invalid_name"));
    assert!(session.live.is_none());
    Ok(())
}
