//! Shared channel authority and room state for Browser, Native and Server adapters.
//!
//! The caller supplies connection identities and time, completes room-storage
//! effects, then delivers their events before admitting another command.
//! This core owns no sockets, queues, locks or timers.
//! Use a fresh connection UUID for each transport and Unix milliseconds for time.

mod access;
pub mod attachment;
pub mod backup;
mod channel;
mod connectivity;
pub mod conversation;
pub mod file_delivery;
pub mod file_room;
pub mod forwarding;
pub mod history;
pub mod host;
mod identity;
pub mod input;
mod product_version;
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
pub mod watch_delivery;
pub mod wire;
pub mod wire_images;

pub use access::{
    supports_audio_send_bitrate, RoomAppearance, RoomPermission, RoomState,
    DEFAULT_RELAY_CAPACITY, DEFAULT_VOICE_BITRATE, MAX_AUDIO_SEND_BITRATE, MAX_RELAY_CAPACITY,
    MIN_AUDIO_SEND_BITRATE, PASSWORD_UTF16_LIMIT,
};
pub use attachment::{AttachmentDescriptor, AttachmentLimits, ATTACHMENT_LIMITS};
pub use channel::{DomainStateHeader, DurableState, MAX_ROOMS};
pub use product_version::{ProductVersion, PRODUCT_VERSION};
pub use identity::{
    Endpoint, Member, User, MAX_SESSIONS, MEMBER_NAME_UTF16_LIMIT, PROFILE_PAGE_SIZE, RECOVERY_MS,
};
pub use room::{RoomRecipient, RoomRuntime, RoomSnapshot};
#[cfg(feature = "sqlite")]
pub use stored_room::{RoomBackup, StoredRoomHost};

use channel::Channel;
use host::{RequestContext, RoomReply, RoomResult};
use identity::{Admission, PeerCapabilities};
use serde_json::Value;
use uuid::Uuid;
use wire::{Command, Event, ProfileId, ReplyResult, Request, SnapshotForm};

/// Events are addressed to physical connections, not reusable endpoint sessions.
/// Deliver events before closing the listed connections so leave can acknowledge.
#[derive(Default)]
pub struct Effects {
    pub events: Vec<(Uuid, Event)>,
    pub close: Vec<Uuid>,
}

impl Effects {
    fn done(&mut self, connection: Uuid, request_id: Option<String>) {
        self.complete(connection, request_id, None, ReplyResult::Done);
    }

    fn complete(&mut self, connection: Uuid, request_id: Option<String>, room_id: Option<String>, result: ReplyResult) {
        if let Some(event) = Event::completion(request_id, room_id, result) {
            self.events.push((connection, event));
        }
    }
}

/// One authority turn: the effects to deliver and what the turn did.
pub struct Handled {
    pub effects: Effects,
    pub outcome: Outcome,
}

pub enum Outcome {
    /// The request was refused; its answer is among the effects.
    Rejected,
    Committed(Commit),
}

#[derive(Default)]
pub struct Commit {
    /// The durable record this turn changed. Save it before delivering the effects.
    pub durable: Option<Durable>,
    /// A hosted room change that its storage owner finishes and answers.
    pub hosted: Option<HostedRoomChange>,
    /// A member's signed request for its room's writer, on the writer's connection. It is
    /// not among the effects: its sender may wait for the writer to take it.
    pub writer: Option<(Uuid, Event)>,
}

pub enum Durable {
    /// The acting user's record.
    User(Undo),
    /// The domain header.
    Header(Undo),
    /// A host committed this room summary. The header follows it and is never undone.
    HostedSummary,
}

/// What restores the domain when a turn's durable change cannot be saved.
pub struct Undo {
    /// The authority as it was before this turn and its expiry.
    pub before: Box<Authority>,
    /// The request this turn completed, to be answered with `storage_failed`.
    pub reply: ReplyTo,
    /// A host removed this room's data for this request. Once restored, the room
    /// stays listed as unavailable so that its removal can be retried.
    pub deleted: Option<(String, RequestContext)>,
}

pub struct ReplyTo {
    pub connection: Uuid,
    pub request_id: Option<String>,
    pub room_id: Option<String>,
}

pub enum HostedRoomChange {
    /// The reserved room that the hosting owner opens before answering.
    Created(host::RoomSummary),
    /// The room whose retired data the storage owner removes before answering.
    Deleted(String),
}

impl Outcome {
    fn committed() -> Self {
        Self::Committed(Commit::default())
    }

    fn durable(durable: Option<Durable>) -> Self {
        Self::Committed(Commit { durable, ..Commit::default() })
    }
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

    /// Checkpoint domain identity and hosted-room summaries; room data stays with its host.
    pub fn export_state(&self) -> DurableState {
        self.channel.export_state()
    }

    /// Seed a newly opened domain before admitting its first connection.
    pub fn set_room_creation_policy(&mut self, policy: wire::RoomCreationPolicy) {
        self.channel.set_room_creation_policy(policy);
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
            .is_some_and(|room| room.reserved_by(session) && !room.is_bound())
        {
            self.channel.remote.remove(room_id);
            self.broadcast(None, effects);
        }
    }

    /// The storage owner has confirmed that the retired room's records are gone.
    pub fn finish_hosted_deletion(&mut self, id: &str) -> Effects {
        let mut effects = Effects::default();
        if self.channel.pending_room_deletions.remove(id).is_some() {
            self.broadcast(None, &mut effects);
        }
        effects
    }

    /// Private hosting data for the domain's storage owner, never a client event.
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

    /// Verify a supplied personal credential without creating or changing a session.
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

    /// The embedding Server passes its Native's actual Welcome, never a later socket lookup,
    /// with the kinds of traffic its operator offers.
    pub fn set_service_endpoint(
        &mut self,
        service: Option<host::ServiceTransit>,
        now: u64,
    ) -> Result<Effects, &'static str> {
        if service.is_some_and(|service| {
            self.channel.identity.sessions.get(&service.endpoint.session_id).is_none_or(|session| {
                !session.capabilities.can_use_peer_transport
                    || session.connection != Some(service.endpoint.connection_id)
            })
        }) {
            return Err("service_unavailable");
        }
        let service = service.filter(|offer| offer.kinds != host::TransitKinds::default());
        self.channel.service_endpoint = service.map(|service| service.endpoint);
        self.channel.service_kinds = service.map(|service| service.kinds).unwrap_or_default();
        self.channel.reconcile(now);
        let mut effects = Effects::default();
        self.sync_hosts(&mut effects, true, now);
        self.broadcast(None, &mut effects);
        Ok(effects)
    }

    pub fn current_connection(&self, session: Uuid) -> Option<Uuid> {
        self.channel.identity.sessions.get(&session)?.connection
    }

    pub fn prepare_hosted_creation(
        &self,
        session: Uuid,
        connection: Uuid,
        summary: host::RoomSummary,
    ) -> Result<RoomCreation, &'static str> {
        let creation = self.channel.prepare_creation(session, summary)?;
        if self.hosting_mode() != wire::HostingMode::Hosted || creation.connection != connection {
            return Err("disconnected");
        }
        self.channel.validate_room_summary(&creation.summary)?;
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

    /// Apply a validated request only through its current connection binding.
    pub fn handle(&mut self, connection: Uuid, request: Request, now: u64) -> Handled {
        // Undoing a turn also undoes its expiry; the next turn expires again. A join is taken
        // only from a connection without a session and every other command only from one with,
        // so a turn that this will refuse keeps no copy.
        let joined = self.channel.identity.session_for_connection(connection).is_some();
        let joining = matches!(request.command, Command::Join { .. });
        let mut before = (joined != joining && request.command.undoable()).then(|| Box::new(self.clone()));
        let mut effects = self.expire(now);
        let outcome = self.turn(connection, request, now, &mut effects, &mut before);
        Handled { effects, outcome }
    }

    fn undo(before: &mut Option<Box<Self>>, reply: ReplyTo) -> Undo {
        Undo {
            before: before.take().expect("an undoable command keeps its checkpoint"),
            reply,
            deleted: None,
        }
    }

    fn reject(
        effects: &mut Effects,
        connection: Uuid,
        request_id: Option<String>,
        room_id: Option<&str>,
        code: &'static str,
    ) -> Outcome {
        effects.events.push((connection, Event::failure(request_id, room_id.map(str::to_owned), code)));
        Outcome::Rejected
    }

    fn turn(
        &mut self,
        connection: Uuid,
        request: Request,
        now: u64,
        effects: &mut Effects,
        before: &mut Option<Box<Self>>,
    ) -> Outcome {
        let Some(session_id) = self.channel.identity.session_for_connection(connection) else {
            return self.join(connection, request, now, effects, before);
        };
        // Transport completion can arrive after its last lease has retired.
        if !self.channel.current_report(session_id, &request.command) {
            effects.done(connection, request.request_id);
            return Outcome::committed();
        }
        if let Command::Conversation { packet } = request.command {
            return match self.channel.relay_conversation(session_id, packet) {
                Ok(None) => Outcome::committed(),
                Ok(Some((recipient, event, channel::ConversationDelivery::ToWriter))) => {
                    Outcome::Committed(Commit {
                        writer: self.current_connection(recipient).map(|writer| (writer, event)),
                        ..Commit::default()
                    })
                }
                Ok(Some((recipient, event, delivery))) => {
                    self.deliver(recipient, event, effects);
                    if matches!(delivery, channel::ConversationDelivery::AdvancedHistory) {
                        self.broadcast(None, effects);
                    }
                    Outcome::committed()
                }
                Err(code) => Self::reject(effects, connection, request.request_id, None, code),
            };
        }
        let reply = |room_id: Option<&str>| ReplyTo {
            connection,
            request_id: request.request_id.clone(),
            room_id: room_id.map(str::to_owned),
        };
        let context = RequestContext {
            connection,
            session_id,
            request_id: request.request_id.clone(),
            now,
        };
        match &request.command {
            Command::Profiles { ids, after, query } => {
                return match request
                    .request_id
                    .clone()
                    .ok_or("invalid_request_id")
                    .and_then(|request_id| {
                        self.channel
                            .identity
                            .profiles(ids.as_deref(), *after, query.as_deref())
                            .map(|(profiles, total, next_cursor)| Event::Reply {
                                request_id,
                                room_id: None,
                                result: ReplyResult::Profiles { profiles, total, next_cursor },
                            })
                    }) {
                    Ok(event) => {
                        effects.events.push((connection, event));
                        Outcome::committed()
                    }
                    Err(code) => Self::reject(effects, connection, request.request_id, None, code),
                };
            }
            Command::CancelRoomCreation { room_id } => {
                self.cancel_reservation(session_id, room_id, effects);
                effects.done(connection, request.request_id);
                return Outcome::committed();
            }
            Command::CreateRoom { room, .. } => {
                return match self.channel.create_room(session_id, room.clone()) {
                    Ok(room) => {
                        self.broadcast(None, effects);
                        if self.hosting_mode() == wire::HostingMode::Hosted {
                            // The hosting owner opens the reserved room before answering.
                            return Outcome::Committed(Commit {
                                hosted: Some(HostedRoomChange::Created(room)),
                                ..Commit::default()
                            });
                        }
                        effects.complete(connection, request.request_id, None, ReplyResult::RoomCreated { room });
                        Outcome::committed()
                    }
                    Err(code) => Self::reject(effects, connection, request.request_id, None, code),
                };
            }
            Command::AdmitRoom { room } => {
                return match self.channel.admit_room(session_id, room.clone()) {
                    Ok(()) => {
                        self.broadcast(None, effects);
                        let undo = Self::undo(before, reply(None));
                        effects.done(connection, request.request_id);
                        Outcome::durable(Some(Durable::Header(undo)))
                    }
                    Err(code) => Self::reject(effects, connection, request.request_id, None, code),
                };
            }
            Command::DeleteRoom {
                room_id,
                delete_data,
            } => {
                let actor = self.channel.identity.sessions[&session_id].user_id;
                let room = self.channel.remote.get(room_id);
                let hosted_data = self.hosting_mode() == wire::HostingMode::Hosted
                    && room.is_some_and(|room| !room.is_reserved());
                if let Err(code) = self.channel.can_remove_room(session_id, room_id) {
                    return Self::reject(effects, connection, request.request_id, Some(room_id), code);
                }
                // An authorized removal checkpoints the directory, forwarded or not.
                let undo = Self::undo(before, reply(Some(room_id)));
                if self.channel.room_online(room_id)
                    && (hosted_data
                        || (*delete_data
                            && room.is_some_and(|room| room.summary().creator_id == actor)))
                {
                    return match self.channel.forward_room(
                        room_id,
                        context,
                        Command::DeleteRoom {
                            room_id: room_id.clone(),
                            delete_data: true,
                        },
                        now,
                    ) {
                        // Nothing durable changes until the writer confirms the removal; its
                        // output with the reply is the turn that saves the header.
                        Ok((session, event)) => {
                            self.deliver(session, event, effects);
                            Outcome::committed()
                        }
                        Err(code) => Self::reject(effects, connection, request.request_id, Some(room_id), code),
                    };
                }
                if hosted_data {
                    self.channel
                        .pending_room_deletions
                        .insert(room_id.clone(), room.unwrap().summary().creator_id);
                }
                for (room, reply) in self.channel.remove_room(room_id, actor, now) {
                    self.room_reply(&room, reply, effects);
                }
                self.broadcast(None, effects);
                if self.channel.pending_room_deletions.contains_key(room_id) {
                    // The storage owner answers once the room's retired data is gone.
                    return Outcome::Committed(Commit {
                        durable: Some(Durable::Header(undo)),
                        hosted: Some(HostedRoomChange::Deleted(room_id.clone())),
                        ..Commit::default()
                    });
                }
                effects.complete(
                    connection,
                    request.request_id,
                    Some(room_id.clone()),
                    ReplyResult::Deleted { data_removed: false },
                );
                return Outcome::durable(Some(Durable::Header(undo)));
            }
            Command::RoomTopology {
                room_id,
                publication_id,
            } => {
                return match self
                    .channel
                    .room_topology(room_id, session_id, *publication_id)
                {
                    Ok(topology) => {
                        effects.complete(
                            connection,
                            request.request_id,
                            Some(room_id.clone()),
                            ReplyResult::Topology { topology },
                        );
                        Outcome::committed()
                    }
                    Err(code) => Self::reject(effects, connection, request.request_id, Some(room_id), code),
                };
            }
            Command::HostRegister {
                room,
                resume_binding,
            } => {
                let directory_changed = self
                    .channel
                    .remote
                    .get(&room.id)
                    .is_none_or(|current| current.is_reserved() || current.summary() != room);
                let result = self.channel.register_host(
                    session_id,
                    connection,
                    room.clone(),
                    *resume_binding,
                    now,
                );
                return match result {
                    Ok((events, replies)) => {
                        for (room, reply) in replies {
                            self.room_reply(&room, reply, effects);
                        }
                        for (session, event) in events {
                            self.deliver(session, event, effects);
                        }
                        self.broadcast(None, effects);
                        let durable = directory_changed
                            .then(|| Durable::Header(Self::undo(before, reply(None))));
                        effects.done(connection, request.request_id);
                        Outcome::durable(durable)
                    }
                    Err(code) => Self::reject(effects, connection, request.request_id, None, code),
                };
            }
            Command::HostUnsupported { room_id, binding_id, revision } => {
                return match self.channel.unsupported_host_input(room_id, session_id, connection, *binding_id, *revision, now) {
                    Ok(accepted) => {
                        self.finish_host_turn(room_id, accepted, now, effects);
                        Outcome::committed()
                    }
                    Err(code) => Self::reject(effects, connection, request.request_id, None, code),
                };
            }
            Command::HostOutput { room_id, output } => {
                let directory_changed = self
                    .channel
                    .remote
                    .get(room_id)
                    .is_some_and(|room| *room.summary() != output.projection.summary);
                return match self.channel.accept_host(room_id, session_id, connection, output.clone(), now) {
                    Ok(accepted) => {
                        // An output the binding had already passed is acknowledged and applies nothing.
                        let directory_changed = directory_changed && accepted.projection_applied;
                        self.finish_host_turn(room_id, accepted, now, effects);
                        let deletion = output
                            .reply
                            .as_ref()
                            .filter(|reply| matches!(reply.result, RoomResult::Deleted { .. }));
                        let durable = match deletion {
                            // A deletion is the domain's decision, undone if it cannot be saved.
                            Some(reply) => {
                                let data_removed = matches!(reply.result, RoomResult::Deleted { data_removed: true });
                                (data_removed || directory_changed).then(|| {
                                    let mut undo = Self::undo(before, ReplyTo {
                                        connection: reply.context.connection,
                                        request_id: reply.context.request_id.clone(),
                                        room_id: Some(room_id.clone()),
                                    });
                                    undo.deleted = data_removed.then(|| (room_id.clone(), reply.context.clone()));
                                    Durable::Header(undo)
                                })
                            }
                            None => directory_changed.then_some(Durable::HostedSummary),
                        };
                        Outcome::durable(durable)
                    }
                    Err(code) => Self::reject(effects, connection, request.request_id, None, code),
                };
            }
            Command::HostStop {
                room_id,
                binding_id,
            } => {
                return match self
                    .channel
                    .stop_host(room_id, session_id, *binding_id, now)
                {
                    Ok(replies) => {
                        for (room, reply) in replies {
                            self.room_reply(&room, reply, effects);
                        }
                        self.broadcast(None, effects);
                        effects.done(connection, request.request_id);
                        Outcome::committed()
                    }
                    Err(code) => Self::reject(effects, connection, request.request_id, None, code),
                };
            }
            _ => {}
        }
        if let Some(room) = self.channel.command_room(session_id, &request.command) {
            return match self.channel.forward_room(&room, context, request.command, now) {
                Ok((session, event)) => {
                    self.deliver(session, event, effects);
                    Outcome::committed()
                }
                Err(code) => Self::reject(effects, connection, request.request_id, Some(&room), code),
            };
        }
        let reply = reply(None);
        let sync_hosts = matches!(request.command, Command::Leave);
        let snapshot_form = self.channel.identity.sessions[&session_id].snapshot_form;
        match self.channel.handle(session_id, request.command, now) {
            Ok(outcome) => {
                for (room, reply) in outcome.replies {
                    self.room_reply(&room, reply, effects);
                }
                for (recipient, event) in outcome.events {
                    self.deliver(recipient, event, effects);
                }
                if sync_hosts {
                    self.sync_hosts(effects, true, now);
                }
                if outcome.broadcast {
                    self.broadcast(None, effects);
                }
                if outcome.leave {
                    effects.events.push((connection, self.state_event(session_id, snapshot_form)));
                }
                effects.done(connection, request.request_id);
                if outcome.leave {
                    effects.close.push(connection);
                }
                Outcome::durable(outcome.record.map(|record| match record {
                    channel::Record::User => Durable::User(Self::undo(before, reply)),
                    channel::Record::Header => Durable::Header(Self::undo(before, reply)),
                }))
            }
            Err(code) => Self::reject(effects, connection, request.request_id, None, code),
        }
    }

    pub fn disconnect(&mut self, connection: Uuid, now: u64) -> Effects {
        let mut effects = Effects::default();
        if let Some(session_id) = self.channel.identity.session_for_connection(connection) {
            self.channel
                .identity
                .disconnect(session_id, connection, now);
            self.channel.reconcile(now);
            self.sync_hosts(&mut effects, false, now);
            self.broadcast(None, &mut effects);
        }
        effects
    }

    /// Room data is already deleted, but the directory checkpoint failed.
    /// Preserve its prior summary as unavailable so removal can be retried.
    pub fn failed_room_delete(&mut self, id: &str, request: &RequestContext, now: u64) -> Effects {
        let mut effects = Effects::default();
        if let Some(room) = self.channel.remote.get_mut(id) {
            for (room, reply) in room.pause() {
                if &reply.context != request {
                    self.room_reply(&room, reply, &mut effects);
                }
            }
        }
        self.channel.reconcile(now);
        self.broadcast(None, &mut effects);
        effects
    }

    /// Expire endpoint activities together, keeping unrelated publications alive.
    pub fn expire(&mut self, now: u64) -> Effects {
        let mut effects = Effects::default();
        let (expired, replies) = self.channel.expire_sessions(now);
        for (room, reply) in replies {
            self.room_reply(&room, reply, &mut effects);
        }
        if expired {
            self.sync_hosts(&mut effects, true, now);
        }
        if self.channel.expire_discovery(now) || expired {
            self.broadcast(None, &mut effects);
        }
        for (session, event) in self.channel.wake_hosts(now) {
            self.deliver(session, event, &mut effects);
        }
        effects
    }

    fn join(
        &mut self,
        connection: Uuid,
        request: Request,
        now: u64,
        effects: &mut Effects,
        before: &mut Option<Box<Self>>,
    ) -> Outcome {
        let Command::Join {
            version,
            snapshot_form,
            name,
            credential,
            owner_key,
            session_id,
            signing_key,
            can_use_peer_transport,
            can_prepare_udp,
            can_receive_video_layers,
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
            return Outcome::Rejected;
        };
        if !version.is_compatible() {
            effects.events.push((connection, Event::IncompatibleVersion { version: PRODUCT_VERSION }));
            effects.close.push(connection);
            return Outcome::Rejected;
        }
        match self.channel.join(
            Admission {
                version,
                snapshot_form,
                name: &name,
                credential: credential.as_deref(),
                owner_key: owner_key.as_deref(),
                resume: session_id.as_deref(),
                signing_key,
                capabilities: PeerCapabilities {
                    can_use_peer_transport,
                    can_prepare_udp,
                    can_receive_video_layers,
                },
            },
            connection,
            now,
        ) {
            Ok(admitted) => {
                if let Some(old) = admitted
                    .replaced_connection
                    .filter(|old| *old != connection)
                {
                    effects.close.push(old);
                }
                let session_id = admitted.session_id;
                let user_id = self.channel.identity.sessions[&session_id].user_id;
                let welcome = match snapshot_form {
                    SnapshotForm::Full => Event::Welcome {
                        version: PRODUCT_VERSION,
                        self_profile: self.channel.identity.users[&user_id].profile(),
                        credential: admitted.credential,
                        session_id,
                        connection_id: connection,
                        state: self.channel.snapshot(session_id),
                        invitation_origin: None,
                    },
                    SnapshotForm::Conversation => Event::ConversationWelcome {
                        version: PRODUCT_VERSION,
                        self_profile: ProfileId { id: user_id },
                        credential: admitted.credential,
                        session_id,
                        connection_id: connection,
                        state: self.channel.conversation_snapshot(session_id),
                        invitation_origin: None,
                    },
                };
                effects.events.push((connection, welcome));
                self.sync_hosts(effects, admitted.peer_transport_withdrawn, now);
                self.broadcast(Some(admitted.session_id), effects);
                // An admission is answered without a request ID, whether refused or not.
                let reply = ReplyTo { connection, request_id: None, room_id: None };
                Outcome::durable(admitted.user_changed.then(|| Durable::User(Self::undo(before, reply))))
            }
            Err(code) => {
                effects.events.push((
                    connection,
                    Event::Error {
                        code: code.into(),
                        room_id: None,
                    },
                ));
                effects.close.push(connection);
                Outcome::Rejected
            }
        }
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

    fn sync_hosts(&mut self, effects: &mut Effects, invalidate_projection: bool, now: u64) {
        for (session, event) in self.channel.sync_hosts(invalidate_projection, now) {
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
        if let Some(actor) = accepted.deleted_by {
            for (room, reply) in self.channel.remove_room(room_id, actor, now) {
                self.room_reply(&room, reply, effects);
            }
            self.broadcast(None, effects);
        }
        if let Some((session, event)) = accepted.repair_input {
            self.deliver(session, event, effects);
        }
        if accepted.projection_applied {
            self.publish_input_states(effects);
            if accepted.state_changed {
                self.broadcast_state(None, effects);
            }
        }
        for reply in accepted.replies {
            self.room_reply(room_id, reply, effects);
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
        let completion = match reply.result {
            RoomResult::Topology { .. } => RoomResult::Done,
            result => result,
        };
        effects.complete(context.connection, context.request_id, Some(room_id.into()), completion.into());
    }

    fn publish_input_states(&mut self, effects: &mut Effects) {
        for (source, event) in self.channel.input_states() {
            self.deliver(source, event, effects);
        }
    }

    fn broadcast(&mut self, except: Option<Uuid>, effects: &mut Effects) {
        self.publish_input_states(effects);
        self.broadcast_state(except, effects);
    }

    fn broadcast_state(&mut self, except: Option<Uuid>, effects: &mut Effects) {
        for session in self
            .channel
            .identity
            .sessions
            .values()
            .filter(|session| Some(session.id) != except && session.connection.is_some())
        {
            self.deliver(session.id, self.state_event(session.id, session.snapshot_form), effects);
        }
    }

    fn state_event(&self, session: Uuid, form: SnapshotForm) -> Event {
        match form {
            SnapshotForm::Full => Event::State { state: self.channel.snapshot(session) },
            SnapshotForm::Conversation => Event::ConversationState {
                state: self.channel.conversation_snapshot(session),
            },
        }
    }
}
