use super::{StorageDataError, StoreResult};
use crate::{
    backup::DomainMetadata, channel::{Channel, DirectoryRoom, DomainStateHeader, DurableState},
    identity::User, wire::Request, AdmissionWrite, Authority, Checkpoint, Effects,
};
use rusqlite::{Connection, OptionalExtension};
use std::cell::Cell;
use std::path::Path;
use uuid::Uuid;

const HEADER: &str = "INSERT INTO checkpoint(id,body) VALUES(1,?1)
    ON CONFLICT(id) DO UPDATE SET body=excluded.body WHERE checkpoint.body != excluded.body";
const USER: &str = "INSERT INTO domain_user(body) VALUES(?1)
    ON CONFLICT(id) DO UPDATE SET body=excluded.body";

pub struct DomainStorage {
    connection: Connection,
    // A room host can commit a new policy before the directory write fails.
    // Keep retrying the header until a write commits, even across reads.
    header_pending: Cell<bool>,
}

impl DomainStorage {
    pub const SCHEMA_VERSION: u32 = 2;

    pub fn schema_version(&self) -> StoreResult<u32> {
        Ok(self.connection.query_row("PRAGMA user_version", [], |row| row.get(0))?)
    }

    pub fn open(path: &Path) -> StoreResult<Self> {
        let result = Self::open_checked(path);
        match &result {
            Ok(_) => log::info!(target: "piik.app", "{}", serde_json::json!({"component":"storage","operation":"open","pathRole":"domain-store","outcome":"completed","schemaVersion":Self::SCHEMA_VERSION})),
            Err(error) => super::report_storage_error("open", "domain-store", error.as_ref()),
        }
        result
    }

    fn open_checked(path: &Path) -> StoreResult<Self> {
        let connection = super::open_connection(path, Default::default())?;
        connection.execute_batch("PRAGMA secure_delete=ON")?;
        let version: u32 = connection.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        match version {
            Self::SCHEMA_VERSION => {}
            0 => connection.execute_batch(&format!("BEGIN IMMEDIATE;
                CREATE TABLE checkpoint(id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL);
                CREATE TABLE domain_user(body TEXT NOT NULL, id TEXT AS (json_extract(body,'$.id')) UNIQUE NOT NULL);
                PRAGMA user_version={}; COMMIT;", Self::SCHEMA_VERSION))?,
            _ => {
                log::warn!(target: "piik.app", "{}", serde_json::json!({"component":"storage","operation":"open","pathRole":"domain-store","outcome":"failed","code":"unsupported_storage_version","schemaVersion":version,"supportedSchemaVersion":Self::SCHEMA_VERSION}));
                return Err(StorageDataError("unsupported_storage_version".into()).into());
            }
        }
        Ok(Self { connection, header_pending: Cell::new(true) })
    }

    pub fn load(&self) -> StoreResult<Option<DomainMetadata>> {
        let header: Option<String> = self
            .connection
            .query_row("SELECT body FROM checkpoint WHERE id=1", [], |row| {
                row.get(0)
            })
            .optional()?;
        let Some(header) = header else {
            let orphaned: bool = self.connection.query_row(
                "SELECT EXISTS(SELECT 1 FROM domain_user)",
                [],
                |row| row.get(0),
            )?;
            if orphaned {
                return Err(StorageDataError("invalid_storage_schema".into()).into());
            }
            return Ok(None);
        };
        let mut metadata: DomainMetadata = serde_json::from_str(&header)
            .map_err(|_| StorageDataError("unsupported_domain_checkpoint".into()))?;
        if !metadata.state.users.is_empty() {
            return Err(StorageDataError("invalid_storage_schema".into()).into());
        }
        let mut users = self
            .connection
            .prepare("SELECT body FROM domain_user ORDER BY id")?;
        for row in users.query_map([], |row| row.get::<_, String>(0))? {
            metadata.state.users.push(serde_json::from_str(&row?)?);
        }
        Ok(Some(metadata))
    }

    /// Save new identities and registrations before admitting their live endpoints.
    /// The caller still owns any post-command checkpoint in the returned effects.
    pub fn handle(&mut self, authority: &mut Authority, connection: Uuid, request: Request, now: u64) -> Effects {
        authority.handle_with(connection, request, now, Some(&mut |channel, change| {
            self.save_admission(channel, change).map_err(|error| {
                super::report_storage_error("save-checkpoint", "domain-store", error.as_ref());
                "storage_failed"
            })
        }))
    }

    fn save_admission(&mut self, channel: &Channel, change: AdmissionWrite<'_>) -> StoreResult<()> {
        match change {
            AdmissionWrite::User(user) => self.save_member(channel, user),
            AdmissionWrite::Room(room, installation) => {
                let mut header = channel.export_header();
                header.hosted_rooms.insert(room.id.clone(), DirectoryRoom {
                    summary: room.clone(), installation: Some(installation),
                });
                self.write_header(channel, header)
            }
        }
    }

    /// Apply checkpoints in order for a single authority. A failed site edit
    /// rolls back in memory, but a host's committed room policy cannot.
    pub fn save_checkpoint(&mut self, authority: &Authority, checkpoint: &Checkpoint) -> StoreResult<()> {
        match checkpoint {
            Checkpoint::User(id, _) => self.save_member(&authority.channel, &authority.channel.identity.users[id]),
            Checkpoint::Header(_) => self.save_header(authority),
            Checkpoint::HostedSummary => {
                self.header_pending.set(true);
                self.save_header(authority)
            }
        }
    }

    fn write_user(db: &Connection, user: &User) -> StoreResult<()> {
        db.execute(USER, [serde_json::to_string(&user.stored())?])?;
        Ok(())
    }

    fn save_member(&mut self, channel: &Channel, user: &User) -> StoreResult<()> {
        if self.header_pending.get() {
            self.save_with_header(channel, user)
        } else {
            Self::write_user(&self.connection, user)
        }
    }

    pub fn save_user(&mut self, authority: &Authority, user_id: Uuid) -> StoreResult<()> {
        self.save_with_header(&authority.channel, &authority.channel.identity.users[&user_id])
    }

    fn save_with_header(&mut self, channel: &Channel, user: &User) -> StoreResult<()> {
        let tx = self.connection.transaction()?;
        tx.execute(HEADER, [Self::encode_header(channel, channel.export_header())?])?;
        Self::write_user(&tx, user)?;
        tx.commit()?;
        self.header_pending.set(false);
        Ok(())
    }

    fn encode_header(channel: &Channel, header: DomainStateHeader) -> StoreResult<String> {
        let metadata = DomainMetadata {
            version: DomainMetadata::VERSION,
            state: DurableState {
                version: DurableState::VERSION,
                header,
                users: vec![],
            },
            owner_key: channel.identity.owner_key.clone(),
        };
        Ok(serde_json::to_string(&metadata)?)
    }

    pub fn save_header(&self, authority: &Authority) -> StoreResult<()> {
        self.write_header(&authority.channel, authority.channel.export_header())
    }

    fn write_header(&self, channel: &Channel, header: DomainStateHeader) -> StoreResult<()> {
        self.connection
            .execute(HEADER, [Self::encode_header(channel, header)?])?;
        self.header_pending.set(false);
        Ok(())
    }

    pub fn replace(&mut self, authority: &Authority) -> StoreResult<()> {
        let tx = self.connection.transaction()?;
        tx.execute(HEADER, [Self::encode_header(&authority.channel, authority.channel.export_header())?])?;
        tx.execute("DELETE FROM domain_user", [])?;
        {
            let mut insert = tx.prepare("INSERT INTO domain_user(body) VALUES(?1)")?;
            for user in authority.channel.identity.users.values() {
                insert.execute([serde_json::to_string(&user.stored())?])?;
            }
        }
        tx.commit()?;
        self.header_pending.set(false);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    #[test]
    fn load_refuses_incomplete_policy_and_unknown_directory_fields_without_rewriting() {
        let store = DomainStorage::open(Path::new(":memory:")).unwrap();
        let authority = Authority::new("owner".into(), vec![]).unwrap();
        let encoded = DomainStorage::encode_header(&authority.channel, authority.channel.export_header()).unwrap();
        let mut header: Value = serde_json::from_str(&encoded).unwrap();
        let state = &mut header["state"];
        state["roomCreationPolicy"] = json!("owner_only");
        state["hostingMode"] = json!("hosted");
        state["askUnnamedMemberName"] = json!(true);
        state["hostedRooms"]["studio"] = json!({"installation":null, "summary":{
            "id":"studio", "name":"Studio", "icon":"couch", "creatorId":state["ownerId"],
            "access":"private", "hidden":true, "hasPassword":false, "voiceBitrate":64000, "relayCapacity":2
        }});
        store.connection.execute(HEADER, [header.to_string()]).unwrap();
        assert_eq!(serde_json::to_value(store.load().unwrap().unwrap()).unwrap(), header);
        for field in ["roomCreationPolicy", "hostingMode", "askUnnamedMemberName", "futurePolicy", "futureRoomPolicy"] {
            let mut invalid = header.clone();
            let state = &mut invalid["state"];
            match field {
                "futurePolicy" => state[field] = json!(true),
                "futureRoomPolicy" => state["hostedRooms"]["studio"]["summary"][field] = json!(true),
                _ => { state.as_object_mut().unwrap().remove(field).unwrap(); }
            }
            let body = invalid.to_string();
            store.connection.execute(HEADER, [&body]).unwrap();
            assert_eq!(store.load().err().unwrap().to_string(), "unsupported_domain_checkpoint", "{field}");
            let retained: String = store.connection.query_row("SELECT body FROM checkpoint", [], |row| row.get(0)).unwrap();
            assert_eq!(retained, body);
        }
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
}
