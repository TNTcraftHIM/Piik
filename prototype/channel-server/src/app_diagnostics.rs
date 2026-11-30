//! The App keeps process diagnostics local when an approved site requests a combined export.
use super::{App, BUILD_REVISION, BUILD_VERSION, PACKAGE_TARGET};
use axum::{extract::State, Json};
use std::sync::Arc;
use piik_channel_native::diagnostics;
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Empty {}

/// A report can always be made. It holds the connections as they stand and the recent history.
pub(super) async fn export(State(app): State<Arc<App>>, Json(_): Json<Empty>) -> crate::backup::ApiResult {
    let snapshot = local_snapshot(&app.config.data_root.join("diagnostics"));
    // The snapshot releases the recorder lock before ZIP serialization begins.
    Ok(crate::backup::archive(
        "piik-app-diagnostics.zip",
        move |writer| snapshot.write_archive(writer, BUILD_VERSION, BUILD_REVISION, PACKAGE_TARGET, None),
    ))
}

/// An approved page contributes its own JSON. Only the App opens the destination.
pub(super) async fn save_page_report(State(app): State<Arc<App>>, body: axum::body::Bytes) -> axum::http::StatusCode {
    use axum::http::StatusCode;
    if serde_json::from_slice::<serde::de::IgnoredAny>(&body).is_err() {
        return StatusCode::BAD_REQUEST;
    }
    let snapshot = local_snapshot(&app.config.data_root.join("diagnostics"));
    match tokio::task::spawn_blocking(move || save_download(snapshot, &body)).await {
        Ok(Ok(_)) => StatusCode::NO_CONTENT,
        _ => StatusCode::INTERNAL_SERVER_ERROR,
    }
}

#[cfg(target_os = "android")]
fn save_download(snapshot: diagnostics::Snapshot, page: &[u8]) -> anyhow::Result<()> {
    diagnostics::save_download(&report_filename(), |file| {
        snapshot.write_archive(file, BUILD_VERSION, BUILD_REVISION, PACKAGE_TARGET, Some(page))
    })
}

#[cfg(not(target_os = "android"))]
fn save_download(snapshot: diagnostics::Snapshot, page: &[u8]) -> anyhow::Result<()> {
    let directory = dirs::download_dir();
    #[cfg(target_os = "linux")]
    let directory = directory.or_else(|| dirs::home_dir().map(|home| home.join("Downloads")));
    let directory = directory.ok_or_else(|| anyhow::anyhow!("Downloads directory unavailable"))?;
    write_snapshot(snapshot, directory, Some(page)).map(|_| ())
}

fn report_filename() -> String {
    format!("piik-app-diagnostics-{}.zip", uuid::Uuid::new_v4())
}

/// The terminal borrows the same recorder and ZIP writer as the local launcher.
pub(super) async fn export_to_directory(directory: std::path::PathBuf) -> anyhow::Result<std::path::PathBuf> {
    let snapshot = local_snapshot(&directory);
    tokio::task::spawn_blocking(move || write_snapshot(snapshot, directory, None)).await?
}

fn local_snapshot(directory: &std::path::Path) -> diagnostics::Snapshot {
    diagnostics::snapshot().with_previous_session(super::session_history::previous(directory))
}

fn write_snapshot(snapshot: diagnostics::Snapshot, directory: std::path::PathBuf, page: Option<&[u8]>) -> anyhow::Result<std::path::PathBuf> {
    std::fs::create_dir_all(&directory)?;
    let path = directory.join(report_filename());
    let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open(&path)?;
    if let Err(error) = snapshot.write_archive(&mut file, BUILD_VERSION, BUILD_REVISION, PACKAGE_TARGET, page) {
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

    #[test]
    fn linked_export_saves_the_page_and_app_reports_together() -> anyhow::Result<()> {
        let directory = tempfile::tempdir()?;
        let page = br#"{"synthetic":true}"#;
        let path = write_snapshot(diagnostics::snapshot(), directory.path().to_owned(), Some(page))?;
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
