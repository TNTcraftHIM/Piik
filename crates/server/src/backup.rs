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
};
use tokio::sync::{mpsc, oneshot, OwnedSemaphorePermit};
use tokio_util::io::{ReaderStream, StreamReader, SyncIoBridge};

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
    Ok(archive("piik-room-backup.zip", move |writer| {
        // Receiver cancellation closes the bounded pipe, ending this writer.
        let result = backup::write_room(&snapshot.room, writer);
        drop(snapshot);
        result
    }))
}

pub(crate) fn archive(
    filename: &'static str,
    write: impl FnOnce(SyncIoBridge<tokio::io::DuplexStream>) -> Result<()> + Send + 'static,
) -> Response {
    let (writer, reader) = tokio::io::duplex(64 * 1024);
    let writer = SyncIoBridge::new(writer);
    let task = tokio::task::spawn_blocking(move || write(writer));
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
    headers: &HeaderMap,
    body: Body,
) -> ApiResult {
    let bounded = scratch.is_some();
    let (staged, directory, scratch) =
        stage_upload(headers, body, scratch, bounded).await?;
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
    bounded: bool,
) -> std::result::Result<(StagedBackup, tempfile::TempDir), ApiError> {
    let (staged, directory, _) = stage_upload(headers, body, None, bounded).await?;
    Ok((staged, directory))
}

pub(crate) async fn receive_copy_upload(
    headers: &HeaderMap,
    body: Body,
    scratch: OwnedSemaphorePermit,
) -> Result<(File, tempfile::TempDir, OwnedSemaphorePermit), ApiError> {
    require_zip(headers)?;
    let (mut reader, _request) = upload_reader(body);
    tokio::task::spawn_blocking(move || {
        // Keep the permit until copying and any temporary file cleanup finish.
        let scratch = scratch;
        let (archive, directory) = receive_zip(&mut reader, true)?;
        Ok((archive, directory, scratch))
    })
    .await
    .map_err(|cause| error(StatusCode::INTERNAL_SERVER_ERROR, cause))?
    .map_err(upload_error)
}

pub(crate) fn upload_error(cause: anyhow::Error) -> ApiError {
    match cause.downcast_ref::<io::Error>().map(io::Error::kind) {
        Some(io::ErrorKind::StorageFull) => {
            error(StatusCode::INSUFFICIENT_STORAGE, "restore_scratch_limit")
        }
        Some(io::ErrorKind::FileTooLarge) => {
            error(StatusCode::PAYLOAD_TOO_LARGE, "restore_scratch_limit")
        }
        _ => error(StatusCode::BAD_REQUEST, cause),
    }
}

type Upload = (
    StagedBackup,
    tempfile::TempDir,
    Option<OwnedSemaphorePermit>,
);

async fn stage_upload(
    headers: &HeaderMap,
    body: Body,
    scratch: Option<OwnedSemaphorePermit>,
    bounded: bool,
) -> std::result::Result<Upload, ApiError> {
    require_zip(headers)?;
    let (mut reader, _request) = upload_reader(body);
    tokio::task::spawn_blocking(move || -> Result<Upload> {
        let (archive, directory) = receive_zip(&mut reader, bounded)?;
        let staged = backup::stage(archive, directory.path())?;
        Ok((staged, directory, scratch))
    })
    .await
    .map_err(|error| self::error(StatusCode::INTERNAL_SERVER_ERROR, error))?
    .map_err(upload_error)
}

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

// Dropping the request wakes a blocked body read. The worker retains the
// scratch permit while it closes and removes the partial archive.
fn upload_reader(body: Body) -> (impl Read + Send, oneshot::Sender<()>) {
    let (request, dropped) = oneshot::channel();
    let bytes = stream::try_unfold(
        (body.into_data_stream().map_err(io::Error::other), dropped),
        |(mut body, mut dropped)| async move {
            let chunk = tokio::select! {
                biased;
                _ = &mut dropped => return Err(io::Error::other("upload_cancelled")),
                chunk = body.next() => chunk.transpose()?,
            };
            Ok(chunk.map(|bytes| (bytes, (body, dropped))))
        },
    );
    (SyncIoBridge::new(StreamReader::new(Box::pin(bytes))), request)
}

fn receive_zip(input: &mut impl Read, bounded: bool) -> io::Result<(File, tempfile::TempDir)> {
    let directory = tempfile::Builder::new().prefix("piik-restore-").tempdir()?;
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
            restore(commands, Some(target), None, Some(scratch), &headers, body).await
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
        let response = export(tx, "living".into(), None, credential).await.unwrap();
        assert_eq!(
            response.headers().get(header::CONTENT_DISPOSITION).unwrap(),
            "attachment; filename=\"piik-room-backup.zip\""
        );
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        assert!(bytes.starts_with(b"PK"));
    }
}
