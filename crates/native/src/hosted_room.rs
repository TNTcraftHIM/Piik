//! One native room's storage and exclusive runtime ownership.
use anyhow::{anyhow, bail, Context, Result};
use piik_core::{
    conversation::{ConversationOutcome, ConversationPacket},
    host::{HostInput, HostOutput, RoomSummary},
    storage::{StorageDataError, StoreResult},
    RoomBackup, RoomState, StoredRoomHost,
};
use std::{
    fs::File,
    io,
    path::{Path, PathBuf},
};
use uuid::Uuid;

const INSTALL_EXTENSION: &str = "piik-room-install";

pub struct HostedRoom {
    path: PathBuf,
    host: StoredRoomHost,
    binding: tokio::sync::watch::Sender<Option<Uuid>>,
    // Keep the process lock until the room runtime and SQLite connection drop.
    _file_owner: File,
}

/// tempfile appends the path it could not create and does not expose the OS error it wraps:
/// the cause goes on without that path, which holds the account's name.
pub(crate) fn without_temp_path(error: io::Error) -> io::Error {
    match error.to_string().rsplit_once(" at path \"") {
        Some((cause, _)) => io::Error::new(error.kind(), cause.to_owned()),
        None => error,
    }
}

pub(crate) fn storage_error(error: Box<dyn std::error::Error + Send + Sync>) -> anyhow::Error {
    // Preserve the data-error type across the boxed Core/anyhow boundary.
    match error.downcast::<StorageDataError>() {
        Ok(error) => anyhow::Error::new(*error),
        Err(error) => anyhow::Error::from_boxed(error),
    }
}

impl HostedRoom {
    pub(crate) fn creator_id(&self) -> Uuid {
        self.host.policy().creator_id
    }

    pub(crate) fn snapshot_source(&self) -> (PathBuf, String, Uuid) {
        (
            self.path.clone(),
            self.host.policy().id.clone(),
            self.host.policy().creator_id,
        )
    }

    pub fn from_backup(path: &Path, backup: &RoomBackup, identity: (Uuid, Uuid)) -> Result<Self> {
        Self::began("install-backup", &backup.metadata().policy.id);
        let result = (|| {
            backup_identity(backup, identity)?;
            let file_owner = lock(path)?;
            Self::install(path, file_owner, |staged| {
                StoredRoomHost::from_backup_staged(staged, backup)
            })
        })();
        Self::record("install-backup", &backup.metadata().policy.id, &result);
        result
    }

    /// The session serializes this operation and registers the room again with
    /// resume_binding=None. Its file lock remains held throughout replacement.
    pub fn replace(&mut self, backup: &RoomBackup, identity: (Uuid, Uuid)) -> Result<()> {
        Self::began("replace-backup", &backup.metadata().policy.id);
        let result = (|| {
            backup_identity(backup, identity)?;
            self.host.replace(backup).map_err(anyhow::Error::from_boxed)?;
            self.binding.send_replace(None);
            Ok(())
        })();
        Self::record("replace-backup", &backup.metadata().policy.id, &result);
        result
    }

    pub fn open(path: &Path, room_id: &str, creator: Uuid) -> Result<Self> {
        Self::began("open-room", room_id);
        let result = Self::open_checked(path, room_id, creator);
        Self::record("open-room", room_id, &result);
        result
    }

    fn open_checked(path: &Path, room_id: &str, creator: Uuid) -> Result<Self> {
        let file_owner = lock(path)?;
        let host = StoredRoomHost::open(path).map_err(storage_error)?;
        if host.policy().id != room_id || host.policy().creator_id != creator {
            bail!("room storage does not belong to this room and admitted identity");
        }
        Ok(Self {
            path: path.into(),
            host,
            binding: tokio::sync::watch::channel(None).0,
            _file_owner: file_owner,
        })
    }

    pub fn create(path: &Path, policy: RoomState) -> Result<Self> {
        let room_id = policy.id.clone();
        Self::began("create-room", &room_id);
        let result = (|| {
            let file_owner = lock(path)?;
            Self::install(path, file_owner, |staged| {
                StoredRoomHost::create_staged(staged, policy)
            })
        })();
        Self::record("create-room", &room_id, &result);
        result
    }

    fn record<T>(operation: &str, room_id: &str, result: &Result<T>) {
        match result {
            Ok(_) => log::info!(target: "piik.app", "{}", serde_json::json!({"component":"storage","backend":"sqlite","operation":operation,"roomId":room_id,"outcome":"completed"})),
            Err(error) => {
                let code = if error.is::<RoomStorageInUse>() { Some("room_storage_in_use") } else { None };
                log::warn!(target: "piik.app", "{}", serde_json::json!({"component":"storage","backend":"sqlite","operation":operation,"roomId":room_id,"outcome":"failed",
                    "code":code,"error":piik_core::storage::storage_error_details(error.as_ref())}));
            }
        }
    }

    fn began(operation: &str, room_id: &str) {
        log::info!(target: "piik.app", "{}", serde_json::json!({"component":"storage","backend":"sqlite","operation":operation,"roomId":room_id,"outcome":"started"}));
    }

    pub(crate) fn diagnostic_state(&self) -> serde_json::Value {
        let schema = self.host.schema_version();
        if let Err(error) = &schema {
            piik_core::storage::report_storage_error("schema-read", "room-store", error.as_ref());
        }
        let error = schema.as_ref().err().map(|error| piik_core::storage::storage_error_details(error.as_ref()));
        let mut state = serde_json::json!({"backend":"sqlite", "roomId":self.host.policy().id,
            "bindingId":self.binding(),"installation":self.installation(),
            "schemaVersion":schema.ok(),"supportedSchemaVersion":piik_core::storage::Storage::SCHEMA_VERSION});
        if let Some(error) = error { state["collectorError"] = error; }
        state
    }

    fn install(
        path: &Path,
        file_owner: File,
        initialize: impl FnOnce(&Path) -> StoreResult<StoredRoomHost>,
    ) -> Result<Self> {
        // Discovery treats an existing room path as committed, including on restart.
        // tempfile passes both paths directly to Win32 when publishing.
        let parent = std::fs::canonicalize(
            path.parent()
                .filter(|dir| !dir.as_os_str().is_empty())
                .unwrap_or(Path::new(".")),
        )?;
        let target = parent.join(
            path.file_name()
                .ok_or_else(|| anyhow!("invalid room path"))?,
        );
        let scratch = target.with_added_extension(INSTALL_EXTENSION);
        remove_install_dir(&scratch)?;
        let staging = tempfile::Builder::new()
            .prefix(
                scratch
                    .file_name()
                    .ok_or_else(|| anyhow!("invalid room path"))?,
            )
            .rand_bytes(0)
            .tempdir_in(&parent)
            .map_err(without_temp_path)
            .context("create room installation directory")?;
        let staged = tempfile::TempPath::try_from_path(staging.path().join("room.sqlite"))?;
        // Stage in DELETE mode and check explicit Connection::close() before atomic rename
        // so every committed byte lives in the single `.sqlite` file with no sidecars left behind.
        initialize(&staged)
            .map_err(storage_error)?
            .close()
            .map_err(storage_error)?;
        staged.persist_noclobber(&target).map_err(|failure| {
            if failure.error.kind() == io::ErrorKind::AlreadyExists {
                anyhow!("room_already_exists")
            } else {
                failure.error.into()
            }
        })?;
        let host = StoredRoomHost::open(path).map_err(storage_error)?;
        Ok(Self {
            path: path.into(),
            host,
            binding: tokio::sync::watch::channel(None).0,
            _file_owner: file_owner,
        })
    }

    pub(crate) fn publish_binding(&mut self, binding: tokio::sync::watch::Sender<Option<Uuid>>) {
        binding.send_replace(self.binding());
        self.binding = binding;
    }

    pub fn binding(&self) -> Option<Uuid> {
        *self.binding.borrow()
    }

    pub fn bind(&mut self, binding: Uuid) -> Result<()> {
        if self.binding().is_some_and(|old| old != binding) {
            self.host =
                StoredRoomHost::open(&self.path).map_err(|error| anyhow!(error.to_string()))?;
        }
        self.binding.send_replace(Some(binding));
        log::info!(target: "piik.app", "{}", serde_json::json!({"component":"storage","operation":"bind-room","roomId":self.host.policy().id,"bindingId":binding,"outcome":"completed"}));
        Ok(())
    }

    pub fn installation(&self) -> Uuid { self.host.installation() }

    pub fn policy(&self) -> &RoomState {
        self.host.policy()
    }

    pub fn summary(&self) -> RoomSummary {
        self.host.summary()
    }

    pub fn dispatch(&mut self, input: HostInput) -> Result<HostOutput, &'static str> {
        if self.binding() != Some(input.binding_id) {
            return Err("stale_room_host");
        }
        self.host.dispatch(input)
    }

    pub fn dispatch_peer(
        &mut self,
        packet: &ConversationPacket,
        now: u64,
    ) -> Result<ConversationOutcome, &'static str> {
        self.host.dispatch_peer(packet, now)
    }

    pub(crate) fn discard_unpublished(self) -> Result<()> {
        // Checkpoint and check Connection::close() before unlinking `.sqlite`, `-wal`, and `-shm`
        // while keeping the advisory `.lock` file held.
        self.host.close().map_err(storage_error)?;
        piik_core::storage::sqlite::remove_database_files(&self.path)?;
        Ok(())
    }

    pub(crate) fn delete_data(&mut self) -> Result<()> {
        self.host.delete_data().map_err(storage_error)
    }

    pub(crate) fn clear_media_records(
        &mut self,
    ) -> Result<Vec<piik_core::conversation::ConversationReply>, &'static str> {
        self.host.clear_media()
    }

    pub(crate) fn reclaim_space(&mut self) -> bool {
        self.host.reclaim_space().is_ok()
    }

    pub(crate) fn clear_media(
        &mut self,
    ) -> Result<
        (
            Vec<piik_core::conversation::ConversationReply>,
            bool,
        ),
        &'static str,
    > {
        let replies = self.clear_media_records()?;
        let reclaimed = self.reclaim_space();
        Ok((replies, reclaimed))
    }

    pub fn current_readers(&self) -> Vec<Uuid> {
        self.host.current_readers()
    }
}

fn remove_install_dir(path: &Path) -> io::Result<()> {
    match std::fs::remove_dir_all(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

/// Discovery may run beside another process installing into the same directory.
pub(crate) fn reclaim_room_install(path: &Path) -> io::Result<()> {
    if path.extension().and_then(|ext| ext.to_str()) != Some(INSTALL_EXTENSION) {
        return Ok(());
    }
    let target = path.with_extension("");
    if target.extension().and_then(|ext| ext.to_str()) != Some("sqlite") {
        return Ok(());
    }
    let owner = match File::options()
        .read(true)
        .write(true)
        .open(target.with_added_extension("lock"))
    {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    match try_lock_file(&owner) {
        Ok(()) => remove_install_dir(path),
        Err(error) if error.kind() == io::ErrorKind::WouldBlock => Ok(()),
        Err(error) => Err(error),
    }
}

pub(crate) fn backup_identity(backup: &RoomBackup, (domain, owner): (Uuid, Uuid)) -> Result<()> {
    if backup.metadata().domain_id != domain || backup.metadata().policy.creator_id != owner {
        bail!("backup_owner_mismatch");
    }
    Ok(())
}

/// The caller keeps the file open for the lifetime of its exclusive ownership.
pub fn try_lock_file(file: &File) -> io::Result<()> {
    // std's Unix implementation omits Android on the pinned Rust toolchain.
    #[cfg(unix)]
    return rustix::fs::flock(file, rustix::fs::FlockOperation::NonBlockingLockExclusive)
        .map_err(io::Error::from);
    #[cfg(not(unix))]
    file.try_lock().map_err(io::Error::from)
}

#[derive(Debug)]
pub(crate) struct RoomStorageInUse;

impl std::fmt::Display for RoomStorageInUse {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("room_storage_in_use")
    }
}

impl std::error::Error for RoomStorageInUse {}

fn lock(path: &Path) -> Result<File> {
    let file = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(path.with_added_extension("lock"))?;
    match try_lock_file(&file) {
        Ok(()) => Ok(file),
        Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
            piik_core::storage::report_storage_error("lock-room", "room-store", &error);
            Err(RoomStorageInUse.into())
        }
        Err(error) => Err(error.into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_temporary_directory_that_cannot_be_made_reports_its_cause_without_the_path() {
        let missing = tempfile::tempdir().unwrap().path().join("gone");
        let made = || tempfile::Builder::new().prefix("piik-backup-").tempdir_in(&missing);
        assert!(made().unwrap_err().to_string().contains(" at path "));
        let error = made().map_err(without_temp_path).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::NotFound);
        let record = piik_core::storage::storage_error_details(&error).to_string();
        assert!(!record.contains("piik-backup-") && !record.contains("gone"), "{record}");
    }

    #[test]
    fn interrupted_initialization_keeps_the_room_path_available_for_retry() -> Result<()> {
        let folder = tempfile::tempdir()?;
        let owner = Uuid::new_v4();
        let policy = |id: &str| {
            RoomState::new(
                id.into(),
                id.into(),
                Default::default(),
                owner,
                piik_core::wire::RoomAccess::Public,
                false,
                None,
            )
            .unwrap()
        };
        let path = folder.path().join("living.sqlite");
        let sibling = folder.path().join("quiet.sqlite");
        let quiet = HostedRoom::create(&sibling, policy("quiet"))?;
        let result = HostedRoom::install(&path, lock(&path)?, |staged| {
            File::create_new(staged)?;
            assert!(!path.try_exists()?);
            Err("interrupted_before_schema".into())
        });
        assert_eq!(
            result.err().unwrap().to_string(),
            "interrupted_before_schema"
        );
        assert!(!path.try_exists()?);
        drop(HostedRoom::create(&path, policy("living"))?);
        let original = std::fs::read(&path)?;
        assert!(HostedRoom::create(&path, policy("replacement")).is_err());
        assert_eq!(std::fs::read(&path)?, original);
        assert_eq!(
            HostedRoom::open(&path, "living", owner)?.summary().id,
            "living"
        );
        assert_eq!(quiet.summary().id, "quiet");
        Ok(())
    }

    #[test]
    fn backup_replacement_keeps_exclusive_ownership_and_requires_a_fresh_binding() -> Result<()> {
        use piik_core::{backup::RoomMetadata, host::HostAction, wire::RoomAccess};
        let root = tempfile::tempdir()?;
        let mut folder = root.path().to_owned();
        while folder.as_os_str().len() < 270 {
            folder.push("nested-room-installation");
        }
        std::fs::create_dir_all(&folder)?;
        let (domain, owner, old_binding) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        let room = RoomState::new(
            "room".into(),
            "Restored".into(),
            Default::default(),
            owner,
            RoomAccess::Public,
            false,
            None,
        )
        .map_err(anyhow::Error::msg)?;
        let backup = RoomBackup::stage(
            &folder.join("staged.sqlite"),
            RoomMetadata {
                version: RoomMetadata::VERSION,
                domain_id: domain,
                policy: room.clone(),
                own_credential: None,
                retained_files: vec![],
            },
            std::iter::empty(),
        )
        .map_err(anyhow::Error::from_boxed)?;
        let path = folder.join("live.sqlite");
        let mut host = HostedRoom::create(&path, room)?;
        host.bind(old_binding)?;
        assert!(host.replace(&backup, (Uuid::new_v4(), owner)).is_err());
        assert_eq!(host.binding(), Some(old_binding));
        host.replace(&backup, (domain, owner))?;
        assert_eq!(host.binding(), None);
        assert!(HostedRoom::open(&path, "room", owner).is_err());
        let stale = || HostInput {
            hosting_mode: Default::default(),
            channel_owner_id: Uuid::nil(),
            service_endpoint: None,
            transit_policy: Default::default(),
            now: 1,
            binding_id: old_binding,
            host_session_id: owner,
            revision: 1,
            confirmed_pairs: Default::default(),
            disconnected_pairs: Default::default(),
            failed_pairs: Vec::new(),
            endpoints: Default::default(),
            action: HostAction::Sync,
        };
        assert!(matches!(host.dispatch(stale()), Err("stale_room_host")));
        let fresh = Uuid::new_v4();
        host.bind(fresh)?;
        assert_eq!(host.binding(), Some(fresh));
        assert!(matches!(host.dispatch(stale()), Err("stale_room_host")));
        let imported = folder.join("imported.sqlite");
        assert!(HostedRoom::from_backup(&imported, &backup, (domain, Uuid::new_v4())).is_err());
        assert!(!imported.exists());
        let restored = HostedRoom::from_backup(&imported, &backup, (domain, owner))?;
        assert_eq!(restored.summary().id, "room");
        assert!(restored.binding().is_none());
        drop((host, restored, backup));
        Ok(())
    }

    #[test]
    fn interactions_use_read_access_and_the_current_native_binding_without_history(
    ) -> Result<()> {
        use piik_core::{
            conversation::{
                ConversationAddress, ConversationCommand, ConversationRecord,
                ConversationRequest, ConversationPacket,
            },
            host::HostAction,
            storage::Storage,
            wire::RoomAccess,
            Endpoint, Member,
        };
        use std::collections::BTreeMap;
        let folder =
            std::env::temp_dir().join(format!("piik-native-interaction-{}", Uuid::new_v4()));
        std::fs::create_dir(&folder)?;
        let path = folder.join("room.sqlite");
        let owner = Member {
            user_id: Uuid::new_v4(),
        };
        let actor = Member {
            user_id: Uuid::new_v4(),
            ..owner
        };
        let outsider = Member {
            user_id: Uuid::new_v4(),
            ..owner
        };
        let (local, sender, other, binding) = (
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
        );


        let mut policy = RoomState::new(
            "room".into(),
            "Room".into(),
            Default::default(),
            owner.user_id,
            RoomAccess::Private,
            false,
            None,
        )
        .unwrap();
        policy.grants.insert(actor.user_id);
        let original = serde_json::to_value(&policy)?;
        let mut host = HostedRoom::create(&path, policy)?;
        host.bind(binding)?;
        let mut endpoints = BTreeMap::from([
            (
                local,
                Endpoint {
                    helper_session_id: None, linked_forwarding_limit: None,
                    member: owner,
                    can_use_peer_transport: true,
                    can_forward_strict_video: false,
                    connected: true,
                },
            ),
            (
                sender,
                Endpoint {
                    helper_session_id: None, linked_forwarding_limit: None,
                    member: actor,
                    can_use_peer_transport: true,
                    can_forward_strict_video: false,
                    connected: true,
                },
            ),
            (
                other,
                Endpoint {
                    helper_session_id: None, linked_forwarding_limit: None,
                    member: outsider,
                    can_use_peer_transport: true,
                    can_forward_strict_video: false,
                    connected: true,
                },
            ),
        ]);
        let input = |endpoints: &BTreeMap<Uuid, Endpoint>, binding_id| HostInput {
            hosting_mode: Default::default(),
            channel_owner_id: Uuid::nil(),
            service_endpoint: None,
            transit_policy: Default::default(),
            now: 0,
            binding_id,
            host_session_id: local,
            revision: 1,
            confirmed_pairs: Default::default(),
            disconnected_pairs: Default::default(),
            failed_pairs: Vec::new(),
            endpoints: endpoints.clone(),
            action: HostAction::Sync,
        };
        host.dispatch(input(&endpoints, binding)).unwrap();
        let packet = |sender, command| {
            ConversationPacket::from_message(&ConversationRequest {
                address: ConversationAddress {
                    room_id: "room".into(),
                    binding_id: binding,
                    sender,
                    recipient: local,
                    request_id: "action".into(),
                },
                command,
            }).unwrap()
        };
        let ready = host
            .dispatch_peer(&packet(sender, ConversationCommand::InteractionReady), 500)
            .unwrap()
            .replies()
            .unwrap();
        assert!(
            matches!(&ready[0].content(), ConversationRecord::InteractionReady { server_time: 500, reaction_ids, .. } if reaction_ids.iter().any(|id| id == "wave"))
        );
        let action = packet(
            sender,
            ConversationCommand::React {
                nonce: 1,
                reaction: "tomato".into(),
                target: piik_core::conversation::ReactionTarget::Person {
                    user_id: owner.user_id,
                },
            },
        );
        let replies = host
            .dispatch_peer(&action, 1000)
            .unwrap()
            .replies()
            .unwrap();
        assert_eq!(replies[0].address.request_id, "action");
        assert_eq!(replies[0].address.sender, local);
        assert_eq!(replies[0].address.recipient, sender);
        assert!(
            matches!(replies[0].content(), ConversationRecord::Reaction { event: Some(event), .. }
                if event.occurred_at == 1000 && event.sender_user_id == actor.user_id && event.reaction == "tomato"
                && event.target == (piik_core::conversation::ReactionTarget::Person { user_id: owner.user_id }))
        );
        assert!(matches!(
            host.dispatch_peer(&action, 1001)
                .unwrap()
                .replies()
                .unwrap()[0]
                .content(),
            ConversationRecord::Reaction { event: None, .. }
        ));
        let private_target = packet(
            sender,
            ConversationCommand::React {
                nonce: 2,
                reaction: "wave".into(),
                target: piik_core::conversation::ReactionTarget::Person {
                    user_id: outsider.user_id,
                },
            },
        );
        assert!(
            matches!(host.dispatch_peer(&private_target, 1800).unwrap().replies().unwrap()[0].content(),
                ConversationRecord::Error { ref code } if code == "target_unavailable")
        );
        endpoints.get_mut(&local).unwrap().connected = false;
        host.dispatch(input(&endpoints, binding)).unwrap();
        assert!(
            matches!(host.dispatch_peer(&packet(sender, ConversationCommand::React {
                nonce: 2, reaction: "tomato".into(), target: piik_core::conversation::ReactionTarget::Person { user_id: owner.user_id },
            }), 2600).unwrap().replies().unwrap()[0].content(),
                ConversationRecord::Error { ref code } if code == "target_unavailable")
        );
        assert!(
            matches!(host.dispatch_peer(&packet(other, ConversationCommand::InteractionReady), 5000).unwrap().replies().unwrap()[0].content(),
                ConversationRecord::Error { ref code } if code == "room_access_required")
        );
        let mut store = Storage::open(&path).map_err(|e| anyhow!(e.to_string()))?;
        assert_eq!(
            serde_json::to_value(store.load().map_err(|e| anyhow!(e.to_string()))?.unwrap())?,
            original
        );
        assert!(
            matches!(store.history(&piik_core::history::HistoryRequest::Read { room_id: "room".into(), before: None, inline_images: piik_core::history::InlineImages::Full }).unwrap(),
                piik_core::history::HistoryResult::Page { messages, .. } if messages.is_empty())
        );
        let replacement = Uuid::new_v4();
        host.bind(replacement)?;
        host.dispatch(input(&endpoints, replacement)).unwrap();
        assert!(matches!(
            host.dispatch_peer(&action, 6000),
            Err("invalid_conversation_scope")
        ));
        drop(store);
        drop(host);
        std::fs::remove_dir_all(folder)?;
        Ok(())
    }

    #[test]
    fn room_lock_is_exclusive_until_its_file_closes() -> Result<()> {
        let directory = std::env::temp_dir().join(format!("piik-room-lock-{}", Uuid::new_v4()));
        std::fs::create_dir(&directory)?;
        let path = directory.join("room.sqlite");
        let owner = lock(&path)?;
        assert_eq!(lock(&path).unwrap_err().to_string(), "room_storage_in_use");
        drop(owner);
        drop(lock(&path)?);
        std::fs::remove_file(directory.join("room.sqlite.lock"))?;
        std::fs::remove_dir(directory)?;
        Ok(())
    }

    #[test]
    fn hosted_room_publishes_wal_and_discard_cleans_sidecars() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("wal-room.sqlite");
        let owner = Uuid::new_v4();
        let policy = RoomState::new(
            "wal-room".into(),
            "WAL Room".into(),
            Default::default(),
            owner,
            piik_core::wire::RoomAccess::Public,
            false,
            None,
        )
        .unwrap();
        let room = HostedRoom::create(&path, policy)?;
        assert!(path.exists());
        // Discard must checkpoint, check close(), and leave zero `.sqlite`/`-wal`/`-shm` behind.
        room.discard_unpublished()?;
        assert!(!path.exists());
        assert!(!dir.path().join("wal-room.sqlite-wal").exists());
        assert!(!dir.path().join("wal-room.sqlite-shm").exists());
        Ok(())
    }
}
