//! The local launcher owns combined diagnostic downloads.
use super::{App, BUILD_REVISION, BUILD_VERSION, PACKAGE_TARGET};
use axum::extract::State;
use std::sync::Arc;
use serde::Deserialize;
use serde_json::{json, Value};
use axum::http::StatusCode;
use piik_native::{diagnostics::{self, ExportOptions}, session};
use axum::{http::HeaderValue, response::Response};

#[derive(Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
enum ReportSource {
    Local,
    Linked { scope: String },
}

#[derive(Deserialize)]
struct ReportRequest {
    source: ReportSource,
    page: serde_json::Map<String, Value>,
    options: ExportOptions,
}

async fn app_snapshot(app: &App, scope: Option<&str>) -> diagnostics::Snapshot {
    let launch = super::hosted::diagnostic_state(app).await;
    let settings_store = match app.sites_io(|sites| sites.schema_version()).await {
        Ok(version) => json!({"backend":"sqlite","pathRole":"app-settings","schemaVersion":version,"supportedSchemaVersion":super::sites::FORMAT_VERSION}),
        Err(error) => json!({"backend":"sqlite","pathRole":"app-settings","supportedSchemaVersion":super::sites::FORMAT_VERSION,
            "collectorError":piik_core::storage::storage_error_details(error.as_ref())}),
    };
    let (local_site, hosts) = {
        let registry = app.registry.lock().await;
        let local_site = registry
            .local
            .as_ref()
            .filter(|site| scope.is_none_or(|origin| site.domain.allows_origin(origin)))
            .map(|site| (site.domain.clone(), site.origin.clone(), site.mode.clone()));
        let hosts: Vec<_> = registry
            .hosts
            .iter()
            .filter(|((site, ..), _)| scope.is_none_or(|origin| origin == site))
            .map(|((site, channel, user), host)| {
                let ready = host.ready.borrow();
                let retiring = *host.stop.borrow();
                let finished = host.finished();
                let state = json!({"origin":site,"channelId":channel,"userId":user,
                    "retiring":retiring,"finished":finished,
                    "admission":match ready.as_ref() { None => "pending", Some(Ok(_)) => "ready", Some(Err(_)) => "failed" },
                    "error":ready.as_ref().and_then(|r| r.as_ref().err())});
                (state, (!retiring && !finished).then(|| host.commands.clone()))
            })
            .collect();
        (local_site, hosts)
    };
    let domain = match local_site {
        Some((domain, origin, mode)) => Some(json!({
            "channelId":domain.identity().0, "origin":origin, "publicationMode":mode,
            "hasOnlineRooms":domain.has_online_rooms(),"storage":domain.diagnostic_storage().await
        })),
        None => None,
    };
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
    let directory = app.config.data_root.join("diagnostics");
    let local_export = scope.is_none();
    let snapshot = tokio::task::spawn_blocking(move || local_snapshot(&directory, local_export)).await
        .unwrap_or_else(|_| diagnostics::snapshot().with_collector_error("previous-session", "collector stopped"));
    snapshot.with_app_state(json!({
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
    let ReportRequest { source, page, options } = serde_json::from_slice(&body)
        .map_err(|_| crate::backup::error(StatusCode::BAD_REQUEST, "invalid_diagnostic_request"))?;
    let scope = match source {
        ReportSource::Local => None,
        ReportSource::Linked { scope } => {
            let denied = || crate::backup::error(StatusCode::FORBIDDEN, "site_access_denied");
            let scope = super::web::origin(&scope).map_err(|_| denied())?;
            if app.registry.lock().await.permission(&scope).is_none() { return Err(denied()); }
            Some(scope)
        }
    };
    let snapshot = app_snapshot(&app, scope.as_deref()).await.with_page_report(Value::Object(page));
    let partial = snapshot.partial();
    // The snapshot releases the recorder lock before ZIP serialization begins.
    Ok(report_response(crate::backup::archive(
        "piik-app-diagnostics.zip",
        None,
        move |writer| snapshot.write_archive(writer, BUILD_VERSION, BUILD_REVISION, PACKAGE_TARGET, options),
    ), partial))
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
    let snapshot = local_snapshot(&directory, true);
    tokio::task::spawn_blocking(move || write_snapshot(snapshot, directory, ExportOptions::default())).await?
}

fn local_snapshot(directory: &std::path::Path, local_export: bool) -> diagnostics::Snapshot {
    let mut snapshot = diagnostics::snapshot();
    for (index, record) in super::session_history::history(directory, local_export).enumerate() {
        let slot = index + 1;
        snapshot = match record {
            Ok(bytes) => snapshot.with_session_at(slot, bytes),
            Err(error) => snapshot.with_collector_error("previous-session", &format!("slot {slot}: {error}")),
        };
    }
    snapshot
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
        assert!(export_to_directory(destination.clone()).await.is_err());
        std::fs::remove_file(&destination)?;
        let first = export_to_directory(destination.clone()).await?;
        let second = export_to_directory(destination.clone()).await?;
        assert_ne!(first, second);
        assert_eq!(first.parent(), Some(destination.as_path()));
        let mut archive = zip::ZipArchive::new(std::fs::File::open(first)?)?;
        let metadata: serde_json::Value = serde_json::from_reader(archive.by_name("metadata.json")?)?;
        assert_eq!(metadata["version"], BUILD_VERSION);
        assert_eq!(metadata["revision"], BUILD_REVISION);
        assert!(archive.by_name("events.ndjson").is_ok());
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
