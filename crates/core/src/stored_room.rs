//! Native room execution and SQLite persistence. Transport and session lifetime
//! remain with the caller; this adapter executes one room input at a time.
use crate::{
    backup::{HistoryImport, HistoryRow, OwnCredential, RoomMetadata},
    host::{HostInput, HostOutput, RoomHost, RoomSummary},
    storage::{Storage, StoreResult},
    RoomState,
};
use std::path::Path;
use uuid::Uuid;

/// A frozen local database for streaming export or a fully validated import.
/// The caller owns the disposable path; only this handle can mutate its store.
pub struct RoomBackup {
    metadata: RoomMetadata,
    store: Storage,
}

impl RoomBackup {
    fn from_snapshot(
        store: Storage,
        domain_id: Uuid,
        own_credential: Option<OwnCredential>,
    ) -> StoreResult<Self> {
        let metadata = RoomMetadata {
            version: RoomMetadata::VERSION,
            domain_id,
            policy: store.load()?.ok_or("room_not_found")?,
            own_credential,
            retained_files: vec![],
        };
        metadata.validate()?;
        Ok(Self { metadata, store })
    }

    /// Snapshot from a trusted hosting path without borrowing its live writer.
    pub fn snapshot_readonly(
        source: &Path,
        path: &Path,
        domain_id: Uuid,
        room_id: &str,
        creator: Uuid,
        own_credential: Option<OwnCredential>,
        cancelled: impl FnMut() -> bool,
    ) -> StoreResult<Self> {
        let backup = Self::from_snapshot(
            Storage::snapshot_readonly(source, path, cancelled)?,
            domain_id,
            own_credential,
        )?;
        if backup.metadata.policy.id != room_id || backup.metadata.policy.creator_id != creator {
            return Err("backup_owner_mismatch".into());
        }
        Ok(backup)
    }

    /// The copied database owns this identity, even if its live path was replaced.
    pub fn snapshot_installation(&self) -> StoreResult<Uuid> {
        self.store.history_lineage()
    }

    pub fn metadata(&self) -> &RoomMetadata {
        &self.metadata
    }

    /// Build a fresh, known SQLite schema from portable rows. No imported SQL or
    /// database file is executed. A failed row rolls back the whole import.
    pub fn stage(
        path: &Path,
        metadata: RoomMetadata,
        rows: impl IntoIterator<Item = StoreResult<HistoryRow>>,
    ) -> StoreResult<Self> {
        let import = HistoryImport::new(&metadata)?;
        // Scratch staging databases stay in DELETE mode so they leave no -wal/-shm sidecars.
        let mut store = Storage::open_staging(path)?;
        store.stage_room(&metadata.policy, rows, import)?;
        Ok(Self { metadata, store })
    }

    fn install(&self, target: &mut Storage, policy: RoomState) -> StoreResult<RoomHost> {
        policy.validate()?;
        let lineage = Uuid::new_v4();
        let last_seq = self.store.last_message_seq(&policy.id)?;
        let mut host = RoomHost::new(policy);
        host.seed_history(lineage, last_seq)?;
        target.install_room(&self.store, host.policy(), lineage)?;
        Ok(host)
    }

    pub fn for_each_row(
        &self,
        visit: impl FnMut(HistoryRow) -> StoreResult<()>,
    ) -> StoreResult<()> {
        self.store
            .for_each_history_row(&self.metadata.policy.id, visit)
    }
}

pub struct StoredRoomHost {
    host: RoomHost,
    store: Storage,
}

impl StoredRoomHost {
    /// Install a validated snapshot during the owner's serialized turn. Content and
    /// non-authority settings come from the backup; existing access policy stays
    /// authoritative, and the replacement room has no live state.
    pub fn replace(&mut self, backup: &RoomBackup) -> StoreResult<()> {
        let mut merged = backup.metadata.policy.clone();
        merged.preserve_authority_from(self.host.policy())?;
        self.host = backup.install(&mut self.store, merged)?;
        Ok(())
    }

    pub fn from_backup(path: &Path, backup: &RoomBackup) -> StoreResult<Self> {
        let mut store = Storage::open(path)?;
        let host = backup.install(&mut store, backup.metadata.policy.clone())?;
        Ok(Self { host, store })
    }

    /// Stage a backup restore in DELETE journal mode prior to atomic `persist_noclobber`.
    pub fn from_backup_staged(path: &Path, backup: &RoomBackup) -> StoreResult<Self> {
        let mut store = Storage::open_staging(path)?;
        let host = backup.install(&mut store, backup.metadata.policy.clone())?;
        Ok(Self { host, store })
    }

    /// The caller supplies a trusted, separate database path for this room.
    pub fn create(path: &Path, policy: RoomState) -> StoreResult<Self> {
        policy.validate()?;
        let store = Storage::open(path)?;
        let lineage = Uuid::new_v4();
        let mut host = RoomHost::new(policy);
        host.seed_history(lineage, 0)?;
        store.create_room(host.policy(), lineage)?;
        Ok(Self { host, store })
    }

    /// Stage a newly created room in DELETE journal mode prior to atomic `persist_noclobber`.
    pub fn create_staged(path: &Path, policy: RoomState) -> StoreResult<Self> {
        policy.validate()?;
        let store = Storage::open_staging(path)?;
        let lineage = Uuid::new_v4();
        let mut host = RoomHost::new(policy);
        host.seed_history(lineage, 0)?;
        store.create_room(host.policy(), lineage)?;
        Ok(Self { host, store })
    }

    /// Checkpoint WAL (when applicable) and close the room database, surfacing close errors.
    pub fn close(self) -> StoreResult<()> {
        self.store.close()
    }

    pub fn open(path: &Path) -> StoreResult<Self> {
        let store = Storage::open_existing(path)?;
        let policy = store.load()?.ok_or("room_not_found")?;
        let mut host = RoomHost::new(policy);
        host.seed_history(store.history_lineage()?, store.last_message_seq(&host.policy().id)?)?;
        Ok(Self { host, store })
    }

    pub fn dispatch_peer(
        &mut self,
        packet: &crate::conversation::ConversationPacket,
        now: u64,
    ) -> Result<crate::conversation::ConversationOutcome, &'static str> {
        let prepared = self.host.prepare_peer(packet, now)?;
        use crate::conversation::{ConversationResult, ConversationWork};
        let result = prepared.work.and_then(|work| match work {
            ConversationWork::History(request) => self
                .store
                .history(&request)
                .map(ConversationResult::History),
            ConversationWork::Immediate(record) => Ok(ConversationResult::Immediate(record)),
        });
        Ok(self.host.finish_peer(prepared.address, result))
    }

    pub fn clear_media(
        &mut self,
    ) -> Result<Vec<crate::conversation::ConversationReply>, &'static str> {
        let request = self.host.media_clear_request();
        let crate::history::HistoryResult::MediaCleared { through_seq } =
            self.store.history(&request)?
        else {
            return Err("invalid_history_result");
        };
        Ok(self.host.media_clear_replies(through_seq))
    }

    pub fn current_readers(&self) -> Vec<uuid::Uuid> {
        self.host.current_readers()
    }

    pub fn policy(&self) -> &RoomState {
        self.host.policy()
    }

    pub fn installation(&self) -> Uuid { self.host.installation() }

    pub fn schema_version(&self) -> StoreResult<u32> { self.store.schema_version() }

    pub fn summary(&self) -> RoomSummary {
        self.host.summary()
    }

    pub fn delete_data(&mut self) -> StoreResult<()> {
        self.store.delete_room(&self.host.policy().id)
    }

    /// Compact the local database after the room's media clear has committed.
    pub fn reclaim_space(&mut self) -> StoreResult<()> {
        self.store.reclaim_space()
    }

    #[cfg(test)]
    pub(crate) fn set_fail_post_commit_checkpoint(&mut self, fail: bool) {
        self.store.fail_post_commit_checkpoint = fail;
    }

    /// Domain-authenticated input follows the same commit boundary as Browser
    /// hosting. A storage failure completes with the core's scoped error output.
    pub fn dispatch(&mut self, input: HostInput) -> Result<HostOutput, &'static str> {
        let work = self.host.dispatch(input)?;
        let result = (|| {
            if work.delete {
                self.delete_data().map_err(|error| {
                    crate::storage::report_storage_error("delete-room", "room-store", error.as_ref());
                    "storage_failed"
                })?;
                return Ok(None);
            }
            if let Some(policy) = work.policy {
                self.store.save(&policy).map_err(|error| {
                    crate::storage::report_storage_error("save-policy", "room-store", error.as_ref());
                    "storage_failed"
                })?;
            }
            work.history
                .as_ref()
                .map(|request| self.store.history(request))
                .transpose()
        })();
        match result {
            Ok(history) => self.host.finish(history),
            Err(code) => self.host.abort(code.into()),
        }
    }
}
