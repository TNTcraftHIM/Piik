//! The App keeps process diagnostics local when an approved site requests a combined export.
use super::{App, BUILD_REVISION, BUILD_VERSION, PACKAGE_TARGET};
use anyhow::Context;
use axum::extract::State;
use std::sync::Arc;
use serde::Deserialize;
use serde_json::{json, Value};
use axum::http::StatusCode;
use piik_channel_native::{diagnostics::{self, ExportOptions}, session};
use axum::{http::{HeaderMap, HeaderValue}, response::{IntoResponse, Response}};

#[derive(Deserialize)]
struct ReportRequest {
    page: serde_json::Map<String, Value>,
    options: ExportOptions,
}

fn request(body: &[u8]) -> Result<(Value, ExportOptions), StatusCode> {
    let report: ReportRequest = serde_json::from_slice(body).map_err(|_| StatusCode::BAD_REQUEST)?;
    Ok((Value::Object(report.page), report.options))
}

async fn app_snapshot(app: &App, scope: Option<&str>) -> diagnostics::Snapshot {
    let launch = super::hosted::diagnostic_state(app).await;
    let registry = app.registry.lock().await;
    let local = registry.local.as_ref().filter(|site| scope.is_none_or(|origin| site.domain.allows_origin(origin)));
    let settings_store = match registry.sites.schema_version() {
        Ok(version) => json!({"backend":"sqlite","pathRole":"app-settings","schemaVersion":version,"supportedSchemaVersion":super::sites::FORMAT_VERSION}),
        Err(error) => json!({"backend":"sqlite","pathRole":"app-settings","supportedSchemaVersion":super::sites::FORMAT_VERSION,
            "collectorError":piik_channel_core::storage::storage_error_details(error.as_ref())}),
    };
    let domain = local.map(|site| json!({
        "channelId":site.domain.identity().0, "origin":site.origin, "publicationMode":site.mode,
        "hasOnlineRooms":site.domain.has_online_rooms(),"storage":site.domain.diagnostic_storage()
    }));
    let hosts: Vec<_> = registry.hosts.iter().filter(|((site, ..), _)| scope.is_none_or(|origin| origin == site))
        .map(|((site, channel, user), host)| {
            let ready = host.ready.borrow();
            let retiring = *host.stop.borrow();
            let finished = host.finished();
            let state = json!({"origin":site,"channelId":channel,"userId":user,
                "retiring":retiring,"finished":finished,
                "admission":match ready.as_ref() { None => "pending", Some(Ok(())) => "ready", Some(Err(_)) => "failed" },
                "error":ready.as_ref().and_then(|r| r.as_ref().err())});
            (state, (!retiring && !finished).then(|| host.commands.clone()))
        }).collect();
    drop(registry);
    let writers = futures_util::future::join_all(hosts.into_iter().map(|(mut state, commands)| async move {
        if let Some(commands) = commands {
            let deadline = tokio::time::Instant::now() + super::IO_TIMEOUT;
            let collect = async {
                session::request(commands.reserve().await, session::HostCommand::LocalDiagnostics).await
            };
            match tokio::time::timeout_at(deadline, collect).await {
                Ok(Ok(snapshot)) => state["session"] = snapshot.finish(deadline).await,
                Ok(Err(error)) => state["collectorError"] = json!(error.to_string()),
                Err(_) => state["collectorError"] = json!("timeout"),
            }
        }
        state
    })).await;
    let partial = settings_store.get("collectorError").is_some()
        || domain.as_ref().is_some_and(|site| site["storage"].get("collectorError").is_some())
        || writers.iter().any(|writer| writer.get("collectorError").is_some() || writer["session"]["partial"] == true);
    local_snapshot(&app.config.data_root.join("diagnostics")).with_app_state(json!({
        "launch":if scope.is_none() || domain.is_some() {Some(launch)} else {None},
        "domain":domain,"settingsStore":settings_store,"nativeHosts":writers,"partial":partial
    }))
}

fn report_response(mut response: Response, partial: bool) -> Response {
    if partial {
        response.headers_mut().insert("x-piik-diagnostic-partial", HeaderValue::from_static("true"));
    }
    response
}

/// A report can always be made. It holds the connections as they stand and the recent history.
pub(super) async fn export(State(app): State<Arc<App>>, body: axum::body::Bytes) -> crate::backup::ApiResult {
    let (page, options) = request(&body).map_err(|status| crate::backup::error(status, "invalid_diagnostic_request"))?;
    let snapshot = app_snapshot(&app, None).await;
    let snapshot = snapshot.with_page_report(page);
    let partial = snapshot.partial();
    // The snapshot releases the recorder lock before ZIP serialization begins.
    Ok(report_response(crate::backup::archive(
        "piik-app-diagnostics.zip",
        move |writer| snapshot.write_archive(writer, BUILD_VERSION, BUILD_REVISION, PACKAGE_TARGET, options),
    ), partial))
}

/// An approved page contributes its own JSON. Only the App opens the destination.
pub(super) async fn save_page_report(State(app): State<Arc<App>>, headers: HeaderMap, body: axum::body::Bytes) -> Response {
    let (page, options) = match request(&body) {
        Ok(report) => report,
        Err(status) => return status.into_response(),
    };
    let Some(scope) = super::request_origin(&headers) else { return StatusCode::FORBIDDEN.into_response() };
    let snapshot = app_snapshot(&app, Some(&scope)).await;
    let snapshot = snapshot.with_page_report(page);
    let partial = snapshot.partial();
    save_page_response(move || save_download(snapshot, options), partial).await
}

async fn save_page_response(save: impl FnOnce() -> anyhow::Result<()> + Send + 'static, partial: bool) -> Response {
    let saved = tokio::task::spawn_blocking(save).await
        .context("join diagnostic save task")
        .and_then(|saved| saved);
    match saved {
        Ok(()) => report_response(StatusCode::NO_CONTENT.into_response(), partial),
        Err(error) => {
            log::warn!(target: "piik.app", "Save diagnostic report: {error:#}");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

#[cfg(target_os = "android")]
fn save_download(snapshot: diagnostics::Snapshot, options: ExportOptions) -> anyhow::Result<()> {
    diagnostics::save_download(&report_filename(), |file| {
        snapshot.write_archive(file, BUILD_VERSION, BUILD_REVISION, PACKAGE_TARGET, options)
    })
}

#[cfg(not(target_os = "android"))]
fn save_download(snapshot: diagnostics::Snapshot, options: ExportOptions) -> anyhow::Result<()> {
    let directory = dirs::download_dir();
    #[cfg(target_os = "linux")]
    let directory = directory.or_else(|| dirs::home_dir().map(|home| home.join("Downloads")));
    let directory = directory.ok_or_else(|| anyhow::anyhow!("Downloads directory unavailable"))?;
    write_snapshot(snapshot, directory, options).map(|_| ())
}

fn report_filename() -> String {
    format!("piik-app-diagnostics-{}.zip", uuid::Uuid::new_v4())
}

/// The terminal borrows the same recorder and ZIP writer as the local launcher.
pub(super) async fn export_runtime(app: Arc<App>) -> anyhow::Result<std::path::PathBuf> {
    let snapshot = app_snapshot(&app, None).await;
    let directory = app.config.data_root.join("diagnostics");
    tokio::task::spawn_blocking(move || write_snapshot(snapshot, directory, ExportOptions::default())).await?
}

#[cfg(test)]
pub(super) async fn export_to_directory(directory: std::path::PathBuf) -> anyhow::Result<std::path::PathBuf> {
    let snapshot = local_snapshot(&directory);
    tokio::task::spawn_blocking(move || write_snapshot(snapshot, directory, ExportOptions::default())).await?
}

fn local_snapshot(directory: &std::path::Path) -> diagnostics::Snapshot {
    let snapshot = diagnostics::snapshot();
    match super::session_history::previous(directory) {
        Ok(record) => snapshot.with_previous_session(record),
        Err(error) => snapshot.with_collector_error("previous-session", &error.to_string()),
    }
}

fn write_snapshot(snapshot: diagnostics::Snapshot, directory: std::path::PathBuf, options: ExportOptions) -> anyhow::Result<std::path::PathBuf> {
    std::fs::create_dir_all(&directory)?;
    let path = directory.join(report_filename());
    let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open(&path)?;
    if let Err(error) = snapshot.write_archive(&mut file, BUILD_VERSION, BUILD_REVISION, PACKAGE_TARGET, options) {
        drop(file);
        let _ = std::fs::remove_file(&path);
        return Err(error);
    }
    Ok(path)
}

#[cfg(test)]
mod terminal_tests {
    use super::*;
    #[tokio::test]
    async fn terminal_export_uses_the_native_snapshot_zip_and_new_destination() -> anyhow::Result<()> {
        diagnostics::install()?;
        let directory = tempfile::tempdir()?;
        let destination = directory.path().join("diagnostics");
        std::fs::write(&destination, b"blocked")?;
        let platform_error = std::fs::create_dir_all(&destination).unwrap_err().to_string();
        let blocked = destination.clone();
        let response = save_page_response(move || {
            write_snapshot(local_snapshot(&blocked), blocked, ExportOptions::default()).map(|_| ())
        }, false).await;
        assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert!(axum::body::to_bytes(response.into_body(), 0).await?.is_empty());
        std::fs::remove_file(&destination)?;
        let first = export_to_directory(destination.clone()).await?;
        let second = export_to_directory(destination.clone()).await?;
        assert_ne!(first, second);
        assert_eq!(first.parent(), Some(destination.as_path()));
        let mut archive = zip::ZipArchive::new(std::fs::File::open(first)?)?;
        let metadata: serde_json::Value = serde_json::from_reader(archive.by_name("metadata.json")?)?;
        assert_eq!(metadata["version"], BUILD_VERSION);
        assert_eq!(metadata["revision"], BUILD_REVISION);
        let mut events = String::new();
        std::io::Read::read_to_string(&mut archive.by_name("events.ndjson")?, &mut events)?;
        assert!(events.lines().map(serde_json::from_str::<Value>).any(|event| {
            let event = event.expect("recorded event");
            event["target"] == "piik.app" && event["message"] == format!("Save diagnostic report: {platform_error}")
        }));
        Ok(())
    }

    #[test]
    fn linked_export_saves_the_page_and_app_reports_together() -> anyhow::Result<()> {
        let directory = tempfile::tempdir()?;
        let page = br#"{"synthetic":true}"#;
        let path = write_snapshot(diagnostics::snapshot().with_page_report(serde_json::from_slice(page)?), directory.path().to_owned(), ExportOptions::default())?;
        let mut zip = zip::ZipArchive::new(std::fs::File::open(path)?)?;
        assert!(zip.by_name("events.ndjson").is_ok());
        let mut saved = Vec::new();
        std::io::Read::read_to_end(&mut zip.by_name("page-report.json")?, &mut saved)?;
        assert_eq!(saved, page);
        Ok(())
    }

    #[tokio::test]
    async fn a_report_is_made_with_nothing_switched_on_beforehand() -> anyhow::Result<()> {
        // No call to install(): whether another test in this process made it or not, the export
        // answers, and it holds the connections' state.
        let directory = tempfile::tempdir()?;
        let report = export_to_directory(directory.path().join("diagnostics")).await?;
        let mut archive = zip::ZipArchive::new(std::fs::File::open(report)?)?;
        let metadata: serde_json::Value = serde_json::from_reader(archive.by_name("metadata.json")?)?;
        assert!(metadata["probes"].is_boolean());
        let connections: serde_json::Value = serde_json::from_reader(archive.by_name("connections.json")?)?;
        assert!(connections.is_array());
        assert!(archive.by_name("events.ndjson").is_ok());
        Ok(())
    }
}
