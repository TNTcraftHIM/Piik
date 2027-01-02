use super::{Domain, Hub};
use crate::backup::{self, ApiError, ApiResult};
use axum::{
    body::Body,
    extract::{Path, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::IntoResponse,
    Json,
};
use piik_core::{
    backup::{DomainMetadata, OwnCredential, RoomMetadata},
    wire::{Command, HostingMode},
    Authority,
};
use piik_native::{
    backup::{self as native_backup, RoomSnapshot, StagedBackup},
    session::{self, ExistingRoomRestore, HostCommand},
};
use tokio::sync::{mpsc, oneshot, OwnedSemaphorePermit};
use uuid::Uuid;

/// Installed only on the App's tunnel router, independently of request headers.
#[derive(Clone, Copy)]
pub(crate) struct TunnelEntry;

pub(crate) struct RestoreDomain {
    pub metadata: DomainMetadata,
    pub credential: String,
    /// Holds Server scratch admission until the service finishes or drops this restore.
    _scratch: OwnedSemaphorePermit,
    pub result: oneshot::Sender<Result<Uuid, String>>,
}

async fn authorized<T: Send + 'static>(
    domain: &Domain,
    headers: &HeaderMap,
    permits: impl FnOnce(&Authority, Uuid) -> bool + Send + 'static,
    read: impl FnOnce(&Hub, OwnCredential) -> Result<T, ApiError> + Send + 'static,
) -> Result<T, ApiError> {
    let forbidden = || backup::error(StatusCode::FORBIDDEN, "forbidden");
    let credential = backup::bearer(headers).ok_or_else(forbidden)?.to_owned();
    let origin = headers.get(header::ORIGIN).cloned();
    let local = domain.origin.clone();
    domain
        .turn(move |hub| {
            if origin.is_some_and(|value| {
                value
                    .to_str()
                    .ok()
                    .is_none_or(|origin| !hub.invitation.borrow().allows(&local, origin))
            }) {
                return Err(forbidden());
            }
            let user_id = hub.storage.user_for_credential(&credential)
                .map_err(|error| backup::storage_error("read-member", error.as_ref()))?
                .ok_or_else(forbidden)?
                .id;
            if !permits(&hub.authority, user_id) {
                return Err(forbidden());
            }
            read(
                hub,
                OwnCredential {
                    user_id,
                    credential,
                },
            )
        })
        .await
}

fn owner(authority: &Authority, user: Uuid) -> bool {
    authority.identity().1 == user
}

fn room_commands(hub: &Hub) -> Result<mpsc::Sender<HostCommand>, ApiError> {
    hub.room_commands
        .clone()
        .ok_or_else(|| backup::error(StatusCode::SERVICE_UNAVAILABLE, "hosting_unavailable"))
}

fn owns_room_backup(authority: &Authority, user: Uuid, room: &str) -> bool {
    authority.is_room_creator(room, user)
        && (authority.hosting_mode() == HostingMode::Hosted || authority.identity().1 == user)
}

fn room_access(
    hub: &Hub,
    credential: OwnCredential,
) -> Result<(mpsc::Sender<HostCommand>, OwnCredential), ApiError> {
    Ok((room_commands(hub)?, credential))
}

async fn room_creator(
    domain: &Domain,
    headers: &HeaderMap,
    room: &str,
) -> Result<(mpsc::Sender<HostCommand>, OwnCredential), ApiError> {
    let room = room.to_owned();
    authorized(
        domain,
        headers,
        move |authority, user| owns_room_backup(authority, user, &room),
        room_access,
    )
    .await
}

pub(super) async fn export(
    State(domain): State<Domain>,
    Path(room): Path<String>,
    headers: HeaderMap,
) -> ApiResult {
    let (commands, credential) = room_creator(&domain, &headers, &room).await?;
    backup::export(commands, room, Some(credential.user_id), credential, Some(&domain.tasks)).await
}

pub(super) async fn clear_media(State(domain): State<Domain>, headers: HeaderMap) -> ApiResult {
    let commands = authorized(&domain, &headers, owner, room_access).await?.0;
    backup::clear_media(commands).await
}

#[derive(serde::Deserialize)]
pub(super) struct HostingQuery {
    room: Option<String>,
}

pub(super) async fn describe(
    State(domain): State<Domain>,
    Query(query): Query<HostingQuery>,
    headers: HeaderMap,
) -> ApiResult {
    let Some(room) = query.room else {
        let commands = authorized(&domain, &headers, owner, room_access).await?.0;
        return backup::describe(commands).await;
    };
    let target = room.clone();
    let commands = authorized(
        &domain,
        &headers,
        move |authority, user| owner(authority, user) || owns_room_backup(authority, user, &target),
        |hub, _| {
            hub.room_commands
                .clone()
                .ok_or_else(|| backup::error(StatusCode::NOT_FOUND, "hosting_not_configured"))
        },
    )
    .await?;
    let mut description = backup::hosting_description(commands).await?;
    description.room_ids.retain(|id| id == &room);
    description
        .unavailable
        .retain(|entry| entry.room_id == room);
    Ok(Json(description).into_response())
}

fn accept_installation(domain: Domain, credential: OwnCredential) -> session::AcceptInstallation {
    Box::new(move |id, installation| {
        let mut hub = domain.hub.lock().unwrap();
        if !hub.storage.user_for_credential(&credential.credential).map_err(|error| {
            piik_core::storage::report_storage_error("read-member", "domain-store", error.as_ref());
            "directory_storage_failed"
        })?.is_some_and(|user| user.id == credential.user_id) { return Err("forbidden".into()); }
        let mut candidate = hub.authority.clone();
        let effects = candidate.accept_room_installation(credential.user_id, id, installation, super::now())?;
        hub.storage.save_header(&candidate).map_err(|error| {
            piik_core::storage::report_storage_error("accept-installation", "domain-store", error.as_ref());
            "directory_storage_failed"
        })?;
        hub.authority = candidate;
        hub.apply(effects);
        Ok(())
    })
}

pub(super) async fn restore(
    State(domain): State<Domain>,
    headers: HeaderMap,
    body: Body,
) -> ApiResult {
    let (commands, credential) = authorized(&domain, &headers, owner, room_access).await?;
    let scratch = domain
        .room_restore.clone().try_acquire_owned()
        .map_err(|_| backup::error(StatusCode::CONFLICT, "room_busy"))?;
    let tasks = domain.tasks.clone();
    let scratch_root = domain.tmp_dir.clone();
    backup::restore(commands, None, Some(accept_installation(domain, credential)), Some(scratch), Some(&tasks), scratch_root, &headers, body).await
}

pub(super) async fn restore_existing(
    State(domain): State<Domain>,
    Path(room): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> ApiResult {
    let (commands, credential) = room_creator(&domain, &headers, &room).await?;
    let scratch = domain
        .room_restore.clone().try_acquire_owned()
        .map_err(|_| backup::error(StatusCode::CONFLICT, "room_busy"))?;
    let target = ExistingRoomRestore {
        room_id: room,
        creator: credential.user_id,
    };
    let tasks = domain.tasks.clone();
    let scratch_root = domain.tmp_dir.clone();
    backup::restore(commands, Some(target), Some(accept_installation(domain, credential)), Some(scratch), Some(&tasks), scratch_root, &headers, body).await
}

fn creation_error(code: &str) -> ApiError {
    let status = match code {
        "forbidden" | "room_creation_restricted" => StatusCode::FORBIDDEN,
        "disconnected" | "room_already_exists" | "room_busy" => StatusCode::CONFLICT,
        "hosting_unavailable" => StatusCode::SERVICE_UNAVAILABLE,
        _ => StatusCode::BAD_REQUEST,
    };
    backup::error(status, code)
}

pub(super) async fn create_copy(
    State(domain): State<Domain>,
    headers: HeaderMap,
    body: Body,
) -> ApiResult {
    let session: Uuid = headers
        .get("x-piik-session")
        .and_then(|value| value.to_str().ok()?.parse().ok())
        .ok_or_else(|| creation_error("forbidden"))?;
    let (connection, mut closing) = authorized(
        &domain,
        &headers,
        |auth, _| auth.hosting_mode() == HostingMode::Hosted,
        move |hub, creator| {
            let connection = hub
                .authority
                .creation_connection(session, creator.user_id)
                .map_err(creation_error)?;
            let client = hub
                .clients
                .get(&connection)
                .ok_or_else(|| creation_error("disconnected"))?;
            Ok((connection, client.output.close.subscribe()))
        },
    )
    .await?;
    let scratch = domain
        .room_restore
        .clone()
        .try_acquire_owned()
        .map_err(|_| creation_error("room_busy"))?;
    let (archive, directory, scratch) = tokio::select! {
        biased;
        _ = closing.wait_for(|closed| *closed) => return Err(creation_error("disconnected")),
        upload = backup::receive_copy_upload(&headers, body, scratch, Some(&domain.tasks), domain.tmp_dir.clone()) => upload?,
    };
    let authority = domain.hub.clone();
    let (creation, staged) = domain.tasks.spawn_blocking(move || {
        let (command, submission) =
            native_backup::open_room_copy(archive).map_err(backup::upload_error)?;
        let Command::CreateRoom {
            room,
            picture,
            password,
            allow_service_relay,
            ..
        } = command
        else {
            return Err(creation_error("expected_create_room"));
        };
        let (domain_id, creation) = {
            let hub = authority.lock().unwrap();
            let creation = hub
                .authority
                .prepare_hosted_creation(session, connection, room, password.is_some())
                .map_err(creation_error)?;
            (hub.authority.identity().0, creation)
        };
        let policy = creation
            .summary()
            .new_policy(password, picture, allow_service_relay)
            .map_err(creation_error)?;
        let metadata = RoomMetadata {
            version: RoomMetadata::VERSION,
            domain_id,
            policy,
            own_credential: None,
            retained_files: vec![],
        };
        let room = submission
            .stage(directory.path(), metadata)
            .map_err(backup::upload_error)?;
        // Keep the snapshot ahead of its permit on cancellation or failed handoff.
        Ok((creation, (RoomSnapshot { room, directory }, scratch)))
    })
    .await
    .map_err(|cause| backup::storage_error("copy-room", &cause))??;

    let commands = domain.turn(|hub| room_commands(hub)).await?;
    let writer = tokio::select! {
        biased;
        _ = closing.wait_for(|closed| *closed) => return Err(creation_error("disconnected")),
        slot = commands.reserve_owned() => slot.map_err(|_| creation_error("hosting_unavailable"))?,
    };
    // The same task must settle the reservation even if HTTP is cancelled during the turn.
    let state = domain.clone();
    domain.tasks.spawn(async move {
        let mut stopping = state.closing.subscribe();
        let (creation, response) = state.turn(move |hub| {
            if !hub.client_is_open(connection) {
                return Err(creation_error("disconnected"));
            }
            if !hub.current_writer(&writer) {
                return Err(creation_error("hosting_unavailable"));
            }
            hub.authority
                .reserve_hosted_creation(&creation)
                .map_err(creation_error)?;
            let (result, response) = oneshot::channel();
            let (snapshot, scratch) = staged;
            writer.send(HostCommand::CreateCopy { snapshot, scratch, result });
            Ok::<_, ApiError>((creation, response))
        }).await?;
        let room_id = &creation.summary().id;
        let result = tokio::select! {
            biased;
            result = response => result.ok(),
            // Once handed off, shutdown cannot tell us whether the writer committed.
            _ = super::wait_closing(&mut stopping) => None,
        };
        match result {
            Some(Ok(room)) => Ok((
                StatusCode::CREATED,
                Json(serde_json::json!({ "room": room })),
            )
                .into_response()),
            Some(Err(code)) if code.reason() == "room_created_connection_failed" => Err((
                StatusCode::CONFLICT,
                Json(serde_json::json!({ "error": code.reason(), "roomId": room_id })),
            )),
            Some(Err(code)) if code.reason() != "room_creation_unconfirmed" => {
                state.turn(move |hub| {
                    let effects = hub.authority.cancel_hosted_creation(&creation);
                    hub.apply(effects);
                }).await;
                Err(creation_error(code.reason()))
            }
            Some(Err(_)) | None => Err((
                StatusCode::SERVICE_UNAVAILABLE,
                Json(
                    serde_json::json!({ "error": "room_creation_unconfirmed", "roomId": room_id }),
                ),
            )),
        }
    })
    .await
    .map_err(|cause| backup::storage_error("copy-room", &cause))?
}

pub(super) async fn export_domain(State(domain): State<Domain>, headers: HeaderMap) -> ApiResult {
    let metadata: DomainMetadata = authorized(&domain, &headers, owner, |hub, _| {
        hub.storage
            .load()
            .map_err(|error| backup::storage_error("load-domain", error.as_ref()))
            .map(|metadata| metadata.expect("opened domain has a checkpoint"))
    })
    .await?;
    Ok(backup::archive("piik-channel-backup.zip", Some(&domain.tasks), move |writer| {
        piik_native::backup::write_domain(&metadata, writer)
    }))
}

pub(super) async fn restore_domain(
    State(domain): State<Domain>,
    headers: HeaderMap,
    tunnel: Option<axum::Extension<TunnelEntry>>,
    body: Body,
) -> ApiResult {
    let credential = authorized(&domain, &headers, owner, |_, owner| Ok(owner.credential)).await?;
    let commands = domain.restores.clone().ok_or_else(|| {
        backup::error(
            StatusCode::CONFLICT,
            "domain_restore_unavailable",
        )
    })?;
    let scratch = domain
        .room_restore
        .clone()
        .try_acquire_owned()
        .map_err(|_| backup::error(StatusCode::CONFLICT, "room_busy"))?;
    let (staged, directory, scratch) = backup::stage(&headers, body, Some(scratch), Some(&domain.tasks), domain.tmp_dir.clone()).await?;
    let metadata = match staged {
        StagedBackup::Domain(metadata) => metadata,
        other => {
            // Close a wrong-kind room's SQLite handle before its temp directory.
            drop(other);
            drop(directory);
            return Err(backup::error(
                StatusCode::BAD_REQUEST,
                "expected_domain_backup",
            ));
        }
    };
    drop(directory);
    // The scratch permit serializes replacement until the service finishes.
    // Rebinding would sever this request before it could receive the result.
    if tunnel.is_some() && metadata.state.identity() != domain.identity() {
        return Err(backup::error(StatusCode::CONFLICT, "domain_restore_local_required"));
    }
    let scratch = scratch.expect("domain restore owns its scratch permit");
    let (result, response) = oneshot::channel();
    commands
        .send(RestoreDomain {
            metadata,
            credential,
            _scratch: scratch,
            result,
        })
        .await
        .map_err(|_| {
            backup::error(
                StatusCode::CONFLICT,
                "domain_restore_unavailable",
            )
        })?;
    let domain_id = response
        .await
        .map_err(|_| {
            backup::error(
                StatusCode::SERVICE_UNAVAILABLE,
                "domain_restore_unavailable",
            )
        })?
        .map_err(|error| backup::error(StatusCode::CONFLICT, error))?;
    Ok(Json(serde_json::json!({"domainId":domain_id})).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn owned_domain(path: &std::path::Path) -> (Domain, HeaderMap) {
        let domain = Domain::open(
            path,
            Some("owner-key"),
            "http://127.0.0.1:8787".into(),
            None,
            vec![],
        )
        .unwrap();
        let credential = {
            let mut hub = domain.hub.lock().unwrap();
            let (_, owner_id) = hub.authority.identity();
            let join = piik_core::wire::Request::parse(
                &serde_json::json!({
                    "type": "join",
                    "name": "Owner",
                    "ownerKey": "owner-key",
                    "major": piik_core::PRODUCT_VERSION.major,
                    "minor": piik_core::PRODUCT_VERSION.minor,
                })
                .to_string(),
            )
            .unwrap();
            let effects = hub.authority.handle(Uuid::new_v4(), join, super::super::now());
            let (_, event) = effects
                .events
                .into_iter()
                .find(|(_, e)| matches!(e, piik_core::wire::Event::Welcome { .. }))
                .expect("welcome");
            let piik_core::wire::Event::Welcome { credential, .. } = event else {
                unreachable!()
            };
            assert_eq!(
                hub.authority.user_for_credential(&credential).unwrap().id,
                owner_id
            );
            let hub = &mut *hub;
            hub.storage.save_user(&hub.authority, owner_id).unwrap();
            credential
        };
        let mut headers = HeaderMap::new();
        headers.insert(
            header::AUTHORIZATION,
            format!("Bearer {credential}").parse().unwrap(),
        );
        (domain, headers)
    }

    #[tokio::test]
    async fn channel_backup_export_uses_unified_download_filename() {
        let dir = tempfile::tempdir().unwrap();
        let (domain, headers) = owned_domain(dir.path());
        let response = export_domain(State(domain), headers).await.unwrap();
        assert_eq!(
            response.headers().get(header::CONTENT_DISPOSITION).unwrap(),
            "attachment; filename=\"piik-channel-backup.zip\""
        );
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        assert!(bytes.starts_with(b"PK"));
    }

    #[tokio::test]
    async fn tunnel_rejects_a_different_channel_before_handoff_but_local_import_remains_available() {
        let dir = tempfile::tempdir().unwrap();
        let (domain, mut headers) = owned_domain(dir.path());
        let (commands, mut restores) = mpsc::channel(1);
        let domain = domain.with_restores(commands);
        let (other, owner) = owned_domain(&dir.path().join("other"));
        let other_id = other.identity().0;
        let backup = export_domain(State(other), owner).await.unwrap();
        let archive = axum::body::to_bytes(backup.into_body(), usize::MAX).await.unwrap();
        headers.insert(header::CONTENT_TYPE, "application/zip".parse().unwrap());
        let rejected = restore_domain(
            State(domain.clone()),
            headers.clone(),
            Some(axum::Extension(TunnelEntry)),
            Body::from(archive.clone()),
        );
        let (status, body) = tokio::time::timeout(std::time::Duration::from_secs(5), rejected)
            .await
            .expect("the tunnel must refuse the replacement without waiting for the service")
            .unwrap_err();
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(body.0["error"], "domain_restore_local_required");
        assert!(restores.try_recv().is_err());
        assert_eq!(domain.room_restore.available_permits(), 1);

        let request = tokio::spawn(restore_domain(State(domain), headers, None, Body::from(archive)));
        let accepted = tokio::time::timeout(std::time::Duration::from_secs(5), restores.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(accepted.metadata.state.identity().0, other_id);
        accepted.result.send(Ok(other_id)).unwrap();
        assert_eq!(request.await.unwrap().unwrap().status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn restore_domain_transfers_scratch_permit_to_service_across_request_cancellation() {
        use futures_util::stream;
        use std::sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        };

        let dir = tempfile::tempdir().unwrap();
        let (restores_tx, mut restores_rx) = mpsc::channel(1);
        let (domain, mut headers) = owned_domain(dir.path());
        let domain_id = domain.identity().0;
        let domain = domain.with_restores(restores_tx);
        let exported = export_domain(State(domain.clone()), headers.clone())
            .await
            .unwrap();
        let archive = axum::body::to_bytes(exported.into_body(), usize::MAX)
            .await
            .unwrap();
        headers.insert(header::CONTENT_TYPE, "application/zip".parse().unwrap());

        let first = tokio::spawn(restore_domain(
            State(domain.clone()),
            headers.clone(),
            Some(axum::Extension(TunnelEntry)),
            Body::from(archive.clone()),
        ));
        let pending = tokio::time::timeout(std::time::Duration::from_secs(5), restores_rx.recv())
            .await
            .expect("first domain restore staged")
            .expect("restore request delivered");
        assert_eq!(domain.room_restore.available_permits(), 0);

        first.abort();
        assert!(first.await.unwrap_err().is_cancelled());
        assert!(pending.result.is_closed());
        assert_eq!(domain.room_restore.available_permits(), 0);

        let polled = Arc::new(AtomicBool::new(false));
        let observed = polled.clone();
        let second_body = Body::from_stream(stream::once(async move {
            observed.store(true, Ordering::SeqCst);
            Ok::<_, std::io::Error>(axum::body::Bytes::new())
        }));
        let (status, body) = restore_domain(State(domain.clone()), headers.clone(), None, second_body)
            .await
            .unwrap_err();
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(body.0["error"], "room_busy");
        assert!(!polled.load(Ordering::SeqCst));

        drop(pending);
        assert_eq!(domain.room_restore.available_permits(), 1);

        let followup = tokio::spawn(restore_domain(
            State(domain.clone()),
            headers,
            Some(axum::Extension(TunnelEntry)),
            Body::from(archive),
        ));
        {
            let accepted =
                tokio::time::timeout(std::time::Duration::from_secs(5), restores_rx.recv())
                    .await
                    .expect("follow-up domain restore staged")
                    .expect("follow-up restore delivered");
            assert_eq!(domain.room_restore.available_permits(), 0);
            accepted.result.send(Ok(domain_id)).unwrap();
        }
        let response = followup.await.unwrap().unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(domain.room_restore.available_permits(), 1);
    }
}
