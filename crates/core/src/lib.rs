//! Shared channel authority and room state for Browser, Native and Server adapters.
//!
//! The caller supplies connection identities and time, completes room-storage
//! effects, then delivers their events before admitting another command.
//! This core owns no sockets, queues, locks or timers.
//! Use a fresh connection UUID for each transport and Unix milliseconds for time.

mod access;
pub mod attachment;
pub mod backup;
pub mod byte_delivery;
mod channel;
mod connectivity;
pub mod conversation;
pub mod file_room;
pub mod forwarding;
pub mod history;
pub mod host;
mod identity;
pub mod input;
mod product_version;
pub use publication::{QUALITY_EVIDENCE_MS, SCREEN_PREPARE_MS};
pub use remote::ROOM_REQUEST_WAIT_MS;
mod publication;
mod remote;
mod room;
mod routes;
#[cfg(feature = "sqlite")]
pub mod storage;
#[cfg(feature = "sqlite")]
mod stored_room;
pub mod topology;
mod transport;
pub mod udp;
pub mod wire;
pub mod wire_images;

pub use access::{
    supports_audio_send_bitrate, RoomAppearance, RoomPermission, RoomState,
    DEFAULT_RELAY_CAPACITY, DEFAULT_VOICE_BITRATE, MAX_AUDIO_SEND_BITRATE, MIN_AUDIO_SEND_BITRATE,
    ACCESS_RETRY_MS, PASSWORD_UTF16_LIMIT,
};
pub use attachment::{AttachmentDescriptor, AttachmentLimits, ATTACHMENT_LIMITS};
pub use channel::{DomainStateHeader, DurableState};
pub use product_version::{ProductVersion, PRODUCT_VERSION};
pub use identity::{
    Endpoint, Member, User, MEMBER_NAME_UTF16_LIMIT, PROFILE_PAGE_SIZE, RECOVERY_MS,
};
pub use host::{RoomRecipient, RoomSnapshot};
pub use room::RoomRuntime;
#[cfg(feature = "sqlite")]
pub use stored_room::{RoomBackup, StoredRoomHost};

use channel::{Channel, HostSync};
use host::{RequestContext, RoomReply};
use identity::{Admission, PeerCapabilities};
use serde_json::Value;
use std::collections::BTreeSet;
use uuid::Uuid;
use wire::{Command, Event, ProfileId, ReplyResult, Request, SnapshotForm};

/// Events are addressed to physical connections, not reusable endpoint sessions.
/// Deliver events before closing the listed connections so leave can acknowledge.
#[derive(Default)]
pub struct Effects {
    pub events: Vec<(Uuid, Event)>,
    pub close: Vec<Uuid>,
    /// A member submitted a conversation request to its current room writer.
    pub conversation_to_writer: Option<(Uuid, Event)>,
    /// Save this change before delivering the command's effects.
    pub checkpoint: Option<Checkpoint>,
}

pub enum Checkpoint {
    User(Uuid, Rollback),
    Header(Rollback),
    /// The host already committed its policy. Its directory projection follows it.
    HostedSummary(String),
}

/// Validated directory entries that can be saved before publishing them.
/// Other edits keep their rollback.
#[cfg_attr(not(feature = "sqlite"), expect(dead_code, reason = "Only the SQLite adapter reads directory writes"))]
enum DirectoryWrite<'a> {
    Metadata { name: &'a str, icon: &'a wire::IdentityIcon, ask_unnamed_member_name: bool },
    User(&'a identity::User),
    Room(&'a host::RoomSummary, Uuid),
}

// A persistent host supplies both reads and writes from the same serialized turn.
// Without it, Identity owns the complete directory.
trait Directory {
    fn save(&self, channel: &Channel, change: DirectoryWrite<'_>) -> Result<(), &'static str>;
    fn member(&self, id: Uuid) -> Result<Option<User>, &'static str>;
    fn credential(&self, value: &str) -> Result<Option<User>, &'static str>;
    fn listed(&self, selection: &mut identity::ProfileSelection<'_>) -> Result<(), &'static str>;
}

pub struct Rollback {
    before: Box<Channel>,
    prior_events: usize,
    prior_closes: usize,
    connection: Uuid,
    request_id: Option<String>,
    deleted_room: Option<String>,
    room_data_deleted: bool,
    writer_request: Option<(Uuid, String)>,
}

impl Rollback {
    fn new(
        channel: &Channel,
        prior: &Effects,
        connection: Uuid,
        request_id: Option<String>,
        deleted_room: Option<&str>,
    ) -> Self {
        Self {
            before: Box::new(channel.clone()),
            prior_events: prior.events.len(),
            prior_closes: prior.close.len(),
            connection,
            request_id,
            deleted_room: deleted_room.map(str::to_owned),
            room_data_deleted: false,
            writer_request: None,
        }
    }

    /// Expiry preceded the command and its effects still belong to the restored state.
    pub fn restore(self, authority: &mut Authority, effects: &mut Effects, now: u64) {
        authority.channel = *self.before;
        effects.events.truncate(self.prior_events);
        effects.close.truncate(self.prior_closes);
        if let (Some(room), true) = (&self.deleted_room, self.room_data_deleted) {
            let retired = authority.failed_room_delete(room, now);
            effects.events.extend(retired.events);
            effects.close.extend(retired.close);
        }
        if let Some((writer, request)) = self.writer_request {
            Authority::error(writer, Some(request), "storage_failed", effects);
        }
        if self.room_data_deleted && self.request_id.is_none() { return; }
        effects.events.push((self.connection, Event::completion(
            self.request_id, self.deleted_room, ReplyResult::Error { code: "storage_failed".into() },
        )));
    }
}

impl Effects {
    fn done(&mut self, connection: Uuid, request_id: Option<String>) {
        if let Some(request_id) = request_id {
            self.events.push((connection, Event::Reply {
                request_id,
                room_id: None,
                result: ReplyResult::Done,
            }));
        }
    }

    fn room_error(&mut self, connection: Uuid, id: Option<String>, room: &str, code: &str) {
        self.events.push((connection, Event::completion(
            id, Some(room.into()), ReplyResult::Error { code: code.into() },
        )));
    }
}

/// Where the authority may prepare peer connections ahead of demand.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StandbyScope {
    #[default]
    Channel,
    Room,
    Activity,
}

#[derive(Clone)]
pub struct Authority {
    channel: Channel,
}

/// A server-assigned room identity tied to the creator's current connection.
pub struct RoomCreation {
    summary: host::RoomSummary,
    session: Uuid,
    connection: Uuid,
}

impl RoomCreation {
    pub fn summary(&self) -> &host::RoomSummary {
        &self.summary
    }
}

impl Authority {
    pub fn new(owner_key: String, ice_servers: Vec<Value>) -> Result<Self, &'static str> {
        if !wire::valid_id(&owner_key) {
            return Err("invalid_owner_key");
        }
        Ok(Self {
            channel: Channel::new(owner_key, ice_servers),
        })
    }

    #[cfg(test)]
    pub(crate) fn snapshot_for(&self, session_id: Uuid) -> wire::Snapshot {
        self.channel.snapshot(session_id)
    }

    /// Checkpoint an in-memory authority. Persistent hosts use DomainStorage::load
    /// to include the offline directory. Room data stays with its host.
    pub fn export_state(&self) -> DurableState {
        self.channel.export_state()
    }

    /// Restoring a directory cannot authorize an older copy of a room.
    /// An unknown copy needs the creator's explicit room restore.
    pub fn retain_room_storage_from(&mut self, current: &Self) -> Result<(), &'static str> {
        let same_channel = self.identity() == current.identity();
        // File deletion belongs to the volume. Never replay it from a portable archive
        // or lose track of an unfinished local deletion by installing an older directory.
        let pending = &current.channel.pending_room_deletions;
        if !pending.is_empty() && (!same_channel || self.hosting_mode() != wire::HostingMode::Hosted
            || pending.values().any(|creator| !self.channel.identity.users.contains_key(creator))) {
            return Err("room_busy");
        }
        self.channel.pending_room_deletions.clone_from(pending);
        self.channel.remote.retain(|id, _| !pending.contains_key(id));
        for (id, room) in &mut self.channel.remote {
            room.installation = current.channel.remote.get(id)
                .filter(|known| same_channel && known.summary().creator_id == room.summary().creator_id)
                .and_then(|known| known.installation);
        }
        Ok(())
    }

    pub fn room_creation_policy(&self) -> wire::RoomCreationPolicy {
        self.channel.room_creation_policy
    }

    /// Seed a newly opened domain before admitting its first connection.
    pub fn set_room_creation_policy(&mut self, policy: wire::RoomCreationPolicy) {
        self.channel.set_room_creation_policy(policy);
    }

    pub fn accept_room_installation(&mut self, creator: Uuid, room_id: &str, installation: Uuid, now: u64) -> Result<Effects, &'static str> {
        let (replies, change) = self.channel.accept_room_installation(None, creator, room_id, installation, now)?;
        let mut effects = Effects::default();
        for (room, reply) in replies { self.room_reply(&room, reply, &mut effects); }
        self.broadcast_host_state(room_id, change, &mut effects);
        Ok(effects)
    }

    pub fn has_online_rooms(&self) -> bool {
        self.channel.remote.keys().any(|id| self.channel.room_online(id))
    }

    pub fn hosting_mode(&self) -> wire::HostingMode {
        self.channel.hosting_mode
    }

    pub fn set_hosting_mode(&mut self, mode: wire::HostingMode) {
        self.channel.hosting_mode = mode;
    }

    pub fn set_room_writer(&mut self, writer: host::ServiceEndpoint) -> Result<(), &'static str> {
        if self.current_connection(writer.session_id) != Some(writer.connection_id) {
            return Err("hosting_unavailable");
        }
        self.channel.room_writer = Some(writer);
        Ok(())
    }

    /// First-launch seed creation is scoped to the embedding Server's assigned writer.
    /// Existing entries, including admitted but uninstalled rooms, are never reopened as reservations.
    pub fn reserve_bootstrap_rooms(&mut self, writer: host::ServiceEndpoint, seeds: &[(&str, &str)]) -> Result<(), &'static str> {
        if self.channel.room_writer != Some(writer) { return Err("hosting_unavailable"); }
        let owner = self.identity().1;
        for &(id, name) in seeds {
            if self.channel.remote.contains_key(id) { continue; }
            let policy = RoomState::new(id.into(), name.into(), Default::default(), owner, wire::RoomAccess::Public, false, None)?;
            self.channel.reserve_creation(&RoomCreation {
                summary: host::RoomSummary::from_policy(&policy), session: writer.session_id, connection: writer.connection_id,
            })?;
        }
        Ok(())
    }

    pub fn offline_hosted_creator(&self, id: &str) -> Option<Uuid> {
        if let Some(creator) = self.channel.pending_room_deletions.get(id) {
            return Some(*creator);
        }
        let room = self.channel.remote.get(id)?;
        (self.hosting_mode() == wire::HostingMode::Hosted
            && !room.is_reserved()
            && !self.channel.room_online(id))
        .then_some(room.summary().creator_id)
    }

    pub fn session_for_connection(&self, connection: Uuid) -> Option<Uuid> {
        self.channel.identity.session_for_connection(connection)
    }

    pub fn cancel_reservation(&mut self, session: Uuid, room_id: &str, effects: &mut Effects) {
        if self
            .channel
            .remote
            .get(room_id)
            .is_some_and(|room| room.reserved_by(session))
        {
            self.channel.remote.remove(room_id);
            self.announce_reservations(effects);
        }
    }

    // Unregistered rooms affect only the owner's inventory, not other members' views.
    fn announce_reservations(&mut self, effects: &mut Effects) {
        self.broadcast_state(|channel, session| {
            session.user_id == channel.identity.owner_id && matches!(session.snapshot_form, SnapshotForm::Full)
        }, effects);
    }

    /// The site's state again for every connected session, after whoever runs the site changed
    /// a fact it adds to that state.
    pub fn announce(&mut self) -> Effects {
        let mut effects = Effects::default();
        self.broadcast_state(|_, _| true, &mut effects);
        effects
    }

    /// The storage owner has confirmed that the retired room's records are gone.
    pub fn finish_hosted_deletion(&mut self, id: &str) -> Effects {
        let mut effects = Effects::default();
        if self.channel.pending_room_deletions.remove(id).is_some() {
            self.broadcast(None, &mut effects);
        }
        effects
    }

    /// Private hosting data for an in-memory domain. Persistent hosts use DomainStorage::load.
    pub fn export_backup(&self) -> backup::DomainMetadata {
        backup::DomainMetadata {
            version: backup::DomainMetadata::VERSION,
            state: self.export_state(),
            owner_key: self.channel.identity.owner_key.clone(),
        }
    }

    /// The local App/Server bootstrap uses the key owned by the opened domain.
    pub fn owner_admission_key(&self) -> &str {
        &self.channel.identity.owner_key
    }

    pub fn is_owner_credential(&self, credential: &str) -> bool {
        self.user_for_credential(credential)
            .is_some_and(|user| user.id == self.channel.identity.owner_id)
    }

    pub fn is_room_creator(&self, room_id: &str, user_id: Uuid) -> bool {
        self.channel
            .remote
            .get(room_id)
            .is_some_and(|room| room.summary().creator_id == user_id)
    }

    /// Verify a personal credential in a complete in-memory directory.
    /// Persistent hosts use DomainStorage::user_for_credential, including for offline users.
    pub fn user_for_credential(&self, credential: &str) -> Option<&User> {
        let id = self.channel.identity.user_for_credential(credential)?;
        self.channel.identity.users.get(&id)
    }

    /// Restore before admitting connections. Transport rollback should use a live clone.
    pub fn import_state(&mut self, state: DurableState) -> Result<(), &'static str> {
        self.channel.import_state(state)
    }
    pub fn owner_name(&self) -> Option<&str> {
        self.channel
            .identity
            .users
            .get(&self.channel.identity.owner_id)
            .map(|user| user.name.as_str())
    }

    /// The channel and its owner's user ID, available before any endpoint joins.
    pub fn identity(&self) -> (Uuid, Uuid) {
        self.channel.identity()
    }

    /// Applies on the next transport reconciliation.
    pub fn set_standby_scope(&mut self, scope: StandbyScope) {
        self.channel.standby_scope = scope;
    }

    pub fn standby_scope(&self) -> StandbyScope {
        self.channel.standby_scope
    }

    pub fn set_room_scoped_presence(&mut self, enabled: bool) {
        self.channel.room_scoped_presence = enabled;
        self.channel.release_members();
    }

    pub fn room_scoped_presence(&self) -> bool {
        self.channel.room_scoped_presence
    }

    pub fn set_transit_policy(&mut self, policy: host::TransitPolicy) {
        self.channel.transit_policy = policy;
    }

    pub fn transit_policy(&self) -> host::TransitPolicy {
        self.channel.transit_policy
    }

    /// The embedding Server passes its Native's actual Welcome, never a later socket lookup,
    /// after installing the operator's forwarding policy.
    pub fn set_service_endpoint(
        &mut self,
        service: Option<host::ServiceEndpoint>,
        now: u64,
    ) -> Effects {
        self.channel.service_transit = service.filter(|_| self.channel.transit_policy != host::TransitPolicy::default());
        self.channel.reconcile(now);
        let mut effects = Effects::default();
        self.sync_hosts(&mut effects, HostSync::All, true, now);
        self.broadcast(None, &mut effects);
        effects
    }

    pub fn current_connection(&self, session: Uuid) -> Option<Uuid> {
        self.channel.identity.sessions.get(&session)?.connection
    }

    pub fn prepare_hosted_creation(
        &self,
        session: Uuid,
        connection: Uuid,
        room: host::RoomCreationSettings,
        has_password: bool,
    ) -> Result<RoomCreation, &'static str> {
        let creation = self.channel.prepare_creation(session, room, has_password)?;
        if self.hosting_mode() != wire::HostingMode::Hosted || creation.connection != connection {
            return Err("disconnected");
        }
        self.channel.check_room_policy(&creation.summary)?;
        Ok(creation)
    }

    /// Only an installed or actively installing room needs a directory reservation.
    pub fn reserve_hosted_creation(&mut self, creation: &RoomCreation) -> Result<(), &'static str> {
        if self.hosting_mode() != wire::HostingMode::Hosted
            || self.current_connection(creation.session) != Some(creation.connection)
        {
            return Err("disconnected");
        }
        self.channel.reserve_creation(creation)
    }

    pub fn creation_connection(&self, session: Uuid, user: Uuid) -> Result<Uuid, &'static str> {
        let connection = self
            .channel
            .identity
            .sessions
            .get(&session)
            .filter(|endpoint| endpoint.user_id == user)
            .and_then(|endpoint| endpoint.connection)
            .ok_or("forbidden")?;
        self.channel.check_room_creator(user)?;
        Ok(connection)
    }

    pub fn cancel_hosted_creation(&mut self, creation: &RoomCreation) -> Effects {
        let mut effects = Effects::default();
        self.cancel_reservation(creation.session, &creation.summary.id, &mut effects);
        effects
    }

    /// Apply a validated request to an in-memory authority. Use DomainStorage::handle
    /// when the directory lives in SQLite.
    pub fn handle(&mut self, connection: Uuid, request: Request, now: u64) -> Effects {
        self.handle_with(connection, request, now, None)
    }

    fn handle_with(
        &mut self, connection: Uuid, request: Request, now: u64, store: Option<&dyn Directory>,
    ) -> Effects {
        let mut effects = self.expire(now);
        let Some(session_id) = self.channel.identity.session_for_connection(connection) else {
            self.join(connection, request, now, &mut effects, store);
            return effects;
        };
        // A newer peer's unsolicited transport state changes no route or grant.
        if request.unknown_transport_notice() { return effects; }
        // Transport completion can arrive after its last lease has retired.
        if !self.channel.current_report(session_id, &request.command) {
            effects.done(connection, request.request_id);
            return effects;
        }
        if let Command::ConversationFanout { packet, recipients } = request.command {
            if request.request_id.is_some() {
                Self::error(connection, request.request_id, "invalid_request", &mut effects);
            } else if let Err(code) = self.channel.relay_notices(session_id, packet, recipients, &mut effects.events) {
                Self::error(connection, None, code, &mut effects);
            }
            return effects;
        }
        if let Command::Conversation { packet } = request.command {
            match self.channel.relay_conversation(session_id, packet) {
                Ok(None) => {}
                Ok(Some((target, event, channel::ConversationDelivery::ToWriter))) => {
                    effects.conversation_to_writer = Some((target, event));
                }
                Ok(Some((target, event, delivery))) => {
                    effects.events.push((target, event));
                    if let channel::ConversationDelivery::AdvancedHistory(room_id) = delivery {
                        // Full snapshots carry the history head for every reader, even outside the room.
                        self.publish_input_states(None, &mut effects);
                        self.broadcast_readers(&room_id, &BTreeSet::new(), &mut effects);
                    }
                }
                Err(code) => Self::error(connection, request.request_id, code, &mut effects),
            }
            return effects;
        }
        if let Command::SetProfile { name, avatar } = request.command {
            let id = self.channel.identity.sessions[&session_id].user_id;
            let mut updated = self.channel.identity.users[&id].clone();
            let result = updated.set_profile(name, avatar).and_then(|changed| {
                if changed {
                    self.save_member(&updated, connection, request.request_id.as_deref(), &mut effects, store)?;
                    self.channel.identity.users.insert(id, updated);
                    // Profile text and images do not change access, endpoints or media routes.
                    self.channel.publish_profile(id, &mut effects);
                }
                Ok(())
            });
            match result {
                Ok(()) => effects.done(connection, request.request_id),
                Err(code) => Self::error(connection, request.request_id, code, &mut effects),
            }
            return effects;
        }
        let context = RequestContext {
            connection,
            session_id,
            request_id: request.request_id.clone(),
            now,
        };
        match &request.command {
            Command::RemovableRooms { after } => {
                let Some(request_id) = request.request_id else {
                    Self::error(connection, None, "invalid_request_id", &mut effects);
                    return effects;
                };
                match self.channel.removable_room_page(session_id, after.as_deref()) {
                    Ok(result) => effects.events.push((connection, Event::Reply { request_id, room_id: None, result })),
                    Err(code) => Self::error(connection, Some(request_id), code, &mut effects),
                }
                return effects;
            }
            Command::Profiles { ids, after, query, omit_avatars } => {
                let Some(request_id) = request.request_id else {
                    Self::error(connection, None, "invalid_request_id", &mut effects);
                    return effects;
                };
                let presence = if ids.is_none() { self.channel.presence(session_id) } else { None };
                let mut omitted_avatars = Vec::new();
                match self.channel.identity.profiles(
                    ids.as_deref(), *after, query.as_deref(), presence.as_ref().map(|p| &p.users),
                    store, omit_avatars.then_some(&mut omitted_avatars),
                ) {
                    Ok((profiles, total, next_cursor)) => effects.events.push((connection, Event::Reply {
                        request_id,
                        room_id: None,
                        result: ReplyResult::Profiles { profiles, total, next_cursor, omitted_avatars },
                    })),
                    Err(code) => Self::error(connection, Some(request_id), code, &mut effects),
                }
                return effects;
            }
            Command::CancelRoomCreation { room_id } => {
                self.cancel_reservation(session_id, room_id, &mut effects);
                effects.done(connection, request.request_id);
                return effects;
            }
            Command::CreateRoom { room, has_password, hosting_mode, password, picture, allow_service_relay } => {
                let mode = self.hosting_mode();
                // Before the mode field, only hosted clients sent the actual room data.
                // A lightweight reservation cannot apply it, including the password.
                let hosted_data = password.is_some() || picture.is_some() || allow_service_relay.is_some();
                if hosting_mode.is_some_and(|expected| expected != mode)
                    || (mode == wire::HostingMode::Lightweight && hosted_data)
                {
                    Self::error(connection, request.request_id, "hosting_mode_unavailable", &mut effects);
                    return effects;
                }
                match self.channel.create_room(session_id, room.clone(), *has_password) {
                    Ok(room) => {
                        self.announce_reservations(&mut effects);
                        effects.events.push((
                            connection,
                            Event::completion(request.request_id, None, ReplyResult::RoomCreated { room }),
                        ));
                    }
                    Err(code) => Self::error(connection, request.request_id, code, &mut effects),
                }
                return effects;
            }
            Command::AdmitRoom { .. } | Command::AcceptRoomInstallation { .. }
                if self.hosting_mode() == wire::HostingMode::Hosted
                    && !self.channel.assigned_writer(session_id, connection) =>
            {
                Self::error(connection, request.request_id, "forbidden", &mut effects);
                return effects;
            }
            Command::AdmitRoom { room } => {
                let before = (!self.channel.remote.contains_key(&room.id)).then(||
                    Rollback::new(&self.channel, &effects, connection, request.request_id.clone(), None)
                );
                match self.channel.admit_room(session_id, room.clone()) {
                    Ok(change) => {
                        effects.checkpoint = before.map(Checkpoint::Header);
                        self.broadcast_host_state(&room.id, change, &mut effects);
                        effects.done(connection, request.request_id);
                    }
                    Err(code) => Self::error(connection, request.request_id, code, &mut effects),
                }
                return effects;
            }
            Command::DeleteRoom { room_id, .. } | Command::RevokeRoomRestore { room_id } => {
                let restore_only = matches!(request.command, Command::RevokeRoomRestore { .. });
                let delete_data = matches!(request.command, Command::DeleteRoom { delete_data: true, .. });
                let actor = self.channel.identity.sessions[&session_id].user_id;
                let room = self.channel.remote.get(room_id);
                let hosted_data = self.hosting_mode() == wire::HostingMode::Hosted
                    && room.is_some_and(|room| !room.is_reserved());
                if let Err(code) = self.channel.can_remove_room(session_id, room_id, restore_only) {
                    effects.room_error(connection, request.request_id, room_id, code);
                } else if self.channel.room_online(room_id)
                    && (hosted_data
                        || (delete_data
                            && room.is_some_and(|room| room.summary().creator_id == actor)))
                {
                    match self.channel.forward_room(
                        room_id,
                        context,
                        Command::DeleteRoom {
                            room_id: room_id.clone(),
                            delete_data: true,
                        },
                    ) {
                        Ok((session, event)) => self.deliver(session, event, &mut effects),
                        Err(code) => {
                            effects.room_error(connection, request.request_id, room_id, code)
                        }
                    }
                } else {
                    if self.channel.has_saved_room(room_id) {
                        effects.checkpoint = Some(Checkpoint::Header(Rollback::new(
                            &self.channel, &effects, connection, request.request_id.clone(), Some(room_id),
                        )));
                    }
                    if hosted_data {
                        self.channel
                            .pending_room_deletions
                            .insert(room_id.clone(), room.unwrap().summary().creator_id);
                    }
                    let (replies, change) = self.channel.remove_room(room_id, actor, now);
                    for (room, reply) in replies {
                        self.room_reply(&room, reply, &mut effects);
                    }
                    self.broadcast_host_state(room_id, change, &mut effects);
                    effects.events.push((
                        connection,
                        Event::completion(
                            request.request_id,
                            Some(room_id.clone()),
                            if restore_only { ReplyResult::Done } else { ReplyResult::Deleted { data_removed: false } },
                        ),
                    ));
                }
                return effects;
            }
            Command::RoomTopology {
                room_id,
                publication_id,
            } => {
                match self
                    .channel
                    .room_topology(room_id, session_id, *publication_id)
                {
                    Ok(topology) => effects.events.push((
                        connection,
                        Event::completion(request.request_id, Some(room_id.clone()), ReplyResult::Topology { topology }),
                    )),
                    Err(code) => effects.room_error(connection, request.request_id, room_id, code),
                }
                return effects;
            }
            Command::AcceptRoomInstallation { room_id, installation } => {
                let before = Rollback::new(&self.channel, &effects, connection, request.request_id.clone(), None);
                let creator = self.channel.identity.sessions[&session_id].user_id;
                match self.channel.accept_room_installation(Some(session_id), creator, room_id, *installation, now) {
                    Ok((replies, change)) => {
                        effects.checkpoint = Some(Checkpoint::Header(before));
                        for (room, reply) in replies { self.room_reply(&room, reply, &mut effects); }
                        self.broadcast_host_state(room_id, change, &mut effects);
                        effects.done(connection, request.request_id);
                    }
                    Err(code) => Self::error(connection, request.request_id, code, &mut effects),
                }
                return effects;
            }
            Command::HostRegister {
                installation,
                room,
                resume_binding,
            } => {
                let mut before = None;
                let result = self.channel.register_host(
                    session_id,
                    connection,
                    room.clone(),
                    *installation,
                    *resume_binding,
                    now,
                    |channel, room, installation| {
                        if let Some(directory) = store {
                            directory.save(channel, DirectoryWrite::Room(room, installation))
                        } else {
                            before = Some(Rollback::new(channel, &effects, connection, request.request_id.clone(), None));
                            Ok(())
                        }
                    },
                );
                match result {
                    Ok((events, registration)) => {
                        effects.checkpoint = before.map(Checkpoint::Header);
                        for (room, reply) in registration.replies {
                            self.room_reply(&room, reply, &mut effects);
                        }
                        for (session, event) in events {
                            self.deliver(session, event, &mut effects);
                        }
                        self.broadcast_host_state(&room.id, registration.state_change, &mut effects);
                        effects.done(connection, request.request_id);
                    }
                    Err(code) => Self::error(connection, request.request_id, code, &mut effects),
                }
                return effects;
            }
            Command::HostUnsupported { room_id, binding_id, revision } => {
                match self.channel.unsupported_host_input(room_id, session_id, connection, *binding_id, *revision, now) {
                    Ok(accepted) => {
                        self.finish_host_turn(room_id, accepted, now, &mut effects);
                        effects.done(connection, request.request_id);
                    }
                    Err(code) => Self::error(connection, request.request_id, code, &mut effects),
                }
                return effects;
            }
            Command::HostOutput { room_id, output } => {
                match self.channel.accept_host(room_id, session_id, connection, output.clone(), now, store) {
                    Ok(accepted) => {
                        self.finish_host_turn(room_id, accepted, now, &mut effects);
                        // A deletion checkpoint can roll back two distinct replies:
                        // the caller's deletion and the writer's own output.
                        if let Some(Checkpoint::Header(rollback)) = &mut effects.checkpoint {
                            rollback.writer_request = request.request_id.clone().map(|id| (connection, id));
                        }
                        effects.done(connection, request.request_id);
                    }
                    // A final projection can race the channel manager removing this room.
                    Err(code @ "room_unavailable") if request.request_id.is_none() => {
                        effects.room_error(connection, None, room_id, code);
                    }
                    Err(code) => Self::error(connection, request.request_id, code, &mut effects),
                }
                return effects;
            }
            Command::HostStop {
                room_id,
                binding_id,
            } => {
                match self
                    .channel
                    .stop_host(room_id, session_id, *binding_id, now)
                {
                    Ok((replies, change)) => {
                        for (room, reply) in replies {
                            self.room_reply(&room, reply, &mut effects);
                        }
                        self.broadcast_host_state(room_id, change, &mut effects);
                        effects.done(connection, request.request_id);
                    }
                    Err(code) => Self::error(connection, request.request_id, code, &mut effects),
                }
                return effects;
            }
            _ => {}
        }
        if let Command::IssueRoomCode { room_id, .. } = request.command {
            match self.channel.issue_room_code(session_id, &room_id) {
                Ok(result) => effects.events.push((connection, Event::completion(request.request_id, Some(room_id), result))),
                Err(code) => effects.room_error(connection, request.request_id, &room_id, code),
            }
            return effects;
        }
        if let Command::EnterRoomCode { code, password } = request.command {
            match self.channel.enter_room_code(context, &code, password) {
                Ok((session, event)) => self.deliver(session, event, &mut effects),
                Err(code) => Self::error(connection, request.request_id, code, &mut effects),
            }
            return effects;
        }
        if let Some(room) = self.channel.command_room(session_id, &request.command) {
            if self.channel.defer_media_report(&room, &context, &request.command) {
                return effects;
            }
            match self.channel.forward_room(&room, context, request.command) {
                Ok((session, event)) => {
                    // Withdraw affected handoffs as soon as the read policy becomes uncertain.
                    if let Event::HostInput { input, .. } = &event {
                        if self.channel.remote[&room].binding().is_some_and(|b| b.needs_read_policy(input.revision)) {
                            self.publish_input_states(None, &mut effects);
                        }
                    }
                    self.deliver(session, event, &mut effects);
                }
                Err(code) => effects.room_error(connection, request.request_id, &room, code),
            }
            return effects;
        }
        if matches!(request.command, Command::Leave) {
            let service = self.channel.service_transit;
            let snapshot_form = self.channel.identity.sessions[&session_id].snapshot_form;
            let retired = self.channel.retire_sessions(&[session_id], now);
            self.sync_after_connection_change(&mut effects, HostSync::Retired(retired.sync), false, service, now);
            // A reader must see the writer's binding retire before settling work issued on it.
            self.broadcast_presence(None, retired.recipients, &mut effects);
            for (room, reply) in retired.replies {
                self.room_reply(&room, reply, &mut effects);
            }
            effects.events.push((connection, self.channel.state_event(session_id, snapshot_form, self.channel.remote.values())));
            effects.done(connection, request.request_id);
            effects.close.push(connection);
            return effects;
        }
        match self.channel.handle(&context, request.command, &effects, store) {
            Ok(outcome) => {
                effects.checkpoint = outcome.checkpoint;
                for (room, reply) in outcome.replies {
                    self.room_reply(&room, reply, &mut effects);
                }
                for (recipient, event) in outcome.events {
                    self.deliver(recipient, event, &mut effects);
                }
                match outcome.broadcast {
                    channel::BroadcastScope::None => {}
                    channel::BroadcastScope::All => self.broadcast(None, &mut effects),
                    channel::BroadcastScope::Scoped { users, sessions } => {
                        self.broadcast_scoped(users, sessions, &mut effects);
                    }
                }
                effects.done(connection, request.request_id);
            }
            Err(code) => effects.events.push((
                connection,
                Event::completion(request.request_id, None, ReplyResult::Error { code: code.into() }),
            )),
        }
        effects
    }

    pub fn disconnect(&mut self, connection: Uuid, now: u64) -> Effects {
        let mut effects = Effects::default();
        if let Some(session_id) = self.channel.identity.session_for_connection(connection) {
            let service = self.channel.service_transit;
            self.channel
                .identity
                .disconnect(session_id, connection, now);
            for (room, reply) in self.channel.retire_host_connection_replies(connection) {
                self.room_reply(&room, reply, &mut effects);
            }
            let recipients = self.channel.reconcile_presence(session_id, now);
            self.sync_after_connection_change(&mut effects, HostSync::ConnectionRetired(session_id), false, service, now);
            self.broadcast_presence(None, recipients, &mut effects);
        }
        effects
    }

    /// Room data is already deleted, but the directory checkpoint failed.
    /// Preserve its prior summary as unavailable so removal can be retried.
    fn failed_room_delete(&mut self, id: &str, now: u64) -> Effects {
        let mut effects = Effects::default();
        if let Some(room) = self.channel.remote.get_mut(id) {
            for (room, reply) in room.pause(wire::OfflineReason::Unknown) {
                self.room_reply(&room, reply, &mut effects);
            }
            self.channel.release_members();
        }
        self.channel.reconcile(now);
        self.broadcast(None, &mut effects);
        effects
    }

    /// Expire endpoint activities together, keeping unrelated publications alive.
    pub fn expire(&mut self, now: u64) -> Effects {
        let mut effects = Effects::default();
        let service = self.channel.service_transit;
        let expired = self.channel.expire_sessions(now).map(|retired| {
            for (room, reply) in retired.replies {
                self.room_reply(&room, reply, &mut effects);
            }
            self.sync_after_connection_change(&mut effects, HostSync::Retired(retired.sync), false, service, now);
            retired.recipients
        });
        let retried = self.channel.retry_due_connections(now);
        match (expired, retried) {
            (Some(None), _) | (_, channel::BroadcastScope::All) => self.broadcast(None, &mut effects),
            (Some(Some(mut users)), channel::BroadcastScope::Scoped { users: extra, sessions }) => {
                users.extend(extra);
                self.broadcast_scoped(users, sessions, &mut effects);
            }
            (Some(Some(users)), channel::BroadcastScope::None) => {
                self.broadcast_presence(None, Some(users), &mut effects);
            }
            (None, channel::BroadcastScope::Scoped { users, sessions }) => {
                self.broadcast_scoped(users, sessions, &mut effects);
            }
            (None, channel::BroadcastScope::None) => {}
        }
        let mut replies = Vec::new();
        let mut writers = Vec::new();
        let mut due = Vec::new();
        for (id, room) in &mut self.channel.remote {
            if let Some(binding) = room.binding_mut() {
                let full = !binding.accepts_request();
                let sync = binding.expire_requests(now, id, &mut replies);
                // Covered requests can free admission without another writer turn.
                if sync || (full && binding.accepts_request()) {
                    writers.push((id.clone(), sync));
                }
            }
            if room.projection().and_then(|p| p.next_route_deadline).is_some_and(|deadline| deadline <= now) {
                due.push(id.clone());
            }
        }
        for (id, reply) in replies {
            self.room_reply(&id, reply, &mut effects);
        }
        for (id, sync) in writers {
            if sync {
                if let Ok((session, event)) = self.channel.host_input(&id, host::HostAction::Sync, now) {
                    self.deliver(session, event, &mut effects);
                }
            }
            for (session, event) in self.channel.replay_media_reports(&id, now) {
                self.deliver(session, event, &mut effects);
            }
        }
        for (session, event) in self.channel.wake_hosts(now, due) {
            self.deliver(session, event, &mut effects);
        }
        effects
    }

    fn save_member(
        &self, user: &User, connection: Uuid, request: Option<&str>, effects: &mut Effects,
        store: Option<&dyn Directory>,
    ) -> Result<(), &'static str> {
        if let Some(directory) = store {
            directory.save(&self.channel, DirectoryWrite::User(user))?;
        } else {
            effects.checkpoint = Some(Checkpoint::User(user.id,
                Rollback::new(&self.channel, effects, connection, request.map(str::to_owned), None)));
        }
        Ok(())
    }

    fn join(&mut self, connection: Uuid, request: Request, now: u64, effects: &mut Effects, store: Option<&dyn Directory>) {
        let Command::Join {
            version,
            snapshot_form,
            can_patch_state: _,
            can_page_room_removals,
            name,
            avatar,
            credential,
            owner_key,
            session_id,
            can_use_peer_transport,
            can_prepare_udp,
            can_receive_video_layers,
            can_forward_strict_video,
            can_receive_large_h264,
            app_forwarding_limit,
            app_forwarding_seq,
        } = request.command
        else {
            effects.events.push((
                connection,
                Event::Error {
                    code: "join_required".into(),
                    room_id: None,
                },
            ));
            effects.close.push(connection);
            return;
        };
        if !version.is_compatible() {
            effects.events.push((connection, Event::IncompatibleVersion { version: PRODUCT_VERSION }));
            effects.close.push(connection);
            return;
        }
        let input = Admission {
            app_forwarding_limit,
            app_forwarding_seq,
            version,
            snapshot_form,
            name: &name,
            avatar: avatar.as_deref(),
            credential: credential.as_deref(),
            owner_key: owner_key.as_deref(),
            resume: session_id.as_deref(),
            capabilities: PeerCapabilities {
                can_page_room_removals,
                can_use_peer_transport,
                can_prepare_udp,
                can_receive_video_layers,
                can_forward_strict_video,
                can_receive_large_h264,
            },
        };
        let plan = match self.channel.identity.prepare_admission(&input, store) {
            Ok(plan) => plan,
            Err(code) => {
                Self::error(connection, None, code, effects);
                effects.close.push(connection);
                return;
            }
        };
        if let Some(user) = &plan.change {
            if let Err(code) = self.save_member(user, connection, None, effects, store) {
                Self::error(connection, None, code, effects);
                return;
            }
        }
        let service = self.channel.service_transit;
        let (admitted, recipients) = self.channel.admit_prepared(input, connection, now, plan);
        let session_id = admitted.session_id;
        let cause = if let Some(old) = admitted.replaced_connection {
            effects.close.push(old);
            for (room, reply) in self.channel.retire_host_connection_replies(old) {
                self.room_reply(&room, reply, effects);
            }
            HostSync::ConnectionRetired(session_id)
        } else {
            HostSync::Endpoint(session_id)
        };
        let user_id = self.channel.identity.sessions[&session_id].user_id;
        let welcome = match snapshot_form {
            SnapshotForm::Full => Event::Welcome {
                answers_every_request: true,
                version: PRODUCT_VERSION,
                self_profile: self.channel.identity.users[&user_id].profile(),
                credential: admitted.credential,
                session_id,
                connection_id: connection,
                state: self.channel.snapshot(session_id),
            },
            SnapshotForm::Conversation => Event::ConversationWelcome {
                version: PRODUCT_VERSION,
                self_profile: ProfileId { id: user_id },
                credential: admitted.credential,
                session_id,
                connection_id: connection,
                state: self.channel.conversation_snapshot(session_id),
            },
        };
        effects.events.push((connection, welcome));
        self.sync_after_connection_change(effects, cause, admitted.invalidate_projection, service, now);
        let recipients = recipients.filter(|_| !admitted.relisted && !admitted.invalidate_projection);
        self.broadcast_presence(Some(session_id), recipients, effects);
    }

    fn deliver(&self, session_id: Uuid, event: Event, effects: &mut Effects) {
        if let Some(connection) = self
            .channel
            .identity
            .sessions
            .get(&session_id)
            .and_then(|session| session.connection)
        {
            effects.events.push((connection, event));
        }
    }

    fn error(connection: Uuid, request_id: Option<String>, code: &str, effects: &mut Effects) {
        effects.events.push((
            connection,
            Event::completion(request_id, None, ReplyResult::Error { code: code.into() }),
        ));
    }

    fn sync_after_connection_change(
        &mut self, effects: &mut Effects, cause: HostSync, invalidate: bool,
        previous: Option<host::ServiceEndpoint>, now: u64,
    ) {
        // Losing the relay socket withdraws the service just like an explicit
        // endpoint change. Even a private room may have work on that socket.
        if self.channel.service_transit != previous {
            self.sync_hosts(effects, HostSync::All, true, now);
        } else {
            self.sync_hosts(effects, cause, invalidate, now);
        }
    }

    fn sync_hosts(&mut self, effects: &mut Effects, cause: HostSync, invalidate_projection: bool, now: u64) {
        for (session, event) in self.channel.sync_hosts(cause, invalidate_projection, now) {
            self.deliver(session, event, effects);
        }
    }

    fn finish_host_turn(
        &mut self,
        room_id: &str,
        accepted: channel::HostAcceptance,
        now: u64,
        effects: &mut Effects,
    ) {
        if let Some((actor, deletion)) = accepted.deletion {
            // The binding has consumed the deletion. A rollback retires only the
            // other requests and reports this one's storage failure exactly once.
            let mut rollback = Rollback::new(&self.channel, effects, deletion.context.connection,
                deletion.context.request_id.clone(), Some(room_id));
            rollback.room_data_deleted = true;
            effects.checkpoint = Some(Checkpoint::Header(rollback));
            let (replies, change) = self.channel.remove_room(room_id, actor, now);
            for (room, reply) in replies {
                self.room_reply(&room, reply, effects);
            }
            self.broadcast_host_state(room_id, change, effects);
            self.room_reply(room_id, deletion, effects);
            return;
        }
        if accepted.summary_changed {
            effects.checkpoint = Some(Checkpoint::HostedSummary(room_id.to_owned()));
        }
        if let Some((session, event)) = accepted.repair_input {
            self.deliver(session, event, effects);
        }
        for (session, event) in self.channel.replay_media_reports(room_id, now) {
            self.deliver(session, event, effects);
        }
        if accepted.projection_applied {
            let held = self.channel.remote.get_mut(room_id)
                .and_then(|room| room.binding_mut())
                .map(|binding| binding.take_conversation()).unwrap_or_default();
            let mut advanced = false;
            for (connection, bytes) in held {
                let Ok(packet) = serde_json::from_slice::<conversation::ConversationPacket>(&bytes) else { continue };
                // A reconnected page reads its own history. Never resume an old socket's reply on it.
                if self.channel.identity.session_for_connection(connection) != Some(packet.address.recipient) {
                    continue;
                }
                if let Ok(Some((target, event, delivery))) = self.channel.relay_conversation(packet.address.sender, packet) {
                    advanced |= matches!(delivery, channel::ConversationDelivery::AdvancedHistory(_));
                    effects.events.push((target, event));
                }
            }
            let reader_refresh = advanced && !matches!(&accepted.state_change,
                channel::HostStateChange::All | channel::HostStateChange::Readers { .. });
            self.broadcast_host_state(room_id, accepted.state_change, effects);
            if reader_refresh { self.broadcast_readers(room_id, &BTreeSet::new(), effects); }
        }
        for reply in accepted.replies {
            self.room_reply(room_id, reply, effects);
        }
    }

    fn broadcast_host_state(&mut self, room_id: &str, change: channel::HostStateChange, effects: &mut Effects) {
        use channel::HostStateChange;
        self.publish_input_states(None, effects);
        match change {
            HostStateChange::All => self.broadcast_state(|_, _| true, effects),
            HostStateChange::Room { users } =>
                self.broadcast_state(|_, session| users.contains(&session.user_id), effects),
            HostStateChange::Readers { reading_changed } =>
                self.broadcast_readers(room_id, &reading_changed, effects),
            HostStateChange::Routes { sessions } =>
                self.broadcast_state(|_, session| sessions.contains(&session.id), effects),
            HostStateChange::ServiceRelay => self.broadcast_state(|channel, session| {
                matches!(session.snapshot_form, SnapshotForm::Full)
                    && channel.remote[room_id].projection().is_some_and(|room|
                        channel.service_relay(room, session.id).is_some())
            }, effects),
            HostStateChange::None => {}
        }
    }

    fn room_reply(&mut self, room_id: &str, reply: RoomReply, effects: &mut Effects) {
        let context = reply.context;
        if self
            .channel
            .identity
            .session_for_connection(context.connection)
            != Some(context.session_id)
        {
            return;
        }
        effects.events.push((
            context.connection,
            Event::completion(context.request_id, Some(room_id.into()), reply.result.into()),
        ));
    }

    fn publish_input_states(&mut self, refresh: Option<Uuid>, effects: &mut Effects) {
        for (source, event) in self.channel.input_states(refresh) {
            self.deliver(source, event, effects);
        }
    }

    fn broadcast(&mut self, welcomed: Option<Uuid>, effects: &mut Effects) {
        self.broadcast_presence(welcomed, None, effects);
    }

    fn broadcast_presence(&mut self, welcomed: Option<Uuid>, recipients: Option<BTreeSet<Uuid>>, effects: &mut Effects) {
        // Welcome includes the public state, but not the source's input registrations.
        self.publish_input_states(welcomed, effects);
        self.broadcast_state(|_, session| Some(session.id) != welcomed
            && recipients.as_ref().is_none_or(|users| users.contains(&session.user_id)), effects);
    }

    fn broadcast_scoped(&mut self, users: BTreeSet<Uuid>, sessions: BTreeSet<Uuid>, effects: &mut Effects) {
        self.publish_input_states(None, effects);
        self.broadcast_state(|_, session| users.contains(&session.user_id) || sessions.contains(&session.id), effects);
    }

    fn broadcast_readers(&mut self, room_id: &str, reading_changed: &BTreeSet<Uuid>, effects: &mut Effects) {
        self.broadcast_state(|channel, session| match session.snapshot_form {
            SnapshotForm::Full => channel.remote[room_id].projection().is_some_and(|room| room.has_reader(session.id)),
            SnapshotForm::Conversation => reading_changed.contains(&session.id),
        }, effects);
    }

    fn broadcast_state(&mut self, include: impl Fn(&Channel, &identity::Session) -> bool, effects: &mut Effects) {
        for (writer, event) in self.channel.take_screen_refusals() {
            self.deliver(writer, event, effects);
        }
        let mut recipients = self
            .channel
            .identity
            .sessions
            .values()
            .filter(|session| session.connection.is_some() && include(&self.channel, session))
            .peekable();
        let Some(first) = recipients.next() else { return };
        if recipients.peek().is_none() {
            self.deliver(first.id, self.channel.state_event(first.id, first.snapshot_form, self.channel.remote.values()), effects);
            return;
        }
        let recipients: Vec<_> = std::iter::once(first).chain(recipients).collect();
        let directory = self.channel.broadcast_directory(recipients.iter().map(|session| session.user_id));
        for session in recipients {
            self.deliver(session.id, self.channel.broadcast_event(session, &directory), effects);
        }
    }
}
