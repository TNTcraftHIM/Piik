use super::*;
use axum::{http::HeaderValue, response::Html, routing::get, Router};
use base64ct::{Base64, Encoding};
use piik_channel_native::session::{HostCommand, WatchReaderRegistration};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tao::{
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoopBuilder},
    platform::{run_return::EventLoopExtRunReturn, windows::EventLoopBuilderExtWindows},
};
use tokio::sync::{mpsc, watch};
use tower_http::services::ServeFile;

const VIDEO: &[u8] = include_bytes!("../../../../tests/fixtures/indexed-av1.mp4");
const MASTER: &str = "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-STREAM-INF:BANDWIDTH=100000,CODECS=\"av01.0.00M.08\"\na-variant.m3u8\n";
const VARIANT: &str = "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:1\n#EXT-X-MAP:URI=\"/video\",BYTERANGE=\"804@0\"\n#EXTINF:1,\n#EXT-X-BYTERANGE:8788@880\n/video\n#EXT-X-ENDLIST\n";

pub(super) fn routes(router: Router) -> Router {
    let mime = "video/mp4".parse().unwrap();
    router
        .route_service(
            "/video",
            ServeFile::new_with_mime(
                concat!(
                    env!("CARGO_MANIFEST_DIR"),
                    "/../../tests/fixtures/indexed-av1.mp4"
                ),
                &mime,
            ),
        )
        .route(
            "/hls",
            get(|| async { Html(include_str!("test-source-hls.html")) }),
        )
        .route(
            "/z-master.m3u8",
            get(|| async { (playlist_header(), MASTER) }),
        )
        .route(
            "/a-variant.m3u8",
            get(|| async { (playlist_header(), VARIANT) }),
        )
}

fn playlist_header() -> [(axum::http::HeaderName, HeaderValue); 1] {
    [(
        axum::http::header::CONTENT_TYPE,
        HeaderValue::from_static("application/vnd.apple.mpegurl"),
    )]
}

#[tokio::test(flavor = "multi_thread", worker_threads = 1)]
#[ignore = "opens WebView2 windows on an interactive Windows desktop"]
async fn native_source_matrix() {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let (_fixture, base) = fixture_server(routes(Router::new()));
    let profile = tempfile::tempdir().unwrap();
    let mut target = EventLoopBuilder::<ServiceEvent>::with_user_event()
        .with_any_thread(true)
        .build();
    let mut pages = Pages::new(profile.path().to_owned());
    super::super::APP_ICON.with(|icon| {
        *icon.borrow_mut() = Some(tao::window::Icon::from_rgba(vec![0; 4], 1, 1).unwrap());
    });
    let proxy = target.create_proxy();
    let (outgoing, mut events) = mpsc::channel(64);
    let connection = Arc::new(page::Connection::new(
        Some(Arc::new(move |command| {
            proxy
                .send_event(ServiceEvent::PageCommand(Arc::new(std::sync::Mutex::new(
                    Some(command),
                ))))
                .is_ok()
        })),
        outgoing,
    ));
    let (media_error, mut errors) = mpsc::unbounded_channel();
    let task = tokio::spawn(async move {
        for (path, expected) in [
            ("video", &["video"][..]),
            ("hls", &["z-master.m3u8", "a-variant.m3u8"][..]),
        ] {
            let page_id = Uuid::new_v4();
            let url = format!("{base}{path}");
            eprintln!("{path}: open and discover");
            connection
                .request(Operation::PagePrepare {
                    page_id,
                    url: url.clone(),
                })
                .await
                .unwrap();
            let checked = tokio::select! {
                result = tokio::time::timeout(Duration::from_secs(10), check_source(&connection, &mut events, page_id, &url, &base, expected)) =>
                    result.unwrap_or_else(|_| Err(anyhow!("source check timed out"))),
                error = errors.recv() => Err(anyhow!("media failed: {}", error.unwrap())),
            };
            connection
                .request(Operation::PageClose { page_id })
                .await
                .unwrap();
            checked.unwrap_or_else(|error| panic!("{path}: {error:#}"));
            eprintln!("{path}: passed and closed");
        }
    });

    let proxy = target.create_proxy();
    let mut windows = std::collections::HashSet::new();
    let deadline = Instant::now() + Duration::from_secs(35);
    target.run_return(|event, target, flow| {
        match event {
            Event::UserEvent(ServiceEvent::PageCommand(command)) => {
                if let Some(command) = command.lock().unwrap().take() {
                    pages.command(command, target, proxy.clone());
                }
                for page in pages.pages.values() {
                    windows.insert(page.views.borrow()[&page.root].window.id());
                }
            }
            Event::UserEvent(ServiceEvent::PageMessage(id, body)) => {

                if let Ok(packet) = serde_json::from_str::<Value>(&body) {
                    if let Some(error) = packet["fixtureMediaError"].as_str() {
                        let _ = media_error.send(error.to_owned());
                    }
                    if packet["kind"] == "document" {
                        for page in pages.pages.values() {
                            if let Some(view) = page.views.borrow().get(&id) {
                                view.view.evaluate_script(r#"
                                  (() => {
                                    const check = video => {
                                      if (video?.error) chrome.webview.postMessage(JSON.stringify({
                                        fixtureMediaError: video.error.message || String(video.error.code)
                                      }));
                                    };
                                    document.addEventListener('error', event => check(event.target), true);
                                    check(document.querySelector('video'));
                                  })();
                                "#).unwrap();
                            }
                        }
                    }
                }
                pages.message(id, &body);
            }
            Event::UserEvent(ServiceEvent::PageNavigate(id)) => pages.navigate(id),
            Event::UserEvent(ServiceEvent::PageProcessExited(id)) => pages.process_exited(id),
            Event::WindowEvent {
                event: WindowEvent::Destroyed,
                window_id,
                ..
            } => {
                windows.remove(&window_id);
            }
            _ => {}
        }
        *flow = if (task.is_finished() && windows.is_empty()) || Instant::now() >= deadline {
            ControlFlow::Exit
        } else {
            ControlFlow::WaitUntil((Instant::now() + Duration::from_millis(25)).min(deadline))
        };
    });
    assert!(task.is_finished(), "native source matrix did not finish");
    task.await.unwrap();
    assert!(
        pages.pages.is_empty() && windows.is_empty(),
        "source windows survived PageClose"
    );
}

async fn check_source(
    connection: &Arc<page::Connection>,
    events: &mut mpsc::Receiver<ControlEvent>,
    page_id: Uuid,
    url: &str,
    base: &str,
    names: &[&str],
) -> Result<()> {
    let candidate_id = loop {
        let event = events
            .recv()
            .await
            .ok_or_else(|| anyhow!("catalog stream ended"))?;
        let ControlEvent::PageCandidates(catalog) = event else {
            continue;
        };
        if catalog.url == url {
            if let [candidate] = catalog.candidates.as_slice() {
                break candidate.id;
            }
            assert!(
                catalog.candidates.is_empty(),
                "{url}: unexpected candidates {:?}",
                json!(catalog.candidates)
            );
        }
    };
    eprintln!("{url}: capture source order and wait for playable video");
    let choices = loop {
        if let Ok(sources) = connection
            .request(Operation::PageMediaSources {
                page_id,
                candidate_id: Some(candidate_id),
            })
            .await
        {
            let reported = sources["choices"].as_array().unwrap();
            if reported.len() >= names.len() {
                let expected: Vec<_> = names.iter().map(|name| format!("{base}{name}")).collect();
                let actual: Vec<_> = reported
                    .iter()
                    .map(|choice| choice["displayURL"].as_str().unwrap())
                    .collect();
                assert_eq!(actual, expected, "{url}");
                let state = connection
                    .request(Operation::PageRead {
                        page_id,
                        candidate_id: Some(candidate_id),
                    })
                    .await?;
                if state["readyState"].as_u64().unwrap() >= 2 {
                    break sources;
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
    };
    let (host, mut requests) = mpsc::channel(8);
    let (_provider_lifetime, retired) = watch::channel(false);
    let session_id = Uuid::new_v4();
    let choice = serde_json::from_value(choices["choices"][0]["id"].clone())?;
    let prepare = connection.prepare_media(page_id, Some(candidate_id), choice, host)?;
    let registration = async {
        let Some(HostCommand::RegisterWatchReader {
            resource_id,
            reader,
            result,
        }) = requests.recv().await
        else {
            panic!("{url}: read owner registration expected");
        };
        result
            .send(Ok(WatchReaderRegistration {
                session_id,
                retired,
            }))
            .ok()
            .unwrap();
        (resource_id, reader)
    };
    eprintln!("{url}: prepare, select and read");
    let (started, (source_id, reader)) = tokio::join!(prepare, registration);
    let started = started?;
    assert_eq!(started["resourceId"], json!(source_id));
    assert_eq!(started["sessionId"], json!(session_id));
    assert_eq!(started["format"], choices["choices"][0]["format"]);
    let state = connection
        .request(Operation::PageSelect {
            page_id,
            candidate_id,
            original_page: false,
            resource_id: Some(source_id),
        })
        .await?;
    assert!(state["readyState"].as_u64().unwrap() >= 2, "{url}: {state}");
    let read = |resource_id, offset, length| async move {
        let response = connection
            .read_resource(
                page_id,
                source_id,
                resource_id,
                Uuid::new_v4(),
                offset,
                length,
            )?
            .await?;
        Ok::<_, anyhow::Error>(
            Base64::decode_vec(response["bytesBase64"].as_str().unwrap()).unwrap(),
        )
    };
    let bytes = read(source_id, 0, 4096).await?;
    assert_eq!(reader.read(source_id, 0, Some(4096)).await?.bytes, bytes);
    if names.len() == 1 {
        assert_eq!(bytes, VIDEO[..4096]);
    } else {
        let playlist = std::str::from_utf8(&bytes)?;
        assert!(playlist.contains("#EXT-X-STREAM-INF:"));
        let variant = playlist_resource(playlist)?;
        let bytes = read(variant, 0, 4096).await?;
        let playlist = std::str::from_utf8(&bytes)?;
        assert!(playlist.contains("#EXTINF:"));
        let segment = playlist_resource(playlist)?;
        assert_eq!(read(segment, 880, 256).await?, VIDEO[880..1136]);
    }
    Ok(())
}

fn playlist_resource(playlist: &str) -> Result<Uuid> {
    let uri = playlist
        .lines()
        .find(|line| !line.starts_with('#') && !line.is_empty())
        .ok_or_else(|| anyhow!("rewritten playlist has no resources"))?;
    Ok(uri.parse()?)
}
