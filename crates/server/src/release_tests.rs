use super::*;
use axum::{
    http::{HeaderMap, StatusCode},
    routing::get,
    Json, Router,
};
use serde_json::json;
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};

const SOURCE: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const LOCAL: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

struct Fixture {
    url: String,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn fixture(routes: Router) -> Fixture {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let task = tokio::spawn(async move {
        axum::serve(listener, routes).await.unwrap();
    });
    Fixture { url, task }
}

fn github() -> Value {
    let headlines: Value = serde_json::from_str(include_str!(
        "../../../tests/fixtures/release-headlines.json"
    ))
    .unwrap();
    json!({"tag_name":"v3.0.0", "target_commitish":SOURCE,
        "html_url":format!("{GITHUB_PAGE}v3.0.0"), "draft":false, "prerelease":false,
        "body":headlines[0]["body"]})
}

#[test]
fn published_headlines_share_the_website_body_contract() {
    let fixtures: Vec<Value> = serde_json::from_str(include_str!(
        "../../../tests/fixtures/release-headlines.json"
    ))
    .unwrap();
    for fixture in fixtures {
        let mut release = github();
        release["body"] = fixture["body"].clone();
        for mirror in [false, true] {
            if mirror {
                release["body"] = json!(format!(
                    "{}\n\n<!-- piik-source: {SOURCE} -->",
                    fixture["body"].as_str().unwrap()
                ));
            }
            let published = published(&release, mirror)
                .expect("Headline validity does not determine release validity");
            assert_eq!(
                serde_json::to_value(published.headline).unwrap(),
                fixture["headline"]
            );
        }
    }
}

#[tokio::test]
async fn operator_results_preserve_version_precedence_and_manual_build_choices() {
    let requests = Arc::new(AtomicUsize::new(0));
    let observed = requests.clone();
    let service = fixture(Router::new().route(
        "/latest",
        get(move |headers: HeaderMap| {
            observed.fetch_add(1, Ordering::SeqCst);
            async move {
                assert_eq!(headers["accept"], "application/vnd.github+json");
                assert_eq!(headers["x-github-api-version"], "2022-11-28");
                assert_eq!(headers["user-agent"], "Piik-release-check");
                assert!(!headers.contains_key("authorization"));
                Json(github())
            }
        }),
    ))
    .await;
    for (version, source, status, code) in [
        ("v2.9.0", SOURCE, Status::UpdateAvailable, 10),
        ("v3.0.0", LOCAL, Status::DifferentBuild, 10),
        ("v3.0.0", SOURCE, Status::UpToDate, 0),
        ("v4.0.0", LOCAL, Status::UpToDate, 0),
        ("development", LOCAL, Status::OfficialRelease, 10),
        ("development", SOURCE, Status::UpToDate, 0),
    ] {
        let result = check(
            version,
            source,
            &format!("{}/latest", service.url),
            None,
        )
        .await;
        assert_eq!(result.status, status);
        assert_eq!(result.exit_code(), code);
        let json = serde_json::to_value(&result).unwrap();
        assert_eq!(json["currentVersion"], version);
        assert_eq!(json["currentRevision"], source);
        assert_eq!(json["latestVersion"], "v3.0.0");
        assert_eq!(json["releaseUrl"], format!("{GITHUB_PAGE}v3.0.0"));
        assert_eq!(json["headline"]["en"]["title"], "Piik, now in your pocket.");
        if version == "v2.9.0" {
            let notice = result.notice().unwrap();
            assert!(notice.contains("review breaking changes"));
            assert!(notice.ends_with("Piik, now in your pocket.\nPiik App supports Android screen sharing, with touch controls for a friend's computer.\n手机，也能开播。\nPiik App 支持 Android 屏幕分享，也能用手机控制朋友的电脑。"));
        }
        if result.status == Status::UpToDate {
            assert!(result.notice().is_none());
        }
    }
    let unknown = check("development", "development", &service.url, None).await;
    assert_eq!(unknown.exit_code(), 20);
    assert_eq!(
        serde_json::to_value(unknown).unwrap()["currentRevision"],
        Value::Null
    );
    assert_eq!(requests.load(Ordering::SeqCst), 6);
}

#[tokio::test]
async fn fallback_pages_share_the_published_mirror_fixture_and_keep_github_primary() {
    let pages = Arc::new(AtomicUsize::new(0));
    let observed = pages.clone();
    let service = fixture(
        Router::new()
            .route(
                "/unavailable",
                get(|| async { StatusCode::SERVICE_UNAVAILABLE }),
            )
            .route("/rate-limited", get(|| async { StatusCode::TOO_MANY_REQUESTS }))
            .route("/denied", get(|| async { StatusCode::FORBIDDEN }))
            .route("/latest", get(|| async { Json(github()) }))
            .route(
                "/mirror",
                get(
                    move |headers: HeaderMap,
                          axum::extract::Query(query): axum::extract::Query<
                        std::collections::HashMap<String, String>,
                    >| {
                        observed.fetch_add(1, Ordering::SeqCst);
                        async move {
                            assert_eq!(headers["accept"], "application/json");
                            assert!(!headers.contains_key("authorization"));
                            assert!(!headers.contains_key("x-github-api-version"));
                            assert_eq!(query["per_page"], "100");
                            assert_eq!(query["direction"], "desc");
                            let releases: Vec<Value> = serde_json::from_str(include_str!(
                                "../../../tests/fixtures/mirror-releases.json"
                            ))
                            .unwrap();
                            Json(if query["page"] == "1" {
                                vec![releases[0].clone(); 100]
                            } else {
                                releases
                            })
                        }
                    },
                ),
            ),
    )
    .await;
    let mirror = format!("{}/mirror", service.url);
    let result = check(
        "v1.9.0",
        LOCAL,
        &format!("{}/unavailable", service.url),
        Some(&mirror),
    )
    .await;
    assert_eq!(result.status, Status::UpdateAvailable);
    assert_eq!(result.latest_version.as_deref(), Some("v1.10.0"));
    assert_eq!(result.latest_revision.as_deref(), Some(SOURCE));
    assert!(serde_json::to_value(&result)
        .unwrap()
        .get("headline")
        .is_none());
    assert_eq!(
        result.release_url.as_deref(),
        Some("https://atomgit.com/TNTcraftHIM/Piik/releases")
    );
    assert_eq!(pages.load(Ordering::SeqCst), 2);
    assert!(!result.notice().unwrap().contains("major"));
    let current = check(
        "v3.0.0",
        SOURCE,
        &format!("{}/latest", service.url),
        Some(&mirror),
    )
    .await;
    assert_eq!(current.status, Status::UpToDate);
    assert_eq!(
        pages.load(Ordering::SeqCst),
        2,
        "A usable primary must not consult the mirror"
    );
    for path in ["rate-limited", "denied"] {
        let primary = format!("{}/{path}", service.url);
        assert_eq!(check("v1.9.0", LOCAL, &primary, None).await.status, Status::Unavailable);
        assert_eq!(check("v1.9.0", LOCAL, &primary, Some(&mirror)).await.status, Status::UpdateAvailable);
    }
    assert_eq!(pages.load(Ordering::SeqCst), 6);
}

#[tokio::test]
async fn cancelling_a_check_releases_its_inflight_response() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let (started, response_started) = tokio::sync::oneshot::channel();
    let service = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut request = Vec::new();
        while !request.ends_with(b"\r\n\r\n") {
            request.push(socket.read_u8().await.unwrap());
        }
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 4096\r\n\r\n{")
            .await
            .unwrap();
        started.send(()).unwrap();
        let mut byte = [0];
        assert_eq!(socket.read(&mut byte).await.unwrap(), 0);
    });
    let mut checking = Box::pin(check("v2.0.0", LOCAL, &endpoint, None));
    tokio::select! {
        _ = &mut checking => panic!("The incomplete response must remain pending"),
        result = response_started => result.unwrap(),
    }
    drop(checking);
    tokio::time::timeout(Duration::from_secs(2), service)
        .await
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn unavailable_checks_bound_response_size_and_time_without_following_redirects() {
    let redirected = Arc::new(AtomicUsize::new(0));
    let observed = redirected.clone();
    let service = fixture(
        Router::new()
            .route(
                "/redirect",
                get(|| async { axum::response::Redirect::temporary("/destination") }),
            )
            .route(
                "/destination",
                get(move || {
                    observed.fetch_add(1, Ordering::SeqCst);
                    async { Json(github()) }
                }),
            )
            .route(
                "/large",
                get(|| async { vec![b' '; MAX_METADATA_BYTES as usize + 1] }),
            )
            .route(
                "/slow",
                get(|| async {
                    tokio::time::sleep(PROVIDER_TIMEOUT * 2).await;
                    Json(github())
                }),
            )
            .route(
                "/slow-body",
                get(|| async {
                    axum::body::Body::from_stream(futures_util::stream::once(async {
                        tokio::time::sleep(PROVIDER_TIMEOUT * 2).await;
                        Ok::<_, std::io::Error>("{}")
                    }))
                }),
            ),
    )
    .await;
    for path in ["/redirect", "/large", "/slow", "/slow-body"] {
        let started = Instant::now();
        let result = check(
            "v2.0.0",
            LOCAL,
            &format!("{}{path}", service.url),
            None,
        )
        .await;
        assert_eq!(result.status, Status::Unavailable);
        assert_eq!(result.exit_code(), 20);
        assert!(result.notice().is_none());
        assert!(started.elapsed() < PROVIDER_TIMEOUT + Duration::from_secs(2));
    }
    assert_eq!(redirected.load(Ordering::SeqCst), 0);
    let branch = published(
        &json!({"tag_name":"v3.0.0", "target_commitish":"main",
        "html_url":format!("{GITHUB_PAGE}v3.0.0")}),
        false,
    )
    .unwrap();
    assert!(branch.revision.is_none());
    let mut preview = github();
    preview["prerelease"] = json!(true);
    assert!(published(&preview, false).is_none());
}
