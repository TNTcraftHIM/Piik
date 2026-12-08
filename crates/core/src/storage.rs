//! The local Server experiment's metadata and confirmed room history.
//! Media sessions and routes never enter this database.
mod domain;
pub use domain::DomainStorage;
use crate::{
    backup::{DeletedHistoryRow, HistoryImport, HistoryRow, LiveHistoryRow},
    history::{
        ConfirmationInput, HistoryPage, HistoryRequest, HistoryResult, StoredMessage, HISTORY_PAGE,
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
    // Resolve the existing directory before SQLite creates the file and its journals.
    let normalized = match path.file_name() {
        Some(name) if path != Path::new(":memory:") => {
            let parent = path
                .parent()
                .filter(|parent| !parent.as_os_str().is_empty())
                .unwrap_or(Path::new("."));
            Some(std::fs::canonicalize(parent)?.join(name))
        }
        _ => None,
    };
    Ok(Connection::open_with_flags(normalized.as_deref().unwrap_or(path), flags)?)
}

pub struct Storage {
    connection: Connection,
}
impl Storage {
    pub const SCHEMA_VERSION: u32 = 12;

    pub fn schema_version(&self) -> StoreResult<u32> {
        Ok(self.connection.query_row("PRAGMA user_version", [], |row| row.get(0))?)
    }

    pub(crate) fn reclaim_space(&mut self) -> StoreResult<()> {
        self.connection.execute_batch("VACUUM")?;
        Ok(())
    }

    pub(crate) fn last_message_seq(&self, room: &str) -> StoreResult<u64> {
        self.connection
            .query_row(LAST_SEQ, [room], |row| row.get(0))
            .map_err(read_error)
    }
    pub fn open(path: &Path) -> StoreResult<Self> {
        Self::open_with_flags(path, OpenFlags::default(), false)
    }

    /// Open existing room storage without creating or initializing its database.
    pub fn open_existing(path: &Path) -> StoreResult<Self> {
        Self::open_with_flags(
            path,
            OpenFlags::default() & !OpenFlags::SQLITE_OPEN_CREATE,
            false,
        )
    }

    fn open_with_flags(path: &Path, flags: OpenFlags, no_wait: bool) -> StoreResult<Self> {
        log::info!(target: "piik.app", "{}", serde_json::json!({"component":"storage","operation":"open","pathRole":"room-store","outcome":"started","supportedSchemaVersion":Self::SCHEMA_VERSION}));
        let result = Self::open_checked(path, flags, no_wait);
        match &result {
            Ok(_) => log::info!(target: "piik.app", "{}", serde_json::json!({"component":"storage","operation":"open","pathRole":"room-store","outcome":"completed","schemaVersion":Self::SCHEMA_VERSION})),
            Err(error) => report_storage_error("open", "room-store", error.as_ref()),
        }
        result
    }

    fn open_checked(path: &Path, flags: OpenFlags, no_wait: bool) -> StoreResult<Self> {
        let mut connection = open_connection(path, flags)?;
        if no_wait {
            connection.busy_timeout(std::time::Duration::ZERO)?;
        }
        let version: u32 = connection
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .map_err(read_error)?;
        if version != Self::SCHEMA_VERSION
            && (version != 0 || !flags.contains(OpenFlags::SQLITE_OPEN_CREATE))
        {
            log::warn!(target: "piik.app", "{}", serde_json::json!({"component":"storage","operation":"open","pathRole":"room-store","outcome":"failed","code":"unsupported_storage_version","schemaVersion":version,"supportedSchemaVersion":Self::SCHEMA_VERSION}));
            return Err(StorageDataError("unsupported_storage_version".into()).into());
        }
        if version == Self::SCHEMA_VERSION {
            let tables: u32 = connection.query_row("SELECT count(*) FROM sqlite_master WHERE type='table' AND name IN ('checkpoint','message','deleted_message')", [], |row| row.get(0)).map_err(read_error)?;
            if tables != 3 {
                return Err(StorageDataError("invalid_storage_schema".into()).into());
            }
        }
        connection.execute_batch("PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON;")?;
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
        Ok(Self { connection })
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
    pub(crate) fn install_room(&mut self, source: &Self, lineage: Uuid) -> StoreResult<()> {
        let path = source.connection.path().ok_or("invalid_backup_path")?;
        self.connection.execute("ATTACH DATABASE ?1 AS frozen", [path])?;
        let result = (|| -> StoreResult<()> {
            let tx = self.connection.transaction()?;
            tx.execute_batch("DELETE FROM main.message; DELETE FROM main.deleted_message; DELETE FROM main.checkpoint;
                INSERT INTO main.message SELECT * FROM frozen.message;
                INSERT INTO main.deleted_message SELECT * FROM frozen.deleted_message;")?;
            tx.execute(
                "INSERT INTO main.checkpoint(id,body,history_lineage) SELECT id,body,?1 FROM frozen.checkpoint",
                [lineage.to_string()],
            )?;
            tx.commit()?;
            Ok(())
        })();
        self.connection.execute_batch("DETACH DATABASE frozen")?;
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

    /// One room store loses policy and history together. An empty container is
    /// skipped by discovery; filesystem unlink is not a second commit boundary.
    pub fn delete_room(&mut self, room_id: &str) -> StoreResult<()> {
        let transaction = self.connection.transaction()?;
        transaction.execute("DELETE FROM checkpoint WHERE id=1", [])?;
        transaction.execute("DELETE FROM message WHERE room_id=?1", [room_id])?;
        transaction.execute("DELETE FROM deleted_message WHERE room_id=?1", [room_id])?;
        transaction.commit()?;
        Ok(())
    }

    /// The caller owns the disposable destination path, including failed copies.
    pub(crate) fn snapshot_readonly(
        source: &Path,
        path: &Path,
        mut cancelled: impl FnMut() -> bool,
    ) -> StoreResult<Self> {
        let result = (|| -> StoreResult<Self> {
            let source = Self::open_with_flags(
                source,
                OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
                true,
            )?;
            let mut snapshot = Self::open_with_flags(path, OpenFlags::default(), true)?;
            {
                let copy =
                    rusqlite::backup::Backup::new(&source.connection, &mut snapshot.connection)?;
                loop {
                    if cancelled() {
                        return Err("snapshot_cancelled".into());
                    }
                    match copy.step(SNAPSHOT_PAGES_PER_STEP)? {
                        rusqlite::backup::StepResult::Done => break,
                        rusqlite::backup::StepResult::More => std::thread::yield_now(),
                        _ => return Err("storage_busy".into()),
                    }
                }
            }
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
        let transaction = self.connection.transaction()?;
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
                let images_column = if *inline_images {
                    "inline_images"
                } else {
                    "'{}'"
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
    Ok(StoredMessage {
        message: ChatMessage {
            edited_at: row.get(11)?,
            mentions: stored_json(&row.get::<_, String>(9)?, 9)?,
            reply: reference,
            inline_images: stored_json(&row.get::<_, String>(8)?, 8)?,
            seq: row.get(0)?,
            id: read_uuid(row, 1)?,
            user_id: read_uuid(row, 2)?,
            archived_author_name: row.get(7)?,
            text: row.get(3)?,
            time: row.get(4)?,
            attachments: stored_json(&row.get::<_, String>(5)?, 5)?,
        },
        reactions: stored_json(&row.get::<_, String>(6)?, 6)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::history::MessageDraft;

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
                inline_images: true,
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
                    inline_images: true,
                })
                .unwrap()
            else {
                panic!("page expected")
            };
            assert!(inline_images);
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
        for (before, expected) in [(None, 7), (Some(1), 0)] {
            let HistoryResult::Page {
                inline_images: false,
                messages,
                has_more: false,
                oldest_seq: Some(1),
                before: cursor,
            } = store
                .history(&HistoryRequest::Read {
                    room_id: "images".into(),
                    before,
                    inline_images: false,
                })
                .unwrap()
            else {
                panic!("base history page expected")
            };
            assert_eq!(cursor, before);
            assert_eq!(
                messages.iter().map(|row| row.message.seq).collect::<Vec<_>>(),
                (1..=expected).collect::<Vec<_>>(),
            );
            assert!(messages.iter().all(|row| {
                row.message.inline_images.is_empty() && row.message.attachments == draft.attachments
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
        let before = std::fs::metadata(&path).unwrap().len();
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
        let cleared = std::fs::metadata(&path).unwrap().len();
        store.reclaim_space().unwrap();
        let compacted = std::fs::metadata(&path).unwrap().len();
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
        let mut extended = image;
        extended["captionLanguage"] = serde_json::json!("en");
        let images = serde_json::json!({(id.to_string()): extended}).to_string();
        store.connection.execute("UPDATE message SET inline_images=?1", [&images]).unwrap();
        let HistoryResult::Page { messages, .. } = store.history(&read(false)).unwrap() else {
            panic!("expected text page");
        };
        assert_eq!(messages.len(), 1);
        assert!(messages[0].message.inline_images.is_empty());
        assert!(store.history(&read(true)).is_err());
        assert!(store.for_each_history_row("reading", |_| Ok(())).is_err());
        let saved: String = store.connection.query_row(
            "SELECT inline_images FROM message", [], |row| row.get(0),
        ).unwrap();
        assert_eq!(saved, images);
        let mut mentions = serde_json::to_value(&draft.mentions).unwrap();
        mentions[0]["captionLanguage"] = serde_json::json!("en");
        store.connection.execute("UPDATE message SET mentions=?1", [mentions.to_string()]).unwrap();
        assert!(store.history(&read(false)).is_err());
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
}
