use crate::{access::digest, wire::SnapshotForm};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::ops::Bound::{Excluded, Unbounded};
use unicode_normalization::UnicodeNormalization;
use uuid::Uuid;

pub const RECOVERY_MS: u64 = 20_000;
pub const PROFILE_PAGE_SIZE: usize = 32;
pub(crate) type ProfilePage = (Vec<crate::wire::UserInfo>, usize, Option<Uuid>);
/// A member name, and so the longest profile query that can match one.
pub const MEMBER_NAME_UTF16_LIMIT: usize = 40;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct User {
    pub id: Uuid,
    pub name: String,
    pub avatar: Option<String>,
    pub version: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unlisted: bool,
    #[serde(skip)]
    credential: [u8; 32],
}

impl User {
    // A stored JSON row passes through wire::avatar during deserialization.
    // Keep JSON failures separate from invalid identity fields.
    #[cfg(feature = "sqlite")]
    pub(crate) fn from_stored_json(body: &str) -> serde_json::Result<Result<Self, &'static str>> {
        let user: StoredUser = serde_json::from_str(body)?;
        Ok(user.validate_id_and_name().map(|()| Self::from_validated(user)))
    }

    fn from_validated(user: StoredUser) -> Self {
        Self {
            version: profile_version(&user.name, &user.avatar),
            id: user.id,
            name: user.name,
            avatar: user.avatar,
            unlisted: user.unlisted,
            credential: user.credential,
        }
    }

    pub(crate) fn stored(&self) -> StoredUser {
        StoredUser {
            id: self.id,
            name: self.name.clone(),
            avatar: self.avatar.clone(),
            credential: self.credential,
            unlisted: self.unlisted,
        }
    }

    pub fn summary(&self) -> crate::wire::UserSummary {
        crate::wire::UserSummary {
            id: self.id,
            name: self.name.clone(),
            version: self.version.clone(),
            unlisted: self.unlisted,
        }
    }
    pub fn profile(&self) -> crate::wire::UserInfo {
        self.profile_with(self.avatar.clone())
    }
    fn profile_with(&self, avatar: Option<String>) -> crate::wire::UserInfo {
        crate::wire::UserInfo {
            id: self.id,
            name: self.name.clone(),
            avatar,
            version: self.version.clone(),
        }
    }
    fn into_profile(self) -> crate::wire::UserInfo {
        crate::wire::UserInfo {
            id: self.id,
            name: self.name,
            avatar: self.avatar,
            version: self.version,
        }
    }
    fn changes_profile(&self, name: Option<&str>, avatar: Option<&Option<String>>) -> bool {
        name.is_some_and(|name| name.trim() != self.name)
            || avatar.is_some_and(|avatar| avatar != &self.avatar)
    }

    pub fn set_profile(
        &mut self,
        name: Option<String>,
        avatar: Option<Option<String>>,
    ) -> Result<bool, &'static str> {
        if !self.changes_profile(name.as_deref(), avatar.as_ref()) {
            return Ok(false);
        }
        if let Some(name) = name {
            let name = name.trim();
            if !valid_member_name(name) {
                return Err("invalid_name");
            }
            self.name = name.to_owned();
        }
        if let Some(avatar) = avatar {
            self.avatar = avatar;
        }
        self.version = profile_version(&self.name, &self.avatar);
        Ok(true)
    }
}

pub fn valid_member_name(name: &str) -> bool {
    name == name.trim() && name.encode_utf16().count() <= MEMBER_NAME_UTF16_LIMIT
}

fn profile_version(name: &str, avatar: &Option<String>) -> String {
    let encoded = serde_json::to_vec(&(name, avatar)).expect("profile JSON");
    format!("{:x}", Sha256::digest(encoded))
}

#[derive(Clone, Copy, Default)]
pub(crate) struct PeerCapabilities {
    pub can_page_room_removals: bool,
    pub can_use_peer_transport: bool,
    pub can_prepare_udp: bool,
    pub can_receive_video_layers: bool,
    pub can_forward_strict_video: bool,
    pub can_receive_large_h264: bool,
}

#[derive(Clone)]
pub struct Session {
    pub id: Uuid,
    pub user_id: Uuid,
    pub connection: Option<Uuid>,
    pub snapshot_form: SnapshotForm,
    pub version: crate::ProductVersion,
    pub disconnected_at: Option<u64>,
    pub capabilities: PeerCapabilities,
    pub helper_session_id: Option<Uuid>,
    pub(crate) app_forwarding_limit: Option<Option<u32>>,
    pub(crate) app_forwarding_seq: u64,
}

impl Session {
    fn expired(&self, now: u64, witnessed: &BTreeSet<Uuid>) -> bool {
        self.disconnected_at.is_some_and(|at| now.saturating_sub(at) >= RECOVERY_MS)
            && !witnessed.contains(&self.id)
    }
}

#[derive(Clone)]
pub struct Identity {
    pub users: BTreeMap<Uuid, User>,
    pub sessions: BTreeMap<Uuid, Session>,
    // Older backups can contain equal digests. Preserve the first user in UUID order.
    credentials: BTreeSet<([u8; 32], Uuid)>,
    listed: usize,
    // Persistent hosts count the whole directory, including hidden and nonresident records.
    directory_size: Option<usize>,
    // Offline creators and manager-visible grants need no avatar or credential in snapshots.
    summaries: BTreeMap<Uuid, crate::wire::UserSummary>,
    connections: HashMap<Uuid, Uuid>,
    pub owner_key: String,
    pub owner_id: Uuid,
}

pub struct Admission<'a> {
    pub snapshot_form: SnapshotForm,
    pub version: crate::ProductVersion,
    pub capabilities: PeerCapabilities,
    pub credential: Option<&'a str>,
    pub owner_key: Option<&'a str>,
    pub resume: Option<&'a str>,
    pub name: &'a str,
    pub avatar: Option<&'a str>,
    pub app_forwarding_limit: Option<Option<u32>>,
    pub app_forwarding_seq: u64,
}

#[derive(Clone)]
pub struct Admitted {
    pub session_id: Uuid,
    pub credential: String,
    pub replaced_connection: Option<Uuid>,
    pub invalidate_projection: bool,
    pub relisted: bool,
}

pub(crate) struct AdmissionPlan {
    user_id: Uuid,
    credential: String,
    relisted: bool,
    pub change: Option<User>,
    loaded: Option<User>,
}

/// The authenticated user of an endpoint; room rights follow room ownership.
#[derive(Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Member {
    pub user_id: Uuid,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Endpoint {
    pub member: Member,
    pub connected: bool,
    pub can_use_peer_transport: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub can_forward_strict_video: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub helper_session_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub linked_forwarding_limit: Option<LinkedForwardingLimit>,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkedForwardingLimit {
    pub owner: Uuid,
    pub limit: Option<u32>,
}

impl Endpoint {
    pub fn online_peer(&self) -> bool {
        self.connected && self.can_use_peer_transport
    }
}

// Both directory backends walk listed members in UUID order and load just one page.
pub(crate) struct ProfileSelection<'a> {
    after: Option<Uuid>,
    query: &'a str,
    known_total: Option<usize>,
    total: usize,
    ids: Vec<Uuid>,
    more: bool,
}

impl<'a> ProfileSelection<'a> {
    fn new(after: Option<Uuid>, query: &'a str, total: Option<usize>) -> Self {
        let known_total = total.filter(|_| query.is_empty());
        Self { after, query, known_total, total: 0, ids: Vec::new(), more: false }
    }

    pub(crate) fn start(&self) -> Option<Uuid> {
        self.after.filter(|_| self.known_total.is_some())
    }

    // A search or scoped page counts matches on both sides of the cursor.
    pub(crate) fn consider(&mut self, id: Uuid, name: &str) -> bool {
        if !self.query.is_empty() && !name.nfc().collect::<String>().to_lowercase().contains(self.query) {
            return false;
        }
        self.total += 1;
        if self.after.is_some_and(|cursor| id <= cursor) { return false; }
        if self.ids.len() < PROFILE_PAGE_SIZE {
            self.ids.push(id);
        } else {
            self.more = true;
        }
        self.more && self.known_total.is_some()
    }
}

impl Identity {
    #[cfg(feature = "sqlite")]
    pub(crate) fn attach(&mut self, size: usize, listed: usize) {
        self.directory_size = Some(size);
        self.listed = listed;
    }

    pub(crate) fn persistent(&self) -> bool {
        self.directory_size.is_some()
    }

    pub(crate) fn complete(&self) -> bool {
        self.directory_size.is_none_or(|size| self.users.len() == size)
    }

    pub(crate) fn summary(&self, id: &Uuid) -> Option<crate::wire::UserSummary> {
        self.users.get(id).map(User::summary).or_else(|| self.summaries.get(id).cloned())
    }

    pub(crate) fn retain(&mut self, referenced: &BTreeSet<Uuid>) {
        let active: BTreeSet<_> = self.sessions.values().map(|session| session.user_id).collect();
        self.summaries.retain(|id, _| referenced.contains(id));
        self.users.retain(|id, user| {
            if *id == self.owner_id || active.contains(id) { return true; }
            if referenced.contains(id) { self.summaries.insert(*id, user.summary()); }
            self.credentials.remove(&(user.credential, *id));
            false
        });
    }

    pub(crate) fn knows(&self, id: &Uuid) -> bool {
        self.users.contains_key(id) || self.summaries.contains_key(id)
    }

    pub(crate) fn remember_summary(&mut self, summary: crate::wire::UserSummary) {
        self.summaries.insert(summary.id, summary);
    }

    pub fn listed_user_count(&self) -> usize {
        self.listed
    }

    pub(crate) fn unlist(&mut self, id: Uuid) {
        if let Some(user) = self.users.get_mut(&id) {
            if user.unlisted { return; }
            user.unlisted = true;
        } else if let Some(summary) = self.summaries.get_mut(&id) {
            summary.unlisted = true;
        }
        self.listed -= 1;
    }

    pub fn profiles(
        &self,
        ids: Option<&[Uuid]>,
        after: Option<Uuid>,
        query: Option<&str>,
        visible: Option<&BTreeSet<Uuid>>,
        store: Option<&dyn crate::Directory>,
        omitted_avatars: Option<&mut Vec<Uuid>>,
    ) -> Result<ProfilePage, &'static str> {
        // History, mentions and grants can name people outside today's directory.
        if let Some(ids) = ids {
            if ids.len() > PROFILE_PAGE_SIZE || after.is_some() || query.is_some() {
                return Err("invalid_profile_query");
            }
            let profiles = self.lookup(ids.iter().copied().collect::<BTreeSet<_>>(), store, omitted_avatars)?;
            let total = profiles.len();
            return Ok((profiles, total, None));
        }
        let query: String = query.unwrap_or("").trim().nfc().collect();
        if query.encode_utf16().count() > MEMBER_NAME_UTF16_LIMIT {
            return Err("invalid_profile_query");
        }
        let query = query.to_lowercase();
        let mut page = ProfileSelection::new(after, &query, visible.is_none().then_some(self.listed));
        if let Some(ids) = visible {
            // A manager's directory includes offline grants. Read only selected avatars.
            for id in ids {
                if let Some(user) = self.users.get(id) {
                    if !user.unlisted { page.consider(*id, &user.name); }
                } else if let Some(user) = self.summaries.get(id) {
                    if !user.unlisted { page.consider(*id, &user.name); }
                }
            }
        } else if let Some(store) = store {
            store.listed(&mut page)?;
        } else {
            let start = page.start().map_or(Unbounded, Excluded);
            for user in self.users.range((start, Unbounded)).map(|(_, user)| user).filter(|user| !user.unlisted) {
                if page.consider(user.id, &user.name) { break; }
            }
        }
        let next = page.ids.last().copied().filter(|_| page.more);
        let profiles = self.lookup(page.ids, store, omitted_avatars)?;
        Ok((profiles, page.known_total.unwrap_or(page.total), next))
    }

    fn lookup(
        &self, ids: impl IntoIterator<Item = Uuid>, store: Option<&dyn crate::Directory>,
        mut omitted_avatars: Option<&mut Vec<Uuid>>,
    ) -> Result<Vec<crate::wire::UserInfo>, &'static str> {
        let mut profiles = Vec::new();
        for id in ids {
            // Cold rows still need their full validation and version. Avoid
            // cloning the picture of a resident member just to discard it.
            let user = if let Some(user) = self.users.get(&id) {
                Cow::Borrowed(user)
            } else if let Some(store) = store {
                let Some(user) = store.member(id)? else { continue };
                Cow::Owned(user)
            } else { continue };
            profiles.push(match (user, &mut omitted_avatars) {
                (user, Some(omitted)) => {
                    if user.avatar.is_some() { omitted.push(user.id); }
                    user.profile_with(None)
                }
                (Cow::Borrowed(user), None) => user.profile(),
                (Cow::Owned(user), None) => user.into_profile(),
            });
        }
        Ok(profiles)
    }

    pub fn member(&self, user_id: Uuid) -> Result<Member, &'static str> {
        self.users.get(&user_id).ok_or("invalid_credential")?;
        Ok(Member { user_id })
    }

    pub fn endpoints(&self) -> BTreeMap<Uuid, Endpoint> {
        self.endpoints_for(|_| true)
    }

    pub fn endpoints_for(&self, include: impl Fn(&Session) -> bool) -> BTreeMap<Uuid, Endpoint> {
        self.sessions
            .values()
            .filter(|session| include(session))
            .map(|session| {
                (
                    session.id,
                    Endpoint {
                        member: self.member(session.user_id).expect("admitted session"),
                        connected: session.connection.is_some(),
                        can_use_peer_transport: session.capabilities.can_use_peer_transport,
                        can_forward_strict_video: session.capabilities.can_forward_strict_video,
                        helper_session_id: session.helper_session_id,
                        linked_forwarding_limit: None,
                    },
                )
            })
            .collect()
    }

    pub fn new(owner_key: String) -> Self {
        Self {
            users: BTreeMap::new(),
            sessions: BTreeMap::new(),
            credentials: BTreeSet::new(),
            listed: 0,
            directory_size: None,
            summaries: BTreeMap::new(),
            connections: HashMap::new(),
            owner_key,
            owner_id: Uuid::new_v4(),
        }
    }

    fn owner_credential(&self) -> String {
        let mut mac = Hmac::<Sha256>::new_from_slice(self.owner_key.as_bytes())
            .expect("HMAC accepts any key length");
        mac.update(self.owner_id.as_bytes());
        mac.finalize()
            .into_bytes()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect()
    }

    #[cfg(test)]
    pub fn admit(
        &mut self,
        witnessed: &BTreeSet<Uuid>,
        input: Admission<'_>,
        connection: Uuid,
        now: u64,
    ) -> Result<Admitted, &'static str> {
        self.admit_with(witnessed, input, connection, now, |_| Ok(()))
    }

    #[cfg(test)]
    fn admit_with(
        &mut self,
        witnessed: &BTreeSet<Uuid>,
        input: Admission<'_>,
        connection: Uuid,
        now: u64,
        store: impl FnOnce(&User) -> Result<(), &'static str>,
    ) -> Result<Admitted, &'static str> {
        let plan = self.prepare_admission(&input, None)?;
        if let Some(user) = &plan.change { store(user)?; }
        Ok(self.admit_prepared(witnessed, input, connection, now, plan))
    }

    pub(crate) fn prepare_admission(&self, input: &Admission<'_>, store: Option<&dyn crate::Directory>) -> Result<AdmissionPlan, &'static str> {
        let name = input.name.trim();
        if !valid_member_name(name) {
            return Err("invalid_name");
        }
        if input
            .avatar
            .is_some_and(|value| !crate::wire::valid_identity_image(value))
        {
            return Err("invalid_identity_image");
        }
        let mut loaded = None;
        let (user_id, credential, existing) = if let Some(key) = input.owner_key {
            if key != self.owner_key {
                return Err("invalid_owner_key");
            }
            (self.owner_id, self.owner_credential(), self.users.get(&self.owner_id))
        } else if let Some(value) = input.credential {
            // A nonresident UUID can precede a resident one with the same digest.
            let user = if let Some(store) = store {
                loaded = store.credential(value)?;
                loaded.as_ref()
            } else {
                self.credential_user(value)
            }.ok_or("invalid_credential")?;
            (user.id, value.to_owned(), Some(user))
        } else {
            (Uuid::new_v4(), Uuid::new_v4().to_string(), None)
        };
        let relisted = existing.is_some_and(|user| user.unlisted);
        let change = if let Some(user) = existing {
            let hash = if input.owner_key.is_some() { digest(&credential) } else { user.credential };
            (relisted || user.credential != hash).then(|| User {
                unlisted: false,
                credential: hash,
                ..user.clone()
            })
        } else {
            let avatar = input.avatar.map(str::to_owned);
            Some(User {
                id: user_id,
                name: name.to_owned(),
                version: profile_version(name, &avatar),
                avatar,
                unlisted: false,
                credential: digest(&credential),
            })
        };
        let loaded = loaded.filter(|_| !self.users.contains_key(&user_id));
        Ok(AdmissionPlan { user_id, credential, relisted, change, loaded })
    }

    pub(crate) fn admit_prepared(
        &mut self,
        witnessed: &BTreeSet<Uuid>,
        input: Admission<'_>,
        connection: Uuid,
        now: u64,
        plan: AdmissionPlan,
    ) -> Admitted {
        let AdmissionPlan { user_id, credential, relisted, change, loaded } = plan;
        if let Some(user) = loaded {
            self.summaries.remove(&user.id);
            self.credentials.insert((user.credential, user.id));
            self.users.insert(user.id, user);
        }
        if let Some(user) = change {
            let key = user.credential;
            self.listed += usize::from(!user.unlisted);
            if let Some(old) = self.users.insert(user_id, user) {
                self.listed -= usize::from(!old.unlisted);
                self.credentials.remove(&(old.credential, user_id));
            } else if let Some(size) = &mut self.directory_size {
                *size += 1;
            }
            self.credentials.insert((key, user_id));
        }
        let resumed = input
            .resume
            .and_then(|value| Uuid::parse_str(value).ok())
            .and_then(|token| {
                self.sessions
                    .get(&token)
                    .filter(|session| session.user_id == user_id && !session.expired(now, witnessed))
                    .map(|session| session.id)
            });
        let session_id = resumed.unwrap_or_else(Uuid::new_v4);
        let session = self.sessions.entry(session_id).or_insert_with(|| Session {
            id: session_id,
            user_id,
            connection: None,
            snapshot_form: input.snapshot_form,
            disconnected_at: None,
            version: input.version,
            capabilities: input.capabilities,
            helper_session_id: None,
            app_forwarding_limit: input.app_forwarding_limit,
            app_forwarding_seq: input.app_forwarding_seq,
        });

        session.version = input.version;
        let previous_limit = session.app_forwarding_limit;
        match input.app_forwarding_limit {
            Some(limit) => {
                if session.app_forwarding_limit.is_none() || input.app_forwarding_seq >= session.app_forwarding_seq {
                    session.app_forwarding_limit = Some(limit);
                    session.app_forwarding_seq = input.app_forwarding_seq;
                }
            }
            None => {
                session.app_forwarding_limit = None;
                session.app_forwarding_seq = 0;
            }
        }
        let peer_transport_withdrawn = session.capabilities.can_use_peer_transport
            && !input.capabilities.can_use_peer_transport;
        let strict_forwarding_withdrawn = session.capabilities.can_forward_strict_video
            && !input.capabilities.can_forward_strict_video;
        let relay_blocked = previous_limit != session.app_forwarding_limit
            && session.app_forwarding_limit == Some(Some(0));
        session.capabilities = input.capabilities;
        session.snapshot_form = input.snapshot_form;
        let replaced_connection = session.connection.replace(connection);
        if let Some(old) = replaced_connection {
            self.connections.remove(&old);
        }
        self.connections.insert(connection, session_id);
        session.disconnected_at = None;
        if peer_transport_withdrawn {
            for current in self.sessions.values_mut() {
                if current.id == session_id || current.helper_session_id == Some(session_id) {
                    current.helper_session_id = None;
                }
            }
        }
        Admitted {
            session_id,
            credential,
            replaced_connection,
            relisted,
            invalidate_projection: peer_transport_withdrawn || strict_forwarding_withdrawn || relay_blocked,
        }
    }

    pub fn user_for_credential(&self, credential: &str) -> Option<Uuid> {
        self.credential_user(credential).map(|user| user.id)
    }

    fn credential_user(&self, credential: &str) -> Option<&User> {
        if !self.complete() { return None; }
        let hash = digest(credential);
        let (_, id) = self.credentials.range((hash, Uuid::nil())..=(hash, Uuid::max())).next()?;
        self.users.get(id)
    }

    pub fn export_users(&self) -> Vec<StoredUser> {
        assert!(self.complete(), "use DomainStorage::load to export a persistent directory");
        self.users
            .values()
            .map(User::stored)
            .collect()
    }

    pub fn restore_users(
        &mut self,
        owner_id: Uuid,
        users: Vec<StoredUser>,
    ) -> Result<(), &'static str> {
        let mut restored = BTreeMap::new();
        for user in users {
            if user.id == owner_id && user.unlisted {
                return Err("invalid_state");
            }
            user.validate()?;
            let user = User::from_validated(user);
            if restored.insert(user.id, user).is_some() {
                return Err("invalid_state");
            }
        }
        self.owner_id = owner_id;
        self.credentials = restored.values().map(|u| (u.credential, u.id)).collect();
        self.listed = restored.values().filter(|u| !u.unlisted).count();
        self.users = restored;
        Ok(())
    }

    pub fn session_for_connection(&self, connection: Uuid) -> Option<Uuid> {
        self.connections.get(&connection).copied()
    }

    pub(crate) fn retire_session(&mut self, id: Uuid) -> Session {
        let session = self.sessions.remove(&id).expect("retiring an admitted session");
        if let Some(connection) = session.connection {
            self.connections.remove(&connection);
        }
        session
    }

    pub fn disconnect(&mut self, session_id: Uuid, connection: Uuid, now: u64) {
        if let Some(session) = self.sessions.get_mut(&session_id) {
            if session.connection == Some(connection) {
                self.connections.remove(&connection);
                session.connection = None;
                session.disconnected_at = Some(now);
            }
        }
    }

    pub fn expired(&self, now: u64, witnessed: &BTreeSet<Uuid>) -> Vec<Uuid> {
        self.sessions
            .values()
            .filter(|session| session.expired(now, witnessed))
            .map(|session| session.id)
            .collect()
    }
}

#[derive(Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StoredUser {
    pub id: Uuid,
    pub name: String,
    #[serde(deserialize_with = "crate::wire::avatar")]
    pub avatar: Option<String>,
    pub credential: [u8; 32],
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unlisted: bool,
}

impl StoredUser {
    fn validate_id_and_name(&self) -> Result<(), &'static str> {
        if self.id.is_nil() || !valid_member_name(&self.name) {
            return Err("invalid_state");
        }
        Ok(())
    }

    pub fn validate(&self) -> Result<(), &'static str> {
        self.validate_id_and_name()?;
        if self.avatar.as_deref().is_some_and(|image| !crate::wire::identity_image(image)) {
            return Err("invalid_state");
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn user(identity: &Identity, admitted: &Admitted) -> Uuid {
        identity.sessions[&admitted.session_id].user_id
    }
    fn input<'a>(
        key: Option<&'a str>,
        credential: Option<&'a str>,
        resume: Option<&'a str>,
    ) -> Admission<'a> {
        Admission {
            app_forwarding_limit: None,
            app_forwarding_seq: 0,
            version: crate::PRODUCT_VERSION,
            snapshot_form: Default::default(),
            capabilities: PeerCapabilities {
                can_use_peer_transport: true,
                ..PeerCapabilities::default()
            },
            owner_key: key,
            credential,
            resume,
            name: "Friend",
            avatar: None,
        }
    }

    #[test]
    fn join_avatar_applies_only_to_new_identities_and_validates_image_data() {
        let mut identity = Identity::new("owner".into());
        let valid_png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==";
        let second_png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
        let mut bad = input(None, None, None);
        bad.avatar = Some("https://example.invalid/avatar.png");
        assert_eq!(identity.admit(&BTreeSet::new(), bad, Uuid::new_v4(), 0).err(), Some("invalid_identity_image"));

        let mut fresh = input(None, None, None);
        fresh.name = "Ada";
        fresh.avatar = Some(valid_png);
        let first = identity.admit(&BTreeSet::new(), fresh, Uuid::new_v4(), 0).unwrap();
        let uid = user(&identity, &first);
        assert_eq!(identity.users[&uid].name, "Ada");
        assert_eq!(identity.users[&uid].avatar.as_deref(), Some(valid_png));

        // Returning with the saved credential keeps the saved channel profile intact.
        let mut returning = input(None, Some(&first.credential), None);
        returning.name = "Changed";
        returning.avatar = Some(second_png);
        let second = identity.admit_with(&BTreeSet::new(), returning, Uuid::new_v4(), 10, |_| {
            panic!("unchanged user")
        }).unwrap();
        assert!(!second.relisted);
        assert_eq!(user(&identity, &second), uid);
        assert_eq!(identity.users[&uid].name, "Ada");
        assert_eq!(identity.users[&uid].avatar.as_deref(), Some(valid_png));
    }

    #[test]
    fn admitted_endpoints_round_trip_through_large_room_frontiers() {
        use crate::{host::RoomProjection, routes::{Plan, RelayLimits}, RoomRuntime, RoomState};

        let mut identity = Identity::new("owner".into());
        let mut room = RoomRuntime::new(RoomState::new(
            "room".into(), "Friends".into(), Default::default(), identity.owner_id,
            crate::wire::RoomAccess::Public, false, None,
        ).unwrap());
        for count in 1..=258 {
            let admitted = identity.admit(
                &BTreeSet::new(), input(None, None, None), Uuid::new_v4(), 0,
            ).unwrap();
            room.browse(Member { user_id: user(&identity, &admitted) }, admitted.session_id, true).unwrap();
            if count < 257 { continue; }

            let endpoints = identity.endpoints();
            let ids: Vec<_> = endpoints.keys().copied().collect();
            let (source, viewer) = (ids[0], *ids.last().unwrap());
            let mut projection = room.projection(&endpoints, identity.owner_id);
            Plan::new(source).delivery_frontiers(
                &[viewer].into(), &[(ids[1], [ids[2]].into())].into(),
                &ids.iter().copied().collect(), &[(viewer, source)].into(),
                &RelayLimits::default(), &mut projection.delivery_frontiers,
            );
            assert_eq!(identity.users.len(), count);
            assert_eq!(projection.participant_session_ids, ids);
            let decoded: RoomProjection = serde_json::from_slice(&serde_json::to_vec(&projection).unwrap()).unwrap();
            assert!(decoded == projection);
            let frontier = &decoded.delivery_frontiers[0];
            assert!(frontier.crossings().any(|edge| edge == (source, viewer, true)));
        }
    }

    #[test]
    fn new_identity_store_failure_does_not_admit_a_user_or_session() {
        for key in [None, Some("owner")] {
            let mut identity = Identity::new("owner".into());
            let mut calls = 0;
            let failed = identity.admit_with(
                &BTreeSet::new(), input(key, None, None), Uuid::new_v4(), 0,
                |candidate| {
                    calls += 1;
                    assert!(!candidate.unlisted);
                    assert_eq!(candidate.name, "Friend");
                    Err("store_failed")
                },
            );
            assert_eq!(failed.err(), Some("store_failed"));
            assert_eq!(calls, 1);
            assert!(identity.users.is_empty());
            assert!(identity.sessions.is_empty());

            let admitted = identity.admit_with(
                &BTreeSet::new(), input(key, None, None), Uuid::new_v4(), 1,
                |_| { calls += 1; Ok(()) },
            ).unwrap();
            assert_eq!(calls, 2);
            assert!(!admitted.relisted);
            assert_eq!(identity.users.len(), 1);
            assert_eq!(identity.sessions.len(), 1);
            assert_eq!(identity.user_for_credential(&admitted.credential), Some(user(&identity, &admitted)));
        }
    }

    #[test]
    fn failed_relisting_keeps_the_saved_profile_hidden_and_the_session_untouched() {
        let mut identity = Identity::new("owner".into());
        let witnessed = BTreeSet::new();
        let connection = Uuid::new_v4();
        let first = identity.admit(&witnessed, input(None, None, None), connection, 0).unwrap();
        assert!(!first.relisted);
        let id = user(&identity, &first);
        identity.unlist(id);
        let resume = first.session_id.to_string();
        let returning = || input(None, Some(&first.credential), Some(&resume));
        let next = Uuid::new_v4();
        let failed = identity.admit_with(&witnessed, returning(), next, 1, |candidate| {
            assert_eq!(candidate.id, id);
            assert!(!candidate.unlisted);
            Err("store_failed")
        });
        assert_eq!(failed.err(), Some("store_failed"));
        assert!(identity.users[&id].unlisted);
        assert_eq!(identity.listed_user_count(), 0);
        assert_eq!(identity.session_for_connection(next), None);
        assert_eq!(identity.session_for_connection(connection), Some(first.session_id));
        assert_eq!(identity.sessions[&first.session_id].connection, Some(connection));

        let admitted = identity.admit(&witnessed, returning(), next, 2).unwrap();
        assert!(admitted.relisted);
        assert_eq!(admitted.replaced_connection, Some(connection));
        assert!(!identity.users[&id].unlisted);
        assert_eq!(identity.listed_user_count(), 1);
        assert_eq!(identity.session_for_connection(connection), None);
        assert_eq!(identity.session_for_connection(next), Some(first.session_id));
        identity.retire_session(first.session_id);
        assert_eq!(identity.session_for_connection(next), None);
    }

    #[test]
    fn owner_admission_only_saves_a_new_or_changed_personal_credential() {
        let mut identity = Identity::new("owner".into());
        let needs_save = |identity: &Identity| identity.prepare_admission(&input(Some("owner"), None, None), None).unwrap().change.is_some();
        assert!(needs_save(&identity));
        let owner = identity.admit(&BTreeSet::new(), input(Some("owner"), None, None), Uuid::new_v4(), 0).unwrap();
        assert!(!needs_save(&identity));

        let mut restored = identity.export_users();
        restored[0].credential = digest("former credential");
        identity.restore_users(identity.owner_id, restored).unwrap();
        assert!(needs_save(&identity));
        let failed = identity.admit_with(
            &BTreeSet::new(), input(Some("owner"), None, None), Uuid::new_v4(), 1,
            |candidate| {
                assert_eq!(candidate.credential, digest(&owner.credential));
                Err("store_failed")
            },
        );
        assert_eq!(failed.err(), Some("store_failed"));
        assert_eq!(identity.user_for_credential("former credential"), Some(identity.owner_id));
        assert_eq!(identity.sessions.len(), 1);
        let updated = identity.admit(&BTreeSet::new(), input(Some("owner"), None, None), Uuid::new_v4(), 2).unwrap();
        assert!(!updated.relisted);
        assert_eq!(identity.user_for_credential("former credential"), None);
        assert_eq!(identity.listed_user_count(), 1);
        assert_eq!(identity.user_for_credential(&owner.credential), Some(identity.owner_id));
        assert!(!needs_save(&identity));
        let unchanged = identity.admit_with(
            &BTreeSet::new(), input(Some("owner"), Some("invalid"), None), Uuid::new_v4(), 3,
            |_| panic!("unchanged owner must not be stored"),
        ).unwrap();
        assert_eq!(user(&identity, &unchanged), identity.owner_id);
        assert_eq!(unchanged.credential, owner.credential);
        assert!(!unchanged.relisted);
    }

    #[test]
    fn open_site_creates_distinct_users_but_credentials_and_page_sessions_are_independent() {
        let mut identity = Identity::new("owner".into());
        let first = identity
            .admit(&BTreeSet::new(), input(None, None, None), Uuid::new_v4(), 0)
            .unwrap();
        let second = identity
            .admit(&BTreeSet::new(), input(None, None, None), Uuid::new_v4(), 0)
            .unwrap();
        let page = identity
            .admit(
                &BTreeSet::new(),
                input(None, Some(&first.credential), None),
                Uuid::new_v4(),
                0,
            )
            .unwrap();
        assert_ne!(user(&identity, &first), user(&identity, &second));
        assert_eq!(user(&identity, &first), user(&identity, &page));
        assert_ne!(first.session_id, page.session_id);
        let foreign_resume = identity
            .admit(
                &BTreeSet::new(),
                input(
                    None,
                    Some(&first.credential),
                    Some(&second.session_id.to_string()),
                ),
                Uuid::new_v4(),
                0,
            )
            .unwrap();
        assert_ne!(foreign_resume.session_id, second.session_id);
        let owner = identity
            .admit(
                &BTreeSet::new(),
                input(Some("owner"), Some(&first.credential), None),
                Uuid::new_v4(),
                0,
            )
            .unwrap();
        assert_eq!(user(&identity, &owner), identity.owner_id);
        assert_ne!(user(&identity, &owner), user(&identity, &first));
        let users = identity.users.len();
        let sessions = identity.sessions.len();
        assert_eq!(
            identity
                .admit(&BTreeSet::new(), input(None, Some("invalid"), None), Uuid::new_v4(), 0)
                .err(),
            Some("invalid_credential")
        );
        assert_eq!(identity.users.len(), users);
        assert_eq!(identity.sessions.len(), sessions);
        assert_eq!(
            identity
                .admit(
                    &BTreeSet::new(),
                    input(Some("wrong-owner"), Some(&first.credential), None),
                    Uuid::new_v4(),
                    0
                )
                .err(),
            Some("invalid_owner_key")
        );
        let recovered_owner = identity
            .admit(
                &BTreeSet::new(),
                input(Some("owner"), Some("invalid"), None),
                Uuid::new_v4(),
                0,
            )
            .unwrap();
        assert_eq!(user(&identity, &recovered_owner), identity.owner_id);
        assert_eq!(identity.users.len(), users);
    }

    #[test]
    fn strict_forwarding_is_an_endpoint_promise_not_a_layer_or_version_check() {
        let mut identity = Identity::new("owner".into());
        let mut relay = input(None, None, None);
        relay.capabilities.can_forward_strict_video = true;
        let first = identity.admit(&BTreeSet::new(), relay, Uuid::new_v4(), 0).unwrap();
        let serialized = serde_json::to_value(&identity.endpoints()[&first.session_id]).unwrap();
        assert_eq!(serialized["canForwardStrictVideo"], true);
        let session = first.session_id.to_string();
        let mut older = input(None, Some(&first.credential), Some(&session));
        older.capabilities.can_receive_video_layers = true;
        let next = identity.admit(&BTreeSet::new(), older, Uuid::new_v4(), 1).unwrap();
        assert_eq!(next.session_id, first.session_id);
        assert!(next.invalidate_projection);
        let old = serde_json::to_value(&identity.endpoints()[&next.session_id]).unwrap();
        assert!(old.get("canForwardStrictVideo").is_none());
        assert!(!serde_json::from_value::<Endpoint>(old).unwrap().can_forward_strict_video);
    }

    #[test]
    fn session_replacement_fences_stale_close_and_recovery_cannot_extend_expiry() {
        let mut identity = Identity::new("owner".into());
        let first_connection = Uuid::new_v4();
        let second_connection = Uuid::new_v4();
        let first = identity
            .admit(&BTreeSet::new(), input(None, None, None), first_connection, 0)
            .unwrap();
        identity.disconnect(first.session_id, first_connection, 1_000);
        assert_eq!(identity.session_for_connection(first_connection), None);
        let next = identity
            .admit(
                &BTreeSet::new(),
                input(
                    None,
                    Some(&first.credential),
                    Some(&first.session_id.to_string()),
                ),
                second_connection,
                2_000,
            )
            .unwrap();
        assert_eq!(first.session_id, next.session_id);
        identity.disconnect(first.session_id, first_connection, 3_000);
        assert_eq!(
            identity.session_for_connection(second_connection),
            Some(first.session_id)
        );
        identity.disconnect(first.session_id, second_connection, 4_000);
        identity.disconnect(first.session_id, second_connection, 15_000);
        assert_eq!(identity.expired(24_000, &BTreeSet::new()), vec![first.session_id]);
        let fresh = identity
            .admit(
                &BTreeSet::new(),
                input(
                    None,
                    Some(&first.credential),
                    Some(&first.session_id.to_string()),
                ),
                Uuid::new_v4(),
                25_000,
            )
            .unwrap();
        assert_ne!(first.session_id, fresh.session_id);
    }

    #[test]
    fn returning_credential_preserves_user_across_the_unwitnessed_session_deadline() {
        for elapsed in [RECOVERY_MS - 1, RECOVERY_MS] {
            let mut identity = Identity::new("owner".into());
            let connection = Uuid::new_v4();
            let first = identity
                .admit(&BTreeSet::new(), input(None, None, None), connection, 0)
                .unwrap();
            identity.disconnect(first.session_id, connection, 1_000);
            let next = identity
                .admit(
                    &BTreeSet::new(),
                    input(None, Some(&first.credential), Some(&first.session_id.to_string())),
                    Uuid::new_v4(),
                    1_000 + elapsed,
                )
                .unwrap();
            assert_eq!(user(&identity, &next), user(&identity, &first));
            assert_eq!(next.session_id == first.session_id, elapsed < RECOVERY_MS);
        }
    }

    #[test]
    fn restoring_duplicate_digests_preserves_uuid_order_and_failed_import_is_atomic() {
        let mut identity = Identity::new("owner".into());
        let first = StoredUser {
            id: Uuid::from_u128(1),
            name: "owner".into(),
            avatar: None,
            credential: digest("shared"),
            unlisted: false,
        };
        let second = StoredUser { id: Uuid::max(), unlisted: true, ..first.clone() };
        let owner = first.id;
        identity.restore_users(owner, vec![second.clone(), first]).unwrap();
        assert_eq!(identity.user_for_credential("shared"), Some(owner));
        assert_eq!(identity.listed_user_count(), 1);
        let failed = identity.restore_users(Uuid::new_v4(), vec![second.clone(), second.clone()]);
        assert_eq!(failed, Err("invalid_state"));
        assert_eq!(identity.owner_id, owner);
        assert_eq!(identity.user_for_credential("shared"), Some(owner));
        assert_eq!(identity.listed_user_count(), 1);
        identity.admit(&BTreeSet::new(), input(Some("owner"), None, None), Uuid::new_v4(), 0).unwrap();
        assert_eq!(identity.user_for_credential("shared"), Some(second.id));
    }

    #[test]
    fn room_profile_pages_count_visible_matches_on_both_sides_of_the_cursor() {
        let mut identity = Identity::new("owner".into());
        let last = PROFILE_PAGE_SIZE as u128 + 4;
        let users = (1..=last).map(|n| StoredUser {
            id: Uuid::from_u128(n),
            name: if n == 2 { "other".into() } else { "Cafe\u{301}".into() },
            avatar: None,
            credential: digest(&n.to_string()),
            unlisted: n == 1,
        }).collect();
        identity.restore_users(identity.owner_id, users).unwrap();
        let visible = (0..last).map(Uuid::from_u128).collect();
        let page = |after| identity.profiles(None, after, Some(" CAF\u{c9} "), Some(&visible), None, None).unwrap();
        let (profiles, total, next) = page(None);
        assert_eq!(total, PROFILE_PAGE_SIZE + 1);
        assert_eq!(profiles.len(), PROFILE_PAGE_SIZE);
        assert_eq!(profiles[0].id, Uuid::from_u128(3));
        assert_eq!(next, Some(Uuid::from_u128(last - 2)));
        let (tail, count, cursor) = page(next);
        assert_eq!(count, total);
        assert_eq!(tail.len(), 1);
        assert_eq!(tail[0].id, Uuid::from_u128(last - 1));
        assert_eq!(cursor, None);
    }

    #[test]
    fn saved_users_restore_identity_and_credentials_without_roles() {
        let mut identity = Identity::new("owner".into());
        let owner = identity
            .admit(&BTreeSet::new(), input(Some("owner"), None, None), Uuid::new_v4(), 0)
            .unwrap();
        let friend = identity
            .admit(&BTreeSet::new(), input(None, None, None), Uuid::new_v4(), 0)
            .unwrap();
        let before = serde_json::to_value(identity.export_users()).unwrap();
        let mut restored = Identity::new("owner".into());
        restored
            .restore_users(
                user(&identity, &owner),
                serde_json::from_value(before.clone()).unwrap(),
            )
            .unwrap();
        assert_eq!(
            serde_json::to_value(restored.export_users()).unwrap(),
            before
        );
        assert_eq!(
            restored.user_for_credential(&owner.credential),
            Some(user(&identity, &owner))
        );
        assert_eq!(
            restored.user_for_credential(&friend.credential),
            Some(user(&identity, &friend))
        );
        assert_eq!(restored.owner_id, user(&identity, &owner));
        assert_ne!(restored.owner_id, user(&identity, &friend));
    }
}
