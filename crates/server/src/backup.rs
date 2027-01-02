//! HTTP bytes bridge to the existing Native room owner. No file holder or
//! second authority is created: the Browser retains imported participant files.
use anyhow::Result;
use axum::{
    body::Body,
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use futures_util::{stream, StreamExt, TryStreamExt};
use piik_core::backup::OwnCredential;
use piik_native::{
    backup::{self, RoomSnapshot, StagedBackup},
    session::{self, ExistingRoomRestore, HostCommand, HostingDescription, RestoreRoom, SnapshotRoom},
};
use serde_json::json;
use std::{
    fs::File,
    io::{self, Read, Seek, SeekFrom},
    path::PathBuf,
    time::Duration,
};
use tokio::sync::{mpsc, oneshot, OwnedSemaphorePermit};
use tokio_util::{
    io::{ReaderStream, StreamReader, SyncIoBridge},
    task::TaskTracker,
};

// Per-chunk idle deadline for HTTP backup/copy uploads so a stalled body cannot hold the
// global room_restore permit or a blocking worker thread indefinitely.
const UPLOAD_IDLE_TIMEOUT: Duration = Duration::from_secs(30);

fn spawn_blocking_tracked<F, R>(tasks: Option<&TaskTracker>, f: F) -> tokio::task::JoinHandle<R>
where
    F: FnOnce() -> R + Send + 'static,
    R: Send + 'static,
{
    match tasks {
        Some(tracker) => tracker.spawn_blocking(f),
        None => tokio::task::spawn_blocking(f),
    }
}

pub(crate) type ApiError = (StatusCode, Json<serde_json::Value>);
pub(crate) type ApiResult = std::result::Result<Response, ApiError>;

pub(crate) fn error(
    status: StatusCode,
    error: impl std::fmt::Display,
) -> (StatusCode, Json<serde_json::Value>) {
    (status, Json(json!({"error":error.to_string()})))
}

// Keep the Core classification and numeric codes, never archive content or OS text.
pub(crate) fn storage_failure(operation: &'static str, cause: &(dyn std::error::Error + 'static)) -> &'static str {
    let mut details = piik_core::storage::storage_error_details(cause);
    if let Some(causes) = details["causes"].as_array_mut() {
        for item in causes {
            if let Some(fields) = item.as_object_mut() { fields.remove("message"); }
        }
    }
    log::warn!(target: "piik.app", "{}", json!({
        "component":"storage", "operation":operation, "outcome":"failed", "error":details,
    }));
    // Only the storage decoder owns these public codes. An OS message
    // that happens to have the same spelling is still a storage failure.
    if let Some(stored) = cause.downcast_ref::<piik_core::storage::StorageDataError>() {
        return match stored.to_string().as_str() {
            "unsupported_domain_checkpoint" => "unsupported_domain_checkpoint",
            "unsupported_storage_version" => "unsupported_storage_version",
            "invalid_storage_schema" => "invalid_storage_schema",
            "invalid_state" => "invalid_state",
            _ => "storage_failed",
        };
    }
    "storage_failed"
}

pub(crate) fn storage_error(operation: &'static str, cause: &(dyn std::error::Error + 'static)) -> ApiError {
    error(StatusCode::INTERNAL_SERVER_ERROR, storage_failure(operation, cause))
}

pub(crate) fn bearer(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(header::AUTHORIZATION)?
        .to_str()
        .ok()?
        .strip_prefix("Bearer ")
}

pub(crate) async fn export(
    commands: mpsc::Sender<HostCommand>,
    room_id: String,
    creator: Option<uuid::Uuid>,
    credential: OwnCredential,
    tasks: Option<&TaskTracker>,
) -> ApiResult {
    let export = session::request(commands.reserve().await, |result| {
        HostCommand::Snapshot(SnapshotRoom {
            room_id,
            creator,
            own_credential: Some(credential),
            result,
        })
    })
    .await
    .map_err(|code| error(StatusCode::SERVICE_UNAVAILABLE, code))?
    .map_err(|code| error(StatusCode::CONFLICT, code))?;
    Ok(archive("piik-room-backup.zip", tasks, move |writer| {
        // Receiver cancellation closes the bounded pipe, ending this writer.
        let result = backup::write_room(&export.snapshot.room, writer);
        drop(export);
        result
    }))
}

pub(crate) fn archive(
    filename: &'static str,
    tasks: Option<&TaskTracker>,
    write: impl FnOnce(SyncIoBridge<tokio::io::DuplexStream>) -> Result<()> + Send + 'static,
) -> Response {
    let (writer, reader) = tokio::io::duplex(64 * 1024);
    let writer = SyncIoBridge::new(writer);
    let task = spawn_blocking_tracked(tasks, move || write(writer));
    let bytes = stream::try_unfold(
        (ReaderStream::new(reader), task),
        |(mut reader, task)| async move {
            if let Some(bytes) = reader.next().await {
                return Ok::<_, anyhow::Error>(Some((bytes?, (reader, task))));
            }
            task.await??;
            Ok(None)
        },
    ).map_err(|cause| io::Error::other(storage_failure("write-archive", cause.as_ref())));
    (
        [
            (header::CONTENT_TYPE, "application/zip".to_owned()),
            (
                header::CONTENT_DISPOSITION,
                format!("attachment; filename=\"{filename}\""),
            ),
            (header::CACHE_CONTROL, "no-store".to_owned()),
        ],
        Body::from_stream(bytes),
    )
        .into_response()
}

pub(crate) async fn clear_media(commands: mpsc::Sender<HostCommand>) -> ApiResult {
    let report = session::request(commands.reserve().await, HostCommand::ClearMedia)
        .await
        .map_err(|code| error(StatusCode::SERVICE_UNAVAILABLE, code))?
        .map_err(|code| error(StatusCode::SERVICE_UNAVAILABLE, code))?;
    Ok(Json(report).into_response())
}

pub(crate) async fn describe(commands: mpsc::Sender<HostCommand>) -> ApiResult {
    Ok(Json(hosting_description(commands).await?).into_response())
}

pub(crate) async fn hosting_description(
    commands: mpsc::Sender<HostCommand>,
) -> Result<HostingDescription, ApiError> {
    session::request(commands.reserve().await, HostCommand::Describe)
        .await
        .map_err(|code| error(StatusCode::SERVICE_UNAVAILABLE, code))?
        .map_err(|code| error(StatusCode::CONFLICT, code))
}

pub(crate) async fn restore(
    commands: mpsc::Sender<HostCommand>,
    existing: Option<ExistingRoomRestore>,
    accept_installation: Option<session::AcceptInstallation>,
    scratch: Option<OwnedSemaphorePermit>,
    tasks: Option<&TaskTracker>,
    scratch_root: PathBuf,
    headers: &HeaderMap,
    body: Body,
) -> ApiResult {
    // Keep the upload intact on rejection so the directory drops before the permit.
    let upload = stage(headers, body, scratch, tasks, scratch_root).await?;
    let (StagedBackup::Room { snapshot: room }, directory, scratch) = upload else {
        return Err(error(StatusCode::BAD_REQUEST, "expected_room_backup"));
    };
    let staged = RoomSnapshot { room, directory };
    let slot = commands
        .reserve()
        .await
        .map_err(|_| error(StatusCode::SERVICE_UNAVAILABLE, "hosting_unavailable"))?;
    let room = session::request(Ok(slot), |result| {
        HostCommand::Restore(RestoreRoom { existing, accept_installation, scratch, snapshot: staged, result })
    })
    .await
    .map_err(|_| error(StatusCode::SERVICE_UNAVAILABLE, "room_restore_unconfirmed"))?
    .map_err(|code| error(StatusCode::CONFLICT, code))?;
    Ok(Json(json!({"room":room})).into_response())
}

pub(crate) async fn stage(
    headers: &HeaderMap,
    body: Body,
    scratch: Option<OwnedSemaphorePermit>,
    tasks: Option<&TaskTracker>,
    scratch_root: PathBuf,
) -> std::result::Result<Upload, ApiError> {
    require_zip(headers)?;
    let (mut reader, _request) = upload_reader(body);
    spawn_blocking_tracked(tasks, move || -> Result<Upload> {
        // Keep the permit until copying, staging and any temp cleanup finish.
        let scratch = scratch;
        let (archive, directory) =
            receive_zip(&mut reader, scratch.is_some(), &scratch_root)?;
        let staged = backup::stage(archive, directory.path())?;
        Ok((staged, directory, scratch))
    })
    .await
    .map_err(|error| storage_error("stage-backup", &error))?
    .map_err(upload_error)
}

pub(crate) async fn receive_copy_upload(
    headers: &HeaderMap,
    body: Body,
    scratch: OwnedSemaphorePermit,
    tasks: Option<&TaskTracker>,
    scratch_root: PathBuf,
) -> Result<(File, tempfile::TempDir, OwnedSemaphorePermit), ApiError> {
    require_zip(headers)?;
    let (mut reader, _request) = upload_reader(body);
    spawn_blocking_tracked(tasks, move || {
        // Keep the permit until copying and any temporary file cleanup finish.
        let scratch = scratch;
        let (archive, directory) = receive_zip(&mut reader, true, &scratch_root)?;
        Ok((archive, directory, scratch))
    })
    .await
    .map_err(|cause| storage_error("receive-copy", &cause))?
    .map_err(upload_error)
}

fn classify_upload_error(err: &(dyn std::error::Error + 'static)) -> Option<ApiError> {
    if let Some(io_error) = err.downcast_ref::<io::Error>() {
        return match io_error.kind() {
            io::ErrorKind::StorageFull => {
                Some(error(StatusCode::INSUFFICIENT_STORAGE, "restore_scratch_limit"))
            }
            io::ErrorKind::FileTooLarge => {
                Some(error(StatusCode::PAYLOAD_TOO_LARGE, "restore_scratch_limit"))
            }
            io::ErrorKind::TimedOut => {
                Some(error(StatusCode::REQUEST_TIMEOUT, "upload_timed_out"))
            }
            io::ErrorKind::InvalidData | io::ErrorKind::UnexpectedEof => None,
            _ => Some(storage_error("stage-backup", err)),
        };
    }
    if err
        .downcast_ref::<rusqlite::Error>()
        .is_some_and(|sqlite| sqlite.sqlite_error_code() == Some(rusqlite::ErrorCode::DiskFull))
    {
        return Some(error(
            StatusCode::INSUFFICIENT_STORAGE,
            "restore_scratch_limit",
        ));
    }
    if err.is::<rusqlite::Error>() {
        return Some(storage_error("stage-backup", err));
    }
    None
}

pub(crate) fn upload_error(cause: anyhow::Error) -> ApiError {
    if let Some(boxed) = cause.downcast_ref::<Box<dyn std::error::Error + Send + Sync>>() {
        if let Some(mapped) = std::iter::successors(
            Some(boxed.as_ref() as &(dyn std::error::Error + 'static)),
            |err| err.source(),
        )
        .find_map(classify_upload_error)
        {
            return mapped;
        }
    }
    cause
        .chain()
        .find_map(classify_upload_error)
        .unwrap_or_else(|| {
            // Both the archive reader and boxed history import return validation codes.
            let message = cause.to_string();
            let code = match message.as_str() {
                "invalid_backup_entries" | "unsupported_backup_entry" | "backup_record_too_large"
                | "invalid_backup_identity" | "invalid_backup_content" | "invalid_backup_history"
                | "invalid_backup_history_order" | "backup_content_not_in_history" | "backup_content_limit"
                | "unsupported_backup_version" | "expected_room_copy" | "expected_room_backup"
                | "invalid_room_copy" | "invalid_owner_key" | "invalid_state" | "invalid_room_policy"
                | "invalid_identity_image" | "invalid_room_icon" | "invalid_inline_images"
                | "invalid_message" | "invalid_reply" | "invalid_attachments" | "invalid_mentions" => message.as_str(),
                _ => "invalid_backup",
            };
            error(StatusCode::BAD_REQUEST, code)
        })
}

type Upload = (
    StagedBackup,
    tempfile::TempDir,
    Option<OwnedSemaphorePermit>,
);

fn require_zip(headers: &HeaderMap) -> Result<(), ApiError> {
    if headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        != Some("application/zip")
    {
        return Err(error(StatusCode::UNSUPPORTED_MEDIA_TYPE, "expected_backup"));
    }
    Ok(())
}

// Dropping the request wakes a blocked body read. A per-chunk idle timeout ensures a stalled
// upload releases the room_restore permit while active large uploads keep progressing.
fn upload_reader(body: Body) -> (impl Read + Send, oneshot::Sender<()>) {
    upload_reader_with_timeout(body, UPLOAD_IDLE_TIMEOUT)
}

fn upload_reader_with_timeout(
    body: Body,
    idle_timeout: Duration,
) -> (impl Read + Send, oneshot::Sender<()>) {
    let (request, dropped) = oneshot::channel();
    let bytes = stream::try_unfold(
        (body.into_data_stream().map_err(io::Error::other), dropped),
        move |(mut body, mut dropped)| async move {
            let chunk = tokio::select! {
                biased;
                _ = &mut dropped => return Err(io::Error::other("upload_cancelled")),
                chunk = tokio::time::timeout(idle_timeout, body.next()) => {
                    chunk
                        .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "upload_timed_out"))?
                        .transpose()?
                }
            };
            Ok(chunk.map(|bytes| (bytes, (body, dropped))))
        },
    );
    (SyncIoBridge::new(StreamReader::new(Box::pin(bytes))), request)
}

fn receive_zip(
    input: &mut impl Read,
    bounded: bool,
    scratch_root: &std::path::Path,
) -> io::Result<(File, tempfile::TempDir)> {
    std::fs::create_dir_all(scratch_root)?;
    let directory = tempfile::Builder::new()
        .prefix("piik-restore-")
        .tempdir_in(scratch_root)?;
    let mut archive = tempfile::tempfile_in(directory.path())?;
    if bounded {
        const SCRATCH_HEADROOM_FACTOR: u64 = 8;
        let budget = fs4::available_space(directory.path())? / SCRATCH_HEADROOM_FACTOR;
        copy_bounded(input, &mut archive, budget)?;
    } else {
        io::copy(input, &mut archive)?;
    }
    archive.seek(SeekFrom::Start(0))?;
    Ok((archive, directory))
}
fn copy_bounded(input: &mut impl Read, output: &mut impl io::Write, budget: u64) -> io::Result<()> {
    io::copy(&mut input.take(budget), output)?;
    if input.read(&mut [0])? != 0 {
        return Err(io::Error::new(
            io::ErrorKind::FileTooLarge,
            "restore_scratch_limit",
        ));
    }
    Ok(())
}

// Poll a real waiter once to observe cleanup at admission, before the request returns.
#[cfg(test)]
pub(crate) fn observe_scratch_release(
    root: &std::path::Path,
    slots: &std::sync::Arc<tokio::sync::Semaphore>,
) -> impl FnOnce() {
    use std::{future::Future, sync::{Arc, atomic::{AtomicBool, Ordering}}, task::{Context, Wake, Waker}};

    struct Probe { root: PathBuf, clean: AtomicBool }
    impl Wake for Probe {
        fn wake(self: Arc<Self>) {
            self.clean.store(self.root.read_dir().is_ok_and(|mut files| files.next().is_none()), Ordering::Relaxed);
        }
    }

    let probe = Arc::new(Probe { root: root.to_owned(), clean: AtomicBool::new(false) });
    let waker = Waker::from(probe.clone());
    let mut next = Box::pin(slots.clone().acquire_owned());
    assert!(next.as_mut().poll(&mut Context::from_waker(&waker)).is_pending());
    move || {
        drop(next);
        assert!(probe.clean.load(Ordering::Relaxed), "scratch permit released before cleanup");
    }
}

#[cfg(test)]
mod upload_tests {
    use super::*;

    #[tokio::test]
    async fn wrong_backup_kind_cleans_up_before_readmitting_uploads() {
        let mut authority = piik_core::Authority::new("owner".into(), vec![]).unwrap();
        let join = json!({"type":"join","name":"Owner","ownerKey":"owner",
            "major":piik_core::PRODUCT_VERSION.major,"minor":piik_core::PRODUCT_VERSION.minor});
        authority.handle(uuid::Uuid::new_v4(), piik_core::wire::Request::parse(&join.to_string()).unwrap(), 0);
        let mut archive = Vec::new();
        backup::write_domain(&authority.export_backup(), &mut archive).unwrap();

        let root = tempfile::tempdir().unwrap();
        let slots = std::sync::Arc::new(tokio::sync::Semaphore::new(1));
        let scratch = slots.clone().try_acquire_owned().unwrap();
        let check = observe_scratch_release(root.path(), &slots);
        let mut headers = HeaderMap::new();
        headers.insert(header::CONTENT_TYPE, "application/zip".parse().unwrap());
        let (commands, _) = mpsc::channel(1);
        let (status, body) = restore(commands, None, None, Some(scratch), None, root.path().to_owned(),
            &headers, Body::from(archive)).await.unwrap_err();
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body.0["error"], "expected_room_backup");
        check();
    }

    #[tokio::test]
    async fn disconnected_request_releases_its_slot_with_the_body_still_open() {
        let slot = std::sync::Arc::new(tokio::sync::Semaphore::new(1));
        let (commands, _receive) = mpsc::channel(1);
        let (started, reading) = oneshot::channel();
        let (finish, finished) = oneshot::channel::<()>();
        let body = Body::from_stream(stream::once(async move {
            started.send(()).unwrap();
            let _ = finished.await;
            Ok::<_, io::Error>(axum::body::Bytes::new())
        }));
        let mut headers = HeaderMap::new();
        headers.insert(header::CONTENT_TYPE, "application/zip".parse().unwrap());
        let target = ExistingRoomRestore {
            room_id: "room".into(),
            creator: uuid::Uuid::new_v4(),
        };
        let scratch = slot.clone().try_acquire_owned().unwrap();
        let root = tempfile::tempdir().unwrap();
        let scratch_root = root.path().to_owned();
        let request = tokio::spawn(async move {
            restore(commands, Some(target), None, Some(scratch), None, scratch_root, &headers, body).await
        });
        reading.await.unwrap();
        request.abort();
        assert!(request.await.unwrap_err().is_cancelled());
        let _released = tokio::time::timeout(std::time::Duration::from_secs(5), slot.acquire())
            .await
            .expect("request drop interrupts the body read")
            .unwrap();
        drop(finish);
    }

    #[test]
    fn scratch_budget_counts_actual_bytes_and_accepts_an_exact_fit() {
        for size in [0, 3, 4, 5] {
            let data = vec![0; size];
            let mut written = Vec::new();
            let result = copy_bounded(&mut data.as_slice(), &mut written, 4);
            assert_eq!(result.is_ok(), size <= 4);
            assert_eq!(written.len(), size.min(4));
        }
    }

    #[tokio::test]
    async fn room_backup_export_uses_unified_download_filename() {
        check_room_export(false).await;
    }

    #[tokio::test]
    async fn cancelled_room_download_releases_the_export_slot() {
        check_room_export(true).await;
    }

    async fn check_room_export(cancel: bool) {
        use piik_core::history::{HistoryRequest, MessageDraft};
        let slots = std::sync::Arc::new(tokio::sync::Semaphore::new(1));
        let permit = slots.clone().acquire_owned().await.unwrap();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("room.sqlite");
        let domain_id = uuid::Uuid::new_v4();
        let creator_id = uuid::Uuid::new_v4();
        let room = piik_core::host::RoomSummary {
            id: "living".into(),
            name: "Living".into(),
            icon: serde_json::from_value(json!("couch")).unwrap(),
            creator_id,
            access: piik_core::wire::RoomAccess::Public,
            hidden: false,
            has_password: false,
            voice_bitrate: piik_core::DEFAULT_VOICE_BITRATE,
            relay_capacity: None,
        };
        let policy = room.new_policy(None, None, Some(true)).unwrap();
        drop(piik_core::StoredRoomHost::create(&path, policy).unwrap());
        // The stored ZIP must exceed the 64 KiB pipe so the writer cannot finish before a read.
        let mut store = piik_core::storage::Storage::open_existing(&path).unwrap();
        for i in 0..96 {
            store.history(&HistoryRequest::Send {
                room_id: room.id.clone(),
                draft: MessageDraft::new(creator_id, format!("export-{i}"), "x".repeat(1024),
                    vec![], Default::default(), vec![], None, i).unwrap(),
            }).unwrap();
        }
        drop(store);
        let snapshot_path = dir.path().to_owned();
        let snapshot = piik_core::RoomBackup::snapshot_readonly(
            &path,
            &dir.path().join("snapshot.sqlite"),
            domain_id,
            &room.id,
            creator_id,
            None,
            || false,
        )
        .unwrap();
        let (tx, mut rx) = mpsc::channel(1);
        tokio::spawn(async move {
            let Some(HostCommand::Snapshot(request)) = rx.recv().await else {
                panic!("expected snapshot command");
            };
            let _ = request.result.send(Ok(session::RoomExport {
                snapshot: RoomSnapshot { room: snapshot, directory: dir },
                permit,
            }));
        });
        let credential = OwnCredential {
            user_id: creator_id,
            credential: "cred".into(),
        };
        let response = export(tx, "living".into(), None, credential, None).await.unwrap();
        assert_eq!(
            response.headers().get(header::CONTENT_DISPOSITION).unwrap(),
            "attachment; filename=\"piik-room-backup.zip\""
        );
        let mut body = response.into_body().into_data_stream();
        let first = body.next().await.unwrap().unwrap();
        assert!(first.starts_with(b"PK"));
        assert_eq!(slots.available_permits(), 0);
        if !cancel {
            while let Some(chunk) = body.next().await { chunk.unwrap(); }
        }
        drop(body);
        let _free = tokio::time::timeout(Duration::from_secs(5), slots.acquire()).await.unwrap().unwrap();
        assert!(!snapshot_path.exists());
    }

    #[test]
    fn upload_errors_keep_service_codes_without_exposing_storage_or_parse_details() {
        let sqlite: Box<dyn std::error::Error + Send + Sync> = Box::new(
            rusqlite::Error::SqliteFailure(
                rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_IOERR),
                Some("private database detail".into()),
            ),
        );
        for cause in [
            anyhow::Error::from_boxed(sqlite),
            anyhow::Error::from(io::Error::new(io::ErrorKind::PermissionDenied, "private path"))
                .context("private scratch directory"),
        ] {
            let (status, body) = upload_error(cause);
            assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
            assert_eq!(body.0, json!({"error":"storage_failed"}));
        }
        let bad = serde_json::from_str::<u32>(r#""private field""#).unwrap_err();
        let (_, body) = upload_error(bad.into());
        assert_eq!(body.0, json!({"error":"invalid_backup"}));
        for code in ["expected_room_copy", "unsupported_backup_version", "invalid_backup_history_order"] {
            let (_, body) = upload_error(anyhow::Error::msg(code));
            assert_eq!(body.0, json!({"error":code}));
        }
    }

    #[tokio::test]
    async fn failed_archive_keeps_the_error_boundary_without_the_writer_message() {
        let response = archive("fixture.zip", None, |_| anyhow::bail!("private writer detail"));
        let mut body = response.into_body().into_data_stream();
        let failure = body.next().await.expect("stream failure").unwrap_err();
        assert_eq!(failure.to_string(), "storage_failed");
    }

    #[test]
    fn domain_storage_preserves_known_codes_but_never_an_os_message() {
        use piik_core::storage::StorageDataError;
        for (operation, code) in [
            ("load-domain", "unsupported_domain_checkpoint"),
            ("load-domain", "unsupported_storage_version"),
            ("load-domain", "invalid_storage_schema"),
            ("read-member", "invalid_state"),
        ] {
            let cause = StorageDataError(code.into());
            let (status, body) = storage_error(operation, &cause);
            assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
            assert_eq!(body.0, json!({"error":code}));
        }
        let denied = io::Error::new(io::ErrorKind::PermissionDenied, "invalid_storage_schema");
        let unknown = StorageDataError("private detail".into());
        for cause in [&denied as &(dyn std::error::Error + 'static), &unknown] {
            let (status, body) = storage_error("load-domain", cause);
            assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
            assert_eq!(body.0, json!({"error":"storage_failed"}));
        }
    }

    #[test]
    fn upload_error_classifies_boxed_sqlite_disk_full_and_wrapped_storage_errors() {
        let sqlite_full: Box<dyn std::error::Error + Send + Sync> =
            Box::new(rusqlite::Error::SqliteFailure(
                rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_FULL),
                Some("database or disk is full".into()),
            ));
        let (status, body) = upload_error(anyhow::Error::from_boxed(sqlite_full));
        assert_eq!(status, StatusCode::INSUFFICIENT_STORAGE);
        assert_eq!(body.0["error"], "restore_scratch_limit");

        let wrapped_full =
            anyhow::Error::from(io::Error::new(io::ErrorKind::StorageFull, "no space left"))
                .context("staging backup");
        let (status, body) = upload_error(wrapped_full);
        assert_eq!(status, StatusCode::INSUFFICIENT_STORAGE);
        assert_eq!(body.0["error"], "restore_scratch_limit");

        let boxed_full: Box<dyn std::error::Error + Send + Sync> =
            Box::new(io::Error::new(io::ErrorKind::StorageFull, "no space left"));
        let (status, body) = upload_error(anyhow::Error::from_boxed(boxed_full));
        assert_eq!(status, StatusCode::INSUFFICIENT_STORAGE);
        assert_eq!(body.0["error"], "restore_scratch_limit");

        let wrapped_too_large =
            anyhow::Error::from(io::Error::new(io::ErrorKind::FileTooLarge, "limit"))
                .context("receiving archive");
        let (status, body) = upload_error(wrapped_too_large);
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
        assert_eq!(body.0["error"], "restore_scratch_limit");

        let (status, body) = upload_error(anyhow::anyhow!("invalid_backup_entries"));
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body.0["error"], "invalid_backup_entries");

        let timed_out = anyhow::Error::from(io::Error::new(io::ErrorKind::TimedOut, "upload_timed_out"));
        let (status, body) = upload_error(timed_out);
        assert_eq!(status, StatusCode::REQUEST_TIMEOUT);
        assert_eq!(body.0["error"], "upload_timed_out");
    }

    #[tokio::test]
    async fn stalled_upload_body_times_out_and_releases_reader() {
        let (_tx, rx) = oneshot::channel::<()>();
        let body = Body::from_stream(stream::once(async move {
            let _ = rx.await;
            Ok::<_, io::Error>(axum::body::Bytes::from_static(b"late"))
        }));
        let (mut reader, _keep) = upload_reader_with_timeout(body, Duration::from_millis(80));
        let err = tokio::task::spawn_blocking(move || {
            let mut out = Vec::new();
            reader.read_to_end(&mut out)
        })
        .await
        .unwrap()
        .unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::TimedOut);
    }
}
