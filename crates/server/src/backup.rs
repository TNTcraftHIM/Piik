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
    let snapshot = session::request(commands.reserve().await, |result| {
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
        let result = backup::write_room(&snapshot.room, writer);
        drop(snapshot);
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
    );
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
    scratch_root: Option<PathBuf>,
    headers: &HeaderMap,
    body: Body,
) -> ApiResult {
    let (staged, directory, scratch) = stage(headers, body, scratch, tasks, scratch_root).await?;
    let StagedBackup::Room { snapshot: room, .. } = staged else {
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
    scratch_root: Option<PathBuf>,
) -> std::result::Result<Upload, ApiError> {
    require_zip(headers)?;
    let (mut reader, _request) = upload_reader(body);
    spawn_blocking_tracked(tasks, move || -> Result<Upload> {
        // Keep the permit until copying, staging and any temp cleanup finish.
        let scratch = scratch;
        let (archive, directory) =
            receive_zip(&mut reader, scratch.is_some(), scratch_root.as_deref())?;
        let staged = backup::stage(archive, directory.path())?;
        Ok((staged, directory, scratch))
    })
    .await
    .map_err(|error| self::error(StatusCode::INTERNAL_SERVER_ERROR, error))?
    .map_err(upload_error)
}

pub(crate) async fn receive_copy_upload(
    headers: &HeaderMap,
    body: Body,
    scratch: OwnedSemaphorePermit,
    tasks: Option<&TaskTracker>,
    scratch_root: Option<PathBuf>,
) -> Result<(File, tempfile::TempDir, OwnedSemaphorePermit), ApiError> {
    require_zip(headers)?;
    let (mut reader, _request) = upload_reader(body);
    spawn_blocking_tracked(tasks, move || {
        // Keep the permit until copying and any temporary file cleanup finish.
        let scratch = scratch;
        let (archive, directory) = receive_zip(&mut reader, true, scratch_root.as_deref())?;
        Ok((archive, directory, scratch))
    })
    .await
    .map_err(|cause| error(StatusCode::INTERNAL_SERVER_ERROR, cause))?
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
            _ => None,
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
        .unwrap_or_else(|| error(StatusCode::BAD_REQUEST, cause))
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
    scratch_root: Option<&std::path::Path>,
) -> io::Result<(File, tempfile::TempDir)> {
    let directory = match scratch_root {
        Some(root) => {
            std::fs::create_dir_all(root)?;
            tempfile::Builder::new()
                .prefix("piik-restore-")
                .tempdir_in(root)?
        }
        None => tempfile::Builder::new().prefix("piik-restore-").tempdir()?,
    };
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

#[cfg(test)]
mod upload_tests {
    use super::*;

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
        let request = tokio::spawn(async move {
            restore(commands, Some(target), None, Some(scratch), None, None, &headers, body).await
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
        let _host = piik_core::StoredRoomHost::create(&path, policy).unwrap();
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
            let _ = request.result.send(Ok(RoomSnapshot {
                room: snapshot,
                directory: dir,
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
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        assert!(bytes.starts_with(b"PK"));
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
