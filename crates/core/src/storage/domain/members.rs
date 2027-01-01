//! Only the directory file owns the complete membership of a persistent channel.
#[cfg(test)]
mod tests;

use super::{DirectoryWrite, Authority, Channel, DomainMetadata, DomainStorage, StorageDataError, StoreResult, User};
use crate::{identity::ProfileSelection, Directory};
use rusqlite::{Connection, OptionalExtension};
use uuid::Uuid;

// Derived from the same JSON rows that previous versions read and write.
// The listed index also covers name searches without reading avatar pages.
pub(super) const INDEXES: &str = "
    CREATE INDEX IF NOT EXISTS domain_user_digest ON domain_user(json_extract(body,'$.credential'), id);
    CREATE INDEX IF NOT EXISTS domain_user_listed ON domain_user(id, json_extract(body,'$.name'))
        WHERE coalesce(json_extract(body,'$.unlisted'),0)=0;";
const BY_CREDENTIAL: &str = "SELECT body FROM domain_user
    WHERE json_extract(body,'$.credential')=?1 ORDER BY id LIMIT 1";
const LISTED: &str = "SELECT id,json_extract(body,'$.name') FROM domain_user INDEXED BY domain_user_listed
    WHERE coalesce(json_extract(body,'$.unlisted'),0)=0 AND id>?1 ORDER BY id";

fn read_error(error: Box<dyn std::error::Error + Send + Sync>) -> &'static str {
    crate::storage::report_storage_error("read-member", "domain-store", error.as_ref());
    "storage_failed"
}

fn decode(body: String) -> StoreResult<User> {
    User::from_stored(serde_json::from_str(&body)?)
        .map_err(|code| StorageDataError(code.into()).into())
}

fn by_id(db: &Connection, id: Uuid) -> StoreResult<Option<User>> {
    let body: Option<String> = db.prepare_cached("SELECT body FROM domain_user WHERE id=?1")?
        .query_row([id.to_string()], |row| row.get(0)).optional()?;
    body.map(decode).transpose()
}

impl DomainStorage {
    pub(super) fn open_authority(
        db: &Connection, saved: DomainMetadata, ice_servers: Vec<serde_json::Value>,
    ) -> StoreResult<Authority> {
        let (mut authority, state) = saved.into_parts(ice_servers).map_err(|code| StorageDataError(code.into()))?;
        let header = &state.header;
        // The owner's profile can be absent until the first admission. Creators
        // contribute only summaries. Deleted room records need only a valid key.
        let mut identity = crate::identity::Identity::new(authority.owner_admission_key().into());
        let owner = by_id(db, header.owner_id)?;
        identity.restore_users(header.owner_id, owner.into_iter().map(|user| user.stored()).collect())
            .map_err(|code| StorageDataError(code.into()))?;
        for id in header.hosted_rooms.values().map(|room| room.summary.creator_id) {
            if !identity.knows(&id) {
                let user = by_id(db, id)?.ok_or_else(|| StorageDataError("invalid_state".into()))?;
                identity.remember_summary(user.summary());
            }
        }
        let mut exists = db.prepare_cached("SELECT 1 FROM domain_user WHERE id=?1")?;
        let mut checked = std::collections::HashSet::new();
        for id in header.restorable_rooms.values().chain(header.pending_room_deletions.values()) {
            if !identity.knows(id) && checked.insert(*id) && !exists.exists([id.to_string()])? {
                return Err(StorageDataError("invalid_state".into()).into());
            }
        }
        let size = db.query_row("SELECT count(*) FROM domain_user", [], |row| row.get(0))?;
        let listed = db.query_row("SELECT count(*) FROM domain_user INDEXED BY domain_user_listed
            WHERE coalesce(json_extract(body,'$.unlisted'),0)=0", [], |row| row.get(0))?;
        identity.attach(size, listed);
        authority.channel.install_directory(state.version, state.header, identity).map_err(|code| StorageDataError(code.into()))?;
        Ok(authority)
    }

    pub(super) fn attach(authority: &mut Authority) {
        let identity = &mut authority.channel.identity;
        if identity.persistent() { return; }
        identity.attach(identity.users.len(), identity.listed_user_count());
        authority.channel.release_members();
    }

    pub fn user_for_credential(&self, credential: &str) -> StoreResult<Option<User>> {
        let digest = serde_json::to_string(&crate::access::digest(credential))?;
        let body = self.connection.prepare_cached(BY_CREDENTIAL)?
            .query_row([digest], |row| row.get(0)).optional()?;
        body.map(decode).transpose()
    }

    fn select_listed(&self, page: &mut ProfileSelection<'_>) -> StoreResult<()> {
        let mut statement = self.connection.prepare_cached(LISTED)?;
        let mut rows = statement.query([page.start().unwrap_or_default().to_string()])?;
        while let Some(row) = rows.next()? {
            let id = Uuid::parse_str(row.get_ref(0)?.as_str()?)?;
            if page.consider(id, row.get_ref(1)?.as_str()?) { break; }
        }
        Ok(())
    }
}

impl Directory for DomainStorage {
    fn save(&self, channel: &Channel, change: DirectoryWrite<'_>) -> Result<(), &'static str> {
        self.save_entry(channel, change).map_err(|error| {
            crate::storage::report_storage_error("save-checkpoint", "domain-store", error.as_ref());
            "storage_failed"
        })
    }

    fn member(&self, id: Uuid) -> Result<Option<User>, &'static str> {
        by_id(&self.connection, id).map_err(read_error)
    }

    fn credential(&self, value: &str) -> Result<Option<User>, &'static str> {
        self.user_for_credential(value).map_err(read_error)
    }

    fn listed(&self, page: &mut ProfileSelection<'_>) -> Result<(), &'static str> {
        self.select_listed(page).map_err(read_error)
    }
}
