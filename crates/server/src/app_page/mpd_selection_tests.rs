use super::*;
use axum::{
    body::Body,
    extract::{Request, State},
    http::Response,
    routing::get,
    Router,
};
use base64ct::{Base64, Encoding};
use std::sync::atomic::{AtomicUsize, Ordering};

#[path = "mpd_inspection_worker_tests.rs"]
pub(crate) mod worker_retirement;

// Owned clear SegmentBase input. No encrypted fixture is modified or admitted.
const CLEAR_MPD: &str = r#"<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT6S" minBufferTime="PT1S"><Period duration="PT6S"><AdaptationSet mimeType="video/mp4" contentType="video"><Representation id="same-video" bandwidth="100000" width="320" height="180" codecs="avc1.42c01e"><BaseURL>selected-video.mp4</BaseURL><SegmentBase indexRange="32-63"><Initialization range="0-31"/></SegmentBase></Representation><Representation id="unused-video" bandwidth="200000" width="640" height="360" codecs="avc1.42c01e"><BaseURL>unused-video.mp4</BaseURL><SegmentBase indexRange="32-63"><Initialization range="0-31"/></SegmentBase></Representation></AdaptationSet><AdaptationSet mimeType="audio/mp4" contentType="audio" lang="en"><Representation id="same-audio" bandwidth="64000" codecs="mp4a.40.2" audioSamplingRate="48000"><BaseURL>selected-audio.mp4</BaseURL><SegmentBase indexRange="32-63"><Initialization range="0-31"/></SegmentBase></Representation></AdaptationSet></Period></MPD>"#;

async fn owned_manifest(
    State(paths): State<Arc<Mutex<Vec<String>>>>,
    request: Request,
) -> Response<Body> {
    paths.lock().unwrap().push(request.uri().path().to_owned());
    if request.uri().path().ends_with(".mpd") {
        Response::builder()
            .header("content-type", "application/dash+xml")
            .body(Body::from(if request.uri().path() == "/a/manifest.mpd" {
                include_str!("../../../mpd/fixtures/oversized-alternatives.mpd")
            } else { CLEAR_MPD }))
            .unwrap()
    } else {
        panic!(
            "inspect/prepare must not fetch unrequested media: {}",
            request.uri().path()
        );
    }
}

fn selection(catalog: &Value) -> (Uuid, Uuid, Uuid) {
    let tracks = catalog["tracks"].as_array().unwrap();
    let id = |kind| {
        Uuid::parse_str(
            tracks.iter().find(|t| t["kind"] == kind).unwrap()["id"]
                .as_str()
                .unwrap(),
        )
        .unwrap()
    };
    (
        Uuid::parse_str(catalog["sourceId"].as_str().unwrap()).unwrap(),
        id("video"),
        id("audio"),
    )
}

// Include as a child module of app_page.rs; exercises the actual Connection methods.
#[tokio::test]
async fn mpd_catalog_replacement_rejects_stale_choices_without_retiring_active_reader() -> Result<()>
{
    let _ = rustls::crypto::ring::default_provider().install_default();
    let paths = Arc::new(Mutex::new(Vec::new()));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let origin = format!("http://{}", listener.local_addr()?);
    let router = Router::new()
        .route("/{*path}", get(owned_manifest))
        .with_state(paths.clone());
    let (shutdown, stopped) = oneshot::channel();
    let server = tokio::spawn(async move {
        axum::serve(listener, router)
            .with_graceful_shutdown(async {
                let _ = stopped.await;
            })
            .await
            .unwrap();
    });
    let page = Uuid::new_v4();
    let candidate_page = Uuid::new_v4();
    let choice_a = Uuid::new_v4();
    let choice_b = Uuid::new_v4();
    let (page_lifetime, retired) = watch::channel(false);
    let changed = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let replacement = changed.clone();
    let (events, _events) = mpsc::channel(8);
    let connection = Arc::new(Connection::new(
        Some(Arc::new(move |command| {
            match command {
                Command::Media {
                    page_id,
                    choice_id,
                    reply,
                    ..
                } => {
                    assert!(page_id == page || page_id == candidate_page);
                    let directory = if choice_id == choice_a {
                        "a"
                    } else {
                        assert_eq!(choice_id, choice_b);
                        "b"
                    };
                    let _ = reply.send(Ok((MediaContext {
                        url: format!("{origin}/{directory}/manifest.mpd"),
                        request: None,
                        format: Format::Dash,
                        size: replacement.load(Ordering::SeqCst).then_some(123),
                        retired: retired.clone(),
                        cookies: Arc::new(|_| Box::pin(async { Ok(None) })),
                    }, Default::default())));
                }
                Command::Retire { .. } => {}
                _ => panic!("unexpected native command"),
            }
            true
        })),
        events,
    ));
    let registrations = Arc::new(AtomicUsize::new(0));
    let revocations = Arc::new(Mutex::new(Vec::new()));
    let (host, mut commands) = mpsc::channel(8);
    let registered = registrations.clone();
    let revoked = revocations.clone();
    let session = Uuid::new_v4();
    let (_provider_lifetime, provider_retired) = watch::channel(false);
    let (failed_root_tx, mut failed_root_rx) = mpsc::channel(1);
    let host_task = tokio::spawn(async move {
        while let Some(command) = commands.recv().await {
            match command {
                HostCommand::RegisterWatchReader { result, resource_id, .. } => {
                    let reply = if registered.fetch_add(1, Ordering::SeqCst) != 1 {
                        Ok(piik_native::session::WatchReaderRegistration {
                            session_id: session,
                            retired: provider_retired.clone(),
                        })
                    } else {
                        failed_root_tx.send(resource_id).await.unwrap();
                        Err("hosting_unavailable".to_owned())
                    };
                    let _ = result.send(reply);
                }
                HostCommand::RevokeWatchReader { resource_id } => {
                    revoked.lock().unwrap().push(resource_id)
                }
                _ => panic!("unexpected host command"),
            }
        }
    });
    let a = connection
        .inspect_mpd(page, None, choice_a, Uuid::new_v4(), false)?
        .await?;
    if let Ok(path) = std::env::var("PIIK_MPD_CATALOG_EXPORT") {
        std::fs::write(path, serde_json::to_vec_pretty(&a)?)?;
    }
    let (source_a, video_a, audio_a) = selection(&a);
    assert!(a.get("retainedOnStop").is_none());
    connection
        .prepare_mpd_media(page, None, source_a, video_a, Some(audio_a), true, host.clone())?
        .await?;
    let root_a = connection.media_sources(page, None).byte_source.unwrap().resource_id;
    assert_ne!(root_a, source_a);
    let before = connection
        .read_resource(page, root_a, root_a, Uuid::new_v4(), 0, 65536)?
        .await?;
    let manifest = Base64::decode_vec(before["bytesBase64"].as_str().unwrap()).unwrap();
    let prefix = std::str::from_utf8(&manifest)?;
    assert!(prefix.contains("avc1.4d401f"));
    assert_eq!(registrations.load(Ordering::SeqCst), 1);
    let b = connection
        .inspect_mpd(page, None, choice_b, Uuid::new_v4(), true)?
        .await?;
    let (source_b, video_b, audio_b) = selection(&b);
    assert_eq!(b["retainedOnStop"], true);
    assert_ne!(source_a, source_b);
    assert_ne!(video_a, video_b);
    assert!(
        matches!(connection.prepare_mpd_media(page, None, source_a, video_a, Some(audio_a), false, host.clone()), Err(e) if e.to_string() == "watch_source_changed")
    );
    assert!(
        matches!(connection.prepare_mpd_media(page, None, source_b, video_a, Some(audio_b), false, host.clone()), Err(e) if e.to_string() == "watch_source_changed")
    );
    assert_eq!(registrations.load(Ordering::SeqCst), 1);
    let still_a = connection
        .read_resource(page, root_a, root_a, Uuid::new_v4(), 0, 65536)?
        .await?;
    assert_eq!(still_a["bytesBase64"], before["bytesBase64"]);
    assert!(
        matches!(connection.prepare_mpd_media(page, None, source_b, video_b, Some(audio_b), false, host.clone()), Err(e) if e.to_string() == "watch_source_busy")
    );
    assert_eq!(connection.media_sources(page, None).byte_source.unwrap().resource_id, root_a);
    // Both players live inside the same document.
    let candidate = connection
        .inspect_mpd(page, Some(candidate_page), choice_b, Uuid::new_v4(), true)?
        .await?;
    let (candidate_source, candidate_video, candidate_audio) = selection(&candidate);
    assert!(candidate.get("retainedOnStop").is_none());
    assert_ne!(candidate_source, source_b);
    assert!(
        matches!(connection.prepare_mpd_media(page, Some(candidate_page), source_b, video_b, Some(audio_b), false, host.clone()), Err(e) if e.to_string() == "watch_source_changed")
    );
    let failed = connection
        .prepare_mpd_media(
            page, Some(candidate_page),
            candidate_source,
            candidate_video,
            Some(candidate_audio),
            false,
            host.clone(),
        )?
        .await
        .unwrap_err();
    assert_eq!(failed.to_string(), "hosting_unavailable");
    assert!(connection.media_sources(page, Some(candidate_page)).byte_source.is_none());
    assert_eq!(connection.media_sources(page, None).byte_source.unwrap().resource_id, root_a);
    let after_failure = connection
        .read_resource(page, root_a, root_a, Uuid::new_v4(), 0, 65536)?
        .await?;
    assert_eq!(after_failure["bytesBase64"], before["bytesBase64"]);
    assert!(!revocations.lock().unwrap().contains(&root_a));
    assert_eq!(
        *paths.lock().unwrap(),
        vec!["/a/manifest.mpd", "/b/manifest.mpd", "/b/manifest.mpd"]
    );
    let failed_root = failed_root_rx.recv().await.unwrap();
    connection
        .prepare_mpd_media(
            page, Some(candidate_page),
            candidate_source,
            candidate_video,
            None,
            false,
            host.clone(),
        )?
        .await?;
    let root_b = connection.media_sources(page, Some(candidate_page)).byte_source.unwrap().resource_id;
    assert_ne!(root_b, failed_root);
    connection.retire_media(page, failed_root);
    let bytes = connection.read_resource(page, root_b, root_b, Uuid::new_v4(), 0, 65536)?.await?;
    let manifest = String::from_utf8(Base64::decode_vec(bytes["bytesBase64"].as_str().unwrap()).unwrap())?;
    assert_eq!(manifest.matches("<BaseURL>").count(), 1);
    assert!(connection.resource_reads.lock().unwrap().is_empty());
    connection.cancel_candidate(page, candidate_page);
    assert_eq!(connection.media_sources(page, None).byte_source.unwrap().resource_id, root_a);
    connection.stop_media(page);
    assert!(connection.media_sources(page, None).byte_source.is_none());
    assert!(
        matches!(connection.read_resource(page, root_a, root_a, Uuid::new_v4(), 0, 16), Err(e) if e.to_string() == "watch_source_retired")
    );
    // Leave a new inspection and preparation unpolled: stop must cancel
    // both without losing the last completed catalog or its original IDs.
    let inspect = connection.inspect_mpd(page, None, choice_a, Uuid::new_v4(), true)?;
    let pending = connection.prepare_mpd_media(page, None, source_b, video_b, None, false, host.clone())?;
    connection.stop_media(page);
    assert!(inspect.await.is_err());
    assert!(pending.await.is_err());
    changed.store(true, Ordering::SeqCst);
    let changed_source = connection.prepare_mpd_media(page, None, source_b, video_b, None, false, host.clone())?;
    assert_eq!(changed_source.await.unwrap_err().to_string(), "watch_source_changed");
    changed.store(false, Ordering::SeqCst);
    let retry = connection.prepare_mpd_media(page, None, source_b, video_b, Some(audio_b), false, host.clone())?;
    retry.await?;
    let new_root = connection.media_sources(page, None).reader.unwrap().resource_id;
    assert_ne!(new_root, root_a);
    connection.retire_media(page, root_a);
    assert_eq!(connection.media_sources(page, None).reader.unwrap().resource_id, new_root);
    assert_eq!(paths.lock().unwrap().len(), 3);
    connection.stop_media(page);
    let other = connection.inspect_mpd(candidate_page, None, choice_b, Uuid::new_v4(), true)?.await?;
    let (other_source, other_video, _) = selection(&other);
    connection.close_page(candidate_page);
    assert!(connection.prepare_mpd_media(candidate_page, None, other_source, other_video, None, false, host.clone()).is_err());
    page_lifetime.send_replace(true);
    assert!(connection.prepare_mpd_media(page, None, source_b, video_b, None, false, host.clone()).is_err());
    tokio::time::timeout(Duration::from_secs(1), async {
        while connection.media.lock().unwrap().contains_key(&(page, None)) {
            tokio::task::yield_now().await;
        }
    }).await?;
    drop(connection);
    drop(host);
    host_task.abort();
    let _ = host_task.await;
    let _ = shutdown.send(());
    server.await?;
    Ok(())
}
#[tokio::test]
async fn mpd_inspection_cancel_uses_existing_read_owner_and_releases_pending_context() -> Result<()>
{
    let held = Arc::new(Mutex::new(None));
    let capture = held.clone();
    let (events, _) = mpsc::channel(8);
    let connection = Arc::new(Connection::new(
        Some(Arc::new(move |command| {
            match command {
                Command::Media { reply, .. } => *capture.lock().unwrap() = Some(reply),
                Command::Retire { .. } => {}
                _ => panic!("unexpected"),
            };
            true
        })),
        events,
    ));
    let page = Uuid::new_v4();
    let read_id = Uuid::new_v4();
    let work = connection.inspect_mpd(page, None, Uuid::new_v4(), read_id, false)?;
    let waiting = tokio::spawn(work);
    tokio::time::timeout(Duration::from_secs(1), async {
        while held.lock().unwrap().is_none() {
            tokio::task::yield_now().await
        }
    })
    .await?;
    connection.cancel_resource(page, read_id);
    assert_eq!(
        waiting.await?.err().unwrap().to_string(),
        "watch_read_cancelled"
    );
    assert!(held.lock().unwrap().as_ref().unwrap().is_closed());
    assert!(connection.resource_reads.lock().unwrap().is_empty());
    assert!(connection
        .media
        .lock()
        .unwrap()
        .get(&(page, None)).is_none());
    Ok(())
}

#[path = "mpd_catalog_revision_tests.rs"]
mod catalog_revision;
