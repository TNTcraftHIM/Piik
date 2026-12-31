mod members;

use super::{StorageDataError, StoreResult};
use crate::{
    backup::DomainMetadata, channel::{Channel, DirectoryRoom, DomainStateHeader, DurableState},
    identity::User, wire::{HostingMode, Request}, DirectoryWrite, Authority, Checkpoint, Effects,
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior};
use std::cell::Cell;
use std::path::Path;
use uuid::Uuid;

const HEADER: &str = "INSERT INTO checkpoint(id,body) VALUES(1,?1)
    ON CONFLICT(id) DO UPDATE SET body=excluded.body WHERE checkpoint.body != excluded.body";
const USER: &str = "INSERT INTO domain_user(body) VALUES(?1)
    ON CONFLICT(id) DO UPDATE SET body=excluded.body";
const ROOM: &str = "INSERT INTO domain_room(id,body) VALUES(?1,?2)
    ON CONFLICT(id) DO UPDATE SET body=excluded.body WHERE domain_room.body != excluded.body";
const CREATE_ROOMS: &str = "CREATE TABLE domain_room(id TEXT PRIMARY KEY NOT NULL, body TEXT NOT NULL)";

pub struct DomainStorage {
    connection: Connection,
    // A room host can commit a policy before the directory write fails.
    // The next write must include the whole directory, even after a read.
    header_pending: Cell<bool>,
}

impl DomainStorage {
    pub const SCHEMA_VERSION: u32 = 3;

    pub fn schema_version(&self) -> StoreResult<u32> {
        Ok(self.connection.query_row("PRAGMA user_version", [], |row| row.get(0))?)
    }

    pub fn open(path: &Path) -> StoreResult<Self> {
        Self::open_for_host(path, |_| Ok(()), vec![]).map(|(store, _)| store)
    }

    /// Check the saved mode before committing any change to the storage format.
    pub fn open_for_host(
        path: &Path,
        accept: impl FnOnce(HostingMode) -> Result<(), &'static str>,
        ice_servers: Vec<serde_json::Value>,
    ) -> StoreResult<(Self, Option<Authority>)> {
        let result = Self::open_checked(path, accept, ice_servers);
        match &result {
            Ok(_) => log::info!(target: "piik.app", "{}", serde_json::json!({"component":"storage","operation":"open","pathRole":"domain-store","outcome":"completed","schemaVersion":Self::SCHEMA_VERSION})),
            Err(error) => super::report_storage_error("open", "domain-store", error.as_ref()),
        }
        result
    }

    /// Checkpoint WAL (when applicable) and close the connection, surfacing close errors.
    /// Returns `wal_checkpoint_busy` if another reader keeps the WAL from truncating.
    pub fn close(self) -> StoreResult<()> {
        let truncated = super::sqlite::checkpoint_truncate(&self.connection)?;
        super::sqlite::close_checked(self.connection)?;
        if !truncated {
            return Err(StorageDataError("wal_checkpoint_busy".into()).into());
        }
        Ok(())
    }

    fn post_commit_checkpoint(&self, operation: &str) {
        if let Err(error) = super::sqlite::checkpoint_truncate(&self.connection) {
            super::report_storage_error(operation, "domain-store", &error);
        }
    }

    fn open_checked(
        path: &Path,
        accept: impl FnOnce(HostingMode) -> Result<(), &'static str>,
        ice_servers: Vec<serde_json::Value>,
    ) -> StoreResult<(Self, Option<Authority>)> {
        let mut connection = super::open_connection(path, Default::default())?;
        connection.busy_timeout(super::sqlite::BUSY_TIMEOUT)?;
        connection.execute_batch("PRAGMA secure_delete=ON")?;
        let version: u32 = connection.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        let behavior = match version {
            Self::SCHEMA_VERSION => TransactionBehavior::Deferred,
            0 | 2 => TransactionBehavior::Immediate,
            _ => {
                log::warn!(target: "piik.app", "{}", serde_json::json!({"component":"storage","operation":"open","pathRole":"domain-store","outcome":"failed","code":"unsupported_storage_version","schemaVersion":version,"supportedSchemaVersion":Self::SCHEMA_VERSION}));
                return Err(StorageDataError("unsupported_storage_version".into()).into());
            }
        };
        let tx = connection.transaction_with_behavior(behavior)?;
        if version == 0 {
            tx.execute_batch("CREATE TABLE checkpoint(id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL);
                CREATE TABLE domain_user(body TEXT NOT NULL, id TEXT AS (json_extract(body,'$.id')) UNIQUE NOT NULL);")?;
        }
        let mut metadata = if version == Self::SCHEMA_VERSION {
            Self::read_directory(&tx)?
        } else {
            Self::read_header(&tx)?
        };
        if let Some(saved) = &metadata {
            accept(saved.state.hosting_mode())?;
        }
        if version != Self::SCHEMA_VERSION {
            tx.execute_batch(CREATE_ROOMS)?;
            if let Some(saved) = &mut metadata {
                Self::read_users(&tx, saved)?;
                Self::split_directory(&tx, saved)?;
                saved.state.users.clear();
            }
            tx.pragma_update(None, "user_version", Self::SCHEMA_VERSION)?;
        }
        tx.execute_batch(members::INDEXES)?;
        let authority = metadata.map(|saved| Self::open_authority(&tx, saved, ice_servers)).transpose()?;
        tx.commit()?;
        // Enable durable WAL+FULL ONLY after `user_version`, `accept(hosting_mode)`, schema
        // migration, and directory validation have all succeeded so rejected or future-version
        // databases are never mutated on page 1.
        super::sqlite::enable_wal_full(&connection, path == Path::new(":memory:"))?;
        let storage = Self { connection, header_pending: Cell::new(authority.is_none()) };
        Ok((storage, authority))
    }

    // The v2 checkpoint embedded the entire room directory. Keep the original
    // identities and validate the reconstructed state before committing the upgrade.
    fn split_directory(db: &Connection, metadata: &DomainMetadata) -> StoreResult<()> {
        metadata.validate().map_err(|code| StorageDataError(code.into()))?;
        Self::sync_directory(db, &metadata.owner_key, metadata.state.header.clone())?;
        if Self::read_all(db)?.as_ref() != Some(metadata) {
            return Err(StorageDataError("invalid_storage_schema".into()).into());
        }
        Ok(())
    }

    pub fn load(&self) -> StoreResult<Option<DomainMetadata>> {
        let tx = self.connection.unchecked_transaction()?;
        let metadata = Self::read_all(&tx)?;
        tx.commit()?;
        Ok(metadata)
    }

    fn read_all(db: &Connection) -> StoreResult<Option<DomainMetadata>> {
        let mut metadata = Self::read_directory(db)?;
        if let Some(saved) = &mut metadata { Self::read_users(db, saved)?; }
        Ok(metadata)
    }

    fn read_directory(db: &Connection) -> StoreResult<Option<DomainMetadata>> {
        let mut metadata = Self::read_header(db)?;
        if metadata.as_ref().is_some_and(|m| !m.state.header.hosted_rooms.is_empty()) {
            return Err(StorageDataError("unsupported_domain_checkpoint".into()).into());
        }
        let mut rooms = db.prepare("SELECT id,body FROM domain_room")?;
        let mut rows = rooms.query([])?;
        while let Some(row) = rows.next()? {
            let Some(metadata) = &mut metadata else {
                return Err(StorageDataError("invalid_storage_schema".into()).into());
            };
            let id: String = row.get(0)?;
            let body: String = row.get(1)?;
            let mut input = serde_json::Deserializer::from_str(&body);
            let room: DirectoryRoom = crate::backup::reject_ignored(&mut input)
                .and_then(|room| input.end().map(|()| room))
                .map_err(|_| StorageDataError("unsupported_domain_checkpoint".into()))?;
            if id != room.summary.id || metadata.state.header.hosted_rooms.insert(id, room).is_some() {
                return Err(StorageDataError("invalid_storage_schema".into()).into());
            }
        }
        Ok(metadata)
    }

    fn read_header(db: &Connection) -> StoreResult<Option<DomainMetadata>> {
        let header: Option<String> = db
            .query_row("SELECT body FROM checkpoint WHERE id=1", [], |row| {
                row.get(0)
            })
            .optional()?;
        let Some(header) = header else {
            let orphaned: bool = db.query_row(
                "SELECT EXISTS(SELECT 1 FROM domain_user)",
                [],
                |row| row.get(0),
            )?;
            if orphaned {
                return Err(StorageDataError("invalid_storage_schema".into()).into());
            }
            return Ok(None);
        };
        let metadata: DomainMetadata = serde_json::from_str(&header)
            .map_err(|_| StorageDataError("unsupported_domain_checkpoint".into()))?;
        if !metadata.state.users.is_empty() {
            return Err(StorageDataError("invalid_storage_schema".into()).into());
        }
        Ok(Some(metadata))
    }

    fn read_users(db: &Connection, metadata: &mut DomainMetadata) -> StoreResult<()> {
        let mut users = db.prepare("SELECT body FROM domain_user ORDER BY id")?;
        for row in users.query_map([], |row| row.get::<_, String>(0))? {
            metadata.state.users.push(serde_json::from_str(&row?)?);
        }
        Ok(())
    }

    /// Save channel settings, identity changes and room registrations before publishing them.
    /// The caller still owns any post-command checkpoint in the returned effects.
    pub fn handle(&mut self, authority: &mut Authority, connection: Uuid, request: Request, now: u64) -> Effects {
        Self::attach(authority);
        authority.handle_with(connection, request, now, Some(self))
    }

    fn save_entry(&self, channel: &Channel, change: DirectoryWrite<'_>) -> StoreResult<()> {
        match change {
            DirectoryWrite::Metadata { name, icon, ask_unnamed_member_name } => {
                // Repair any failed room summary in the same transaction as the edit.
                let mut header = channel.directory_header_with(name, icon, ask_unnamed_member_name);
                if self.header_pending.get() {
                    header.hosted_rooms = channel.directory_rooms();
                    self.write_header(channel, header)
                } else {
                    Self::save_metadata(&self.connection, &channel.identity.owner_key, header)
                }
            }
            DirectoryWrite::User(user) => self.save_member(channel, user),
            DirectoryWrite::Room(room, installation) => self.save_room(channel, DirectoryRoom {
                summary: room.clone(), installation: Some(installation),
            }),
        }
    }

    fn save_room(&self, channel: &Channel, room: DirectoryRoom) -> StoreResult<()> {
        if self.header_pending.get() {
            let mut header = channel.export_header();
            header.hosted_rooms.insert(room.summary.id.clone(), room);
            return self.write_header(channel, header);
        }
        self.connection.execute(ROOM, (&room.summary.id, serde_json::to_string(&room)?))?;
        Ok(())
    }

    /// Apply checkpoints in order for a single authority. A failed site edit
    /// rolls back in memory, but a host's committed room policy cannot.
    pub fn save_checkpoint(&mut self, authority: &Authority, checkpoint: &Checkpoint) -> StoreResult<()> {
        match checkpoint {
            Checkpoint::User(id, _) => self.save_member(&authority.channel, &authority.channel.identity.users[id]),
            Checkpoint::Header(rollback) => match &rollback.deleted_room {
                Some(id) => self.save_room_removal(authority, id),
                None => self.save_header(authority),
            },
            Checkpoint::HostedSummary(id) => {
                let room = &authority.channel.remote[id];
                let result = self.save_room(&authority.channel, DirectoryRoom {
                    summary: room.summary().clone(), installation: room.installation,
                });
                if result.is_err() { self.header_pending.set(true); }
                result
            }
        }
    }

    /// A removal changes one row and its restorable or pending-deletion
    /// record. Finishing an offline deletion only clears the pending record.
    pub fn save_room_removal(&mut self, authority: &Authority, id: &str) -> StoreResult<()> {
        let channel = &authority.channel;
        if self.header_pending.get() || channel.remote.contains_key(id) {
            return self.save_header(authority);
        }
        let tx = self.connection.transaction()?;
        Self::save_metadata(&tx, &channel.identity.owner_key, channel.directory_header())?;
        tx.execute("DELETE FROM domain_room WHERE id=?1", [id])?;
        tx.commit()?;
        Ok(())
    }

    fn write_user(db: &Connection, user: &User) -> StoreResult<()> {
        db.execute(USER, [serde_json::to_string(&user.stored())?])?;
        Ok(())
    }

    fn save_member(&self, channel: &Channel, user: &User) -> StoreResult<()> {
        if self.header_pending.get() {
            self.save_with_header(channel, user)
        } else {
            Self::write_user(&self.connection, user)
        }
    }

    pub fn save_user(&mut self, authority: &Authority, user_id: Uuid) -> StoreResult<()> {
        self.save_with_header(&authority.channel, &authority.channel.identity.users[&user_id])
    }

    fn save_with_header(&self, channel: &Channel, user: &User) -> StoreResult<()> {
        let tx = self.connection.unchecked_transaction()?;
        Self::sync_directory(&tx, &channel.identity.owner_key, channel.export_header())?;
        Self::write_user(&tx, user)?;
        tx.commit()?;
        self.header_pending.set(false);
        Ok(())
    }

    fn save_metadata(db: &Connection, owner_key: &str, header: DomainStateHeader) -> StoreResult<()> {
        let metadata = DomainMetadata {
            version: DomainMetadata::VERSION,
            state: DurableState {
                version: DurableState::VERSION,
                header,
                users: vec![],
            },
            owner_key: owner_key.to_owned(),
        };
        db.execute(HEADER, [serde_json::to_string(&metadata)?])?;
        Ok(())
    }

    // Full checkpoints can change membership of the directory (deletion, import,
    // policy recovery). The header and its rows must always describe one snapshot.
    fn sync_directory(db: &Connection, owner_key: &str, mut header: DomainStateHeader) -> StoreResult<()> {
        let rooms = std::mem::take(&mut header.hosted_rooms);
        Self::save_metadata(db, owner_key, header)?;
        let mut removed = Vec::new();
        let mut ids = db.prepare("SELECT id FROM domain_room")?;
        for id in ids.query_map([], |row| row.get::<_, String>(0))? {
            let id = id?;
            if !rooms.contains_key(&id) { removed.push(id); }
        }
        let mut delete = db.prepare("DELETE FROM domain_room WHERE id=?1")?;
        for id in removed { delete.execute([id])?; }
        let mut save = db.prepare(ROOM)?;
        for (id, room) in rooms { save.execute((id, serde_json::to_string(&room)?))?; }
        Ok(())
    }

    pub fn save_header(&self, authority: &Authority) -> StoreResult<()> {
        self.write_header(&authority.channel, authority.channel.export_header())
    }

    fn write_header(&self, channel: &Channel, header: DomainStateHeader) -> StoreResult<()> {
        let tx = self.connection.unchecked_transaction()?;
        Self::sync_directory(&tx, &channel.identity.owner_key, header)?;
        tx.commit()?;
        self.header_pending.set(false);
        Ok(())
    }

    pub fn replace(&mut self, authority: &mut Authority) -> StoreResult<()> {
        if authority.channel.identity.persistent() {
            return Err(StorageDataError("incomplete_directory".into()).into());
        }
        let tx = self.connection.transaction()?;
        Self::sync_directory(&tx, &authority.channel.identity.owner_key, authority.channel.export_header())?;
        tx.execute("DELETE FROM domain_user", [])?;
        {
            let mut insert = tx.prepare("INSERT INTO domain_user(body) VALUES(?1)")?;
            for user in authority.channel.identity.users.values() {
                insert.execute([serde_json::to_string(&user.stored())?])?;
            }
        }
        tx.commit()?;
        self.header_pending.set(false);
        Self::attach(authority);
        // Scrub replaced credentials from the WAL outside the commit transaction so a busy
        // reader never fails an already-committed restore.
        self.post_commit_checkpoint("replace");
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn previous_directory(path: &Path, mode: HostingMode) -> DomainMetadata {
        let mut state = Authority::new("retained-owner".into(), vec![]).unwrap().export_backup();
        let owner = state.state.header.owner_id;
        let creator = Uuid::new_v4();
        state.state.header.hosting_mode = mode;
        for (id, name, byte) in [(owner, "Owner", 1), (creator, "Creator", 2)] {
            state.state.users.push(crate::identity::StoredUser {
                id, name: name.into(), credential: [byte; 32], avatar: None, unlisted: id == creator,
            });
        }
        state.state.users.sort_by_key(|user| user.id);
        match mode {
            HostingMode::Lightweight => state.state.header.restorable_rooms.insert("former".into(), creator),
            HostingMode::Hosted => state.state.header.pending_room_deletions.insert("deleted".into(), creator),
        };
        for (id, installation) in [("new", None), ("live", Some(Uuid::new_v4()))] {
            let policy = crate::RoomState::new(id.into(), id.into(), Default::default(), creator,
                crate::wire::RoomAccess::Private, true, None).unwrap();
            state.state.header.hosted_rooms.insert(id.into(), DirectoryRoom {
                summary: crate::host::RoomSummary::from_policy(&policy), installation,
            });
        }
        let db = Connection::open(path).unwrap();
        db.execute_batch("CREATE TABLE checkpoint(id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL);
            CREATE TABLE domain_user(body TEXT NOT NULL, id TEXT AS (json_extract(body,'$.id')) UNIQUE NOT NULL);
            PRAGMA user_version=2;").unwrap();
        let mut header = state.clone();
        for user in std::mem::take(&mut header.state.users) {
            db.execute(USER, [serde_json::to_string(&user).unwrap()]).unwrap();
        }
        db.execute(HEADER, [serde_json::to_string(&header).unwrap()]).unwrap();
        state
    }

    #[test]
    fn domain_metadata_skips_room_rows_unless_a_summary_needs_repair() {
        let path = std::env::temp_dir().join(format!("piik-metadata-{}.sqlite", Uuid::new_v4()));
        previous_directory(&path, HostingMode::Lightweight);
        let (mut store, site) = DomainStorage::open_for_host(&path, |_| Ok(()), vec![]).unwrap();
        let mut site = site.unwrap();
        let socket = Uuid::new_v4();
        let join = json!({"type":"join","name":"Owner","ownerKey":"retained-owner",
            "major":crate::PRODUCT_VERSION.major,"minor":crate::PRODUCT_VERSION.minor});
        store.handle(&mut site, socket, Request::parse(&join.to_string()).unwrap(), 0);
        let rename = |store: &mut DomainStorage, site: &mut Authority, name: &str| {
            let request = json!({"type":"update_domain","name":name,"requestId":"rename"});
            store.handle(site, socket, Request::parse(&request.to_string()).unwrap(), 1)
        };
        let mut expected = store.load().unwrap().unwrap();
        store.connection.execute_batch("CREATE TEMP TRIGGER no_replay BEFORE INSERT ON domain_room
            BEGIN SELECT RAISE(ABORT,'room upsert'); END;").unwrap();
        let effect = rename(&mut store, &mut site, " Friends ");
        assert!(effect.checkpoint.is_none());
        expected.state.header.name = "Friends".into();
        assert!(store.load().unwrap().unwrap() == expected);

        // Until the directory is repaired, the next edit has to save both changes together.
        let mut summary = site.channel.remote["new"].summary().clone();
        summary.name = "Updated".into();
        site.channel.remote.insert("new".into(), crate::remote::RemoteRoom::restored(summary.clone()));
        assert!(store.save_checkpoint(&site, &Checkpoint::HostedSummary("new".into())).is_err());
        let effects = rename(&mut store, &mut site, "Later");
        assert!(effects.checkpoint.is_none());
        assert!(matches!(effects.events.as_slice(), [(_, crate::wire::Event::Reply {
            result: crate::wire::ReplyResult::Error { code }, ..
        })] if code == "storage_failed"));
        assert!(store.header_pending.get());
        assert!(store.load().unwrap().unwrap() == expected);
        expected.state.header.hosted_rooms.get_mut("new").unwrap().summary = summary;
        assert!(site.channel.export_header() == expected.state.header);

        store.connection.execute_batch("DROP TRIGGER no_replay").unwrap();
        let retry = rename(&mut store, &mut site, "Later");
        assert!(retry.checkpoint.is_none());
        assert!(!store.header_pending.get());
        expected.state.header.name = "Later".into();
        store.close().unwrap();
        let reopened = DomainStorage::open(&path).unwrap();
        assert!(reopened.load().unwrap().unwrap() == expected);
        reopened.close().unwrap();
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn deleting_one_room_does_not_upsert_the_remaining_directory() {
        for mode in [HostingMode::Lightweight, HostingMode::Hosted] {
            let path = std::env::temp_dir().join(format!("piik-delete-{}.sqlite", Uuid::new_v4()));
            previous_directory(&path, mode);
            let (mut store, site) = DomainStorage::open_for_host(&path, |_| Ok(()), vec![]).unwrap();
            let mut site = site.unwrap();
            let socket = Uuid::new_v4();
            let join = json!({"type":"join","name":"Owner","ownerKey":"retained-owner",
                "major":crate::PRODUCT_VERSION.major,"minor":crate::PRODUCT_VERSION.minor});
            store.handle(&mut site, socket, Request::parse(&join.to_string()).unwrap(), 0);
            let before = store.load().unwrap().unwrap();
            let delete = |store: &mut DomainStorage, site: &mut Authority, id: &str| {
                let request = json!({"type":"delete_room","roomId":id,"deleteData":false,"requestId":"delete"});
                store.handle(site, socket, Request::parse(&request.to_string()).unwrap(), 1)
            };

            // A failed row deletion must also roll back any pending hosted deletion in the header.
            store.connection.execute_batch("CREATE TEMP TRIGGER fail_delete BEFORE DELETE ON domain_room
                BEGIN SELECT RAISE(ABORT,'held'); END;").unwrap();
            let mut effects = delete(&mut store, &mut site, "live");
            let checkpoint = effects.checkpoint.take().unwrap();
            assert!(store.save_checkpoint(&site, &checkpoint).is_err());
            let Checkpoint::Header(rollback) = checkpoint else { panic!("missing deletion rollback") };
            rollback.restore(&mut site, &mut effects, 1);
            assert!(matches!(effects.events.as_slice(), [(_, crate::wire::Event::Reply {
                result: crate::wire::ReplyResult::Error { code }, ..
            })] if code == "storage_failed"));
            assert!(site.channel.export_header() == before.state.header);
            assert!(store.load().unwrap().unwrap() == before);

            // BEFORE INSERT observes even an UPSERT whose WHERE would skip the UPDATE.
            store.connection.execute_batch("DROP TRIGGER fail_delete;
                CREATE TEMP TRIGGER no_replay BEFORE INSERT ON domain_room
                BEGIN SELECT RAISE(ABORT,'unrelated room upsert'); END;").unwrap();
            let effect = delete(&mut store, &mut site, "live");
            store.save_checkpoint(&site, &effect.checkpoint.unwrap()).unwrap();
            let mut expected = before;
            let removed = expected.state.header.hosted_rooms.remove("live").unwrap();
            if mode == HostingMode::Hosted {
                expected.state.header.pending_room_deletions.insert("live".into(), removed.summary.creator_id);
            }
            assert!(store.load().unwrap().unwrap() == expected);

            if mode == HostingMode::Hosted {
                site.finish_hosted_deletion("live");
                store.save_room_removal(&site, "live").unwrap();
                expected.state.header.pending_room_deletions.remove("live");
            } else {
                // A failed summary write forces the next deletion to repair the directory,
                // even when the deleted entry lives only in the header.
                assert!(store.save_checkpoint(&site, &Checkpoint::HostedSummary("new".into())).is_err());
                let revoke = |store: &mut DomainStorage, site: &mut Authority| {
                    let request = json!({"type":"revoke_room_restore","roomId":"former","requestId":"revoke"});
                    store.handle(site, socket, Request::parse(&request.to_string()).unwrap(), 2)
                };
                let mut failed = revoke(&mut store, &mut site);
                let pending = failed.checkpoint.take().unwrap();
                assert!(store.save_checkpoint(&site, &pending).is_err());
                let Checkpoint::Header(rollback) = pending else { panic!("missing restore grant rollback") };
                rollback.restore(&mut site, &mut failed, 2);
                assert!(matches!(failed.events.as_slice(), [(to, crate::wire::Event::Reply {
                    request_id, result: crate::wire::ReplyResult::Error { code }, ..
                })] if *to == socket && request_id == "revoke" && code == "storage_failed"));
                assert!(site.channel.export_header() == expected.state.header);
                assert!(store.load().unwrap().unwrap() == expected);
                store.connection.execute_batch("DROP TRIGGER no_replay").unwrap();
                let retried = revoke(&mut store, &mut site);
                store.save_checkpoint(&site, &retried.checkpoint.unwrap()).unwrap();
                assert!(retried.events.iter().any(|(to, event)| *to == socket && matches!(event,
                    crate::wire::Event::Reply { request_id, result: crate::wire::ReplyResult::Done, .. }
                        if request_id == "revoke")));
                assert!(!store.header_pending.get());
                expected.state.header.restorable_rooms.remove("former");
            }
            store.close().unwrap();
            let reopened = DomainStorage::open(&path).unwrap();
            assert!(reopened.load().unwrap().unwrap() == expected);
            reopened.close().unwrap();
            std::fs::remove_file(path).unwrap();
        }
    }

    #[test]
    fn directory_upgrade_and_portable_restore_preserve_the_same_authority() {
        for mode in [HostingMode::Lightweight, HostingMode::Hosted] {
            let path = std::env::temp_dir().join(format!("piik-directory-{}.sqlite", Uuid::new_v4()));
            let saved = previous_directory(&path, mode);
            let (store, migrated) = DomainStorage::open_for_host(&path, |_| Ok(()), vec![]).unwrap();
            assert_eq!(store.schema_version().unwrap(), DomainStorage::SCHEMA_VERSION);
            let site = migrated.unwrap();
            assert!(site.channel.export_header() == saved.state.header);
            let creator = saved.state.header.hosted_rooms["live"].summary.creator_id;
            assert!(!site.channel.identity.users.contains_key(&creator));
            assert!(site.channel.identity.summary(&creator).unwrap().unlisted);
            assert!(store.load().unwrap().unwrap() == saved);
            let archive = store.load().unwrap().unwrap().archive_metadata().unwrap();
            let copied = archive.into_metadata(saved.state.users.clone()).unwrap();
            assert!(copied == saved);
            drop(store);
            let mut store = DomainStorage::open(&path).unwrap();
            assert!(store.load().unwrap().as_ref() == Some(&saved));
            let mut empty = Authority::new("different-owner".into(), vec![]).unwrap();
            store.replace(&mut empty).unwrap();
            assert!(store.load().unwrap().unwrap() == empty.export_backup());
            store.replace(&mut copied.into_authority(vec![]).unwrap()).unwrap();
            assert!(store.load().unwrap().unwrap() == saved);
            drop(store);
            std::fs::remove_file(path).unwrap();
        }
    }

    #[test]
    fn interrupted_or_invalid_directory_upgrade_preserves_the_original_file() {
        let path = std::env::temp_dir().join(format!("piik-directory-{}.sqlite", Uuid::new_v4()));
        let saved = previous_directory(&path, HostingMode::Lightweight);
        let db = Connection::open(&path).unwrap();
        let intact: String = db.query_row("SELECT body FROM checkpoint", [], |r| r.get(0)).unwrap();
        for fault in ["write", "readback", "missing_creator", "invalid_installation", "future_field"] {
            match fault {
                "write" => db.execute_batch("CREATE TRIGGER fault AFTER UPDATE ON checkpoint
                    BEGIN SELECT RAISE(ABORT, 'unavailable'); END;").unwrap(),
                "readback" => db.execute_batch("CREATE TRIGGER fault AFTER UPDATE ON checkpoint
                    BEGIN UPDATE domain_user SET body=json_set(body,'$.name','Unexpected'); END;").unwrap(),
                _ => {
                    let mut body: Value = serde_json::from_str(&intact).unwrap();
                    let row = &mut body["state"]["hostedRooms"]["live"];
                    match fault {
                        "missing_creator" => row["summary"]["creatorId"] = json!(Uuid::new_v4()),
                        "invalid_installation" => row["installation"] = json!(Uuid::nil()),
                        _ => row["summary"]["futureField"] = json!(true),
                    }
                    db.execute(HEADER, [body.to_string()]).unwrap();
                }
            }
            let before = std::fs::read(&path).unwrap();
            assert!(DomainStorage::open(&path).is_err(), "{fault}");
            assert!(std::fs::read(&path).unwrap() == before, "{fault}");
            assert_eq!(db.pragma_query_value(None, "user_version", |row| row.get::<_, u32>(0)).unwrap(), 2);
            assert!(!db.table_exists(None, "domain_room").unwrap());
            db.execute_batch("DROP TRIGGER IF EXISTS fault").unwrap();
            db.execute(HEADER, [&intact]).unwrap();
        }
        drop(db);
        let (store, upgraded) = DomainStorage::open_for_host(&path, |_| Ok(()), vec![]).unwrap();
        assert!(upgraded.unwrap().channel.export_header() == saved.state.header);
        assert!(store.load().unwrap().unwrap() == saved);
        drop(store);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn load_refuses_incomplete_policy_and_unknown_directory_fields_without_rewriting() {
        let store = DomainStorage::open(Path::new(":memory:")).unwrap();
        let authority = Authority::new("owner".into(), vec![]).unwrap();
        let mut header = serde_json::to_value(authority.export_backup()).unwrap();
        let state = &mut header["state"];
        state["roomCreationPolicy"] = json!("owner_only");
        state["hostingMode"] = json!("hosted");
        state["askUnnamedMemberName"] = json!(true);
        let room = json!({"installation":null, "summary":{
            "id":"studio", "name":"Studio", "icon":"couch", "creatorId":state["ownerId"],
            "access":"private", "hidden":true, "hasPassword":false, "voiceBitrate":64000, "relayCapacity":2
        }});
        store.connection.execute(HEADER, [header.to_string()]).unwrap();
        store.connection.execute(ROOM, ("studio", room.to_string())).unwrap();
        let mut combined = header.clone();
        combined["state"]["hostedRooms"]["studio"] = room.clone();
        assert_eq!(serde_json::to_value(store.load().unwrap().unwrap()).unwrap(), combined);
        for field in ["roomCreationPolicy", "hostingMode", "askUnnamedMemberName", "futurePolicy", "embeddedRoom"] {
            let mut invalid = header.clone();
            let state = &mut invalid["state"];
            match field {
                "futurePolicy" => state[field] = json!(true),
                "embeddedRoom" => state["hostedRooms"]["studio"] = room.clone(),
                _ => { state.as_object_mut().unwrap().remove(field).unwrap(); }
            }
            let body = invalid.to_string();
            store.connection.execute(HEADER, [&body]).unwrap();
            assert_eq!(store.load().err().unwrap().to_string(), "unsupported_domain_checkpoint", "{field}");
            let retained: String = store.connection.query_row("SELECT body FROM checkpoint", [], |row| row.get(0)).unwrap();
            assert_eq!(retained, body);
        }
        store.connection.execute(HEADER, [header.to_string()]).unwrap();
        for field in ["futureRoomPolicy", "missingInstallation", "wrongId"] {
            let mut invalid = room.clone();
            match field {
                "missingInstallation" => { invalid.as_object_mut().unwrap().remove("installation"); }
                "wrongId" => invalid["summary"]["id"] = json!("other"),
                _ => invalid["summary"][field] = json!(true),
            }
            let body = invalid.to_string();
            store.connection.execute(ROOM, ("studio", &body)).unwrap();
            let error = store.load().err().unwrap().to_string();
            assert_eq!(error, if field == "wrongId" { "invalid_storage_schema" } else { "unsupported_domain_checkpoint" });
            let retained: String = store.connection.query_row("SELECT body FROM domain_room", [], |row| row.get(0)).unwrap();
            assert_eq!(retained, body);
        }
        store.connection.execute("DELETE FROM checkpoint", []).unwrap();
        assert_eq!(store.load().err().unwrap().to_string(), "invalid_storage_schema");
    }

    #[test]
    fn profile_edit_commits_one_member_before_publishing_the_change() {
        use crate::wire::{Event, ReplyResult};
        let mut store = DomainStorage::open(Path::new(":memory:")).unwrap();
        let mut site = Authority::new("owner".into(), vec![]).unwrap();
        store.save_header(&site).unwrap();
        let socket = Uuid::new_v4();
        let join = json!({"type":"join", "name":"Before", "major":crate::PRODUCT_VERSION.major,
            "minor":crate::PRODUCT_VERSION.minor});
        store.handle(&mut site, socket, Request::parse(&join.to_string()).unwrap(), 0);
        let edit = || Request::parse(r#"{"type":"set_profile","requestId":"edit","name":"After"}"#).unwrap();
        let saved_name = |store: &DomainStorage| store.load().unwrap().unwrap().state.users[0].name.clone();
        assert_eq!(saved_name(&store), "Before");
        store.connection.execute_batch("CREATE TRIGGER fail BEFORE UPDATE ON domain_user
            BEGIN SELECT RAISE(ABORT, 'held'); END;").unwrap();
        let failed = store.handle(&mut site, socket, edit(), 1);
        assert!(failed.checkpoint.is_none());
        assert!(matches!(failed.events.as_slice(), [(to, Event::Reply { request_id, result: ReplyResult::Error { code }, .. })]
            if *to == socket && request_id == "edit" && code == "storage_failed"));
        assert_eq!(site.export_state().users[0].name, "Before");
        assert_eq!(saved_name(&store), "Before");
        store.connection.execute_batch("DROP TRIGGER fail").unwrap();
        let done = store.handle(&mut site, socket, edit(), 2);
        assert!(done.checkpoint.is_none());
        assert!(matches!(done.events.as_slice(), [(_, Event::State { state }), (_, Event::Reply { result: ReplyResult::Done, .. })]
            if state.users[0].name == "After"));
        assert_eq!(saved_name(&store), "After");
        let writes = store.connection.total_changes();
        let same = store.handle(&mut site, socket, edit(), 3);
        assert!(matches!(same.events.as_slice(), [(_, Event::Reply { result: ReplyResult::Done, .. })]));
        assert_eq!(store.connection.total_changes(), writes);
    }

    #[test]
    fn save_user_persists_target_unlisted_and_relisted_state_across_reload() {
        use crate::wire::{Event, Request};
        let mut store = DomainStorage::open(Path::new(":memory:")).unwrap();
        let mut authority = Authority::new("owner".into(), vec![]).unwrap();
        let owner_conn = Uuid::new_v4();
        let guest_conn = Uuid::new_v4();
        let join = |authority: &mut Authority, store: &mut DomainStorage, conn: Uuid, body: Value, now: u64| {
            let mut req = body;
            req["major"] = json!(crate::PRODUCT_VERSION.major);
            req["minor"] = json!(crate::PRODUCT_VERSION.minor);
            let mut fx = authority.handle(conn, Request::parse_first(&req.to_string()).ok().unwrap(), now);
            if let Some(checkpoint @ Checkpoint::User(..)) = fx.checkpoint.take() {
                store.save_checkpoint(authority, &checkpoint).unwrap();
            }
            fx.events.into_iter().find_map(|(to, ev)| match ev {
                Event::Welcome { self_profile, credential, .. } if to == conn => Some((self_profile.id, credential)),
                _ => None,
            }).unwrap()
        };
        let (_, _) = join(&mut authority, &mut store, owner_conn, json!({"type":"join","name":"Owner","ownerKey":"owner"}), 0);
        let (guest_id, guest_cred) = join(&mut authority, &mut store, guest_conn, json!({"type":"join","name":"Friend"}), 0);
        authority.disconnect(guest_conn, 100);
        let mut hide_fx = authority.handle(
            owner_conn,
            Request::parse(&json!({"type":"hide_offline_member","userId":guest_id,"requestId":"h"}).to_string()).unwrap(),
            25_000,
        );
        let Some(crate::Checkpoint::User(saved_id, _)) = hide_fx.checkpoint.take() else {
            panic!("missing user checkpoint");
        };
        assert_eq!(saved_id, guest_id);
        store.save_user(&authority, saved_id).unwrap();

        let reloaded = store.load().unwrap().unwrap().into_authority(vec![]).unwrap();
        assert!(reloaded.export_state().users.iter().find(|u| u.id == guest_id).unwrap().unlisted);

        let return_conn = Uuid::new_v4();
        let (returned_id, _) = join(&mut authority, &mut store, return_conn, json!({"type":"join","name":"","credential":guest_cred}), 26_000);
        assert_eq!(returned_id, guest_id);
        let reloaded_after = store.load().unwrap().unwrap().into_authority(vec![]).unwrap();
        assert!(!reloaded_after.export_state().users.iter().find(|u| u.id == guest_id).unwrap().unlisted);
    }

    #[test]
    fn domain_storage_uses_wal_full_and_preserves_future_version_and_rejected_mode_bytes() {
        let dir = std::env::temp_dir().join(format!("piik-domain-wal-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();

        // 1. Fresh file-backed DomainStorage enables WAL, synchronous=FULL, foreign_keys=ON,
        //    secure_delete=ON, and shared BUSY_TIMEOUT.
        let live_path = dir.join("channel.sqlite");
        let store = DomainStorage::open(&live_path).unwrap();
        let journal: String = store
            .connection
            .pragma_query_value(None, "journal_mode", |row| row.get(0))
            .unwrap();
        let sync_mode: i64 = store
            .connection
            .pragma_query_value(None, "synchronous", |row| row.get(0))
            .unwrap();
        let fk: i64 = store
            .connection
            .pragma_query_value(None, "foreign_keys", |row| row.get(0))
            .unwrap();
        let secure_delete: i64 = store
            .connection
            .pragma_query_value(None, "secure_delete", |row| row.get(0))
            .unwrap();
        let busy_ms: i64 = store
            .connection
            .pragma_query_value(None, "busy_timeout", |row| row.get(0))
            .unwrap();
        assert_eq!(journal.to_ascii_lowercase(), "wal");
        assert_eq!(sync_mode, 2, "PRAGMA synchronous must be FULL (2)");
        assert_eq!(fk, 1);
        assert_eq!(secure_delete, 1);
        assert_eq!(busy_ms, crate::storage::sqlite::BUSY_TIMEOUT.as_millis() as i64);
        store.close().unwrap();

        // 2. Future schema version must be rejected without mutating page 1 (no WAL switch).
        let future_path = dir.join("future.sqlite");
        let future_db = Connection::open(&future_path).unwrap();
        future_db
            .execute_batch(&format!(
                "PRAGMA journal_mode = DELETE; PRAGMA user_version = {}; CREATE TABLE future_data(x INT);",
                DomainStorage::SCHEMA_VERSION + 1
            ))
            .unwrap();
        drop(future_db);
        let future_before = std::fs::read(&future_path).unwrap();
        let err = DomainStorage::open(&future_path)
            .err()
            .expect("future schema version must be rejected");
        assert!(err.to_string().contains("unsupported_storage_version"), "got: {err}");
        assert_eq!(
            std::fs::read(&future_path).unwrap(),
            future_before,
            "future-version database bytes must remain untouched"
        );

        // 3. Rejected hosting mode on a DELETE-mode v2 database must leave file bytes untouched.
        let rejected_path = dir.join("rejected.sqlite");
        let _saved = previous_directory(&rejected_path, HostingMode::Hosted);
        let rejected_before = std::fs::read(&rejected_path).unwrap();
        let err = DomainStorage::open_for_host(
            &rejected_path,
            |mode| if mode == HostingMode::Hosted { Err("hosted_channel_requires_server") } else { Ok(()) },
            vec![],
        )
        .err()
        .expect("incompatible hosting mode must be rejected");
        assert!(err.to_string().contains("hosted_channel_requires_server"), "got: {err}");
        assert_eq!(
            std::fs::read(&rejected_path).unwrap(),
            rejected_before,
            "rejected hosting mode must not switch journal mode or mutate page 1"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn domain_replace_truncates_wal_and_busy_close_preserves_latest_commit() {
        use crate::wire::{Event, Request};
        use rusqlite::OpenFlags;

        let dir = std::env::temp_dir().join(format!("piik-domain-close-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("channel.sqlite");
        let mut wal_os = path.as_os_str().to_os_string();
        wal_os.push("-wal");
        let wal_path = std::path::PathBuf::from(wal_os);

        let mut store = DomainStorage::open(&path).unwrap();
        let mut initial = Authority::new("owner-a".into(), vec![]).unwrap();
        store.replace(&mut initial).unwrap();
        assert_eq!(
            std::fs::metadata(&wal_path).map(|m| m.len()).unwrap_or(0),
            0,
            "replace() must post-commit truncate WAL to scrub replaced credentials"
        );

        // Admit owner and commit first member, then pin a read-only WAL snapshot.
        let mut authority = store.load().unwrap().unwrap().into_authority(vec![]).unwrap();
        let owner_conn = Uuid::new_v4();
        let join_owner = Request::parse_first(
            &json!({
                "type":"join","name":"Owner","ownerKey":"owner-a",
                "major":crate::PRODUCT_VERSION.major,"minor":crate::PRODUCT_VERSION.minor
            })
            .to_string(),
        )
        .ok()
        .unwrap();
        let _ = store.handle(&mut authority, owner_conn, join_owner, 0);

        let reader = crate::storage::sqlite::open_canonical(
            &path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .unwrap();
        reader
            .execute_batch("BEGIN DEFERRED; SELECT count(*) FROM domain_user;")
            .unwrap();

        // Admit a guest AFTER the snapshot so the new user row lives in `-wal`.
        let guest_conn = Uuid::new_v4();
        let join_guest = Request::parse_first(
            &json!({
                "type":"join","name":"AfterSnapshot",
                "major":crate::PRODUCT_VERSION.major,"minor":crate::PRODUCT_VERSION.minor
            })
            .to_string(),
        )
        .ok()
        .unwrap();
        let fx = store.handle(&mut authority, guest_conn, join_guest, 1);
        let guest_cred = fx
            .events
            .into_iter()
            .find_map(|(_, ev)| match ev {
                Event::Welcome { credential, .. } => Some(credential),
                _ => None,
            })
            .expect("guest admitted");

        let err = store
            .close()
            .expect_err("close() must report wal_checkpoint_busy while a reader pins WAL");
        assert!(err.to_string().contains("wal_checkpoint_busy"), "got: {err}");
        assert!(path.exists());
        assert!(wal_path.exists() && std::fs::metadata(&wal_path).unwrap().len() > 0);

        reader.execute_batch("COMMIT;").unwrap();
        drop(reader);

        // Reopen recovers the post-snapshot commit cleanly and truncates WAL on close.
        let (reopened, _) = DomainStorage::open_for_host(&path, |_| Ok(()), vec![]).unwrap();
        assert_eq!(
            reopened.user_for_credential(&guest_cred).unwrap().unwrap().name,
            "AfterSnapshot"
        );
        reopened.close().unwrap();
        assert_eq!(
            std::fs::metadata(&wal_path).map(|m| m.len()).unwrap_or(0),
            0,
            "WAL must truncate once reader releases snapshot"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
