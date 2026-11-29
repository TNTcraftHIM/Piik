//! Native room execution and SQLite persistence. Transport and session lifetime
//! remain with the caller; this adapter executes one room input at a time.
use crate::{
    backup::{HistoryImport, HistoryRow, OwnCredential, RoomMetadata},
    host::{HostInput, HostOutput, RoomHost, RoomSummary},
    storage::{Storage, StorageDataError, StoreResult},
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
            policy: serde_json::from_value(store.load()?.ok_or("room_not_found")?)?,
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
        let mut store = Storage::create_staging(path)?;
        store.stage_room(&metadata.policy, rows, import)?;
        Ok(Self { metadata, store })
    }

    fn install(&self, target: &mut Storage) -> StoreResult<RoomHost> {
        let lineage = Uuid::new_v4();
        let policy = &self.metadata.policy;
        let mut host = RoomHost::new(policy.clone());
        host.seed_history(lineage, self.store.last_message_seq(&policy.id)?)?;
        target.install_room(&self.store, lineage)?;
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
    pub fn snapshot(
        &self,
        path: &Path,
        domain_id: Uuid,
        own_credential: Option<OwnCredential>,
    ) -> StoreResult<RoomBackup> {
        RoomBackup::from_snapshot(self.store.snapshot(path)?, domain_id, own_credential)
    }

    /// Install a validated snapshot during the owner's serialized turn. Only
    /// durable policy/history survive; the replacement room has no live state.
    pub fn replace(&mut self, backup: &RoomBackup) -> StoreResult<()> {
        let policy = &backup.metadata.policy;
        if policy.id != self.host.policy().id || policy.creator_id != self.host.policy().creator_id
        {
            return Err("backup_room_mismatch".into());
        }
        self.host = backup.install(&mut self.store)?;
        Ok(())
    }

    pub fn from_backup(path: &Path, backup: &RoomBackup) -> StoreResult<Self> {
        let mut store = Storage::create_staging(path)?;
        match backup.install(&mut store) {
            Ok(host) => Ok(Self { host, store }),
            Err(error) => {
                drop(store);
                std::fs::remove_file(path)?;
                Err(error)
            }
        }
    }

    /// The caller supplies a trusted, separate database path for this room.
    pub fn create(path: &Path, policy: RoomState) -> StoreResult<Self> {
        policy.validate()?;
        let store = Storage::open(path)?;
        if store.load()?.is_some() {
            return Err("room_already_exists".into());
        }
        let lineage = Uuid::new_v4();
        let mut host = RoomHost::new(policy);
        host.seed_history(lineage, 0)?;
        store.create_room(host.policy(), lineage)?;
        Ok(Self { host, store })
    }

    pub fn open(path: &Path) -> StoreResult<Self> {
        std::fs::metadata(path)?;
        let store = Storage::open_existing(path)?;
        let policy: RoomState = serde_json::from_value(store.load()?.ok_or("room_not_found")?)
            .map_err(|error| StorageDataError(error.into()))?;
        policy
            .validate()
            .map_err(|error| StorageDataError(error.into()))?;
        let mut host = RoomHost::new(policy);
        host.seed_history(store.history_lineage()?, store.last_message_seq(&host.policy().id)?)?;
        Ok(Self { host, store })
    }

    pub fn dispatch_peer(
        &mut self,
        packet: &crate::conversation::SignedPacket,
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
        self.host.finish_peer(prepared.address, result, now)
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

    /// Domain-authenticated input follows the same commit boundary as Browser
    /// hosting. A storage failure completes with the core's scoped error output.
    pub fn dispatch(&mut self, input: HostInput) -> Result<HostOutput, &'static str> {
        let now = input.now;
        let work = self.host.dispatch(input)?;
        let result = (|| {
            if work.delete {
                self.delete_data().map_err(|_| "storage_failed")?;
                return Ok(None);
            }
            if let Some(policy) = work.policy {
                let value = serde_json::to_value(policy).map_err(|_| "storage_failed")?;
                self.store.save(&value).map_err(|_| "storage_failed")?;
            }
            work.history
                .as_ref()
                .map(|request| self.store.history(request))
                .transpose()
        })();
        match result {
            Ok(history) => self.host.finish(history, now),
            Err(code) => self.host.abort(code.into()),
        }
    }
}
