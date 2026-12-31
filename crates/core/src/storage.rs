//! The local Server experiment's metadata and confirmed room history.
//! Media sessions and routes never enter this database.
mod domain;
pub mod sqlite;
pub use domain::DomainStorage;
use crate::{
    backup::{DeletedHistoryRow, HistoryImport, HistoryRow, LiveHistoryRow},
    history::{
        ConfirmationInput, HistoryPage, HistoryRequest, HistoryResult, InlineImages, StoredMessage,
        HISTORY_PAGE,
    },
    wire::ChatMessage,
    RoomState,
};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, Row, TransactionBehavior};
use std::path::Path;
use uuid::Uuid;

// Match rusqlite's backup batch in pages, with cancellation checked between steps.
const SNAPSHOT_PAGES_PER_STEP: i32 = 100;

pub type StoreResult<T> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

/// Report platform causes before a wire operation reduces them to storage_failed.
/// No SQL, bound values, database names or user paths enter this record.
pub fn report_storage_error(operation: &str, path_role: &str, error: &(dyn std::error::Error + 'static)) {
    log::warn!(target: "piik.app", "{}", serde_json::json!({"component":"storage", "backend":"sqlite",
        "operation":operation,"pathRole":path_role,"outcome":"failed","error":storage_error_details(error)}));
}

pub fn storage_error_details(error: &(dyn std::error::Error + 'static)) -> serde_json::Value {
    let mut causes = Vec::new();
    let mut current = Some(error);
    while let Some(error) = current {
        if let Some(error) = error.downcast_ref::<rusqlite::Error>() {
            let mut cause = serde_json::json!({"kind":"sqlite","message":storage_error_message(error)});
            if let Some(detail) = error.sqlite_error() {
                cause["code"] = serde_json::json!(format!("{:?}", detail.code));
                cause["extendedCode"] = serde_json::json!(detail.extended_code);
                cause["primaryCode"] = serde_json::json!(detail.extended_code & 0xff);
            }
            causes.push(cause);
        } else if let Some(error) = error.downcast_ref::<std::io::Error>() {
            causes.push(serde_json::json!({"kind":"io", "message":error.to_string(), "code":format!("{:?}",error.kind()), "osError":error.raw_os_error()}));
        } else if let Some(error) = error.downcast_ref::<serde_json::Error>() {
            causes.push(serde_json::json!({"kind":"json", "message":storage_error_message(error), "category":format!("{:?}",error.classify()), "line":error.line(), "column":error.column()}));
        } else if error.is::<StorageDataError>() {
            causes.push(serde_json::json!({"kind":"stored-representation","message":storage_error_message(error)}));
        } else {
            causes.push(serde_json::json!({"message":error.to_string()}));
        }
        current = error.source();
    }
    serde_json::json!({"causes":causes})
}

fn storage_error_message(error: &(dyn std::error::Error + 'static)) -> String {
    if let Some(error) = error.downcast_ref::<StorageDataError>() {
        return storage_error_message(error.0.as_ref());
    }
    if let Some(error) = error.downcast_ref::<rusqlite::Error>() {
        return match error {
            rusqlite::Error::FromSqlConversionFailure(column, value_type, _) =>
                format!("Stored {value_type} conversion failed at column {column}"),
            rusqlite::Error::ToSqlConversionFailure(_) => "SQL parameter conversion failed".into(),
            rusqlite::Error::IntegralValueOutOfRange(column, _) => format!("Stored integer is out of range at column {column}"),
            rusqlite::Error::SqlInputError { msg, offset, .. } => format!("{msg} at SQL offset {offset}"),
            rusqlite::Error::InvalidPath(_) => "Invalid storage path".into(),
            _ => error.to_string(),
        };
    }
    let message = error.to_string();
    if error.is::<serde_json::Error>() {
        // Serde's invalid-type/value and unknown-field/variant errors quote the
        // actual stored value. Preserve the expectation and coordinates, not
        // that value (which can be a chat body or backup field).
        for prefix in ["invalid type: ", "invalid value: ", "unknown variant ", "unknown field "] {
            if message.starts_with(prefix) {
                if let Some((_, expected)) = message.rsplit_once(", expected ") {
                    return format!("{prefix}[stored value omitted], expected {expected}");
                }
            }
        }
    }
    message
}

fn history_storage_error(kind: &str, room: &str, error: impl Into<Box<dyn std::error::Error + Send + Sync>>) -> &'static str {
    let error = error.into();
    log::warn!(target: "piik.app", "{}", serde_json::json!({"component":"storage","backend":"sqlite","operation":kind,"roomId":room,"phase":"transaction","outcome":"failed",
        "error":storage_error_details(error.as_ref())}));
    "storage_failed"
}

fn history_json_error(kind: &str, room: &str, error: serde_json::Error) -> &'static str {
    log::warn!(target: "piik.app", "{}", serde_json::json!({"component":"storage","backend":"sqlite","operation":kind,"roomId":room,"phase":"serialization","outcome":"failed",
        "error":storage_error_details(&error)}));
    "storage_failed"
}

/// Invalid saved representation, distinct from permissions, locks and I/O failure.
#[derive(Debug)]
pub struct StorageDataError(pub Box<dyn std::error::Error + Send + Sync>);

impl std::fmt::Display for StorageDataError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        std::fmt::Display::fmt(self.0.as_ref(), formatter)
    }
}

impl std::error::Error for StorageDataError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(self.0.as_ref())
    }
}

fn read_error(error: rusqlite::Error) -> Box<dyn std::error::Error + Send + Sync> {
    // These fixed queries can encounter corrupt files or invalid
    // stored values. Resource/permission/locking errors retain their own meaning.
    if matches!(
        error.sqlite_error_code(),
        Some(rusqlite::ErrorCode::DatabaseCorrupt | rusqlite::ErrorCode::NotADatabase)
    ) || matches!(
        error,
        rusqlite::Error::FromSqlConversionFailure(..)
            | rusqlite::Error::IntegralValueOutOfRange(..)
            | rusqlite::Error::InvalidColumnType(..)
            | rusqlite::Error::Utf8Error(..)
    ) {
        Box::new(StorageDataError(error.into()))
    } else {
        error.into()
    }
}

const LAST_SEQ: &str = "SELECT max(coalesce((SELECT max(seq) FROM message WHERE room_id=?1),0),
    coalesce((SELECT max(seq) FROM deleted_message WHERE room_id=?1),0))";

fn open_connection(path: &Path, flags: OpenFlags) -> StoreResult<Connection> {
    sqlite::open_canonical(path, flags)
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum OpenMode {
    DurableWal,
    StagingDelete,
    ReadOnly,
}

pub struct Storage {
    connection: Connection,
    #[cfg(test)]
    pub(crate) fail_post_commit_checkpoint: bool,
}
impl Storage {
    pub const SCHEMA_VERSION: u32 = 12;

    fn from_connection(connection: Connection) -> Self {
        Self {
            connection,
            #[cfg(test)]
            fail_post_commit_checkpoint: false,
        }
    }

    fn post_commit_checkpoint(&self, operation: &str) {
        #[cfg(test)]
        if self.fail_post_commit_checkpoint {
            let error = rusqlite::Error::SqliteFailure(
                rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_IOERR),
                Some("injected_post_commit_checkpoint_failure".into()),
            );
            report_storage_error(operation, "room-store", &error);
            return;
        }
        match sqlite::checkpoint_truncate(&self.connection) {
            Ok(true) => {}
            Ok(false) => report_storage_error(operation, "room-store", &StorageDataError("wal_checkpoint_busy".into())),
            Err(error) => report_storage_error(operation, "room-store", &error),
        }
    }

    pub fn schema_version(&self) -> StoreResult<u32> {
        Ok(self.connection.query_row("PRAGMA user_version", [], |row| row.get(0))?)
    }

    pub(crate) fn reclaim_space(&mut self) -> StoreResult<()> {
        self.connection.execute_batch("VACUUM")?;
        // Under WAL mode, VACUUM rewrites through the WAL; truncate so disk space actually
        // shrinks and pre-clear WAL frames are scrubbed. If a concurrent reader keeps WAL
        // busy (`busy != 0`), surface compaction incomplete while preserving the committed clear.
        if !sqlite::checkpoint_truncate(&self.connection)? {
            return Err(StorageDataError("wal_checkpoint_busy".into()).into());
        }
        Ok(())
    }

    pub(crate) fn last_message_seq(&self, room: &str) -> StoreResult<u64> {
        self.connection
            .query_row(LAST_SEQ, [room], |row| row.get(0))
            .map_err(read_error)
    }

    pub fn open(path: &Path) -> StoreResult<Self> {
        Self::open_with_mode(path, OpenFlags::default(), OpenMode::DurableWal, false)
    }

    /// Open a disposable or pre-publish staging room store in DELETE journal mode so all data
    /// lives inside the single `.sqlite` file prior to atomic rename (`persist_noclobber`).
    pub fn open_staging(path: &Path) -> StoreResult<Self> {
        Self::open_with_mode(path, OpenFlags::default(), OpenMode::StagingDelete, false)
    }

    /// Open existing room storage without creating or initializing its database.
    pub fn open_existing(path: &Path) -> StoreResult<Self> {
        Self::open_with_mode(
            path,
            OpenFlags::default() & !OpenFlags::SQLITE_OPEN_CREATE,
            OpenMode::DurableWal,
            false,
        )
    }

    /// Read room policy strictly read-only without mutating page 1, WAL mode, or temp views.
    pub fn load_policy_readonly(path: &Path) -> StoreResult<Option<RoomState>> {
        let store = Self::open_checked(
            path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            OpenMode::ReadOnly,
            false,
        )?;
        store.load()
    }

    /// Checkpoint WAL (when applicable) and close the connection, surfacing close errors.
    /// Returns `wal_checkpoint_busy` if another reader keeps the WAL from truncating so
    /// callers such as file retirement never delete an uncheckpointed WAL sidecar.
    pub fn close(self) -> StoreResult<()> {
        let truncated = sqlite::checkpoint_truncate(&self.connection)?;
        sqlite::close_checked(self.connection)?;
        if !truncated {
            return Err(StorageDataError("wal_checkpoint_busy".into()).into());
        }
        Ok(())
    }

    fn open_with_mode(
        path: &Path,
        flags: OpenFlags,
        mode: OpenMode,
        no_wait: bool,
    ) -> StoreResult<Self> {
        Self::logged_open(|| Self::open_checked(path, flags, mode, no_wait))
    }

    fn logged_open(open: impl FnOnce() -> StoreResult<Self>) -> StoreResult<Self> {
        log::info!(target: "piik.app", "{}", serde_json::json!({"component":"storage","operation":"open","pathRole":"room-store","outcome":"started","supportedSchemaVersion":Self::SCHEMA_VERSION}));
        let result = open();
        match &result {
            Ok(_) => log::info!(target: "piik.app", "{}", serde_json::json!({"component":"storage","operation":"open","pathRole":"room-store","outcome":"completed","schemaVersion":Self::SCHEMA_VERSION})),
            Err(error) => report_storage_error("open", "room-store", error.as_ref()),
        }
        result
    }

    fn open_checked(
        path: &Path,
        flags: OpenFlags,
        mode: OpenMode,
        no_wait: bool,
    ) -> StoreResult<Self> {
        let mut connection = open_connection(path, flags)?;
        connection.busy_timeout(if no_wait {
            std::time::Duration::ZERO
        } else {
            sqlite::BUSY_TIMEOUT
        })?;
        let version: u32 = connection
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .map_err(read_error)?;
        if version != Self::SCHEMA_VERSION
            && (version != 0
                || mode == OpenMode::ReadOnly
                || !flags.contains(OpenFlags::SQLITE_OPEN_CREATE))
        {
            log::warn!(target: "piik.app", "{}", serde_json::json!({"component":"storage","operation":"open","pathRole":"room-store","outcome":"failed","code":"unsupported_storage_version","schemaVersion":version,"supportedSchemaVersion":Self::SCHEMA_VERSION}));
            return Err(StorageDataError("unsupported_storage_version".into()).into());
        }
        if version == 0 {
            let existing_tables: u32 = connection
                .query_row(
                    "SELECT count(*) FROM sqlite_master WHERE type='table'",
                    [],
                    |row| row.get(0),
                )
                .map_err(read_error)?;
            if existing_tables != 0 {
                return Err(StorageDataError("invalid_storage_schema".into()).into());
            }
        } else {
            let tables: u32 = connection.query_row("SELECT count(*) FROM sqlite_master WHERE type='table' AND name IN ('checkpoint','message','deleted_message')", [], |row| row.get(0)).map_err(read_error)?;
            if tables != 3 {
                return Err(StorageDataError("invalid_storage_schema".into()).into());
            }
        }
        if mode == OpenMode::ReadOnly {
            return Ok(Self::from_connection(connection));
        }
        // Enable durable WAL or DELETE staging ONLY after version/schema checks pass.
        match mode {
            OpenMode::DurableWal => {
                sqlite::enable_wal_full(&connection, path == Path::new(":memory:"))?;
            }
            OpenMode::StagingDelete => {
                sqlite::configure_staging(&connection)?;
            }
            OpenMode::ReadOnly => unreachable!(),
        }
        connection.execute_batch("PRAGMA secure_delete=ON;")?;
        if version == 0 {
            let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
            tx.execute_batch(
                "CREATE TABLE checkpoint (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL, history_lineage TEXT);
                 CREATE TABLE message (
                   room_id TEXT NOT NULL, seq INTEGER NOT NULL, id TEXT NOT NULL UNIQUE,
                   user_id TEXT NOT NULL, nonce TEXT NOT NULL, text TEXT NOT NULL,
                   time INTEGER NOT NULL, attachments TEXT NOT NULL, reactions TEXT NOT NULL,
                   archived_author_name TEXT, inline_images TEXT NOT NULL, mentions TEXT NOT NULL, reply TEXT, edited_at INTEGER,
                   PRIMARY KEY(room_id,seq), UNIQUE(room_id,user_id,nonce)
                 );
                 CREATE TABLE deleted_message (
                   room_id TEXT NOT NULL, seq INTEGER NOT NULL, retry_key TEXT NOT NULL,
                   PRIMARY KEY(room_id,seq), UNIQUE(room_id,retry_key)
                 );",
            )?;
            tx.pragma_update(None, "user_version", Self::SCHEMA_VERSION)?;
            tx.commit()?;
        }
        connection.execute_batch(
            "CREATE TEMP VIEW message_read AS
             SELECT m.*, target.user_id AS target_author, target.text AS target_text,
                    target.archived_author_name AS target_name, target.edited_at AS target_edited_at
             FROM message m LEFT JOIN message target
               ON target.room_id=m.room_id AND target.seq=json_extract(m.reply,'$.seq');"
        )?;
        Ok(Self::from_connection(connection))
    }

    pub(crate) fn create_room(&self, policy: &crate::RoomState, lineage: Uuid) -> StoreResult<()> {
        self.connection.execute(
            "INSERT INTO checkpoint(id,body,history_lineage) VALUES(1,?1,?2)",
            params![serde_json::to_string(policy)?, lineage.to_string()],
        )?;
        Ok(())
    }

    pub(crate) fn history_lineage(&self) -> StoreResult<Uuid> {
        let value: String = self.connection
            .query_row("SELECT history_lineage FROM checkpoint WHERE id=1", [], |row| row.get(0))
            .map_err(read_error)?;
        Ok(Uuid::parse_str(&value).map_err(|e| StorageDataError(e.into()))?)
    }

    /// Install one frozen, locally validated SQLite room in a single transaction.
    pub(crate) fn install_room(
        &mut self,
        source: &Self,
        policy: &RoomState,
        lineage: Uuid,
    ) -> StoreResult<()> {
        let body = serde_json::to_string(policy)?;
        let path = source.connection.path().ok_or("invalid_backup_path")?;
        self.connection.execute("ATTACH DATABASE ?1 AS frozen", [path])?;
        let result = (|| -> StoreResult<()> {
            let tx = self
                .connection
                .transaction_with_behavior(TransactionBehavior::Immediate)?;
            tx.execute_batch("DELETE FROM main.message; DELETE FROM main.deleted_message; DELETE FROM main.checkpoint;
                INSERT INTO main.message SELECT * FROM frozen.message;
                INSERT INTO main.deleted_message SELECT * FROM frozen.deleted_message;")?;
            tx.execute(
                "INSERT INTO main.checkpoint(id,body,history_lineage) VALUES(1,?1,?2)",
                params![body, lineage.to_string()],
            )?;
            tx.commit()?;
            Ok(())
        })();
        if let Err(error) = self.connection.execute_batch("DETACH DATABASE frozen") {
            report_storage_error("install-room-detach", "room-store", &error);
        }
        if result.is_ok() {
            // The replacement transaction already committed durably under WAL + FULL.
            // Checkpoint is best-effort post-commit maintenance and must never prevent
            // `StoredRoomHost::replace` from converging in-memory policy/bindings.
            self.post_commit_checkpoint("install-room-checkpoint");
        }
        result
    }

    pub fn load(&self) -> StoreResult<Option<RoomState>> {
        let Some(body) = self
            .connection
            .query_row("SELECT body FROM checkpoint WHERE id=1", [], |row| {
                row.get::<_, String>(0)
            })
            .optional()
            .map_err(read_error)?
        else {
            return Ok(None);
        };
        let policy: RoomState =
            serde_json::from_str(&body).map_err(|error| StorageDataError(error.into()))?;
        policy
            .validate()
            .map_err(|error| StorageDataError(error.into()))?;
        Ok(Some(policy))
    }

    /// This checkpoint contains authority metadata, never confirmed messages.
    pub fn save(&mut self, state: &RoomState) -> StoreResult<()> {
        let body = serde_json::to_string(state)?;
        self.connection.execute("INSERT INTO checkpoint(id,body) VALUES(1,?1) ON CONFLICT(id) DO UPDATE SET body=excluded.body", [body])?;
        Ok(())
    }

    // Deletion is already durable. Do not spend a second lock timeout on
    // optional compaction before the usual WAL checkpoint.
    fn compact_deleted_room(&self) -> rusqlite::Result<()> {
        let timeout: u64 = self.connection.query_row("PRAGMA busy_timeout", [], |row| row.get(0))?;
        self.connection.busy_timeout(std::time::Duration::ZERO)?;
        let result = self.connection.query_row("PRAGMA freelist_count", [], |row| row.get::<_, u64>(0))
            .and_then(|pages| if pages > 0 { self.connection.execute_batch("VACUUM") } else { Ok(()) });
        self.connection.busy_timeout(std::time::Duration::from_millis(timeout))?;
        result
    }

    /// One room store loses policy and history together. An empty container is
    /// skipped by discovery; filesystem unlink is not a second commit boundary.
    pub fn delete_room(&mut self, room_id: &str) -> StoreResult<()> {
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        transaction.execute("DELETE FROM checkpoint WHERE id=1", [])?;
        transaction.execute("DELETE FROM message WHERE room_id=?1", [room_id])?;
        transaction.execute("DELETE FROM deleted_message WHERE room_id=?1", [room_id])?;
        transaction.commit()?;
        // Deletion already committed durably under WAL + FULL. Keep WAL truncation as
        // best-effort post-commit maintenance so `StoredRoomHost::dispatch` never aborts
        // after disk deletion has already succeeded.
        // Keep the empty container and its lock. A reader or full disk can
        // defer reclamation, but cannot undo the committed deletion.
        if let Err(error) = self.compact_deleted_room() {
            report_storage_error("delete-room-compact", "room-store", &error);
        }
        self.post_commit_checkpoint("delete-room-checkpoint");
        Ok(())
    }

    /// The caller owns the disposable destination path, including failed copies.
    pub(crate) fn snapshot_readonly(
        source: &Path,
        path: &Path,
        mut cancelled: impl FnMut() -> bool,
    ) -> StoreResult<Self> {
        let deadline = std::time::Instant::now() + sqlite::BUSY_TIMEOUT;
        let is_busy_error = |error: &rusqlite::Error| {
            matches!(
                error.sqlite_error_code(),
                Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked)
            )
        };
        let result = (|| -> StoreResult<Self> {
            let source = Self::logged_open(|| loop {
                if cancelled() {
                    break Err("snapshot_cancelled".into());
                }
                match Self::open_checked(
                    source,
                    OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
                    OpenMode::ReadOnly,
                    true,
                ) {
                    Ok(store) => break Ok(store),
                    Err(error)
                        if error
                            .downcast_ref::<rusqlite::Error>()
                            .is_some_and(&is_busy_error) =>
                    {
                        if std::time::Instant::now() >= deadline {
                            break Err("storage_busy".into());
                        }
                        std::thread::sleep(std::time::Duration::from_millis(10));
                    }
                    Err(error) => break Err(error),
                }
            })?;
            // Pin a WAL read snapshot across all backup steps so concurrent writers append new
            // frames without triggering sqlite3BackupRestart livelock.
            loop {
                if cancelled() {
                    return Err("snapshot_cancelled".into());
                }
                match source.connection.execute_batch("BEGIN DEFERRED").and_then(|()| {
                    source
                        .connection
                        .query_row("SELECT 1 FROM sqlite_master LIMIT 1", [], |row| {
                            row.get::<_, i64>(0)
                        })
                }) {
                    Ok(_) => break,
                    Err(error) if is_busy_error(&error) => {
                        let _ = source.connection.execute_batch("ROLLBACK");
                        if std::time::Instant::now() >= deadline {
                            return Err("storage_busy".into());
                        }
                        std::thread::sleep(std::time::Duration::from_millis(10));
                    }
                    Err(error) => {
                        let _ = source.connection.execute_batch("ROLLBACK");
                        return Err(error.into());
                    }
                }
            }
            // Keep disposable snapshot destination in DELETE mode to avoid WAL page-size
            // mismatches (SQLITE_READONLY) and unnecessary -wal/-shm sidecars.
            let mut snapshot =
                Self::open_with_mode(path, OpenFlags::default(), OpenMode::StagingDelete, true)?;
            let copy_result = (|| -> StoreResult<()> {
                let copy =
                    rusqlite::backup::Backup::new(&source.connection, &mut snapshot.connection)?;
                loop {
                    if cancelled() {
                        return Err("snapshot_cancelled".into());
                    }
                    match copy.step(SNAPSHOT_PAGES_PER_STEP)? {
                        rusqlite::backup::StepResult::Done => break,
                        rusqlite::backup::StepResult::More => std::thread::yield_now(),
                        rusqlite::backup::StepResult::Busy | rusqlite::backup::StepResult::Locked => {
                            if std::time::Instant::now() >= deadline {
                                return Err("storage_busy".into());
                            }
                            std::thread::sleep(std::time::Duration::from_millis(10));
                        }
                        _ => return Err("storage_busy".into()),
                    }
                }
                Ok(())
            })();
            let _ = source.connection.execute_batch("ROLLBACK");
            copy_result?;
            // sqlite3_backup copies page-1 WAL header bytes verbatim from a WAL source; switch
            // the disposable snapshot back to DELETE mode so it stays self-contained without sidecars.
            snapshot
                .connection
                .execute_batch("PRAGMA journal_mode = DELETE;")?;
            Ok(snapshot)
        })();
        result.map_err(|error| {
            match error
                .downcast_ref::<rusqlite::Error>()
                .and_then(|error| error.sqlite_error_code())
            {
                Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked) => {
                    "storage_busy".into()
                }
                _ => error,
            }
        })
    }

    pub(crate) fn for_each_history_row(
        &self,
        room_id: &str,
        mut visit: impl FnMut(HistoryRow) -> StoreResult<()>,
    ) -> StoreResult<()> {
        let mut statement = self.connection.prepare(
            "SELECT seq,id,user_id,text,time,attachments,reactions,archived_author_name,inline_images,mentions,reply,edited_at,nonce FROM message
             WHERE room_id=?1 UNION ALL SELECT seq,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,retry_key FROM deleted_message WHERE room_id=?1 ORDER BY seq",
        )?;
        let rows = statement.query_map([room_id], |row| {
            if row.get::<_, Option<String>>(1)?.is_none() {
                return Ok(HistoryRow::Deleted(DeletedHistoryRow {
                    seq: row.get(0)?,
                    retry_key: row.get(12)?,
                }));
            }
            Ok(HistoryRow::Message(LiveHistoryRow {
                message: read_stored_message(row)?,
                nonce: row.get(12)?,
            }))
        })?;
        for row in rows {
            visit(row?)?;
        }
        Ok(())
    }

    pub(crate) fn stage_room(
        &mut self,
        policy: &crate::RoomState,
        rows: impl IntoIterator<Item = StoreResult<HistoryRow>>,
        mut import: HistoryImport,
    ) -> StoreResult<()> {
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        transaction.execute(
            "INSERT INTO checkpoint(id,body) VALUES(1,?1)",
            [serde_json::to_string(policy)?],
        )?;
        for row in rows {
            let row = row?;
            import.accept(&row)?;
            let row = match row {
                HistoryRow::Message(row) => row,
                HistoryRow::Deleted(row) => {
                    transaction.execute(
                        "INSERT INTO deleted_message(room_id,seq,retry_key) VALUES(?1,?2,?3)",
                        params![policy.id, row.seq, row.retry_key],
                    )?;
                    continue;
                }
            };
            let message = row.message.message;
            transaction.execute(
                "INSERT INTO message(room_id,seq,id,user_id,nonce,text,time,attachments,reactions,archived_author_name,inline_images,mentions,reply,edited_at)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)",
                params![
                    policy.id,
                    message.seq,
                    message.id.to_string(),
                    message.user_id.to_string(),
                    row.nonce,
                    message.text,
                    message.time,
                    serde_json::to_string(&message.attachments)?,
                    serde_json::to_string(&row.message.reactions)?,
                    message.archived_author_name,
                    serde_json::to_string(&message.inline_images)?, serde_json::to_string(&message.mentions)?, message.reply.as_ref().map(serde_json::to_string).transpose()?, message.edited_at,
                ],
            )?;
        }
        import.finish()?;
        transaction.commit()?;
        Ok(())
    }

    /// Resolve one already-authorized operation before publishing its result.
    /// Sequence, retry identity and embedded descriptions commit together.
    pub fn history(&mut self, request: &HistoryRequest) -> Result<HistoryResult, &'static str> {
        let (kind, room) = match request {
            HistoryRequest::Read { room_id, .. } => ("read", room_id),
            HistoryRequest::Send { room_id, .. } => ("send", room_id),
            HistoryRequest::EditMessage { room_id, .. } => ("edit", room_id),
            HistoryRequest::DeleteMessage { room_id, .. } => ("delete", room_id),
            HistoryRequest::ClearHistory { room_id, .. } => ("clear-history", room_id),
            HistoryRequest::ClearMedia { room_id, .. } => ("clear-media", room_id),
            HistoryRequest::React { room_id, .. } => ("reaction", room_id),
            HistoryRequest::Attachment { room_id, .. } => ("attachment", room_id),
            HistoryRequest::Seek { room_id, .. } => ("seek", room_id),
        };
        let started = std::time::Instant::now();
        log::info!(target: "piik.app", "{}", serde_json::json!({"component":"storage","operation":kind,"roomId":room,"phase":"transaction","outcome":"started"}));
        let result = self.history_transaction(request, kind, room);
        log::info!(target: "piik.app", "{}", serde_json::json!({"component":"storage","operation":kind,"roomId":room,"phase":"transaction",
            "outcome":if result.is_ok() {"completed"} else {"failed"},"code":result.as_ref().err(),"durationMs":started.elapsed().as_millis()}));
        result
    }

    fn history_transaction(&mut self, request: &HistoryRequest, kind: &str, room: &str) -> Result<HistoryResult, &'static str> {
        let behavior = match request {
            HistoryRequest::Read { .. }
            | HistoryRequest::Attachment { .. }
            | HistoryRequest::Seek { .. } => TransactionBehavior::Deferred,
            HistoryRequest::Send { .. }
            | HistoryRequest::ClearMedia { .. }
            | HistoryRequest::React { .. }
            | HistoryRequest::EditMessage { .. }
            | HistoryRequest::DeleteMessage { .. }
            | HistoryRequest::ClearHistory { .. } => TransactionBehavior::Immediate,
        };
        let transaction = self
            .connection
            .transaction_with_behavior(behavior)
            .map_err(|error| history_storage_error(kind, room, error))?;
        let result = match request {
            HistoryRequest::ClearMedia {
                room_id,
                through_seq,
                ..
            } => {
                transaction.execute(
                    "UPDATE message SET inline_images='{}' WHERE room_id=?1 AND seq<=?2 AND inline_images!='{}'",
                    params![room_id, through_seq],
                ).map_err(|error| history_storage_error(kind, room, error))?;
                HistoryResult::MediaCleared {
                    through_seq: *through_seq,
                }
            }
            HistoryRequest::EditMessage { room_id, author_id, now, message_seq, message_id, text, mentions } => {
                let mut message = transaction.query_row(
                    read_message_sql!("room_id=?1 AND seq=?2 AND id=?3"),
                    params![room_id,message_seq,message_id.to_string()],read_message).optional().map_err(|error| history_storage_error(kind, room, error))?.ok_or("message_unavailable")?;
                let edited_at = message.edit_text(*author_id, text.clone(), mentions.clone(), *now)?;
                transaction.execute("UPDATE message SET text=?3, mentions=?4, edited_at=?5 WHERE room_id=?1 AND seq=?2",params![room_id,message_seq,text,serde_json::to_string(mentions).map_err(|error| history_json_error(kind, room, error))?,edited_at]).map_err(|error| history_storage_error(kind, room, error))?;
                HistoryResult::MessageEdited(crate::history::MessageEdit { message_seq:*message_seq, message_id:*message_id, text:text.clone(), mentions:mentions.clone(), edited_at })
            }
            HistoryRequest::DeleteMessage {
                room_id,
                message_seq,
                message_id,
                author_id,
            } => {
                let owner: String = transaction
                    .query_row(
                        "SELECT user_id FROM message WHERE room_id=?1 AND seq=?2 AND id=?3",
                        params![room_id, message_seq, message_id.to_string()],
                        |row| row.get(0),
                    )
                    .optional()
                    .map_err(|error| history_storage_error(kind, room, error))?
                    .ok_or("message_unavailable")?;
                if author_id.is_some_and(|actor| actor.to_string() != owner) {
                    return Err("forbidden");
                }
                delete_messages(&transaction, room_id, *message_seq, *message_seq)
                    .map_err(|error| history_storage_error(kind, room, error))?;
                HistoryResult::MessageDeleted {
                    message_seq: *message_seq,
                }
            }
            HistoryRequest::ClearHistory {
                room_id,
                through_seq,
            } => {
                delete_messages(&transaction, room_id, 0, *through_seq)
                    .map_err(|error| history_storage_error(kind, room, error))?;
                HistoryResult::HistoryCleared {
                    through_seq: *through_seq,
                }
            }
            HistoryRequest::React {
                room_id,
                message_seq,
                ..
            } => {
                let message = transaction.query_row(
                    read_message_sql!("room_id=?1 AND seq=?2"),
                    params![room_id, message_seq], read_message).optional().map_err(|error| history_storage_error(kind, room, error))?;
                let confirmation = request.reaction_result(message)?;
                if confirmation.event.is_some() {
                    let reactions = serde_json::to_string(&confirmation.snapshot.reactions)
                        .map_err(|error| history_json_error(kind, room, error))?;
                    transaction
                        .execute(
                            "UPDATE message SET reactions=?3 WHERE room_id=?1 AND seq=?2",
                            params![room_id, message_seq, reactions],
                        )
                        .map_err(|error| history_storage_error(kind, room, error))?;
                }
                HistoryResult::Reacted(confirmation)
            }
            HistoryRequest::Attachment {
                room_id,
                message_seq,
                ..
            } => {
                let message = transaction.query_row(
                    read_message_sql!("room_id=?1 AND seq=?2"),
                    params![room_id, message_seq], read_message).optional().map_err(|error| history_storage_error(kind, room, error))?
                    ;
                request.attachment_result(message)?
            }
            HistoryRequest::Seek {
                room_id,
                after,
                exclude_author,
            } => {
                let seq = transaction
                    .query_row(
                        "SELECT seq FROM message WHERE room_id=?1 AND seq>?2 AND user_id<>?3 ORDER BY seq ASC LIMIT 1",
                        params![room_id, after, exclude_author.to_string()],
                        |row| row.get(0),
                    )
                    .optional()
                    .map_err(|error| history_storage_error(kind, room, error))?;
                HistoryResult::Seek { after: *after, seq }
            }
            HistoryRequest::Read {
                room_id,
                before,
                inline_images,
            } => {
                let newest = before
                    .map(|seq| seq.saturating_sub(1))
                    .unwrap_or(u64::MAX)
                    .min(i64::MAX as u64);
                let mut page = HistoryPage::new(*inline_images);
                let images_column = if *inline_images == InlineImages::Omit {
                    "'{}'"
                } else {
                    "inline_images"
                };
                {
                    let mut query = transaction
                        .prepare(&format!(
                            "SELECT seq,id,user_id,text,time,attachments,reactions,archived_author_name,{images_column},mentions,reply,edited_at,target_author,target_text,target_name,target_edited_at FROM message_read
                         WHERE room_id=?1 AND seq<=?2
                         ORDER BY seq DESC LIMIT ?3",
                        ))
                        .map_err(|error| history_storage_error(kind, room, error))?;
                    let rows = query
                        .query_map(params![room_id, newest, HISTORY_PAGE], read_message)
                        .map_err(|error| history_storage_error(kind, room, error))?;
                    for row in rows {
                        if !page.push(row.map_err(|error| history_storage_error(kind, room, error))?) {
                            break;
                        }
                    }
                }
                let oldest_seq = transaction
                    .query_row(
                        "SELECT min(seq) FROM message WHERE room_id=?1",
                        [room_id],
                        |row| row.get(0),
                    )
                    .map_err(|error| history_storage_error(kind, room, error))?;
                page.finish(oldest_seq, *before)
            }
            HistoryRequest::Send { room_id, draft } => {
                let previous = transaction
                    .query_row(
                        read_message_sql!("room_id=?1 AND user_id=?2 AND nonce=?3"),
                        params![room_id, draft.user_id.to_string(), draft.nonce],
                        read_message,
                    )
                    .optional()
                    .map_err(|error| history_storage_error(kind, room, error))?;
                let input = if let Some(message) = previous {
                    ConfirmationInput::Existing { message }
                } else {
                    let retired: bool = transaction.query_row(
                        "SELECT EXISTS(SELECT 1 FROM deleted_message WHERE room_id=?1 AND retry_key=?2)",
                        params![room_id, crate::history::retry_key(draft.user_id, &draft.nonce)],
                        |row| row.get(0),
                    ).map_err(|error| history_storage_error(kind, room, error))?;
                    if retired {
                        return Err("message_unavailable");
                    }
                    let last_seq = transaction
                        .query_row(LAST_SEQ, [room_id], |row| row.get(0))
                        .map_err(|error| history_storage_error(kind, room, error))?;
                    ConfirmationInput::New {
                        last_seq,
                        reply: if let Some(target) = &draft.reply {
                            transaction.query_row(read_message_sql!("room_id=?1 AND seq=?2"), params![room_id,target.seq],read_message).optional().map_err(|error| history_storage_error(kind, room, error))?.map(|row|row.message)
                        } else {
                            None
                        },
                    }
                };
                let confirmation = draft.prepare_confirmation(input)?;
                if confirmation.inserted {
                    let message = &confirmation.message.message;
                    let attachments = serde_json::to_string(&message.attachments)
                        .map_err(|error| history_json_error(kind, room, error))?;
                    let reactions = serde_json::to_string(&confirmation.message.reactions)
                        .map_err(|error| history_json_error(kind, room, error))?;
                    transaction.execute(
                        "INSERT INTO message(room_id,seq,id,user_id,nonce,text,time,attachments,reactions,inline_images,mentions,reply)
                         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",
                        params![room_id, message.seq, message.id.to_string(),
                            message.user_id.to_string(), draft.nonce, message.text,
                            message.time, attachments, reactions, serde_json::to_string(&message.inline_images).map_err(|error| history_json_error(kind, room, error))?, serde_json::to_string(&message.mentions).map_err(|error| history_json_error(kind, room, error))?, draft.reply.as_ref().map(|target| serde_json::to_string(&crate::history::MessageReply::reference(target.seq, target.notify))).transpose().map_err(|error| history_json_error(kind, room, error))?],
                    ).map_err(|error| history_storage_error(kind, room, error))?;
                }
                HistoryResult::Sent(confirmation)
            }
        };
        transaction.commit().map_err(|error| history_storage_error(kind, room, error))?;
        Ok(result)
    }
}

fn read_uuid(row: &Row<'_>, index: usize) -> rusqlite::Result<Uuid> {
    use rusqlite::types::Type;
    let text: String = row.get(index)?;
    Uuid::parse_str(&text).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(index, Type::Text, Box::new(error))
    })
}

fn delete_messages(db: &Connection, room: &str, from: u64, through: u64) -> StoreResult<()> {
    {
        let mut rows = db.prepare(
            "SELECT seq,user_id,nonce FROM message WHERE room_id=?1 AND seq BETWEEN ?2 AND ?3",
        )?;
        let mut rows = rows.query(params![room, from, through])?;
        let mut retire =
            db.prepare("INSERT INTO deleted_message(room_id,seq,retry_key) VALUES(?1,?2,?3)")?;
        while let Some(row) = rows.next()? {
            let seq: u64 = row.get(0)?;
            let user = Uuid::parse_str(row.get_ref(1)?.as_str()?)?;
            let nonce = row.get_ref(2)?.as_str()?;
            retire.execute(params![room, seq, crate::history::retry_key(user, nonce)])?;
        }
    }
    db.execute(
        "DELETE FROM message WHERE room_id=?1 AND seq BETWEEN ?2 AND ?3",
        params![room, from, through],
    )?;
    Ok(())
}

fn stored_json<T: serde::de::DeserializeOwned>(text: &str, column: usize) -> rusqlite::Result<T> {
    let mut input = serde_json::Deserializer::from_str(text);
    crate::backup::reject_ignored(&mut input)
        .and_then(|value| input.end().map(|()| value))
        .map_err(|error| rusqlite::Error::FromSqlConversionFailure(
            column, rusqlite::types::Type::Text, Box::new(error),
        ))
}

macro_rules! read_message_sql {
    ($predicate:literal) => {
        concat!("SELECT seq,id,user_id,text,time,attachments,reactions,archived_author_name,inline_images,mentions,reply,edited_at,target_author,target_text,target_name,target_edited_at FROM message_read WHERE ", $predicate)
    };
}

use read_message_sql;

fn read_message(row: &Row<'_>) -> rusqlite::Result<StoredMessage> {
    let mut stored = read_stored_message(row)?;
    if let Some(reference) = &mut stored.message.reply {
        if row.get_ref(12)? != rusqlite::types::ValueRef::Null {
            *reference = crate::history::MessageReply::from_original(
                reference.seq, read_uuid(row, 12)?, &row.get::<_, String>(13)?,
                row.get(14)?, reference.notify,
            );
            reference.edited_at = row.get(15)?;
        } else {
            reference.notify = false;
        }
    }
    Ok(stored)
}

fn read_stored_message(row: &Row<'_>) -> rusqlite::Result<StoredMessage> {
    let reference: Option<crate::history::MessageReply> = row.get::<_, Option<String>>(10)?.as_deref()
        .map(|text| stored_json(text, 10)).transpose()?;
    let stored = StoredMessage {
        message: ChatMessage {
            edited_at: row.get(11)?,
            mentions: stored_json(&row.get::<_, String>(9)?, 9)?,
            reply: reference,
            inline_images: stored_json(row.get_ref(8)?.as_str()?, 8)?,
            seq: row.get(0)?,
            id: read_uuid(row, 1)?,
            user_id: read_uuid(row, 2)?,
            archived_author_name: row.get(7)?,
            text: row.get(3)?,
            time: row.get(4)?,
            attachments: stored_json(&row.get::<_, String>(5)?, 5)?,
        },
        reactions: stored_json(&row.get::<_, String>(6)?, 6)?,
    };
    // Only the outgoing history page may omit the bytes of a named image.
    if stored.message.inline_images.values().any(|image| image.data.is_empty()) {
        return Err(rusqlite::Error::FromSqlConversionFailure(
            8, rusqlite::types::Type::Text, "invalid_inline_images".into(),
        ));
    }
    Ok(stored)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::history::MessageDraft;

    #[test]
    fn room_space_is_reclaimed_only_after_a_successful_delete() {
        let mut store = Storage::open(Path::new(":memory:")).unwrap();
        let pages = |store: &Storage| -> i64 {
            store.connection.query_row("PRAGMA page_count", [], |row| row.get(0)).unwrap()
        };
        store.connection.execute_batch(
            "PRAGMA foreign_keys=ON;
             INSERT INTO checkpoint(id,body) VALUES(1,'{}');
             INSERT INTO message(room_id,seq,id,user_id,nonce,text,time,attachments,reactions,inline_images,mentions)
                VALUES('fixture',1,'m','u','n',zeroblob(524288),0,'[]','{}','{}','[]');
             INSERT INTO deleted_message VALUES('fixture',2,'retired');
             CREATE TABLE pinned(id INTEGER REFERENCES checkpoint(id) DEFERRABLE INITIALLY DEFERRED);
             INSERT INTO pinned VALUES(1);"
        ).unwrap();
        let before = pages(&store);
        assert!(store.delete_room("fixture").is_err());
        assert_eq!(store.last_message_seq("fixture").unwrap(), 2);
        store.connection.execute_batch("DROP TABLE pinned").unwrap();
        store.delete_room("fixture").unwrap();
        assert!(store.load().unwrap().is_none());
        assert_eq!(store.last_message_seq("fixture").unwrap(), 0);
        assert!(pages(&store) < before);
        store.connection.busy_timeout(std::time::Duration::from_millis(123)).unwrap();
        store.connection.execute_batch(
            "CREATE TABLE scratch(body BLOB); INSERT INTO scratch VALUES(zeroblob(524288));
             DROP TABLE scratch; PRAGMA query_only=ON;"
        ).unwrap();
        assert!(store.compact_deleted_room().is_err());
        let timeout: u64 = store.connection.query_row("PRAGMA busy_timeout", [], |row| row.get(0)).unwrap();
        assert_eq!(timeout, 123);
        assert!(store.load().unwrap().is_none());
    }

    #[test]
    fn storage_diagnostic_causes_retain_numeric_platform_errors_without_contents() {
        let sqlite = rusqlite::Error::SqliteFailure(rusqlite::ffi::Error::new(13), Some("database or disk is full".into()));
        let detail = storage_error_details(&sqlite);
        assert_eq!(detail["causes"][0]["primaryCode"], 13);
        assert_eq!(detail["causes"][0]["extendedCode"], 13);
        assert_eq!(detail["causes"][0]["message"], "database or disk is full");
        let missing = rusqlite::Error::SqliteFailure(rusqlite::ffi::Error::new(1), Some("no such table: message".into()));
        assert!(storage_error_details(&missing).to_string().contains("no such table: message"));
        let representation = StorageDataError("invalid_room_icon".into());
        assert!(storage_error_details(&representation).to_string().contains("invalid_room_icon"));
        let wrapped = StorageDataError(std::io::Error::from_raw_os_error(28).into());
        assert_eq!(storage_error_details(&wrapped)["causes"][1]["osError"], 28);
        let json = serde_json::from_str::<u64>("\"PRIVATE-CONTENT\"").unwrap_err();
        let detail = storage_error_details(&json);
        assert_eq!(detail["causes"][0]["category"], "Data");
        assert!(detail["causes"][0]["column"].as_u64().unwrap() > 0);
        assert!(!detail.to_string().contains("PRIVATE-CONTENT"));
        assert!(detail.to_string().contains("expected u64"));
        let wrapped = StorageDataError(Box::new(json));
        assert!(!storage_error_details(&wrapped).to_string().contains("PRIVATE-CONTENT"));
        let query = rusqlite::Error::SqlInputError { error: rusqlite::ffi::Error::new(1), msg: "near bad: syntax error".into(),
            sql: "SELECT PRIVATE-CONTENT".into(), offset: 7 };
        let detail = storage_error_details(&query);
        assert!(detail.to_string().contains("syntax error"));
        assert!(detail.to_string().contains("offset 7"));
        assert!(!detail.to_string().contains("PRIVATE-CONTENT"));
    }

    #[test]
    fn long_directory_database_can_write_and_reopen() {
        let root = std::env::temp_dir().join(format!("piik-long-storage-{}", Uuid::new_v4()));
        let mut directory = root.clone();
        while directory.as_os_str().len() < 270 {
            directory.push("nested-room-history-data");
        }
        std::fs::create_dir_all(&directory).unwrap();
        let path = directory.join("room.sqlite");
        let checkpoint = RoomState::new("room".into(), "Retained room".into(), Default::default(),
            Uuid::new_v4(), crate::wire::RoomAccess::Public, false, None).unwrap();
        let result = (|| -> StoreResult<()> {
            let mut store = Storage::open(&path)?;
            store.save(&checkpoint)?;
            drop(store);
            assert_eq!(Storage::open(&path)?.load()?.unwrap().name, checkpoint.name);
            let domain_path = directory.join("channel.sqlite");
            let domain = crate::Authority::new("owner".into(), vec![]).unwrap();
            DomainStorage::open(&domain_path)?.save_header(&domain)?;
            let restored = DomainStorage::open(&domain_path)?.load()?.unwrap().into_authority(vec![]).unwrap();
            assert_eq!(restored.identity(), domain.identity());
            Ok(())
        })();
        std::fs::remove_dir_all(root).unwrap();
        result.unwrap();

        let relative = std::path::PathBuf::from(format!("piik-relative-{}.sqlite", Uuid::new_v4()));
        let result = (|| -> StoreResult<()> {
            let mut store = Storage::open(&relative)?;
            store.save(&checkpoint)?;
            drop(store);
            assert!(Storage::open(&relative)?.load()?.is_some());
            Ok(())
        })();
        std::fs::remove_file(relative).unwrap();
        result.unwrap();
    }

    fn attachment() -> crate::AttachmentDescriptor {
        crate::AttachmentDescriptor {
            id: Uuid::new_v4(),
            name: "file.bin".into(),
            size: 3,
            media_type: "application/octet-stream".into(),
            sha256: crate::attachment::sha256_hex(b"abc"),
        }
    }

    fn copy_draft(draft: &MessageDraft) -> MessageDraft {
        MessageDraft {
            mentions: draft.mentions.clone(),
            reply: draft.reply.clone(),
            inline_images: draft.inline_images.clone(),
            user_id: draft.user_id,
            nonce: draft.nonce.clone(),
            text: draft.text.clone(),
            attachments: draft.attachments.clone(),
            time: draft.time,
        }
    }

    #[test]
    fn room_invitation_reopen_preserves_current_data_and_rejects_invalid_key() {
        let path = std::env::temp_dir().join(format!("piik-invitation-{}.sqlite", Uuid::new_v4()));
        let mut policy = crate::RoomState::new(
            "room".into(),
            "Friends".into(),
            Default::default(),
            Uuid::new_v4(),
            crate::wire::RoomAccess::Private,
            false,
            None,
        )
        .unwrap();
        let previous = policy.invite();
        let guest = Uuid::new_v4();
        policy.enter(guest, None, Some(&previous), 0, &mut Default::default()).unwrap();
        let draft = MessageDraft::new(
            guest,
            "kept".into(),
            "Retained history".into(),
            vec![],
            Default::default(),
            vec![],
            None,
            1,
        )
        .unwrap();
        {
            let mut store = Storage::open(&path).unwrap();
            store.save(&policy).unwrap();
            confirmed(&mut store, "room", &draft);
        }
        let key;
        {
            let mut store = Storage::open(&path).unwrap();
            let mut restored = store.load().unwrap().unwrap();
            assert_eq!(
                serde_json::to_value(&restored).unwrap(), serde_json::to_value(&policy).unwrap(),
                "opening does not rotate or rewrite the current invitation"
            );
            assert!(restored.accepts_invite(&previous));
            assert!(restored.reads(guest));
            key = restored.invite();
            store.save(&restored).unwrap();
        }
        {
            let mut store = Storage::open(&path).unwrap();
            let mut restored = store.load().unwrap().unwrap();
            assert!(restored.accepts_invite(&key));
            assert!(!restored.accepts_invite(&previous));
            assert!(restored.reads(guest));
            assert_eq!(page(&mut store, "room", None).0[0].text, "Retained history");
            restored
                .update(
                    "Friends".into(),
                    Default::default(),
                    crate::wire::RoomAccess::Public,
                    false,
                    None,
                )
                .unwrap();
            restored.validate().unwrap();
            assert!(restored.accepts_invite(&key));
            let public = serde_json::to_value(restored).unwrap();
            assert_eq!(public["inviteKey"], key);
            assert!(public.get("inviteHash").is_none());
        }
        {
            let mut store = Storage::open(&path).unwrap();
            let mut legacy = serde_json::to_value(store.load().unwrap().unwrap()).unwrap();
            legacy["inviteKey"] = serde_json::json!("");
            let invalid_path = path.with_extension("invalid.sqlite");
            let invalid_policy = serde_json::from_value(legacy.clone()).unwrap();
            let error = crate::StoredRoomHost::create(&invalid_path, invalid_policy)
                .err()
                .unwrap();
            assert_eq!(error.to_string(), "invalid_room_policy");
            assert!(!invalid_path.exists());
            let raw = legacy.to_string();
            store.connection.execute("UPDATE checkpoint SET body = ?1 WHERE id = 1", [&raw]).unwrap();
            let error = crate::StoredRoomHost::open(&path).err().unwrap();
            assert_eq!(error.to_string(), "invalid_room_policy");
            assert_eq!(store.connection.query_row("SELECT body FROM checkpoint WHERE id = 1", [], |row| row.get::<_, String>(0)).unwrap(), raw);
            assert_eq!(page(&mut store, "room", None).0[0].text, "Retained history");
        }
        std::fs::remove_file(path).unwrap();
    }

    fn confirmed(store: &mut Storage, room: &str, draft: &MessageDraft) -> (ChatMessage, bool) {
        match store
            .history(&HistoryRequest::Send {
                room_id: room.into(),
                draft: copy_draft(draft),
            })
            .unwrap()
        {
            HistoryResult::Sent(confirmation) => {
                (confirmation.message.message, confirmation.inserted)
            }
            _ => panic!("send returned a history page"),
        }
    }

    fn page(
        store: &mut Storage,
        room: &str,
        before: Option<u64>,
    ) -> (Vec<ChatMessage>, bool, Option<u64>) {
        match store
            .history(&HistoryRequest::Read {
                room_id: room.into(),
                before,
                inline_images: InlineImages::Full,
            })
            .unwrap()
        {
            HistoryResult::Page {
                messages,
                has_more,
                oldest_seq,
                before: cursor,
                ..
            } => {
                assert_eq!(cursor, before);
                (
                    messages
                        .into_iter()
                        .map(|message| message.message)
                        .collect(),
                    has_more,
                    oldest_seq,
                )
            }
            _ => panic!("read returned a message confirmation"),
        }
    }

    #[test]
    fn shared_moderated_history() {
        use serde_json::json;
        let mut store = Storage::open(Path::new(":memory:")).unwrap();
        let steps: Vec<serde_json::Value> =
            serde_json::from_str(include_str!("../tests/fixtures/moderated-history.json")).unwrap();
        let mut message_ids = std::collections::BTreeMap::<String, String>::new();
        let summary = |message: &ChatMessage| {
            let mut row = json!({ "seq": message.seq });
            if let Some(reply) = &message.reply {
                row["replySeq"] = json!(reply.seq);
            }
            row
        };
        for step in steps {
            let mut request = step["request"].clone();
            request["roomId"] = json!("room");
            let mut request = request.to_string();
            for (placeholder, id) in &message_ids {
                request = request.replace(placeholder.as_str(), id.as_str());
            }
            let request = serde_json::from_str(&request).unwrap();
            let actual = match store.history(&request) {
                Ok(HistoryResult::Sent(sent)) => {
                    let message = sent.message.message;
                    let placeholder = format!("${}", message.seq);
                    if let Some(previous) = message_ids.insert(placeholder, message.id.to_string()) {
                        assert_eq!(previous, message.id.to_string());
                    }
                    let mut result = summary(&message);
                    result["type"] = json!("sent");
                    result["inserted"] = json!(sent.inserted);
                    result["text"] = json!(message.text);
                    result
                }
                Ok(HistoryResult::Page { messages, .. }) => json!({
                    "type": "page", "messages": messages.iter().map(|row| summary(&row.message)).collect::<Vec<_>>()
                }),
                Ok(result) => serde_json::to_value(result).unwrap(),
                Err(code) => json!({ "error": code }),
            };
            assert_eq!(actual, step["expect"], "{}", step["request"]);
        }
    }

    #[test]
    fn history_seek_returns_first_live_message_from_another_author() {
        let mut store = Storage::open(Path::new(":memory:")).unwrap();
        let requester = Uuid::new_v4();
        let other = Uuid::new_v4();
        let seek = |store: &mut Storage, after, expected| {
            let result = store
                .history(&HistoryRequest::Seek {
                    room_id: "room".into(),
                    after,
                    exclude_author: requester,
                })
                .unwrap();
            assert!(matches!(
                result,
                HistoryResult::Seek { after: boundary, seq }
                    if boundary == after && seq == expected
            ));
        };
        seek(&mut store, 0, None);
        for (room, user, nonce) in [
            ("another-room", other, "outside"),
            ("room", requester, "own"),
            ("room", other, "deleted"),
            ("room", other, "first-live"),
            ("room", other, "newest"),
        ] {
            let draft = MessageDraft::new(
                user,
                nonce.into(),
                "message".into(),
                vec![],
                Default::default(),
                vec![],
                None,
                1,
            )
            .unwrap();
            let (message, _) = confirmed(&mut store, room, &draft);
            if nonce == "deleted" {
                store
                    .history(&HistoryRequest::DeleteMessage {
                        room_id: room.into(),
                        message_seq: message.seq,
                        message_id: message.id,
                        author_id: Some(other),
                    })
                    .unwrap();
            }
        }
        seek(&mut store, 0, Some(3));
        seek(&mut store, 3, Some(4));
        seek(&mut store, 4, None);
    }

    #[test]
    fn image_history_pages_obey_byte_budget_without_losing_boundary_rows() {
        use crate::history::HISTORY_PAGE_BYTES;
        use crate::AttachmentDescriptor;
        use base64ct::{Base64, Encoding};
        use std::collections::BTreeMap;
        let mut store = Storage::open(Path::new(":memory:")).unwrap();
        let mut bytes = vec![0; 64 * 1024];
        bytes[..6].copy_from_slice(b"GIF89a");
        let image = AttachmentDescriptor {
            id: Uuid::new_v4(),
            name: "image.gif".into(),
            size: bytes.len() as u64,
            media_type: "image/gif".into(),
            sha256: "a".repeat(64),
        };
        let mut draft = MessageDraft::new(
            Uuid::new_v4(),
            "first".into(),
            "".into(),
            vec![image.clone()],
            BTreeMap::from([(
                image.id,
                crate::attachment::ImageRendition {
                    data: Base64::encode_string(&bytes),
                    media_type: image.media_type.clone(),
                    width: 256,
                    height: 256,
                },
            )]),
            vec![],
            None,
            1,
        )
        .unwrap();
        for seq in 1..=7 {
            draft.nonce = format!("image-{seq}");
            assert_eq!(confirmed(&mut store, "images", &draft).0.seq, seq);
        }
        let mut before = None;
        let mut received = Vec::new();
        let mut sizes = Vec::new();
        loop {
            let HistoryResult::Page {
                inline_images,
                messages,
                has_more,
                oldest_seq,
                before: cursor,
            } = store
                .history(&HistoryRequest::Read {
                    room_id: "images".into(),
                    before,
                    inline_images: InlineImages::Full,
                })
                .unwrap()
            else {
                panic!("page expected")
            };
            assert_eq!(inline_images, InlineImages::Full);
            assert_eq!(cursor, before);
            assert_eq!(oldest_seq, Some(1));
            assert!(!messages.is_empty());
            assert!(
                messages
                    .iter()
                    .map(|row| serde_json::to_vec(row).unwrap().len())
                    .sum::<usize>()
                    <= HISTORY_PAGE_BYTES
            );
            for row in &messages {
                assert_eq!(row.message.inline_images, draft.inline_images);
            }
            before = Some(messages[0].message.seq);
            sizes.push(messages.len());
            received.extend(messages.into_iter().map(|row| row.message.seq));
            if !has_more {
                break;
            }
        }
        assert_eq!(sizes, [2, 2, 2, 1]);
        received.sort_unstable();
        assert_eq!(received, (1..=7).collect::<Vec<_>>());
        // Without their bytes every picture fits one page. The information still names each of them.
        for (part, before, expected) in [
            (InlineImages::Omit, None, 7), (InlineImages::Omit, Some(1), 0),
            (InlineImages::Info, None, 7), (InlineImages::Info, Some(1), 0),
        ] {
            let HistoryResult::Page {
                inline_images,
                messages,
                has_more: false,
                oldest_seq: Some(1),
                before: cursor,
            } = store
                .history(&HistoryRequest::Read {
                    room_id: "images".into(),
                    before,
                    inline_images: part,
                })
                .unwrap()
            else {
                panic!("base history page expected")
            };
            assert_eq!(inline_images, part);
            assert_eq!(cursor, before);
            assert_eq!(
                messages.iter().map(|row| row.message.seq).collect::<Vec<_>>(),
                (1..=expected).collect::<Vec<_>>(),
            );
            let mut named = draft.inline_images.clone();
            for image in named.values_mut() {
                image.data.clear();
            }
            if part == InlineImages::Omit {
                named.clear();
            }
            assert!(messages.iter().all(|row| {
                row.message.inline_images == named
                    && row.message.inline_images.values().all(|image| image.data.capacity() == 0)
                    && row.message.attachments == draft.attachments
            }));
        }
        assert!(page(&mut store, "images", Some(1)).0.is_empty());
        bytes.resize(crate::ATTACHMENT_LIMITS.max_inline_image_bytes, 0);
        draft.attachments[0].size = bytes.len() as u64;
        draft.inline_images.get_mut(&image.id).unwrap().data = Base64::encode_string(&bytes);
        draft.nonce = "full-budget-image".into();
        confirmed(&mut store, "images", &draft);
        let (messages, more, _) = page(&mut store, "images", None);
        assert_eq!(
            messages.len(),
            1,
            "one large legal message must remain pageable"
        );
        assert_eq!(messages[0].seq, 8);
        assert_eq!(messages[0].inline_images, draft.inline_images);
        assert!(more);
        assert_eq!(page(&mut store, "images", Some(8)).0.last().unwrap().seq, 7);
    }

    #[test]
    fn media_clear_preserves_messages_retries_and_newer_images() {
        use base64ct::{Base64, Encoding};
        let path = std::env::temp_dir().join(format!("piik-reclaim-{}.sqlite", Uuid::new_v4()));
        let mut store = Storage::open(&path).unwrap();
        let lineage = Uuid::new_v4();
        let author = Uuid::new_v4();
        let policy = crate::RoomState::new(
            "room".into(), "Images".into(), Default::default(), author,
            crate::wire::RoomAccess::Public, false, None,
        ).unwrap();
        store.create_room(&policy, lineage).unwrap();
        let file = crate::AttachmentDescriptor {
            name: "sample.gif".into(), media_type: "image/gif".into(),
            ..attachment()
        };
        let mut bytes = vec![0; 64 * 1024];
        bytes[..6].copy_from_slice(b"GIF89a");
        let mut draft = MessageDraft::new(
            author, "first".into(), "keep this".into(), vec![file.clone()],
            std::collections::BTreeMap::from([(file.id, crate::attachment::ImageRendition {
                data: Base64::encode_string(&bytes), media_type: "image/gif".into(),
                width: 1, height: 1,
            })]), vec![], None, 1,
        ).unwrap();
        let (first, _) = confirmed(&mut store, "room", &draft);
        draft.nonce = "newer".into();
        let (newer, _) = confirmed(&mut store, "room", &draft);
        let total_size = |db: &Path| -> u64 {
            let main = std::fs::metadata(db).map(|m| m.len()).unwrap_or(0);
            let mut wal = db.as_os_str().to_os_string();
            wal.push("-wal");
            let wal_len = std::fs::metadata(Path::new(&wal)).map(|m| m.len()).unwrap_or(0);
            main + wal_len
        };
        let before = total_size(&path);
        let clear = |history_lineage| HistoryRequest::ClearMedia {
            room_id: "room".into(), history_lineage, through_seq: first.seq,
        };
        for _ in 0..2 {
            assert!(matches!(store.history(&clear(lineage)), Ok(HistoryResult::MediaCleared { through_seq: 1 })));
        }
        // A compaction failure follows the committed clear. Retry only the compaction.
        store.connection.execute_batch("PRAGMA query_only=ON").unwrap();
        assert!(store.reclaim_space().is_err());
        assert!(page(&mut store, "room", None).0[0].inline_images.is_empty());
        store.connection.execute_batch("PRAGMA query_only=OFF").unwrap();
        let cleared = total_size(&path);
        store.reclaim_space().unwrap();
        let compacted = total_size(&path);
        let mut wal_path = path.as_os_str().to_os_string();
        wal_path.push("-wal");
        assert_eq!(
            std::fs::metadata(Path::new(&wal_path)).map(|m| m.len()).unwrap_or(0),
            0,
            "reclaim_space must truncate WAL so disk space shrinks and pre-clear frames are scrubbed"
        );
        assert!(compacted < cleared && compacted < before);
        let messages = page(&mut store, "room", None).0;
        let mut expected = first;
        expected.inline_images.clear();
        assert_eq!(serde_json::to_value(&messages).unwrap(), serde_json::json!([expected, newer]));
        draft.nonce = "first".into();
        let (retried, inserted) = confirmed(&mut store, "room", &draft);
        assert!(!inserted);
        assert!(retried.inline_images.is_empty());
        assert_eq!(retried.id, expected.id);
        assert_eq!(serde_json::to_value(store.load().unwrap().unwrap()).unwrap(), serde_json::to_value(policy).unwrap());
        drop(store);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn original_descriptions_and_nonce_survive_restart() {
        let path = std::env::temp_dir().join(format!("piik-storage-{}.sqlite", Uuid::new_v4()));
        let file = attachment();
        let mut draft = MessageDraft::new(
            Uuid::new_v4(),
            "same-send".into(),
            "original".into(),
            vec![file.clone()],
            Default::default(),
            vec![],
            None,
            2,
        )
        .unwrap();
        let original;
        {
            let mut store = Storage::open(&path).unwrap();
            let (message, inserted) = confirmed(&mut store, "living", &draft);
            assert!(inserted);
            original = serde_json::to_value(&message).unwrap();
            assert_eq!(message.attachments, vec![file]);
            draft.text = "changed retry".into();
            draft.attachments[0].sha256 = crate::attachment::sha256_hex(b"different");
            assert_eq!(
                serde_json::to_value(confirmed(&mut store, "living", &draft).0).unwrap(),
                original
            );
        }
        {
            let mut store = Storage::open(&path).unwrap();
            let (retried, inserted) = confirmed(&mut store, "living", &draft);
            assert!(!inserted);
            assert_eq!(serde_json::to_value(retried).unwrap(), original);
            assert_eq!(page(&mut store, "living", None).0.len(), 1);
            draft.nonce = "next-send".into();
            assert_eq!(confirmed(&mut store, "living", &draft).0.seq, 2);
            assert_eq!(confirmed(&mut store, "other", &draft).0.seq, 1);
        }
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn failed_schema_creation_rolls_back_and_can_retry() {
        let path = std::env::temp_dir().join(format!("piik-init-{}.sqlite", Uuid::new_v4()));
        let connection = Connection::open(&path).unwrap();
        connection
            .execute("CREATE TABLE deleted_message(seq INTEGER)", [])
            .unwrap();
        assert!(Storage::open(&path).is_err());
        let partial_tables: u32 = connection
            .query_row(
                "SELECT count(*) FROM sqlite_master WHERE type='table' AND name IN ('checkpoint','message')",
                [],
                |row| row.get(0),
            )
            .unwrap();
        connection
            .execute("DROP TABLE deleted_message", [])
            .unwrap();
        drop(connection);
        let initialized = Storage::open(&path).is_ok();
        std::fs::remove_file(path).unwrap();
        assert_eq!(partial_tables, 0);
        assert!(initialized);
    }

    #[test]
    fn old_private_store_is_rejected_without_discarding_records() {
        let path = std::env::temp_dir().join(format!("piik-old-storage-{}.sqlite", Uuid::new_v4()));
        {
            let connection = Connection::open(&path).unwrap();
            connection
                .execute_batch(
                    "CREATE TABLE message(body TEXT); INSERT INTO message VALUES('old'); PRAGMA user_version=10;",
                )
                .unwrap();
        }
        assert!(Storage::open(&path)
            .err()
            .unwrap()
            .to_string()
            .contains("unsupported_storage_version"));
        let connection = Connection::open(&path).unwrap();
        assert_eq!(
            connection
                .query_row("PRAGMA user_version", [], |row| row.get::<_, u32>(0))
                .unwrap(),
            10
        );
        assert_eq!(
            connection
                .query_row("SELECT body FROM message", [], |row| row
                    .get::<_, String>(0))
                .unwrap(),
            "old"
        );
        drop(connection);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn storage_open_uses_wal_full_and_preserves_future_version_bytes() {
        let dir = std::env::temp_dir().join(format!("piik-wal-future-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let future = dir.join("future.sqlite");
        {
            let db = Connection::open(&future).unwrap();
            db.execute_batch("CREATE TABLE future_data(x INTEGER); PRAGMA user_version = 99;")
                .unwrap();
        }
        let before = std::fs::read(&future).unwrap();
        assert!(Storage::open(&future).is_err());
        assert!(Storage::load_policy_readonly(&future).is_err());
        assert_eq!(
            std::fs::read(&future).unwrap(),
            before,
            "unknown future room schema must stay byte-for-byte untouched without WAL header mutation"
        );
        assert!(!dir.join("future.sqlite-wal").exists());

        let live = dir.join("live.sqlite");
        let store = Storage::open(&live).unwrap();
        let journal: String = store
            .connection
            .pragma_query_value(None, "journal_mode", |row| row.get(0))
            .unwrap();
        let sync: i64 = store
            .connection
            .pragma_query_value(None, "synchronous", |row| row.get(0))
            .unwrap();
        assert_eq!(journal.to_ascii_lowercase(), "wal");
        assert_eq!(sync, 2, "room storage must use synchronous=FULL (2)");
        store.close().unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_policy_readonly_and_wal_snapshot_work_under_live_writer() {
        let dir = std::env::temp_dir().join(format!("piik-wal-snap-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let live_path = dir.join("room.sqlite");
        let snap_path = dir.join("snap.sqlite");
        let mut store = Storage::open(&live_path).unwrap();
        let author = Uuid::new_v4();
        let lineage = Uuid::new_v4();
        let policy = crate::RoomState::new(
            "wal-room".into(),
            "WAL Room".into(),
            Default::default(),
            author,
            crate::wire::RoomAccess::Public,
            false,
            None,
        )
        .unwrap();
        store.create_room(&policy, lineage).unwrap();
        let mut draft = MessageDraft::new(
            author,
            "msg-0".into(),
            "initial".into(),
            vec![],
            Default::default(),
            vec![],
            None,
            1,
        )
        .unwrap();
        confirmed(&mut store, "wal-room", &draft);

        // Read-only discovery must succeed while the WAL writer holds the store open.
        let discovered = Storage::load_policy_readonly(&live_path).unwrap().unwrap();
        assert_eq!(discovered.id, "wal-room");

        // Snapshot concurrently while the writer appends new messages.
        let src = live_path.clone();
        let dst = snap_path.clone();
        let snap_thread = std::thread::spawn(move || {
            Storage::snapshot_readonly(&src, &dst, || false).unwrap()
        });
        for idx in 1..=20 {
            draft.nonce = format!("msg-{idx}");
            draft.text = format!("message {idx}");
            confirmed(&mut store, "wal-room", &draft);
        }
        let snapshot = snap_thread.join().unwrap();
        let snap_journal: String = snapshot
            .connection
            .pragma_query_value(None, "journal_mode", |row| row.get(0))
            .unwrap();
        assert_eq!(
            snap_journal.to_ascii_lowercase(),
            "delete",
            "disposable snapshot destination must remain in DELETE mode"
        );
        assert_eq!(snapshot.load().unwrap().unwrap().id, "wal-room");
        assert!(!dir.join("snap.sqlite-wal").exists());
        snapshot.close().unwrap();
        store.close().unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn snapshot_readonly_retries_transient_exclusive_lock_during_open_and_honors_cancel() {
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };
        let dir = std::env::temp_dir().join(format!("piik-snap-lock-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let live_path = dir.join("live.sqlite");
        let snap_path = dir.join("snap.sqlite");
        let cancel_path = dir.join("cancel.sqlite");

        // Use DELETE journal mode so BEGIN EXCLUSIVE genuinely blocks PRAGMA user_version reads.
        let mut store = Storage::open_staging(&live_path).unwrap();
        let room = RoomState::new(
            "lock-room".into(),
            "Locked".into(),
            Default::default(),
            Uuid::new_v4(),
            crate::wire::RoomAccess::Public,
            true,
            None,
        )
        .unwrap();
        store.save(&room).unwrap();

        let locker = rusqlite::Connection::open(&live_path).unwrap();
        locker.execute_batch("BEGIN EXCLUSIVE;").unwrap();

        // Confirm directly that a no-wait read-only open hits SQLITE_BUSY on PRAGMA user_version.
        let probe = rusqlite::Connection::open_with_flags(
            &live_path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .unwrap();
        probe.busy_timeout(std::time::Duration::ZERO).unwrap();
        let probe_err = probe
            .query_row("PRAGMA user_version", [], |row| row.get::<_, u32>(0))
            .unwrap_err();
        assert!(matches!(
            probe_err.sqlite_error_code(),
            Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked)
        ));
        drop(probe);

        // Wait until snapshot_readonly has actually retried open multiple times while locked,
        // then release the lock and confirm it completes cleanly.
        let attempts = Arc::new(AtomicUsize::new(0));
        let attempts_bg = attempts.clone();
        let src = live_path.clone();
        let dst = snap_path.clone();
        let snap_thread = std::thread::spawn(move || {
            Storage::snapshot_readonly(&src, &dst, move || {
                attempts_bg.fetch_add(1, Ordering::SeqCst);
                false
            })
        });
        let wait_start = std::time::Instant::now();
        while attempts.load(Ordering::SeqCst) < 4 {
            assert!(
                wait_start.elapsed() < std::time::Duration::from_secs(2),
                "expected open retry attempts while exclusive lock held"
            );
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        locker.execute_batch("ROLLBACK;").unwrap();

        let snapshot = snap_thread
            .join()
            .unwrap()
            .expect("snapshot must retry open while exclusive lock clears");
        assert_eq!(snapshot.load().unwrap().unwrap().id, "lock-room");
        snapshot.close().unwrap();

        // While the exclusive lock is held, cancellation must abort inside the open retry loop
        // promptly instead of waiting BUSY_TIMEOUT.
        locker.execute_batch("BEGIN EXCLUSIVE;").unwrap();
        let mut checks = 0u32;
        let started = std::time::Instant::now();
        let cancelled = Storage::snapshot_readonly(&live_path, &cancel_path, || {
            checks += 1;
            checks >= 4
        });
        locker.execute_batch("ROLLBACK;").unwrap();
        assert_eq!(
            cancelled.err().expect("expected cancellation error").to_string(),
            "snapshot_cancelled"
        );
        assert_eq!(checks, 4);
        assert!(started.elapsed() < std::time::Duration::from_secs(2));

        drop(locker);
        store.close().unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn stored_message_extension_is_reported_by_page_and_snapshot() {
        let mut store = Storage::open(Path::new(":memory:")).unwrap();
        let user = Uuid::new_v4();
        let mut file = attachment();
        file.media_type = "image/gif".into();
        let id = file.id;
        let image = serde_json::json!({
            "mediaType": "image/gif", "data": "R0lGODlhZGVm", "width": 1, "height": 1
        });
        let draft = MessageDraft::new(
            user, "example".into(), "@Sam".into(), vec![file],
            [(id, serde_json::from_value(image.clone()).unwrap())].into(),
            vec![crate::history::Mention { user_id: user, start: 0, end: 4 }], None, 1,
        ).unwrap();
        confirmed(&mut store, "reading", &draft);
        assert_eq!(page(&mut store, "reading", None).0.len(), 1);
        store.for_each_history_row("reading", |_| Ok(())).unwrap();
        let read = |inline_images| HistoryRequest::Read {
            room_id: "reading".into(), before: None, inline_images,
        };
        let HistoryResult::Page { messages, .. } = store.history(&read(InlineImages::Info)).unwrap() else {
            panic!("expected image information");
        };
        assert!(messages[0].message.inline_images[&id].data.is_empty());
        assert_eq!(page(&mut store, "reading", None).0[0].inline_images, draft.inline_images);
        store.for_each_history_row("reading", |row| {
            let HistoryRow::Message(live) = row else { panic!("expected live row") };
            assert_eq!(live.message.message.inline_images, draft.inline_images);
            Ok(())
        }).unwrap();

        let mut missing = image.clone();
        missing.as_object_mut().unwrap().remove("data");
        for invalid in [missing.clone(), {
            missing["data"] = serde_json::json!("");
            missing
        }] {
            let images = serde_json::json!({(id.to_string()): invalid}).to_string();
            store.connection.execute("UPDATE message SET inline_images=?1", [&images]).unwrap();
            assert!(store.history(&read(InlineImages::Omit)).is_ok());
            assert!(store.history(&read(InlineImages::Info)).is_err());
            assert!(store.history(&read(InlineImages::Full)).is_err());
            assert!(store.for_each_history_row("reading", |_| Ok(())).is_err());
        }
        let mut extended = image;
        extended["captionLanguage"] = serde_json::json!("en");
        let images = serde_json::json!({(id.to_string()): extended}).to_string();
        store.connection.execute("UPDATE message SET inline_images=?1", [&images]).unwrap();
        let HistoryResult::Page { messages, .. } = store.history(&read(InlineImages::Omit)).unwrap() else {
            panic!("expected text page");
        };
        assert_eq!(messages.len(), 1);
        assert!(messages[0].message.inline_images.is_empty());
        assert!(store.history(&read(InlineImages::Full)).is_err());
        assert!(store.for_each_history_row("reading", |_| Ok(())).is_err());
        let saved: String = store.connection.query_row(
            "SELECT inline_images FROM message", [], |row| row.get(0),
        ).unwrap();
        assert_eq!(saved, images);
        let mut mentions = serde_json::to_value(&draft.mentions).unwrap();
        mentions[0]["captionLanguage"] = serde_json::json!("en");
        store.connection.execute("UPDATE message SET mentions=?1", [mentions.to_string()]).unwrap();
        assert!(store.history(&read(InlineImages::Omit)).is_err());
        assert!(store.for_each_history_row("reading", |_| Ok(())).is_err());
    }

    #[test]
    fn confirmed_history_exceeds_one_thousand_and_reads_bounded_room_pages() {
        let mut store = Storage::open(Path::new(":memory:")).unwrap();
        let user_id = Uuid::new_v4();
        for seq in 1..=1010 {
            let draft = MessageDraft {
                mentions: vec![],
                reply: None,
                inline_images: Default::default(),
                user_id,
                nonce: format!("send-{seq}"),
                text: format!("retained-{seq}"),
                attachments: vec![],
                time: seq,
            };
            assert_eq!(confirmed(&mut store, "living", &draft).0.seq, seq);
        }
        let (latest, more, oldest) = page(&mut store, "living", None);
        assert_eq!((latest.len(), more, oldest), (HISTORY_PAGE, true, Some(1)));
        assert_eq!(
            (latest[0].seq, latest[HISTORY_PAGE - 1].seq),
            (1011 - HISTORY_PAGE as u64, 1010)
        );
        let (older, more, oldest) = page(&mut store, "living", Some(11));
        assert_eq!((older.len(), more, oldest), (10, false, Some(1)));
        assert_eq!((older[0].seq, older[9].seq), (1, 10));
        let (empty, more, oldest) = page(&mut store, "living", Some(1));
        assert!(empty.is_empty());
        assert!(!more);
        assert_eq!(oldest, Some(1));
        let (empty, more, oldest) = page(&mut store, "other-room", None);
        assert!(empty.is_empty());
        assert!(!more);
        assert_eq!(oldest, None);
    }

    #[test]
    fn failed_commit_preserves_history_order_and_descriptions() {
        let mut store = Storage::open(Path::new(":memory:")).unwrap();
        let file = attachment();
        let mut draft = MessageDraft {
            mentions: vec![],
            reply: None,
            inline_images: Default::default(),
            user_id: Uuid::new_v4(),
            nonce: "first".into(),
            text: "saved".into(),
            attachments: vec![],
            time: 1,
        };
        let original = serde_json::to_value(confirmed(&mut store, "living", &draft).0).unwrap();
        // The INSERT succeeds. The deferred constraint
        // fails COMMIT itself, exercising the whole transaction's rollback.
        store.connection.execute_batch(
            "CREATE TABLE commit_failure (id TEXT REFERENCES message(id) DEFERRABLE INITIALLY DEFERRED);
             CREATE TRIGGER reject_message AFTER INSERT ON message
             BEGIN INSERT INTO commit_failure VALUES('missing-message'); END;",
        ).unwrap();
        draft.nonce = "retry-after-failure".into();
        draft.attachments = vec![file.clone()];
        assert!(matches!(
            store.history(&HistoryRequest::Send {
                room_id: "living".into(),
                draft: copy_draft(&draft),
            }),
            Err("storage_failed")
        ));
        assert!(store.connection.is_autocommit());
        let (retained, _, _) = page(&mut store, "living", None);
        assert_eq!(retained.len(), 1);
        assert_eq!(serde_json::to_value(&retained[0]).unwrap(), original);
        store
            .connection
            .execute_batch("DROP TRIGGER reject_message")
            .unwrap();
        let (retried, inserted) = confirmed(&mut store, "living", &draft);
        assert!(inserted);
        assert_eq!(retried.seq, 2);
        assert_eq!(retried.attachments, vec![file]);
    }

    #[test]
    fn reclaim_space_reports_busy_wal_while_preserving_committed_clear_then_succeeds_after_reader_exits()
    {
        use base64ct::{Base64, Encoding};
        let dir = std::env::temp_dir().join(format!("piik-reclaim-busy-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("room.sqlite");
        let mut store = Storage::open(&path).unwrap();
        let lineage = Uuid::new_v4();
        let user_id = Uuid::new_v4();
        let policy = crate::RoomState::new(
            "room".into(),
            "Busy Reclaim".into(),
            Default::default(),
            user_id,
            crate::wire::RoomAccess::Public,
            false,
            None,
        )
        .unwrap();
        store.create_room(&policy, lineage).unwrap();
        let file = crate::AttachmentDescriptor {
            name: "sample.gif".into(),
            media_type: "image/gif".into(),
            ..attachment()
        };
        let mut bytes = vec![0; 48 * 1024];
        bytes[..6].copy_from_slice(b"GIF89a");
        let mut draft = MessageDraft::new(
            user_id,
            "media-1".into(),
            "with-image".into(),
            vec![file.clone()],
            std::collections::BTreeMap::from([(
                file.id,
                crate::attachment::ImageRendition {
                    data: Base64::encode_string(&bytes),
                    media_type: "image/gif".into(),
                    width: 1,
                    height: 1,
                },
            )]),
            vec![],
            None,
            10,
        )
        .unwrap();
        assert_eq!(confirmed(&mut store, "room", &draft).0.seq, 1);
        draft.nonce = "media-2".into();
        draft.time = 20;
        assert_eq!(confirmed(&mut store, "room", &draft).0.seq, 2);
        let cleared = store
            .history(&HistoryRequest::ClearMedia {
                room_id: "room".into(),
                history_lineage: lineage,
                through_seq: 2,
            })
            .unwrap();
        assert!(matches!(cleared, HistoryResult::MediaCleared { through_seq: 2 }));

        // Pin a WAL read snapshot on a second read-only connection so VACUUM's WAL rewrite
        // cannot be truncated (`wal_checkpoint(TRUNCATE)` returns busy=1).
        let reader = sqlite::open_canonical(
            &path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .unwrap();
        reader
            .execute_batch("BEGIN DEFERRED; SELECT count(*) FROM message;")
            .unwrap();

        let err = store
            .reclaim_space()
            .expect_err("reclaim_space must report incomplete compaction when WAL checkpoint is busy");
        assert!(
            err.to_string().contains("wal_checkpoint_busy"),
            "unexpected error: {err}"
        );
        // The committed media clear must remain intact despite incomplete compaction.
        assert!(page(&mut store, "room", None)
            .0
            .iter()
            .all(|msg| msg.inline_images.is_empty()));

        reader.execute_batch("COMMIT;").unwrap();
        drop(reader);

        store.reclaim_space().unwrap();
        let mut wal_path = path.as_os_str().to_os_string();
        wal_path.push("-wal");
        assert_eq!(
            std::fs::metadata(Path::new(&wal_path))
                .map(|m| m.len())
                .unwrap_or(0),
            0,
            "WAL must truncate to zero bytes once the reader releases its snapshot"
        );
        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn close_reports_wal_checkpoint_busy_and_preserves_files_and_latest_commit() {
        let dir = std::env::temp_dir().join(format!("piik-busy-close-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("room.sqlite");
        let mut wal_os = path.as_os_str().to_os_string();
        wal_os.push("-wal");
        let wal_path = std::path::PathBuf::from(wal_os);

        let mut store = Storage::open(&path).unwrap();
        let lineage = Uuid::new_v4();
        let user_id = Uuid::new_v4();
        let policy = crate::RoomState::new(
            "room".into(),
            "Busy Close".into(),
            Default::default(),
            user_id,
            crate::wire::RoomAccess::Public,
            false,
            None,
        )
        .unwrap();
        store.create_room(&policy, lineage).unwrap();
        let mut draft = MessageDraft::new(
            user_id,
            "msg-1".into(),
            "before snapshot".into(),
            vec![],
            Default::default(),
            vec![],
            None,
            10,
        )
        .unwrap();
        assert_eq!(confirmed(&mut store, "room", &draft).0.seq, 1);

        // Pin a WAL read snapshot on a second read-only connection, then commit a newer write
        // so the latest commit lives in the WAL past the reader's snapshot.
        let reader = sqlite::open_canonical(
            &path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .unwrap();
        reader
            .execute_batch("BEGIN DEFERRED; SELECT count(*) FROM message;")
            .unwrap();

        draft.nonce = "msg-2".into();
        draft.text = "after snapshot".into();
        draft.time = 20;
        assert_eq!(confirmed(&mut store, "room", &draft).0.seq, 2);

        // Mirror `discard_unpublished`: only unlink database files when `close()` succeeds.
        let discard = (|| -> StoreResult<()> {
            store.close()?;
            sqlite::remove_database_files(&path)?;
            Ok(())
        })();
        let err = discard.expect_err("busy close must refuse WAL truncation and block deletion");
        assert!(
            err.to_string().contains("wal_checkpoint_busy"),
            "unexpected error: {err}"
        );
        assert!(path.exists(), "main sqlite file must be preserved on busy close");
        assert!(
            wal_path.exists() && std::fs::metadata(&wal_path).unwrap().len() > 0,
            "uncheckpointed WAL sidecar must be preserved while reader pins snapshot"
        );

        reader.execute_batch("COMMIT;").unwrap();
        drop(reader);

        // Reopening must recover both the pre-snapshot and post-snapshot commits from WAL.
        let mut reopened = Storage::open(&path).unwrap();
        let texts: Vec<String> = page(&mut reopened, "room", None)
            .0
            .into_iter()
            .map(|msg| msg.text)
            .collect();
        assert_eq!(texts, vec!["before snapshot", "after snapshot"]);

        reopened.close().unwrap();
        assert_eq!(
            std::fs::metadata(&wal_path).map(|m| m.len()).unwrap_or(0),
            0,
            "WAL must truncate once no reader pins a snapshot"
        );
        sqlite::remove_database_files(&path).unwrap();
        assert!(!path.exists());
        assert!(!wal_path.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn post_commit_checkpoint_failure_still_converges_stored_room_replace_and_delete() {
        use crate::{
            backup::RoomMetadata,
            host::{HostAction, HostInput, RequestContext, RoomResult, TransitPolicy},
            stored_room::{RoomBackup, StoredRoomHost},
            wire::{HostingMode, RoomAccess},
            RoomState,
        };
        let dir = std::env::temp_dir().join(format!("piik-post-commit-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let room_path = dir.join("room.sqlite");
        let stage_path = dir.join("stage.sqlite");
        let creator = Uuid::new_v4();
        let original = RoomState::new(
            "room-1".into(),
            "Original".into(),
            Default::default(),
            creator,
            RoomAccess::Public,
            false,
            None,
        )
        .unwrap();
        let mut host = StoredRoomHost::create(&room_path, original).unwrap();
        host.set_fail_post_commit_checkpoint(true);

        // 1. Backup replacement commits to disk; post-commit checkpoint error must NOT leave
        // the old in-memory policy or installation active, while preserving existing access policy.
        let mut replacement = RoomState::new(
            "room-1".into(),
            "Replaced".into(),
            Default::default(),
            creator,
            RoomAccess::Private,
            false,
            None,
        )
        .unwrap();
        replacement.voice_bitrate = 96_000;
        let backup = RoomBackup::stage(
            &stage_path,
            RoomMetadata {
                version: RoomMetadata::VERSION,
                domain_id: Uuid::new_v4(),
                policy: replacement.clone(),
                own_credential: None,
                retained_files: Vec::new(),
            },
            std::iter::empty(),
        )
        .unwrap();
        let previous_installation = host.installation();
        host.replace(&backup)
            .expect("committed replace must succeed even when post-commit checkpoint fails");
        assert_eq!(host.policy().name, "Replaced");
        assert_eq!(host.policy().voice_bitrate, 96_000);
        assert!(matches!(host.policy().access, RoomAccess::Public));
        assert_ne!(host.installation(), previous_installation);
        let reopened = Storage::open_existing(&room_path).unwrap().load().unwrap().unwrap();
        assert_eq!(reopened.name, "Replaced");
        assert_eq!(reopened.voice_bitrate, 96_000);
        assert!(matches!(reopened.access, RoomAccess::Public));
        drop(backup);

        // 2. Room deletion commits to disk; post-commit checkpoint error must NOT trigger
        // `StoredRoomHost::dispatch` abort or leave the deleted room alive in memory.
        let session_id = Uuid::new_v4();
        let endpoints = std::collections::BTreeMap::from([(
            session_id,
            crate::identity::Endpoint {
                member: crate::identity::Member { user_id: creator },
                connected: true,
                can_use_peer_transport: true,
                can_forward_strict_video: false,
                helper_session_id: None,
                linked_forwarding_limit: None,
            },
        )]);
        let output = host
            .dispatch(HostInput {
                hosting_mode: HostingMode::Hosted,
                channel_owner_id: creator,
                now: 100,
                binding_id: Uuid::new_v4(),
                host_session_id: session_id,
                revision: 1,
                failed_pairs: Vec::new(),
                confirmed_pairs: Default::default(),
                disconnected_pairs: Default::default(),
                endpoints,
                service_endpoint: None,
                transit_policy: TransitPolicy::default(),
                action: HostAction::RemoveHostedRoom {
                    context: RequestContext {
                        connection: Uuid::new_v4(),
                        session_id,
                        request_id: Some("del-1".into()),
                        now: 100,
                    },
                },
            })
            .expect("committed delete must finish without aborting on post-commit checkpoint failure");
        assert!(matches!(
            output.reply.as_ref().map(|reply| &reply.result),
            Some(RoomResult::Deleted { data_removed: true })
        ));
        assert!(
            Storage::open_existing(&room_path)
                .unwrap()
                .load()
                .unwrap()
                .is_none(),
            "room checkpoint must remain deleted on disk"
        );
        drop(host);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn readonly_discovery_detects_hot_rollback_journal_776_and_recovers_via_open_existing() {
        use crate::{wire::RoomAccess, RoomState};

        let dir = std::env::temp_dir().join(format!("piik-hot-rollback-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let live_path = dir.join("legacy.sqlite");
        let hot_path = dir.join("crashed.sqlite");
        let creator = Uuid::new_v4();
        let policy = RoomState::new(
            "hot-room".into(),
            "Hot Room".into(),
            Default::default(),
            creator,
            RoomAccess::Public,
            false,
            None,
        )
        .unwrap();
        // Create a legacy DELETE-mode room store and commit its original policy.
        let store = Storage::open_staging(&live_path).unwrap();
        store.create_room(&policy, Uuid::new_v4()).unwrap();
        store.close().unwrap();

        // Start an uncommitted write in DELETE mode with a tiny page cache and enough dirty pages
        // to spill onto disk, producing a genuine non-empty SQLite hot rollback journal.
        let writer = sqlite::open_canonical(&live_path, OpenFlags::default()).unwrap();
        writer
            .execute_batch(
                "PRAGMA journal_mode = DELETE;
                 PRAGMA cache_size = 1;
                 BEGIN IMMEDIATE;
                 UPDATE checkpoint SET body = 'uncommitted-crash-data' WHERE id = 1;",
            )
            .unwrap();
        let filler = "x".repeat(4096);
        for seq in 1..=64i64 {
            writer
                .execute(
                    "INSERT INTO message(room_id, seq, id, user_id, nonce, text, time, attachments, reactions, archived_author_name, inline_images, mentions, reply, edited_at)
                     VALUES('hot-room', ?1, ?2, ?3, ?4, ?5, ?1, '[]', '{}', NULL, '{}', '[]', NULL, NULL)",
                    params![seq, Uuid::new_v4().to_string(), creator.to_string(), format!("n-{seq}"), &filler],
                )
                .unwrap();
        }
        let live_journal = dir.join("legacy.sqlite-journal");
        let hot_journal = dir.join("crashed.sqlite-journal");
        assert!(
            std::fs::metadata(&live_journal).map(|m| m.len()).unwrap_or(0) > 0,
            "spilled DELETE transaction must produce a non-empty -journal"
        );
        std::fs::copy(&live_path, &hot_path).unwrap();
        std::fs::copy(&live_journal, &hot_journal).unwrap();
        writer.execute_batch("ROLLBACK;").unwrap();
        drop(writer);

        // Read-only discovery hits SQLITE_READONLY_ROLLBACK (776), recognized by is_readonly_recovery.
        let err = match Storage::load_policy_readonly(&hot_path) {
            Ok(_) => panic!("read-only open cannot recover a hot rollback journal"),
            Err(error) => error,
        };
        assert!(
            sqlite::is_readonly_recovery(err.as_ref()),
            "SQLITE_READONLY_ROLLBACK (776) must be recognized as recovery-needed, got: {err}"
        );
        // Plain SQLITE_READONLY (8) permission denial must NOT be treated as recovery-needed.
        let plain_ro = rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_READONLY),
            None,
        );
        assert!(!sqlite::is_readonly_recovery(&plain_ro));

        // Falling back to `open_existing` rolls back the uncommitted transaction cleanly.
        let recovered = Storage::open_existing(&hot_path).unwrap();
        let loaded = recovered.load().unwrap().unwrap();
        assert_eq!(loaded.id, "hot-room");
        assert_eq!(loaded.name, "Hot Room");
        recovered.close().unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn stored_room_replace_preserves_authority_while_fresh_from_backup_uses_archive_policy() {
        use crate::{
            backup::RoomMetadata,
            stored_room::{RoomBackup, StoredRoomHost},
            wire::RoomAccess,
            RoomState,
        };

        let dir = std::env::temp_dir().join(format!("piik-restore-auth-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let room_path = dir.join("live.sqlite");
        let fresh_path = dir.join("fresh.sqlite");
        let creator = Uuid::new_v4();
        let alice = Uuid::new_v4();
        let bob = Uuid::new_v4();
        let mut retry_at = std::collections::BTreeMap::new();

        // Snapshot A (older backup): Alice admitted, K1, P1.
        let mut policy_a = RoomState::new(
            "room-auth".into(),
            "Archive A".into(),
            Default::default(),
            creator,
            RoomAccess::Private,
            false,
            Some("pw-a".into()),
        )
        .unwrap();
        let k1 = policy_a.invite();
        assert_eq!(policy_a.enter(alice, None, Some(&k1), 1, &mut retry_at), Ok(true));
        let backup_a = RoomBackup::stage(
            &dir.join("stage-a.sqlite"),
            RoomMetadata {
                version: RoomMetadata::VERSION,
                domain_id: Uuid::new_v4(),
                policy: policy_a.clone(),
                own_credential: None,
                retained_files: Vec::new(),
            },
            std::iter::empty(),
        )
        .unwrap();

        // Snapshot B (newer backup before final rotation): Alice + Bob, K2, P2.
        let mut policy_b = policy_a.clone();
        policy_b.name = "Archive B".into();
        let k2 = policy_b.invite();
        policy_b
            .update(
                "Archive B".into(),
                Default::default(),
                RoomAccess::Private,
                false,
                Some(Some("pw-b".into())),
            )
            .unwrap();
        assert_eq!(policy_b.enter(bob, None, Some(&k2), 2, &mut retry_at), Ok(true));
        let backup_b = RoomBackup::stage(
            &dir.join("stage-b.sqlite"),
            RoomMetadata {
                version: RoomMetadata::VERSION,
                domain_id: Uuid::new_v4(),
                policy: policy_b.clone(),
                own_credential: None,
                retained_files: Vec::new(),
            },
            std::iter::empty(),
        )
        .unwrap();

        // Live room revoked Alice, hid the room, and rotated to K3 / P3.
        let mut live_policy = policy_b.clone();
        live_policy.grants.remove(&alice);
        let k3 = live_policy.invite();
        live_policy
            .update(
                "Current Live".into(),
                Default::default(),
                RoomAccess::Private,
                true,
                Some(Some("pw-c".into())),
            )
            .unwrap();

        let mut host = StoredRoomHost::create(&room_path, live_policy).unwrap();

        // Replace with older backup A, then backup B: content updates, authority persists on disk.
        host.replace(&backup_a).unwrap();
        assert_eq!(host.policy().name, "Archive A");
        assert!(host.policy().hidden);
        assert!(!host.policy().reads(alice));
        assert!(host.policy().reads(bob));
        assert!(!host.policy().accepts_invite(&k1));
        assert!(host.policy().accepts_invite(&k3));

        host.replace(&backup_b).unwrap();
        assert_eq!(host.policy().name, "Archive B");
        assert!(!host.policy().reads(alice));
        assert!(host.policy().reads(bob));
        assert!(!host.policy().accepts_invite(&k2));
        assert!(host.policy().accepts_invite(&k3));

        // Reopen from disk to prove post-merge policy was committed to SQLite checkpoint.
        host.close().unwrap();
        let reopened = StoredRoomHost::open(&room_path).unwrap();
        assert_eq!(reopened.policy().name, "Archive B");
        assert!(reopened.policy().hidden);
        assert!(!reopened.policy().reads(alice));
        assert!(reopened.policy().reads(bob));
        assert!(reopened.policy().accepts_invite(&k3));
        assert!(!reopened.policy().accepts_invite(&k1));
        assert!(!reopened.policy().accepts_invite(&k2));
        reopened.close().unwrap();

        // Fresh host import (`from_backup`) adopts the backup's initial authority verbatim.
        let fresh = StoredRoomHost::from_backup(&fresh_path, &backup_a).unwrap();
        assert_eq!(fresh.policy().name, "Archive A");
        assert!(!fresh.policy().hidden);
        assert!(fresh.policy().reads(alice));
        assert!(fresh.policy().accepts_invite(&k1));
        fresh.close().unwrap();

        drop((backup_a, backup_b));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
