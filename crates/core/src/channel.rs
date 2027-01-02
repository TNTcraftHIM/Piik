use crate::{
    history::HISTORY_WINDOW,
    host::{HostAction, HostOutput, RequestContext, RoomReply, RoomResult, RoomSummary},
    identity::{Admission, Admitted, Identity, StoredUser},
    input::{InputParticipant, InputRegistration, InputReroute},
    remote::{local_helper_pair, Binding, RemoteRoom, ReplyOwner, RetiredRoomReply},
    transport::{pair, Flow, TransportBook},
    wire::*,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use uuid::Uuid;

mod discovery;
mod media_proof;
mod media_reports;
mod shared_forwarding;
mod shared_screen;
use discovery::{Recovery, Repairs};

// Allow a short burst of typing mistakes across a group. Recover one miss
// every six seconds so a full minute of inactivity restores the whole budget.
const ROOM_CODE_MISSES: u64 = 10;
const ROOM_CODE_REFILL_MS: u64 = 6_000;
const REMOVABLE_ROOM_PAGE_SIZE: usize = 32;

// One slot per publication and controller. Changing selected leaf drops
// the old secret immediately. The source alone times and revokes consent.
#[derive(Clone)]
struct InputLease {
    binding: Uuid,
    route: InputReroute,
    handoff: InputHandoff,
    secret: Option<[u8; 32]>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum InputHandoff {
    None,
    Pending,
    // The source keeps the pending decision on an identical registration.
    // It still needs withdrawal on interruption, but cannot move to a third leaf.
    Repeated,
}

impl InputLease {
    fn registered(&self, publication: Uuid, controller: &InputParticipant) -> bool {
        self.secret.is_some() && self.route.publication_id == publication
            && self.route.controller_session_id == controller.controller_session_id
            && self.route.flow_id == controller.flow_id
    }
}

/// Domain admission, hosted-room directory and shared transport leases.
/// Browsing selects a presentation; it never owns another room's activities.
#[derive(Clone)]
pub struct Channel {
    pub identity: Identity,
    id: Uuid,
    name: String,
    icon: IdentityIcon,
    pub(crate) hosting_mode: HostingMode,
    pub(crate) room_writer: Option<crate::host::ServiceEndpoint>,
    pub(crate) room_creation_policy: RoomCreationPolicy,
    // When the channel's room-code budget will be full again.
    room_code_full_at: u64,
    last_room_code_miss: Option<Uuid>,
    ask_unnamed_member_name: bool,
    restorable_rooms: BTreeMap<String, Uuid>,
    pub(crate) pending_room_deletions: BTreeMap<String, Uuid>,
    pub(crate) remote: BTreeMap<String, RemoteRoom>,
    transports: TransportBook,
    repairs: Repairs,
    shared_forwarding: shared_forwarding::Groups,
    screen_refusals: Vec<(Uuid, Event)>,
    deferred_media: BTreeMap<String, media_reports::Pending>,
    input_registrations: BTreeMap<Uuid, Vec<InputLease>>,
    input_presence: BTreeMap<Uuid, Vec<crate::input::InputParticipant>>,
    ice_servers: Vec<Value>,
    directory_version: u64,
    pub(crate) room_scoped_presence: bool,
    pub(crate) standby_scope: crate::StandbyScope,
    pub(crate) transit_policy: crate::host::TransitPolicy,
    pub(crate) service_transit: Option<crate::host::ServiceEndpoint>,
}

#[derive(Default)]
pub(crate) struct Presence {
    viewer: Uuid,
    sessions: BTreeSet<Uuid>,
    pub users: BTreeSet<Uuid>,
}

impl Presence {
    fn includes(&self, session: &crate::identity::Session) -> bool {
        // The Browser and its App must find each other before binding a helper.
        session.user_id == self.viewer || self.sessions.contains(&session.id)
    }
}

/// Candidates borrowed for one broadcast. The room still decides access.
pub(crate) struct BroadcastDirectory<'a> {
    shared: Vec<&'a RemoteRoom>,
    by_user: BTreeMap<Uuid, RecipientDirectory<'a>>,
}

#[derive(Default)]
struct RecipientDirectory<'a> {
    rooms: Vec<&'a RemoteRoom>,
    sessions: Vec<Uuid>,
}

impl<'a> BroadcastDirectory<'a> {
    fn include(&mut self, user: Uuid, room: &'a RemoteRoom) {
        let Some(RecipientDirectory { rooms, .. }) = self.by_user.get_mut(&user) else { return };
        // Each room is visited once. A creator and several sessions can all
        // name the same user during that visit.
        if rooms.last().is_none_or(|last| last.summary().id != room.summary().id) {
            rooms.push(room);
        }
    }

    fn for_user(&self, user: Uuid) -> std::borrow::Cow<'_, [&'a RemoteRoom]> {
        let Some(own) = self.by_user.get(&user).map(|entry| &entry.rooms).filter(|rooms| !rooms.is_empty()) else {
            return self.shared.as_slice().into();
        };
        if self.shared.is_empty() { return own.as_slice().into(); }
        let mut rooms = self.shared.clone();
        rooms.extend_from_slice(own);
        rooms.sort_unstable_by_key(|r| &r.summary().id);
        rooms.into()
    }
}

pub(crate) enum ConversationDelivery {
    ToWriter,
    ToReader,
    AdvancedHistory(String),
}

#[derive(Default)]
pub(crate) enum HostStateChange {
    #[default]
    None,
    Readers { reading_changed: BTreeSet<Uuid> },
    Routes { sessions: BTreeSet<Uuid> },
    ServiceRelay,
    Room { users: BTreeSet<Uuid> },
    All,
}

pub(crate) struct HostRegistration {
    pub replies: Vec<RetiredRoomReply>,
    pub state_change: HostStateChange,
}

#[derive(Default)]
pub(crate) struct HostAcceptance {
    pub summary_changed: bool,
    pub projection_applied: bool,
    pub state_change: HostStateChange,
    pub repair_input: Option<(Uuid, Event)>,
    pub replies: Vec<RoomReply>,
    pub deletion: Option<(Uuid, RoomReply)>,
}

pub(crate) enum HostSync {
    All,
    Endpoint(Uuid),
    ConnectionRetired(Uuid),
    Retired(BTreeSet<String>),
}

#[derive(Debug, Default, PartialEq, Eq)]
pub enum BroadcastScope {
    #[default]
    None,
    Scoped {
        users: BTreeSet<Uuid>,
        sessions: BTreeSet<Uuid>,
    },
    All,
}

#[cfg(test)]
impl BroadcastScope {
    pub fn any(&self) -> bool {
        !matches!(self, Self::None)
    }
}

pub struct Outcome {
    pub checkpoint: Option<crate::Checkpoint>,
    pub events: Vec<(Uuid, Event)>,
    pub replies: Vec<RetiredRoomReply>,
    pub broadcast: BroadcastScope,
}

pub(crate) struct Retirement {
    pub replies: Vec<RetiredRoomReply>,
    pub recipients: Option<BTreeSet<Uuid>>,
    pub sync: BTreeSet<String>,
}

struct ByteBranch<'a> {
    source: Option<Uuid>,
    upstream: Option<Uuid>,
    downstream: &'a [Uuid],
    receiving: bool,
}

fn valid_byte_tree(
    branches: &BTreeMap<Uuid, ByteBranch<'_>>,
    path: crate::routes::ActivityPath,
    helpers: &BTreeMap<Uuid, Uuid>,
    mut admitted: impl FnMut(Uuid, Uuid) -> bool,
) -> bool {
    let source = branches.values().next().and_then(|branch| branch.source);
    let receivers = branches.iter().filter_map(|(&id, branch)| branch.receiving.then_some(id)).collect();
    let scope = crate::routes::ActivityScope::new(helpers, &receivers);
    // Every assigned parent is reachable from the source through reciprocal child grants.
    let mut stack: Vec<_> = source.into_iter().collect();
    let mut reached = BTreeSet::new();
    while let Some(parent) = stack.pop() {
        let Some(branch) = branches.get(&parent) else {
            continue;
        };
        if !reached.insert(parent) {
            return false;
        }
        for &child in branch.downstream {
            if !branches
                .get(&child)
                .is_some_and(|b| b.upstream == Some(parent))
                || !source.is_some_and(|root| path.permits(root, parent, child, scope))
                || !admitted(parent, child)
            {
                return false;
            }
            stack.push(child);
        }
    }
    branches.iter().all(|(&session, branch)| {
        branch.source == source
            && if Some(session) == source {
                branch.upstream.is_none()
            } else if branch.upstream.is_some() {
                reached.contains(&session) && (branch.receiving || !branch.downstream.is_empty())
            } else {
                branch.receiving && branch.downstream.is_empty()
            }
    })
}

#[test]
fn byte_routes_require_matching_grants_to_a_confirmed_source_path() {
    let [source, relay, viewer, waiting] = [1, 2, 3, 4].map(Uuid::from_u128);
    let first = [relay];
    let next = [viewer];
    let branch = |upstream, downstream, receiving| ByteBranch {
        source: Some(source),
        upstream,
        downstream,
        receiving,
    };
    let mut tree = BTreeMap::from([
        (source, branch(None, &first[..], false)),
        (relay, branch(Some(source), &next[..], false)),
        (viewer, branch(Some(relay), &[][..], true)),
        (waiting, branch(None, &[][..], true)),
    ]);
    let confirmed = |parent, child| [(source, relay), (relay, viewer)].contains(&(parent, child));
    assert!(valid_byte_tree(&tree, Default::default(), &BTreeMap::new(), confirmed));
    assert!(valid_byte_tree(&tree, crate::routes::ActivityPath::ViaService(Some(relay)), &BTreeMap::new(), confirmed));
    assert!(!valid_byte_tree(&tree, crate::routes::ActivityPath::ViaService(Some(waiting)), &BTreeMap::new(), confirmed));
    assert!(!valid_byte_tree(&tree, crate::routes::ActivityPath::ViaService(None), &BTreeMap::new(), confirmed));
    assert!(!valid_byte_tree(&tree, Default::default(), &BTreeMap::new(), |p, c| (p, c) == (source, relay)));
    tree.get_mut(&relay).unwrap().downstream = &[];
    assert!(!valid_byte_tree(&tree, Default::default(), &BTreeMap::new(), confirmed));
    tree.get_mut(&source).unwrap().downstream = &[];
    tree.get_mut(&relay).unwrap().upstream = Some(viewer);
    tree.get_mut(&relay).unwrap().downstream = &next;
    tree.get_mut(&viewer).unwrap().downstream = &first;
    assert!(!valid_byte_tree(&tree, Default::default(), &BTreeMap::new(), confirmed));
}

impl crate::host::RoomProjection {
    // An App declaring Auto replaces a linked page's previous override too.
    fn relay_override(&self, id: Uuid, linked: &BTreeMap<Uuid, crate::identity::LinkedForwardingLimit>) -> Option<u32> {
        linked.get(&id).map(|group| group.limit)
            .unwrap_or_else(|| self.views.get(&id).and_then(|view| view.relay_override))
    }

    pub(crate) fn has_reader(&self, session: Uuid) -> bool {
        self.views.get(&session).is_some_and(crate::RoomRecipient::reads)
    }

    /// Presence, voice and artwork belong to the readers. Route-only updates can
    /// follow the affected pairs. Changes outside these cases use the directory.
    fn state_change(&self, mut previous: Self, restoring_routes: bool, has_controllers: bool) -> HostStateChange {
        if previous == *self {
            return if restoring_routes { HostStateChange::ServiceRelay } else { HostStateChange::None };
        }
        if previous.summary != self.summary || previous.views.len() != self.views.len() {
            return HostStateChange::All;
        }
        // With no linked outputs, transit views or control indicators, routing
        // changes reach snapshots only through the transport book's pairs.
        if !restoring_routes && !has_controllers && self.flows != previous.flows
            && self.views.values().all(|view| view.helper_session_id.is_none() && view.transit_endpoint.is_none())
        {
            previous.flows.clone_from(&self.flows);
            if previous.delivery_frontiers != self.delivery_frontiers {
                previous.delivery_frontiers.clone_from(&self.delivery_frontiers);
            }
            previous.next_route_deadline = self.next_route_deadline;
            return if previous == *self { HostStateChange::Routes { sessions: BTreeSet::new() } }
                else { HostStateChange::All };
        }
        let mut reading_changed = BTreeSet::new();
        for ((session, view), (id, next)) in previous.views.iter_mut().zip(&self.views) {
            if session != id { return HostStateChange::All; }
            if view.reading != next.reading {
                reading_changed.insert(*session);
                view.reading = next.reading;
            }
            if view.file_availability != next.file_availability {
                view.file_availability.clone_from(&next.file_availability);
            }
            if view != next { return HostStateChange::All; }
        }
        if previous.voice != self.voice { previous.voice.clone_from(&self.voice); }
        if previous.participant_session_ids != self.participant_session_ids {
            previous.participant_session_ids.clone_from(&self.participant_session_ids);
        }
        if previous.relay_session_ids != self.relay_session_ids {
            previous.relay_session_ids.clone_from(&self.relay_session_ids);
        }
        if previous.picture != self.picture { previous.picture.clone_from(&self.picture); }
        if previous == *self { HostStateChange::Readers { reading_changed } } else { HostStateChange::All }
    }

    pub(crate) fn route_pairs(&self) -> impl Iterator<Item = (Uuid, Uuid)> + '_ {
        self.flows.iter().map(|flow| pair(flow.sender, flow.receiver)).chain(self.byte_pairs())
    }

    fn byte_pairs(&self) -> impl Iterator<Item = (Uuid, Uuid)> + '_ {
        self.views.iter().flat_map(|(&session, view)| {
            view.files
                .iter()
                .filter_map(|file| file.upstream)
                .chain(view.watch_bytes.iter().filter_map(|plan| plan.upstream))
                .map(move |parent| pair(parent, session))
        })
    }

    fn room_data_grants(&self) -> impl Iterator<Item = ((Uuid, Uuid), String)> + '_ {
        self.byte_pairs()
            .collect::<BTreeSet<_>>()
            .into_iter()
            .map(|pair| (pair, self.summary.id.clone()))
    }
}

impl Channel {
    fn udp_preparation(&self, pair_id: Uuid, first: Uuid, second: Uuid) -> Option<crate::wire::UdpPreparation> {
        use sha2::{Digest, Sha256};

        let endpoints = crate::transport::pair(first, second);
        let edge = crate::transport::DiscoveryEdge::current(endpoints, &self.identity)?;
        if ![first, second].into_iter().all(|id| self.identity.sessions[&id].capabilities.can_prepare_udp) {
            return None;
        }
        let urls = self.ice_servers.iter().filter_map(|server| server.get("urls"))
            .flat_map(|urls| match urls {
                Value::Array(values) => values.as_slice(),
                value => std::slice::from_ref(value),
            })
            .filter_map(Value::as_str);
        crate::udp::stun_servers(urls)?;
        let mut hash = Sha256::new();
        hash.update(b"piik-udp-preparation");
        hash.update(pair_id.as_bytes());
        hash.update(edge.sockets.0.as_bytes());
        hash.update(edge.sockets.1.as_bytes());
        let mut bytes = [0; 16];
        bytes.copy_from_slice(&hash.finalize()[..16]);
        Some(crate::wire::UdpPreparation(uuid::Builder::from_custom_bytes(bytes).into_uuid()))
    }

    pub(crate) fn identity(&self) -> (Uuid, Uuid) {
        (self.id, self.identity.owner_id)
    }

    pub(crate) fn assigned_writer(&self, session: Uuid, connection: Uuid) -> bool {
        self.room_writer == Some(crate::host::ServiceEndpoint { session_id: session, connection_id: connection })
    }

    fn server_writer(&self) -> Option<Uuid> {
        let writer = self.room_writer?;
        let connection = self.identity.sessions.get(&writer.session_id)?.connection?;
        self.assigned_writer(writer.session_id, connection).then_some(writer.session_id)
    }

    /// A lightweight service runs only its own room files. Its owner's other
    /// connections still need the site management inventory.
    fn lightweight_writer(&self, id: Uuid) -> bool {
        self.hosting_mode == HostingMode::Lightweight && self.server_writer() == Some(id)
    }

    pub fn new(owner_key: String, ice_servers: Vec<Value>) -> Self {
        let identity = Identity::new(owner_key);
        Self {
            identity,
            id: Uuid::new_v4(),
            name: "Piik friends".into(),
            icon: IdentityIcon::default(),
            hosting_mode: HostingMode::default(),
            room_writer: None,
            room_creation_policy: RoomCreationPolicy::default(),
            room_code_full_at: 0,
            last_room_code_miss: None,
            ask_unnamed_member_name: false,
            restorable_rooms: BTreeMap::new(),
            pending_room_deletions: BTreeMap::new(),
            remote: BTreeMap::new(),
            transports: TransportBook::default(),
            repairs: BTreeMap::new(),
            shared_forwarding: Default::default(),
            screen_refusals: Vec::new(),
            deferred_media: BTreeMap::new(),
            input_registrations: BTreeMap::new(),
            input_presence: BTreeMap::new(),
            ice_servers,
            directory_version: 0,
            room_scoped_presence: false,
            standby_scope: Default::default(),
            transit_policy: Default::default(),
            service_transit: None,
        }
    }

    #[cfg(test)]
    pub fn join(
        &mut self,
        input: Admission<'_>,
        connection: Uuid,
        now: u64,
    ) -> Result<(Admitted, Option<BTreeSet<Uuid>>), &'static str> {
        let plan = self.identity.prepare_admission(&input, None)?;
        Ok(self.admit_prepared(input, connection, now, plan))
    }

    pub(crate) fn admit_prepared(
        &mut self,
        input: Admission<'_>,
        connection: Uuid,
        now: u64,
        plan: crate::identity::AdmissionPlan,
    ) -> (Admitted, Option<BTreeSet<Uuid>>) {
        let witnessed = self.transports.witnessed_sessions(&self.identity);
        let admitted = self.identity.admit_prepared(&witnessed, input, connection, now, plan);
        let recipients = self.reconcile_presence(admitted.session_id, now);
        (admitted, recipients)
    }

    pub fn handle(
        &mut self,
        context: &RequestContext,
        command: Command,
        prior: &crate::Effects,
        store: Option<&dyn crate::Directory>,
    ) -> Result<Outcome, &'static str> {
        let session_id = context.session_id;
        let now = context.now;
        let rollback = |channel: &Channel| crate::Rollback::new(
            channel, prior, context.connection, context.request_id.clone(), None,
        );
        let user_id = self.identity.sessions[&session_id].user_id;
        enum ScopePlan {
            None,
            All,
            Direct(BroadcastScope),
            Scoped {
                covered: BTreeSet<String>,
                users: BTreeSet<Uuid>,
                sessions: BTreeSet<Uuid>,
            },
        }
        let mut events = Vec::new();
        let mut plan = ScopePlan::None;
        let mut checkpoint = None;
        let mut confirmed_peer = None;
        let mut observed_peer = None;
        let mut restored = false;
        let mut replies = Vec::new();
        match command {
            Command::Join { .. } => return Err("already_joined"),
            Command::SetHelper { helper_session_id } => {
                if let Some(helper) = helper_session_id {
                    let endpoints = self.identity.endpoints();
                    if helper == session_id { return Err("invalid_subscription"); }
                    let endpoint = endpoints.get(&helper).ok_or("helper_unavailable")?;
                    if endpoints[&session_id].member != endpoint.member {
                        return Err("forbidden");
                    }
                    if !endpoint.online_peer() || !endpoints[&session_id].online_peer() {
                        return Err("helper_unavailable");
                    }
                }
                let previous = self.identity.sessions[&session_id].helper_session_id;
                if previous != helper_session_id {
                    let scoped = self.can_scope_presence();
                    let mut covered = BTreeSet::new();
                    let mut users = BTreeSet::new();
                    if scoped {
                        users.insert(user_id);
                        let endpoint = &self.identity.sessions[&session_id];
                        for room in self.remote.values() {
                            if room.binding().is_some_and(|b| b.session() == session_id)
                                || room.directory_sessions().any(|&id| id == session_id)
                                || self.tracks_endpoint(room, endpoint)
                            {
                                // Pruning an old helper view can change this room during reconciliation.
                                covered.insert(room.summary().id.clone());
                                users.extend(self.directory_users(room));
                            }
                        }
                    }
                    self.identity.sessions.get_mut(&session_id).unwrap().helper_session_id = helper_session_id;
                    // Linking a non-forwarding App can withdraw a relay already proposed by the writer.
                    let blocked = helper_session_id.is_some_and(|id|
                        self.identity.sessions[&id].app_forwarding_limit == Some(Some(0)));
                    events.extend(self.sync_hosts(HostSync::Endpoint(session_id), previous.is_some() || blocked, now));
                    if scoped {
                        let endpoint = &self.identity.sessions[&session_id];
                        for room in self.remote.values() {
                            if self.tracks_endpoint(room, endpoint) {
                                users.extend(self.directory_users(room));
                            }
                        }
                        plan = ScopePlan::Scoped {
                            covered,
                            users,
                            sessions: BTreeSet::new(),
                        };
                    } else {
                        plan = ScopePlan::All;
                    }
                }
            }
            Command::ScreenCopyChecked { check_id, answer } => {
                if let Some(decision) = self.shared_forwarding.answer_screen(session_id, check_id, answer) {
                    plan = ScopePlan::All;
                    if let shared_screen::Decision::Reject(lease) = decision {
                        self.reject_screen_copy(lease, now);
                    }
                }
            }
            Command::SetAppForwardingLimit { limit, seq } => {
                let owner = self.identity.sessions.get_mut(&session_id).unwrap();
                let current = owner.app_forwarding_limit.as_mut().ok_or("not_app_session")?;
                if seq >= owner.app_forwarding_seq && (*current != limit || owner.app_forwarding_seq < seq) {
                    let blocked = *current != limit && limit == Some(0);
                    *current = limit;
                    owner.app_forwarding_seq = seq;
                    events.extend(self.sync_hosts(HostSync::Endpoint(session_id), blocked, now));
                    if blocked && !self.can_scope_presence() {
                        plan = ScopePlan::All;
                    } else {
                        let mut users = BTreeSet::new();
                        if blocked {
                            let endpoint = &self.identity.sessions[&session_id];
                            for room in self.remote.values() {
                                if Self::host_online(&self.identity, room) && self.tracks_endpoint(room, endpoint) {
                                    users.extend(self.directory_users(room));
                                }
                            }
                        }
                        plan = ScopePlan::Scoped {
                            covered: BTreeSet::new(),
                            users,
                            sessions: BTreeSet::new(),
                        };
                    }
                }
            }
            Command::HideOfflineMember { user_id: target_id } => {
                if !self.manages_site(user_id) || target_id == self.identity.owner_id {
                    return Err("forbidden");
                }
                if self.identity.sessions.values().any(|session| session.user_id == target_id) {
                    return Err("user_online");
                }
                let offline;
                let target = if let Some(store) = store {
                    offline = store.member(target_id)?;
                    offline.as_ref()
                } else {
                    self.identity.users.get(&target_id)
                }.ok_or("unknown_user")?;
                if !target.unlisted {
                    if let Some(store) = store {
                        let mut updated = target.clone();
                        updated.unlisted = true;
                        store.save(self, crate::DirectoryWrite::User(&updated))?;
                    } else {
                        checkpoint = Some(crate::Checkpoint::User(target_id, rollback(self)));
                    }
                    self.identity.unlist(target_id);
                    self.directory_version = self.directory_version.saturating_add(1);
                    plan = ScopePlan::All;
                }
            }
            Command::UpdateDomain { name, icon, ask_unnamed_member_name } => {
                if !self.manages_site(user_id) {
                    return Err("forbidden");
                }
                let name = name.map(|name| title(&name).ok_or("invalid_domain_name")).transpose()?;
                if name.as_ref().is_some_and(|name| name != &self.name)
                    || icon.as_ref().is_some_and(|icon| icon != &self.icon)
                    || ask_unnamed_member_name.is_some_and(|ask| ask != self.ask_unnamed_member_name)
                {
                    if let Some(store) = store {
                        store.save(self, crate::DirectoryWrite::Metadata {
                            name: name.as_deref().unwrap_or(&self.name),
                            icon: icon.as_ref().unwrap_or(&self.icon),
                            ask_unnamed_member_name: ask_unnamed_member_name.unwrap_or(self.ask_unnamed_member_name),
                        })?;
                    } else {
                        checkpoint = Some(crate::Checkpoint::Header(rollback(self)));
                    }
                }
                if let Some(name) = name {
                    self.name = name;
                }
                if let Some(icon) = icon {
                    self.icon = icon;
                }
                if let Some(ask) = ask_unnamed_member_name {
                    self.ask_unnamed_member_name = ask;
                }
                plan = ScopePlan::All;
            }
            Command::SetHostingMode { mode } => {
                let status = self.hosting_mode_change(user_id).ok_or("forbidden")?;
                if mode != self.hosting_mode {
                    if status != HostingModeChange::Available {
                        return Err("hosting_mode_unavailable");
                    }
                    checkpoint = Some(crate::Checkpoint::Header(rollback(self)));
                    self.hosting_mode = mode;
                    events.extend(self.sync_hosts(HostSync::All, true, now));
                    plan = ScopePlan::All;
                }
            }
            Command::SetRoomCreationPolicy { policy } => {
                if !self.manages_site(user_id) {
                    return Err("forbidden");
                }
                if self.room_creation_policy != policy {
                    checkpoint = Some(crate::Checkpoint::Header(rollback(self)));
                }
                replies = self.set_room_creation_policy(policy);
                plan = ScopePlan::All;
            }
            Command::HostRegister { .. }
            | Command::Conversation { .. }
            | Command::ConversationFanout { .. }
            | Command::CancelRoomCreation { .. }
            | Command::CreateRoom { .. }
            | Command::AdmitRoom { .. }
            | Command::AcceptRoomInstallation { .. }
            | Command::DeleteRoom { .. }
            | Command::RevokeRoomRestore { .. }
            | Command::HostOutput { .. }
            | Command::HostStop { .. } => return Err("invalid_request"),
            Command::Signal {
                pair_id,
                mut payload,
            } => {
                if !payload.valid() {
                    return Err("invalid_signal");
                }
                let peer = self.peer(session_id, pair_id).unwrap();
                if let Some(udp) = &payload.udp {
                    if self.udp_preparation(pair_id, session_id, peer).map(|grant| grant.0) != payload.exchange_id
                        || !match udp {
                            UdpSignal::Offer { .. } => session_id < peer,
                            UdpSignal::Answer { .. } => session_id > peer,
                            UdpSignal::Begin {}
                            | UdpSignal::Ready {}
                            | UdpSignal::Unavailable {}
                            | UdpSignal::Complete
                            | UdpSignal::Unknown => true,
                        }
                    {
                        return Err("invalid_signal");
                    }
                    if udp.unsupported() {
                        payload.udp = Some(UdpSignal::Unavailable {});
                    }
                }
                if let Some(picture) = &payload.picture {
                    let authorized = self.transports.flow(pair_id, picture.flow_id).is_some_and(|flow| {
                        flow.selected && match picture.state {
                            crate::wire::PictureState::Offered => flow.sender == session_id,
                            _ => flow.receiver == session_id,
                        }
                    });
                    if !authorized {
                        if payload.description.is_none() { return Ok(Outcome { events, broadcast: BroadcastScope::None, checkpoint, replies: Vec::new() }); }
                        payload.picture = None;
                    }
                }
                if let Some(tracks) = &mut payload.tracks {
                    // Retired media cannot bind a stream, but must not discard
                    // an in-flight SDP exchange for this still-admitted pair.
                    tracks.retain(|track| {
                        self.transports
                            .flow(pair_id, track.flow_id)
                            .is_some_and(|flow| flow.sender == session_id)
                    });
                }
                events.push((
                    peer,
                    Event::Signal {
                        pair_id,
                        payload,
                    },
                ));
            }
            Command::InputRegister {
                publication_id,
                flow_id,
                secret,
            } => {
                let (binding, publication, _) = self.selected_input(session_id, publication_id)
                    .filter(|(_, _, leaf)| *leaf == flow_id)
                    .ok_or("unassigned_input_route")?;
                let (source, binding) = (publication.session_id, binding.id());
                let registrations = self.input_registrations.entry(source).or_default();
                let mut handoff = InputHandoff::None;
                registrations.retain(|r| {
                    if r.route.publication_id != publication_id || r.route.controller_session_id != session_id {
                        return true;
                    }
                    if r.binding == binding {
                        if r.secret.is_none() && r.route.flow_id != flow_id {
                            handoff = InputHandoff::Pending;
                        } else if r.handoff != InputHandoff::None && r.route.flow_id == flow_id && r.secret == Some(secret) {
                            handoff = InputHandoff::Repeated;
                        }
                    }
                    false
                });
                registrations.push(InputLease {
                    binding, handoff,
                    route: InputReroute { publication_id, controller_session_id: session_id, flow_id },
                    secret: Some(secret),
                });
                events.extend(self.input_states(Some(source)));
            }
            Command::InputPresence { publication_id, mut controllers } => {
                let (room_id, pub_session_id, paused) = self
                    .remote
                    .iter()
                    .find_map(|(id, room)| {
                        let publication = room
                            .projection()?
                            .publications
                            .iter()
                            .find(|p| p.id == publication_id && p.kind == Kind::Screen)?;
                        Some((id.clone(), publication.session_id, publication.paused))
                    })
                    .ok_or("publication_unavailable")?;
                if pub_session_id != session_id { return Err("forbidden"); }
                if paused { controllers.clear(); }
                controllers.retain(|controller| self.input_registrations.get(&session_id).is_some_and(|registrations| {
                    registrations.iter().any(|r| r.registered(publication_id, controller))
                }));
                controllers.sort_by_key(|controller| (controller.controller_session_id, controller.flow_id));
                controllers.dedup();
                if self.input_presence.get(&publication_id).map_or(!controllers.is_empty(), |previous| *previous != controllers) {
                    if controllers.is_empty() { self.input_presence.remove(&publication_id); }
                    else { self.input_presence.insert(publication_id, controllers); }
                    let sessions = self.remote[&room_id]
                        .projection()
                        .into_iter()
                        .flat_map(|p| p.views.iter().filter_map(|(&id, v)| v.reads().then_some(id)))
                        .collect();
                    plan = ScopePlan::Direct(BroadcastScope::Scoped {
                        users: BTreeSet::new(),
                        sessions,
                    });
                }
            }
            Command::LinkState { pair_id, state } => {
                let peer = self.peer(session_id, pair_id).unwrap();
                if matches!(state, LinkState::Disconnected) {
                    if self
                        .transports
                        .observe_disconnected(session_id, context.connection, pair_id, true)
                    {
                        observed_peer = Some(peer);
                        plan = ScopePlan::Scoped {
                            covered: BTreeSet::new(),
                            users: BTreeSet::new(),
                            sessions: BTreeSet::new(),
                        };
                    }
                } else if matches!(state, LinkState::Connected) {
                    let connection = context.connection;
                    if self
                        .transports
                        .observe_disconnected(session_id, connection, pair_id, false)
                    {
                        restored = true;
                        observed_peer = Some(peer);
                        plan = ScopePlan::Scoped {
                            covered: BTreeSet::new(),
                            users: BTreeSet::new(),
                            sessions: BTreeSet::new(),
                        };
                    }
                    let peer_connection =
                        self.identity.sessions.get(&peer).and_then(|s| s.connection);
                    if self
                        .transports
                        .connected(session_id, connection, peer_connection, pair_id)
                    {
                        confirmed_peer = Some(peer);
                    }
                } else if matches!(state, LinkState::Failed) {
                    self.transports.retire(pair_id, &self.identity, now);
                    let mut sessions = BTreeSet::from([session_id, peer]);
                    let mut affected = Vec::new();
                    for (id, room) in &mut self.remote {
                        if room.failed_pair(session_id, peer) {
                            if let Some(projection) = room.projection() {
                                sessions.extend(projection.views.keys().copied());
                            }
                            affected.push(id.clone());
                        }
                    }
                    let covered: BTreeSet<_> = affected.iter().cloned().collect();
                    events.extend(self.sync_rooms(affected, now));
                    plan = ScopePlan::Scoped {
                        covered,
                        users: BTreeSet::new(),
                        sessions,
                    };
                }
            }
            Command::Unpublish { .. } | Command::Subscribe { enabled: false, .. } => {}
            Command::Subscribe { .. }
            | Command::ReconcileScreen { .. }
            | Command::SetScreenDirectLimit { .. }
            | Command::SetTitle { .. }
            | Command::SetPaused { .. }
            | Command::TransferSource { .. }
            | Command::FlowState { .. } => return Err("publication_unavailable"),
            _ => return Err("room_unavailable"),
        }
        let mut changed_peers = BTreeSet::new();
        let mut recovery = observed_peer
            .filter(|&peer| restored && confirmed_peer.is_none() && self.transports.is_live(pair(session_id, peer), &self.identity))
            .map(|peer| Recovery { pair: pair(session_id, peer), rooms: BTreeSet::new() });
        let broadcast = match plan {
            ScopePlan::All => {
                self.reconcile(now);
                BroadcastScope::All
            }
            ScopePlan::Scoped { covered, users, sessions } => {
                self.scope_reconciled(now, &covered, users, sessions, recovery.as_mut())
            }
            ScopePlan::Direct(scope) => scope,
            ScopePlan::None => {
                if confirmed_peer.is_some() {
                    // A fresh physical proof may change other leases, but grants and room
                    // views remain with the writer until its output arrives.
                    for (a, b) in self.reconcile_transports(&self.identity.endpoints(), now) {
                        changed_peers.extend([a, b]);
                    }
                }
                BroadcastScope::None
            }
        };
        if let Some(peer) = confirmed_peer.or(observed_peer) {
            let recovered = recovery.filter(|link| self.transports.is_live(link.pair, &self.identity));
            let rooms: Vec<_> = self
                .remote
                .iter()
                .filter(|(id, room)| {
                    let scope = room.pair_sessions(self.service_transit, None);
                    scope.contains(&session_id)
                        && scope.contains(&peer)
                        && (confirmed_peer.is_some()
                            || recovered.as_ref().is_some_and(|link| link.rooms.contains(*id))
                            || room.projection().is_some_and(|p| {
                                p.flows.iter().any(|f| {
                                    (f.receiver == session_id && f.sender == peer)
                                        || (f.sender == session_id && f.receiver == peer && !f.selected)
                                })
                            }))
                })
                .map(|(id, _)| id.clone())
                .collect();
            events.extend(self.sync_rooms(rooms, now));
        }
        for id in changed_peers {
            if self.identity.sessions.get(&id).is_some_and(|session|
                session.connection.is_some() && matches!(session.snapshot_form, SnapshotForm::Full)) {
                events.push((id, Event::State { state: self.snapshot(id) }));
            }
        }
        Ok(Outcome {
            checkpoint,
            events,
            replies,
            broadcast,
        })
    }

    // The persistent directory owns offline identities. Keep only the inputs
    // to active/recovering sessions and the summaries visible in snapshots.
    pub(crate) fn release_members(&mut self) {
        if !self.identity.persistent() { return; }
        let mut keep = BTreeSet::new();
        for room in self.remote.values() {
            keep.insert(room.summary().creator_id);
            if self.room_scoped_presence {
                if let Some((_, projection)) = room.projected_binding() {
                    keep.extend(Self::projected_members(projection, &self.identity));
                }
            }
        }
        self.identity.retain(&keep);
    }

    fn projected_members<'a>(
        projection: &'a crate::host::RoomProjection, identity: &'a Identity,
    ) -> impl Iterator<Item = Uuid> + 'a {
        projection.views.iter()
            .filter(|(id, view)| view.reads() && identity.sessions.contains_key(id))
            .filter_map(|(_, view)| view.members.as_deref())
            .flatten().copied()
    }

    pub(crate) fn retire_sessions(&mut self, ids: &[Uuid], now: u64) -> Retirement {
        // Capture former readers (including offline directories) before removing
        // the writer, its views or the last session of a user.
        let scoped = self.can_scope_presence();
        let mut users = BTreeSet::new();
        let mut rooms = BTreeSet::new();
        let mut retiring: BTreeMap<_, _> = ids.iter().enumerate().map(|(index, &id)| (id, (index, false))).collect();
        if scoped {
            // A page advertises its helper even before the writer sees that App.
            let affected = |id: &Uuid| retiring.contains_key(id) || self.identity.sessions.get(id)
                .and_then(|session| session.helper_session_id)
                .is_some_and(|helper| retiring.contains_key(&helper));
            users.extend(ids.iter().map(|id| self.identity.sessions[id].user_id));
            for (id, room) in &self.remote {
                if room.is_reserved() && retiring.keys().any(|session| room.reserved_by(*session)) {
                    users.insert(self.identity.owner_id);
                }
                if room.hidden_private() && (room.directory_sessions().any(affected)
                    || room.binding().is_some_and(|b| affected(&b.session()))
                    || room.projection().is_some_and(|p| p.relay_session_ids.iter().any(affected)))
                {
                    users.extend(self.directory_users(room));
                    rooms.insert(id.clone());
                }
            }
        }
        // Unlink in one pass, attributing each change to whichever endpoint
        // retires first, as when the same sessions leave one at a time.
        for page in self.identity.sessions.values_mut() {
            let Some(helper) = page.helper_session_id else { continue };
            let Some(&(index, _)) = retiring.get(&helper) else { continue };
            if retiring.get(&page.id).is_some_and(|&(at, _)| at < index) { continue; }
            page.helper_session_id = None;
            retiring.get_mut(&helper).unwrap().1 = true;
        }
        let mut sync = BTreeSet::new();
        let replies = ids.iter().flat_map(|id| self.retire_session(*id, retiring[id].1, &mut sync)).collect();
        let recipients = if scoped {
            // A retiring helper can change grants outside its own rooms.
            let mut sessions = BTreeSet::new();
            self.scoped_changes(now, &rooms, None, None, Some(&mut sessions)).map(|pairs| {
                for endpoint in pairs.into_iter().flat_map(|(a, b)| [a, b]).chain(sessions) {
                    if let Some(session) = self.identity.sessions.get(&endpoint) {
                        users.insert(session.user_id);
                    }
                }
                users
            })
        } else {
            self.reconcile(now);
            None
        };
        self.release_members();
        Retirement { replies, recipients, sync }
    }

    fn retire_session(&mut self, session_id: Uuid, was_helper: bool, sync: &mut BTreeSet<String>) -> Vec<RetiredRoomReply> {
        let removed = self.identity.retire_session(session_id);
        self.input_registrations.remove(&session_id);
        // Explicit leave retires a connected session. Only disconnected sessions expire.
        let reason = if removed.connection.is_some() { OfflineReason::Stopped } else { OfflineReason::Expired };
        let unlinked = was_helper || removed.helper_session_id.is_some();
        let mut replies = Vec::new();
        self.remote.retain(|id, room| {
            if room.reserved_by(session_id) { return false; }
            if room.retire_session(session_id, removed.user_id, unlinked, reason, &mut replies) {
                sync.insert(id.clone());
            }
            true
        });
        replies
    }

    pub(crate) fn retry_due_connections(&mut self, now: u64) -> BroadcastScope {
        if self.transports.take_due_retry(now) {
            return self.scope_reconciled(now, &BTreeSet::new(), BTreeSet::new(), BTreeSet::new(), None);
        }
        BroadcastScope::None
    }

    pub(crate) fn expire_sessions(&mut self, now: u64) -> Option<Retirement> {
        let witnessed = self.transports.witnessed_sessions(&self.identity);
        let expired = self.identity.expired(now, &witnessed);
        (!expired.is_empty()).then(|| self.retire_sessions(&expired, now))
    }

    pub(crate) fn reconcile(&mut self, now: u64) -> BTreeSet<(Uuid, Uuid)> {
        self.reconcile_tracking(now, None, None, None).0
    }

    fn reconcile_tracking(
        &mut self, now: u64, covered: Option<&BTreeSet<String>>, recovery: Option<&mut Recovery>,
        mut room_users: Option<&mut BTreeSet<Uuid>>,
    ) -> (BTreeSet<(Uuid, Uuid)>, bool) {
        let endpoints = self.identity.endpoints();
        self.service_transit = self.service_transit.filter(|service| {
            self.identity
                .sessions
                .get(&service.session_id)
                .is_some_and(|session| session.connection == Some(service.connection_id))
        });
        let transports = &self.transports;
        let mut unscoped = false;
        for room in self.remote.values_mut() {
            if !room.needs_pruning(&endpoints) { continue; }
            // Only pruning changes projections here. Compare one room at a time,
            // stopping comparisons once a full broadcast is required.
            let previous = room.projection().filter(|p|
                !unscoped && covered.is_some_and(|ids| !ids.contains(&p.summary.id))).cloned();
            room.prune_projection(&endpoints, self.service_transit, self.transit_policy, |pair| transports.has_pair(pair));
            let Some(before) = previous.filter(|p| Some(p) != room.projection()) else { continue };
            // A writer reply can prune a second room whose revocation is still pending.
            // Its directory includes the current views. Include removed devices as well.
            if let Some(users) = room_users.as_deref_mut().filter(|_| room.hidden_private()) {
                users.extend(room.directory_sessions().chain(before.views.keys())
                    .filter_map(|id| endpoints.get(id).map(|e| e.member.user_id)));
                users.insert(room.summary().creator_id);
            } else {
                unscoped = true;
            }
        }
        let changed_pairs = self.plan_transports(&endpoints, now, recovery);
        self.prune_media_reports();
        let rejected = self.shared_forwarding.reconcile(&self.identity, self.remote.values(), &self.transports);
        for lease in rejected {
            self.reject_screen_copy(lease, now);
        }
        (changed_pairs, unscoped)
    }

    fn reject_screen_copy(&mut self, lease: shared_screen::CopyLease, now: u64) {
        let Some(room_id) = self.publication_room_id(lease.demand.publication) else { return; };
        let current_binding = self.remote[&room_id].binding().map(Binding::id);
        let Some(connection) = self.identity.sessions.get(&lease.sender).and_then(|session| session.connection) else { return; };
        if current_binding != Some(lease.demand.binding) { return; }

        let context = RequestContext { connection, session_id: lease.sender, request_id: None, now };
        if let Ok(event) = self.host_input(&room_id, HostAction::FlowState {
            context, flow_id: lease.flow, sender: lease.sender, receiver: lease.demand.receiver,
            state: FlowState::CapacityUnavailable,
        }, now) {
            self.screen_refusals.push(event);
        }
    }

    pub(crate) fn take_screen_refusals(&mut self) -> Vec<(Uuid, Event)> {
        std::mem::take(&mut self.screen_refusals)
    }

    pub fn export_state(&self) -> DurableState {
        DurableState {
            version: DurableState::VERSION,
            users: self.identity.export_users(),
            header: self.export_header(),
        }
    }

    pub(crate) fn export_header(&self) -> DomainStateHeader {
        DomainStateHeader { hosted_rooms: self.directory_rooms(), ..self.directory_header() }
    }

    pub(crate) fn directory_rooms(&self) -> BTreeMap<String, DirectoryRoom> {
        self.remote
            .iter()
            .filter(|(_, room)| !room.is_reserved())
            .map(|(id, room)| (id.clone(), DirectoryRoom { summary: room.summary().clone(), installation: room.installation }))
            .collect()
    }

    pub(crate) fn directory_header(&self) -> DomainStateHeader {
        self.directory_header_with(&self.name, &self.icon, self.ask_unnamed_member_name)
    }

    pub(crate) fn directory_header_with(&self, name: &str, icon: &IdentityIcon, ask_unnamed_member_name: bool) -> DomainStateHeader {
        DomainStateHeader {
            hosting_mode: self.hosting_mode,
            room_creation_policy: self.room_creation_policy,
            ask_unnamed_member_name,
            restorable_rooms: self.restorable_rooms.clone(),
            pending_room_deletions: self.pending_room_deletions.clone(),
            id: self.id,
            name: name.to_owned(),
            icon: icon.clone(),
            owner_id: self.identity.owner_id,
            hosted_rooms: BTreeMap::new(),
        }
    }

    fn selected_input(&self, controller: Uuid, publication: Uuid) -> Option<(&Binding, &PublicationInfo, Uuid)> {
        self.remote.values().find_map(|room| {
            let (binding, projection) = room.projected_binding()?;
            let view = projection.views.get(&controller)?;
            if !view.reads() || !view.subscriptions.contains(&publication) {
                return None;
            }
            let screen = projection.publications.iter().find(|p| p.id == publication && p.kind == Kind::Screen)?;
            let leaf = projection.flows.iter().find(|f| {
                f.publication_id == publication && f.receiver == controller && f.selected
            })?;
            Some((binding, screen, leaf.id))
        })
    }

    // Secrets have only this private source-directed event, never room-host work,
    // public snapshots or the durable directory.
    pub(crate) fn input_states(&mut self, refresh: Option<Uuid>) -> Vec<(Uuid, Event)> {
        let mut events = Vec::new();
        let mut sources = std::mem::take(&mut self.input_registrations);
        for (&source, leases) in &mut sources {
            let previous = leases.len();
            let mut changed = false;
            leases.retain_mut(|lease| {
                let route = lease.route;
                let Some((binding, screen, selected)) =
                    self.selected_input(route.controller_session_id, route.publication_id) else { return false; };
                if screen.session_id != source || binding.id() != lease.binding { return false; }
                let registered = selected == route.flow_id && lease.secret.is_some();
                if registered && lease.handoff == InputHandoff::None { return true; }
                // A missing route, pause or loss of authority breaks continuity.
                // Keep the original leaf across consecutive committed switches.
                if screen.paused || !binding.routes_current()
                    || ![source, route.controller_session_id].iter().all(|id|
                        self.identity.sessions.get(id).is_some_and(|s| s.connection.is_some() && binding.keeps_reader(s.user_id)))
                {
                    // The source still holds consent until this replacement is granted.
                    // Withdraw its registration so the source retires that consent too.
                    return false;
                }
                if selected == route.flow_id && !registered { return false; }
                if lease.secret.is_some() {
                    let approved = self.input_presence.get(&route.publication_id).is_some_and(|people|
                        people.iter().any(|p| lease.registered(route.publication_id, p)));
                    if registered {
                        if approved { lease.handoff = InputHandoff::None; }
                        return true;
                    }
                    if !approved && lease.handoff != InputHandoff::Pending { return false; }
                    lease.handoff = InputHandoff::None;
                    lease.secret = None;
                    changed = true;
                }
                true
            });
            if changed || previous != leases.len() || refresh == Some(source) {
                let mut registrations = Vec::new();
                let mut rerouting = Vec::new();
                for lease in leases.iter() {
                    let InputReroute { publication_id, controller_session_id, flow_id } = lease.route;
                    if let Some(secret) = lease.secret {
                        registrations.push(InputRegistration { publication_id, controller_session_id, flow_id, secret });
                    } else {
                        rerouting.push(lease.route);
                    }
                }
                events.push((source, Event::InputState { registrations, rerouting }));
            }
            // A resuming source may have missed the final removal.
            if leases.is_empty() { *leases = Vec::new(); }
        }
        self.input_registrations = sources;
        if self.input_presence.is_empty() { return events; }
        let paused: BTreeSet<_> = self.remote.values().filter_map(|room| room.projection())
            .flat_map(|projection| &projection.publications).filter(|publication| publication.paused)
            .map(|publication| publication.id).collect();
        self.input_presence.retain(|publication, controllers| {
            if paused.contains(publication) { return false; }
            controllers.retain(|controller| self.input_registrations.values().flatten()
                .any(|r| r.registered(*publication, controller)));
            !controllers.is_empty()
        });
        events
    }

    pub fn import_state(&mut self, state: DurableState) -> Result<(), &'static str> {
        let mut identity = Identity::new(self.identity.owner_key.clone());
        identity.restore_users(state.header.owner_id, state.users)?;
        if state.header.creators().any(|creator| !identity.knows(&creator)) {
            return Err("invalid_state");
        }
        self.install_directory(state.version, state.header, identity)
    }

    pub(crate) fn install_directory(
        &mut self, version: u32, header: DomainStateHeader, identity: Identity,
    ) -> Result<(), &'static str> {
        if version != DurableState::VERSION { return Err("invalid_state"); }
        header.validate()?;
        let name = title(&header.name).ok_or("invalid_state")?;
        self.identity = identity;
        self.shared_forwarding = Default::default();
        self.id = header.id;
        self.name = name;
        self.icon = header.icon;
        self.hosting_mode = header.hosting_mode;
        self.room_writer = None;
        self.room_creation_policy = header.room_creation_policy;
        self.room_code_full_at = 0;
        self.last_room_code_miss = None;
        self.ask_unnamed_member_name = header.ask_unnamed_member_name;
        self.directory_version = self.directory_version.saturating_add(1);
        self.restorable_rooms = header.restorable_rooms;
        self.pending_room_deletions = header.pending_room_deletions;
        self.remote = header
            .hosted_rooms
            .into_iter()
            .map(|(id, stored)| {
                let mut room = RemoteRoom::restored(stored.summary);
                room.installation = stored.installation;
                (id, room)
            })
            .collect();
        self.transports = TransportBook::default();
        self.deferred_media.clear();
        self.input_registrations.clear();
        self.input_presence.clear();
        Ok(())
    }

    pub fn peer(&self, endpoint: Uuid, pair_id: Uuid) -> Option<Uuid> {
        self.transports.peer(endpoint, pair_id)
    }

    // The channel resolves the number. The room writer still checks the current
    // invitation or password when it processes the request.
    fn room_code(&self, room: &RemoteRoom) -> Option<(u32, Option<[u8; 32]>)> {
        use sha2::{Digest, Sha256};

        let projection = room.projection()?;
        if !projection.capabilities.invite_code || !Self::host_online(&self.identity, room) {
            return None;
        }
        let summary = &projection.summary;
        let digest = match summary.access {
            RoomAccess::Public => None,
            RoomAccess::Private if summary.has_password => Some(projection.password_code_digest?),
            RoomAccess::Private => Some(projection.invitation_digest?),
        };
        let mut hash = Sha256::new();
        hash.update(b"piik-room-code-v1");
        hash.update(self.id.as_bytes());
        hash.update(summary.id.as_bytes());
        if let Some(value) = digest { hash.update(value); }
        let bytes = hash.finalize();
        Some((u32::from_be_bytes(bytes[..4].try_into().unwrap()) % 1_000_000, digest))
    }

    fn resolve_room_code(&self, code: u32) -> Result<(&str, Option<[u8; 32]>), &'static str> {
        let mut matches = self.remote.iter().filter_map(|(id, room)| {
            let (number, digest) = self.room_code(room)?;
            (number == code).then_some((id.as_str(), digest))
        });
        let found = matches.next().ok_or("room_access_required")?;
        // Never select a room by directory order if two short codes coincide.
        if matches.next().is_some() { return Err("room_code_ambiguous"); }
        Ok(found)
    }

    pub(crate) fn issue_room_code(&self, session: Uuid, id: &str) -> Result<ReplyResult, &'static str> {
        let room = self.remote.get(id).ok_or("room_unavailable")?;
        if room.summary().creator_id != self.identity.sessions[&session].user_id {
            return Err("forbidden");
        }
        if room.projection().is_none() || !Self::host_online(&self.identity, room) {
            return Err("room_unavailable");
        }
        let (code, _) = self.room_code(room).ok_or("room_access_required")?;
        self.resolve_room_code(code)?;
        Ok(ReplyResult::RoomCode { code: format!("{code:06}") })
    }

    pub(crate) fn enter_room_code(&mut self, context: RequestContext, code: &str, password: Option<String>)
        -> Result<(Uuid, Event), &'static str>
    {
        if code.len() != 6 || !code.bytes().all(|b| b.is_ascii_digit()) {
            return Err("room_access_required");
        }
        // Check before resolving so a limited caller learns nothing about hidden rooms.
        // Leave the last lookup for someone other than the member who spent the previous one.
        let user = self.identity.sessions[&context.session_id].user_id;
        let reserve = u64::from(self.last_room_code_miss == Some(user));
        let debt = self.room_code_full_at.saturating_sub(context.now);
        if debt > (ROOM_CODE_MISSES - 1 - reserve) * ROOM_CODE_REFILL_MS {
            return Err("rate_limited");
        }
        let number = code.parse().map_err(|_| "room_access_required")?;
        let (id, digest) = match self.resolve_room_code(number) {
            Ok(found) => found,
            Err(error) => {
                self.last_room_code_miss = Some(user);
                self.room_code_full_at = self.room_code_full_at.max(context.now)
                    .saturating_add(ROOM_CODE_REFILL_MS);
                return Err(error);
            }
        };
        let id = id.to_owned();
        let Some(digest) = digest else {
            return self.forward_room(&id, context, Command::EnterRoom {
                room_id: id.clone(), password: None, invite_key: None,
            });
        };
        let protected = self.remote[&id].summary().has_password;
        if protected && password.is_none() { return Err("room_password_required"); }
        let now = context.now;
        self.forward_request(&id, HostAction::RedeemRoomCode {
            context, digest, password: password.filter(|_| protected),
        }, now)
    }

    pub(crate) fn command_room(&self, session: Uuid, command: &Command) -> Option<String> {
        match command {
            Command::StartWatch { room_id, .. }
            | Command::SetWatchByteSource { room_id, .. }
            | Command::UpdateWatch { room_id, .. }
            | Command::ReportWatchViewing { room_id, .. }
            | Command::JoinWatch { room_id, .. }
            | Command::StopWatch { room_id, .. }
            | Command::Browse { room_id, .. }
            | Command::RoomDataState { room_id, .. }
            | Command::FileOffer { room_id, .. }
            | Command::ByteBranchRefused { room_id, .. }
            | Command::ForwardingAvailable { room_id, .. }
            | Command::FileReceive { room_id, .. }
            | Command::ObserveFiles { room_id, .. }
            | Command::UpdateRoom { room_id, .. }
            | Command::EnterRoom { room_id, .. }
            | Command::RoomInvite { room_id }
            | Command::GetRoomInvite { room_id }
            | Command::RevokeRoomAccess { room_id, .. }
            | Command::Voice { room_id, .. } => Some(room_id.clone()),
            Command::RelayCapacity { room_id, .. } => Some(room_id.clone()),
            Command::Publish { publication } => Some(publication.room_id.clone()),
            Command::Subscribe { publication_id, enabled: false, .. } => {
                self.publication_room_id(*publication_id).or_else(|| {
                    let old = crate::wire::ViewSource::Screen(*publication_id);
                    self.remote.iter().find_map(|(id, room)| {
                        let view = room.projection()?.views.get(&session)?;
                        (view.reads() && view.handoffs.iter().any(|p| p.predecessor == old))
                            .then(|| id.clone())
                    })
                })
            }
            Command::Unpublish { publication_id, .. }
            | Command::ReconcileScreen { publication_id, .. }
            | Command::SetScreenDirectLimit { publication_id, .. }
            | Command::SetTitle { publication_id, .. }
            | Command::SetPaused { publication_id, .. }
            | Command::TransferSource { publication_id, .. }
            | Command::Subscribe { publication_id, .. } => {
                self.publication_room_id(*publication_id)
            }
            Command::FlowState {
                flow_id, pair_id, ..
            } => self
                .transports
                .flow(*pair_id, *flow_id)
                .and_then(|flow| self.publication_room_id(flow.publication_id)),
            _ => None,
        }
    }

    fn publication_room_id(&self, publication_id: Uuid) -> Option<String> {
        self.remote.iter().find_map(|(id, room)| {
            room.projection()
                .is_some_and(|projection| {
                    projection
                        .publications
                        .iter()
                        .any(|publication| publication.id == publication_id)
                })
                .then(|| id.clone())
        })
    }

    pub(crate) fn register_host(
        &mut self,
        session: Uuid,
        connection: Uuid,
        summary: RoomSummary,
        installation: Uuid,
        resume: Option<Uuid>,
        now: u64,
        save: impl FnOnce(&Self, &RoomSummary, Uuid) -> Result<(), &'static str>,
    ) -> Result<(Vec<(Uuid, Event)>, HostRegistration), &'static str> {
        let member = self
            .identity
            .member(self.identity.sessions[&session].user_id)?;
        let assigned = match self.hosting_mode {
            HostingMode::Lightweight => summary.creator_id == member.user_id,
            HostingMode::Hosted => self.assigned_writer(session, connection),
        };
        if !assigned {
            return Err("forbidden");
        }
        self.check_room_policy(&summary)?;
        let room_id = summary.id.clone();
        let remote = self.remote.get(&room_id).ok_or("room_not_in_domain")?;
        if remote.summary().creator_id != summary.creator_id {
            return Err("forbidden");
        }
        // First registration completes the active creation reservation. Reopening any
        // admitted or imported entry only compares its previously accepted identity.
        let creating = remote.is_reserved();
        if installation.is_nil() || !(remote.installation == Some(installation) || (creating && remote.installation.is_none())) {
            return Err("room_installation_mismatch");
        }
        // A live owner in another page is not displaced by opening its local data.
        if Self::hosted_by_other_online_session(&self.identity, remote, session) {
            return Err("room_already_hosted");
        }
        if creating || remote.summary() != &summary {
            save(self, &summary, installation)?;
        }
        let change = self.room_change(&room_id);
        let remote = self.remote.get_mut(&room_id).expect("validated directory entry");
        if creating { remote.installation = Some(installation); }
        let (id, replies) = remote.bind(session, connection, summary, resume);
        self.release_members();
        let mut events = vec![(
            session,
            Event::HostBound {
                room_id: room_id.clone(),
                binding_id: id,
            },
        )];
        events.push(self.host_input(&room_id, HostAction::Sync, now)
            .expect("the new binding belongs to the current connection"));
        self.remote
            .get_mut(&room_id)
            .unwrap()
            .binding_mut()
            .unwrap()
            .invalidate_scope_and_read_policy();
        let state_change = self.reconcile_host(&room_id, change, now);
        Ok((events, HostRegistration { replies, state_change }))
    }

    pub(crate) fn create_room(
        &mut self,
        session: Uuid,
        room: crate::host::RoomCreationSettings,
        has_password: bool,
    ) -> Result<RoomSummary, &'static str> {
        let creation = self.prepare_creation(session, room, has_password)?;
        self.reserve_creation(&creation)?;
        Ok(creation.summary)
    }

    fn manages_site(&self, user: Uuid) -> bool {
        user == self.identity.owner_id
    }

    // Both modes can keep the Server's own rooms on the same installed writer.
    // No directory entry, local history or pending deletion changes hands.
    fn hosting_mode_change(&self, user: Uuid) -> Option<HostingModeChange> {
        use HostingModeChange::*;
        if !self.manages_site(user) { return None; }
        let writer = self.room_writer?;
        if !self.identity.sessions.get(&writer.session_id).is_some_and(|session|
            session.connection == Some(writer.connection_id) && session.user_id == self.identity.owner_id
        ) { return Some(WriterOffline); }
        if self.room_scoped_presence() { return Some(RoomPresence); }
        if !self.pending_room_deletions.is_empty() { return Some(RoomBusy); }
        if !self.restorable_rooms.is_empty() { return Some(RoomStorage); }
        let mut status = Available;
        for room in self.remote.values() {
            if room.is_reserved() {
                status = RoomBusy;
            } else if room.summary().creator_id != self.identity.owner_id
                || room.installation.is_none()
                || !room.binding().is_some_and(|binding| self.assigned_writer(binding.session(), binding.connection()))
            {
                return Some(RoomStorage);
            }
        }
        Some(status)
    }

    /// What the site lets this person ask of it, by the checks its commands make.
    fn permissions(&self, user: Uuid) -> Vec<Permission> {
        Permission::held([
            (Permission::CreateRoom, self.check_room_creator(user).is_ok()),
            (Permission::ManageSite, self.manages_site(user)),
        ])
    }

    /// What a room's writer may say of one recipient. A name this build knows
    /// must hold by the facts the site has, and the site's own names are never
    /// a writer's to give. A name it does not know is not passed on.
    fn writer_may_say(&self, view: &crate::RoomRecipient, user: Uuid, room: &RoomSummary) -> bool {
        let creator = room.creator_id;
        view.can.iter().all(|permission| match permission {
            Permission::Read | Permission::Other(_) => true,
            Permission::Manage => view.reads() && user == creator,
            Permission::Leave => view.reads() && user != creator && room.access == RoomAccess::Private,
            Permission::Moderate => view.reads() && (user == creator || self.manages_site(user)),
            Permission::Remove | Permission::CreateRoom | Permission::ManageSite => false,
        })
    }

    pub(crate) fn check_room_creator(&self, user: Uuid) -> Result<(), &'static str> {
        if self.room_creation_policy.permits_request(user == self.identity.owner_id, None) {
            Ok(())
        } else {
            Err("room_creation_restricted")
        }
    }

    pub(crate) fn prepare_creation(
        &self,
        session: Uuid,
        room: crate::host::RoomCreationSettings,
        has_password: bool,
    ) -> Result<crate::RoomCreation, &'static str> {
        let endpoint = self
            .identity
            .sessions
            .get(&session)
            .ok_or("disconnected")?;
        let connection = endpoint.connection.ok_or("disconnected")?;
        let creator = self.identity.member(endpoint.user_id)?.user_id;
        Ok(crate::RoomCreation {
            summary: room.assigned(Uuid::new_v4().to_string(), creator, has_password),
            session,
            connection,
        })
    }

    pub(crate) fn reserve_creation(
        &mut self,
        creation: &crate::RoomCreation,
    ) -> Result<(), &'static str> {
        self.check_room_policy(&creation.summary)?;
        self.insert_validated_room(creation.summary.clone())?;
        self.remote.get_mut(&creation.summary.id).unwrap().reserve_for(creation.session);
        Ok(())
    }

    pub(crate) fn admit_room(
        &mut self,
        session: Uuid,
        room: RoomSummary,
    ) -> Result<HostStateChange, &'static str> {
        let member = self
            .identity
            .member(self.identity.sessions[&session].user_id)?;
        if room.creator_id != member.user_id {
            return Err("forbidden");
        }
        if !valid_id(&room.id) {
            return Err("invalid_room_id");
        }
        self.check_room_policy(&room)?;
        if let Some(current) = self.remote.get(&room.id) {
            if current.summary().creator_id != room.creator_id {
                return Err("forbidden");
            }
            if Self::hosted_by_other_online_session(&self.identity, current, session) {
                return Err("room_host_conflict");
            }
            return Ok(HostStateChange::None);
        }
        if member.user_id != self.identity.owner_id
            && self.restorable_rooms.get(&room.id) != Some(&member.user_id)
        {
            return Err("room_not_in_domain");
        }
        let id = room.id.clone();
        self.insert_validated_room(room)?;
        Ok(self.room_change(&id))
    }

    pub(crate) fn accept_room_installation(
        &mut self, session: Option<Uuid>, creator: Uuid, id: &str, installation: Uuid, now: u64,
    ) -> Result<(Vec<RetiredRoomReply>, HostStateChange), &'static str> {
        let room = self.remote.get(id).ok_or("room_not_in_domain")?;
        if room.summary().creator_id != creator { return Err("forbidden"); }
        if session.is_some_and(|session| Self::hosted_by_other_online_session(&self.identity, room, session)) {
            return Err("room_host_conflict");
        }
        // The directory can still describe the replaced copy. Admission and
        // registration check the incoming settings against the current policy.
        self.check_room_creator(creator)?;
        if installation.is_nil() { return Err("invalid_room_installation"); }
        if room.installation == Some(installation) {
            return Ok((Vec::new(), HostStateChange::None));
        }
        let change = self.room_change(id);
        let room = self.remote.get_mut(id).unwrap();
        let replies = room.pause_and_forget_readers(OfflineReason::Replaced);
        room.installation = Some(installation);
        self.release_members();
        let change = self.reconcile_host(id, change, now);
        Ok((replies, change))
    }

    fn hosted_by_other_online_session(identity: &Identity, room: &RemoteRoom, session: Uuid) -> bool {
        room.binding().is_some_and(|binding| {
            binding.session() != session
                && identity
                    .sessions
                    .get(&binding.session())
                    .is_some_and(|s| s.connection.is_some())
        })
    }

    fn insert_validated_room(&mut self, room: RoomSummary) -> Result<(), &'static str> {
        if self.pending_room_deletions.contains_key(&room.id) {
            return Err("room_not_in_domain");
        }
        self.restorable_rooms.remove(&room.id);
        self.remote
            .insert(room.id.clone(), RemoteRoom::restored(room));
        Ok(())
    }

    pub(crate) fn set_room_creation_policy(
        &mut self,
        policy: RoomCreationPolicy,
    ) -> Vec<RetiredRoomReply> {
        self.room_creation_policy = policy;
        let mut replies = Vec::new();
        self.remote.retain(|_, room| {
            !room.is_reserved() || policy.permits(Some(self.identity.owner_id), room.summary())
        });
        for room in self.remote.values_mut() {
            if !policy.permits(Some(self.identity.owner_id), room.summary()) {
                replies.extend(room.pause_and_forget_readers(OfflineReason::Paused));
            } else {
                room.lift_policy_pause();
            }
        }
        self.release_members();
        replies
    }

    pub(crate) fn check_room_policy(&self, summary: &RoomSummary) -> Result<(), &'static str> {
        if self
            .room_creation_policy
            .permits(Some(self.identity.owner_id), summary)
        {
            Ok(())
        } else {
            Err("room_creation_restricted")
        }
    }

    pub(crate) fn has_saved_room(&self, id: &str) -> bool {
        self.remote.get(id).is_some_and(|room| !room.is_reserved())
            || self.restorable_rooms.contains_key(id)
    }

    pub(crate) fn can_remove_room(&self, session: Uuid, id: &str, restore_only: bool) -> Result<(), &'static str> {
        let member = self
            .identity
            .member(self.identity.sessions[&session].user_id)?;
        let creator = self
            .remote
            .get(id)
            .map(|room| room.summary().creator_id)
            .or_else(|| self.pending_room_deletions.get(id).copied());
        // A creator can restore the room while the site owner is confirming
        // revocation. Only the old delete command can act on either state.
        if restore_only && !self.manages_site(member.user_id) {
            return Err("forbidden");
        }
        if let Some(creator) = creator {
            if restore_only { return Err("room_not_in_domain"); }
            return self.removal(member, Some(creator)).map(|_| ()).ok_or("forbidden");
        }
        if self.hosting_mode == HostingMode::Lightweight && self.manages_site(member.user_id)
            && self.restorable_rooms.contains_key(id)
        {
            return Ok(());
        }
        Err("room_not_in_domain")
    }

    pub(crate) fn room_online(&self, id: &str) -> bool {
        self.remote
            .get(id)
            .is_some_and(|room| Self::host_online(&self.identity, room))
    }

    fn conversation_binding(
        &self,
        session: Uuid,
        address: &crate::conversation::ConversationAddress,
    ) -> Result<(&RemoteRoom, &Binding), &'static str> {
        if address.sender != session {
            return Err("invalid_conversation_sender");
        }
        let room = self
            .remote
            .get(&address.room_id)
            .ok_or("room_unavailable")?;
        if !Self::host_online(&self.identity, room) {
            return Err("room_host_offline");
        }
        let binding = room.binding().ok_or("room_host_offline")?;
        if address.binding_id != binding.id() || !valid_id(&address.request_id) {
            return Err("invalid_conversation_scope");
        }
        Ok((room, binding))
    }

    pub(crate) fn relay_notices(
        &mut self, session: Uuid, mut packet: crate::conversation::ConversationPacket,
        recipients: Vec<Uuid>, events: &mut Vec<(Uuid, Event)>,
    ) -> Result<(), &'static str> {
        let (_, binding) = self.conversation_binding(session, &packet.address)?;
        crate::conversation::validate_fanout(&packet, &recipients, binding.session())?;
        // Keep the writer's reading set. Each socket retains its own access
        // check and pending-byte charge, even when a sibling is refused.
        let mut failure = None;
        for recipient in recipients {
            packet.address.recipient = recipient;
            match self.relay_conversation(session, packet.clone()) {
                Ok(Some((socket, event, _))) => events.push((socket, event)),
                Ok(None) => {}
                Err(code) => { failure.get_or_insert(code); }
            }
        }
        failure.map_or(Ok(()), Err)
    }

    pub(crate) fn relay_conversation(
        &mut self,
        session: Uuid,
        packet: crate::conversation::ConversationPacket,
    ) -> Result<Option<(Uuid, Event, ConversationDelivery)>, &'static str> {
        let address = packet.address.clone();
        let (room, binding) = self.conversation_binding(session, &address)?;
        let participant = if address.sender == binding.session() {
            address.recipient
        } else if address.recipient == binding.session() {
            address.sender
        } else {
            return Err("invalid_conversation_scope");
        };
        use crate::conversation::{ConversationRecord, ConversationRole, ConversationBody};
        let body = ConversationBody::read(&packet, &address, binding.session())?;
        // Losing a reader is not a failure of the writer's own session.
        let reader_command = body.role == ConversationRole::Command;
        let Some(recipient) = self.identity.sessions.get(&address.recipient) else {
            return if reader_command { Err("session_expired") } else { Ok(None) };
        };
        let Some(connection) = recipient.connection else {
            return if reader_command { Err("disconnected") } else { Ok(None) };
        };
        let endpoint = self.identity.sessions.get(&participant).ok_or("session_expired")?;
        let member = self.identity.member(endpoint.user_id)?;
        let Some(authorized) = room.online_read_access(member, participant) else {
            return if reader_command { Err("room_access_required") } else { Ok(None) };
        };
        let mut changed = false;
        // Only readers affected by a pending access change wait for the writer.
        let denial = if !authorized && !binding.revoking(member.user_id) {
            Some("room_access_required")
        } else if !binding.keeps_reader(member.user_id) {
            if body.role != ConversationRole::Command && self.remote.get_mut(&address.room_id)
                .and_then(RemoteRoom::binding_mut)
                .is_some_and(|binding| binding.hold_conversation(connection, &packet, body.role,
                    |socket| self.identity.session_for_connection(socket).is_some()))
            {
                return Ok(None);
            }
            // A notice has no waiting reader request. Report overload to its sender.
            if body.role == ConversationRole::Notice { return Err("room_busy"); }
            Some("room_busy")
        } else if body.role == ConversationRole::Record && body.kind == "confirmed" {
            // The reader waits for this record: a confirmation the Domain cannot take is refused to it.
            match serde::Deserialize::deserialize(body.raw) {
                Ok(ConversationRecord::Confirmed { message, .. })
                    if (1..=crate::history::MAX_HISTORY_SEQ).contains(&message.message.seq) =>
                {
                    changed = self.remote.get_mut(&address.room_id)
                        .is_some_and(|room| room.advance_history(message.message.seq));
                    None
                }
                Ok(ConversationRecord::Confirmed { .. }) => Some("invalid_message"),
                _ => Some("invalid_conversation"),
            }
        } else {
            None
        };
        if let Some(code) = denial {
            if body.role == ConversationRole::Record {
                let error = Event::Reply {
                    room_id: Some(address.room_id),
                    request_id: address.request_id,
                    result: crate::wire::ReplyResult::Error { code: code.into() },
                };
                return Ok(Some((
                    connection,
                    error,
                    ConversationDelivery::ToReader,
                )));
            }
            if body.role == ConversationRole::Notice {
                return Ok(None);
            }
            return Err(code);
        }
        let delivery = if changed {
            ConversationDelivery::AdvancedHistory(address.room_id)
        } else if body.role == ConversationRole::Command {
            ConversationDelivery::ToWriter
        } else {
            ConversationDelivery::ToReader
        };
        Ok(Some((
            connection,
            Event::Conversation { packet },
            delivery,
        )))
    }

    pub(crate) fn remove_room(
        &mut self,
        id: &str,
        actor: Uuid,
        now: u64,
    ) -> (Vec<RetiredRoomReply>, HostStateChange) {
        let mut change = if self.remote.contains_key(id) {
            self.room_change(id)
        } else if let Some(&creator) = self.restorable_rooms.get(id) {
            if self.room_scoped_presence() {
                HostStateChange::Room {
                    users: BTreeSet::from([creator, self.identity.owner_id]),
                }
            } else {
                HostStateChange::All
            }
        } else {
            HostStateChange::None
        };
        self.restorable_rooms.remove(id);
        self.deferred_media.remove(id);
        let replies = self.remote.remove(id).map_or_else(Vec::new, |mut room| {
            if self.hosting_mode == HostingMode::Lightweight
                && !room.is_reserved()
                && actor == room.summary().creator_id
                && actor != self.identity.owner_id
            {
                self.restorable_rooms.insert(id.to_owned(), actor);
            }
            room.drain_replies()
        });
        self.release_members();
        match &mut change {
            HostStateChange::None => {}
            HostStateChange::All => {
                self.reconcile(now);
            }
            HostStateChange::Room { users } => {
                if let Some(changed_pairs) = self.reconcile_scoped(now, &BTreeSet::new()) {
                    for endpoint in changed_pairs.into_iter().flat_map(|(a, b)| [a, b]) {
                        if let Some(session) = self.identity.sessions.get(&endpoint) {
                            users.insert(session.user_id);
                        }
                    }
                } else {
                    change = HostStateChange::All;
                }
            }
            HostStateChange::Readers { .. } | HostStateChange::Routes { .. } | HostStateChange::ServiceRelay => {
                self.reconcile(now);
                change = HostStateChange::All;
            }
        }
        (replies, change)
    }

    /// Settle in-flight room requests whose writer binding belonged to a lost
    /// signaling connection, keeping the binding and any witnessed recovery alive.
    pub(crate) fn retire_host_connection_replies(&mut self, connection: Uuid) -> Vec<RetiredRoomReply> {
        let mut replies = Vec::new();
        for room in self.remote.values_mut() {
            if room.binding().is_some_and(|binding| binding.connection() == connection) {
                replies.extend(room.drain_replies());
            }
        }
        replies
    }

    // Backpressure applies at caller admission. Sync, the single route wake and
    // internal screen refusals still need to reach the writer to make progress.
    fn forward_request(&mut self, id: &str, action: HostAction, now: u64) -> Result<(Uuid, Event), &'static str> {
        if self.remote.get(id).is_some_and(|room|
            room.binding().is_some_and(|b| !b.accepts_request()) && Self::host_online(&self.identity, room)
        ) {
            return Err("room_busy");
        }
        self.host_input(id, action, now)
    }

    pub(crate) fn host_input(
        &mut self,
        id: &str,
        action: HostAction,
        now: u64,
    ) -> Result<(Uuid, Event), &'static str> {
        let scoped = self.room_scoped_presence();
        let server_writer = self.server_writer();
        let remote = self.remote.get_mut(id).ok_or("room_unavailable")?;
        if !Self::host_online(&self.identity, remote) {
            return Err("room_host_offline");
        }
        let private_scope = scoped && remote.hidden_private();
        let actor = action.request_context().map(|context| context.session_id);
        let mut endpoints = self.identity.endpoints_for(|session| {
            !private_scope || actor == Some(session.id)
                || remote.writer_tracks(session.id, session.user_id, self.service_transit)
        });
        for (id, limit) in shared_forwarding::Groups::endpoint_limits(&self.identity) {
            if let Some(endpoint) = endpoints.get_mut(&id) {
                endpoint.linked_forwarding_limit = Some(limit);
            }
        }
        if private_scope {
            let sessions: BTreeSet<_> = endpoints.keys().copied().collect();
            for (&id, endpoint) in &mut endpoints {
                endpoint.helper_session_id = endpoint.helper_session_id.filter(|id| sessions.contains(id));
                // Enforce the linked limit even before the helper is visible to this writer.
                if let Some(group) = &mut endpoint.linked_forwarding_limit {
                    if !sessions.contains(&group.owner) { group.owner = id; }
                }
            }
        }
        // A Server can host the initial rooms even when participants host new ones.
        let placement = if remote.binding().is_some_and(|b| Some(b.session()) == server_writer) {
            HostingMode::Hosted
        } else {
            self.hosting_mode
        };
        let (session, input) = remote.input(
            placement,
            self.identity.owner_id,
            endpoints,
            self.service_transit,
            self.transit_policy,
            self.transports.confirmed_pairs(&self.identity),
            self.transports.disconnected_pairs(&self.identity),
            action,
            now,
        )?;
        Ok((
            session,
            Event::HostInput {
                room_id: id.into(),
                input,
            },
        ))
    }

    pub(crate) fn forward_room(
        &mut self,
        id: &str,
        context: RequestContext,
        command: Command,
    ) -> Result<(Uuid, Event), &'static str> {
        let now = context.now;
        if let Command::ReconcileScreen { binding_id, .. } = &command {
            if self.remote.get(id).and_then(|room| room.binding()).map(|b| b.id()) != Some(*binding_id) {
                return Err("stale_room_host");
            }
        }
        if let Command::Publish { publication } = &command {
            if self.publication_room_id(publication.id).is_some_and(|room| room != id)
                || self.remote.iter().any(|(room, remote)| room != id
                    && remote.binding().is_some_and(|b| b.pending_publication(publication.id)))
            {
                return Err("publication_identity_conflict");
            }
        }
        if let Command::UpdateRoom {
            access,
            hidden,
            password,
            ..
        } = &command
        {
            let mut proposed = self
                .remote
                .get(id)
                .ok_or("room_unavailable")?
                .summary()
                .clone();
            proposed.access = access.unwrap_or(proposed.access);
            proposed.hidden = hidden.unwrap_or(proposed.hidden);
            if let Some(password) = password {
                proposed.has_password = password.is_some();
            }
            self.check_room_policy(&proposed)?;
        }
        let action = match command {
            Command::DeleteRoom {
                delete_data: true, ..
            } if self.hosting_mode == HostingMode::Hosted => {
                HostAction::RemoveHostedRoom { context }
            }
            Command::RoomDataState {
                pair_id,
                ready,
                ..
            } => {
                let peer = self.peer(context.session_id, pair_id).unwrap();
                HostAction::RoomDataState {
                    context,
                    peer,
                    ready,
                }
            }
            Command::RevokeRoomAccess { user_id, .. } => HostAction::Revoke {
                context,
                // A restored directory may predate the grant. Only the actor
                // needs a current account to remove a grant from room storage.
                target: crate::identity::Member { user_id },
            },
            Command::FlowState {
                flow_id,
                pair_id,
                state,
            } => {
                let flow = self
                    .flow_direction(context.session_id, pair_id, flow_id, state)
                    .unwrap();
                HostAction::FlowState {
                    context,
                    flow_id,
                    sender: flow.sender,
                    receiver: flow.receiver,
                    state,
                }
            }
            command => HostAction::Command { context, command },
        };
        self.forward_request(id, action, now)
    }

    fn flow_direction(
        &self,
        reporter: Uuid,
        pair: Uuid,
        flow_id: Uuid,
        state: FlowState,
    ) -> Option<Flow> {
        let flow = self.transports.flow(pair, flow_id)?;
        if state.video_failure().is_some() && (!flow.selected || !self.remote.values().any(|room| {
            room.projection().is_some_and(|projection| projection.publications.iter()
                .any(|p| p.id == flow.publication_id && p.kind == Kind::Screen))
        })) {
            return None;
        }
        state.permits_report(reporter, flow.sender, flow.receiver)
            .then_some(flow)
    }

    pub(crate) fn current_report(&self, session: Uuid, command: &Command) -> bool {
        match command {
            Command::InputPresence { publication_id, .. } => self.publication_room_id(*publication_id).is_some(),
            Command::RoomDataState {
                room_id, pair_id, ..
            } => {
                self.peer(session, *pair_id).is_some()
                    && self.transports.serves_room(*pair_id, room_id)
            }
            Command::FlowState {
                flow_id,
                pair_id,
                state,
            } => self
                .flow_direction(session, *pair_id, *flow_id, *state)
                .is_some(),
            Command::Signal { pair_id, .. } | Command::LinkState { pair_id, .. } => {
                self.peer(session, *pair_id).is_some()
            }
            _ => true,
        }
    }

    pub(crate) fn wake_hosts(&mut self, now: u64, due: Vec<String>) -> Vec<(Uuid, Event)> {
        let mut events = Vec::new();
        for id in due {
            if self.remote[&id].binding().is_some_and(Binding::route_wake_pending) {
                continue;
            }
            if let Ok(event) = self.host_input(&id, HostAction::RouteWake, now) {
                let room = self.remote.get_mut(&id).unwrap();
                room.consume_route_deadline();
                self.shared_forwarding.retry_screen_room(room.binding().expect("route wake has a binding").id());
                events.push(event);
            }
        }
        events
    }

    /// Asks the writer of each of these rooms to plan again. A room that cannot
    /// take the input now is passed over.
    fn sync_rooms(&mut self, ids: Vec<String>, now: u64) -> Vec<(Uuid, Event)> {
        ids.iter()
            .filter_map(|id| self.host_input(id, HostAction::Sync, now).ok())
            .collect()
    }

    fn tracks_endpoint(&self, room: &RemoteRoom, session: &crate::identity::Session) -> bool {
        room.writer_tracks(session.id, session.user_id, self.service_transit)
            || room.binding().is_some_and(|b| b.pending_member(session.user_id))
            || session.helper_session_id.is_some_and(|app|
                room.writer_tracks(app, session.user_id, self.service_transit))
    }

    fn can_scope_presence(&self) -> bool {
        self.room_scoped_presence() && self.standby_scope != crate::StandbyScope::Channel
            && self.remote.values().all(|room| !room.is_bound() || room.hidden_private())
    }

    /// A private room can keep a readable directory while its writer reconnects.
    /// Include that directory even when the writer is currently offline.
    pub(crate) fn reconcile_presence(&mut self, id: Uuid, now: u64) -> Option<BTreeSet<Uuid>> {
        if !self.can_scope_presence() {
            self.reconcile(now);
            return None;
        }
        let changed = self.reconcile_scoped(now, &BTreeSet::new())?;
        let endpoint = &self.identity.sessions[&id];
        let mut users = BTreeSet::from([endpoint.user_id]);
        for room in self.remote.values() {
            let Some(binding) = room.binding() else { continue };
            if binding.session() == id || self.tracks_endpoint(room, endpoint) {
                users.extend(self.directory_users(room));
            }
        }
        // Existing pairs also expose the returning endpoint's capabilities.
        let peers = self.transports.pairs_for(id);
        for peer in changed.into_iter().chain(peers).flat_map(|(a, b)| [a, b]) {
            if let Some(session) = self.identity.sessions.get(&peer) {
                users.insert(session.user_id);
            }
        }
        Some(users)
    }

    pub(crate) fn sync_hosts(&mut self, cause: HostSync, invalidate_projection: bool, now: u64) -> Vec<(Uuid, Event)> {
        let ids: Vec<_> = self.remote.iter().filter(|(room_id, room)| {
            if !Self::host_online(&self.identity, room) { return false; }
            if !self.room_scoped_presence() || !room.hidden_private() { return true; }
            match cause {
                HostSync::All => true,
                HostSync::Endpoint(id) | HostSync::ConnectionRetired(id) =>
                    self.tracks_endpoint(room, &self.identity.sessions[&id]),
                HostSync::Retired(ref rooms) => rooms.contains(*room_id),
            }
        }).map(|(id, _)| id.clone()).collect();
        ids.into_iter()
            .filter_map(|id| {
                let event = self.host_input(&id, HostAction::Sync, now).ok()?;
                let binding = self.remote.get_mut(&id).unwrap().binding_mut().unwrap();
                if invalidate_projection {
                    binding.invalidate_scope();
                } else if let HostSync::ConnectionRetired(peer) = cause {
                    binding.cover_connection_loss(peer);
                }
                Some(event)
            })
            .collect()
    }

    pub(crate) fn stop_host(
        &mut self,
        id: &str,
        session: Uuid,
        binding: Uuid,
        now: u64,
    ) -> Result<(Vec<RetiredRoomReply>, HostStateChange), &'static str> {
        let change = self.room_change(id);
        let room = self.remote.get_mut(id).ok_or("room_unavailable")?;
        if !room
            .binding()
            .is_some_and(|b| b.identified_by(binding, session))
        {
            return Err("stale_room_host");
        }
        let replies = room.pause(OfflineReason::Stopped);
        self.release_members();
        let change = self.reconcile_host(id, change, now);
        Ok((replies, change))
    }

    fn host_binding(&self, id: &str, session: Uuid, connection: Uuid, binding_id: Uuid, revision: u64) -> Result<&crate::remote::Binding, &'static str> {
        let room = self.remote.get(id).ok_or("room_unavailable")?;
        let binding = room.binding().ok_or("stale_room_host")?;
        if !binding.identified_by(binding_id, session) || binding.connection() != connection {
            return Err("stale_room_host");
        }
        if !binding.issued(revision) { return Err("invalid_room_revision"); }
        Ok(binding)
    }

    pub(crate) fn unsupported_host_input(
        &mut self, id: &str, session: Uuid, connection: Uuid, binding_id: Uuid, revision: u64,
        now: u64,
    ) -> Result<HostAcceptance, &'static str> {
        let binding = self.host_binding(id, session, connection, binding_id, revision)?;
        let reply = match binding.reply(revision) {
            Some(ReplyOwner::Request { context, completion: None, .. }) => Some(RoomReply {
                context: context.clone(),
                result: RoomResult::Error { code: "unsupported".into() },
            }),
            Some(ReplyOwner::RouteWake) => None,
            _ => return Ok(HostAcceptance::default()),
        };
        let needs_read_policy = binding.needs_read_policy(revision);
        let mut accepted = self.finish_host_output(id, revision, reply, false);
        if needs_read_policy {
            accepted.repair_input = Some(self.host_input(id, HostAction::Sync, now)?);
        }
        Ok(accepted)
    }

    pub(crate) fn accept_host(
        &mut self,
        id: &str,
        session: Uuid,
        connection: Uuid,
        mut output: HostOutput,
        now: u64,
        store: Option<&dyn crate::Directory>,
    ) -> Result<HostAcceptance, &'static str> {
        let binding = self.host_binding(id, session, connection, output.binding_id, output.revision)?;
        binding.validate_reply(output.revision, output.reply.as_ref())?;
        if let Some(RoomReply { result: result @ RoomResult::Deleted { .. }, .. }) = output.reply {
            let Some(ReplyOwner::Request { member, mut context, expired, .. }) = self
                .remote
                .get_mut(id)
                .unwrap()
                .binding_mut()
                .unwrap()
                .take_reply(output.revision)
            else {
                unreachable!()
            };
            if expired { context.request_id = None; }
            return Ok(HostAcceptance {
                deletion: Some((member.user_id, RoomReply { context, result })),
                ..HostAcceptance::default()
            });
        }
        let projection = &output.projection;
        let room = &self.remote[id];
        if !binding.routes_covered_by(output.revision)
            || binding.lost_confirmation(output.revision, projection, &self.transports, &self.identity)
        {
            return Ok(self.finish_host_output(id, output.revision, output.reply, false));
        }
        if binding.predates_departure(output.revision)
            && projection.views.keys().chain(&projection.relay_session_ids)
                .any(|s| !self.identity.sessions.contains_key(s))
        {
            // A turn issued under an earlier presence policy can first reveal a
            // departed reader. Only a later Sync guarantees another projection.
            let repair = binding.needs_departure_repair(output.revision);
            let mut accepted = self.finish_host_output(id, output.revision, output.reply, false);
            if repair {
                accepted.repair_input = Some(self.host_input(id, HostAction::Sync, now)?);
            }
            return Ok(accepted);
        }
        if room.installation != Some(projection.history_lineage)
            || projection.last_message_seq > crate::history::MAX_HISTORY_SEQ
            || projection.summary.id != id
            || projection.summary.creator_id != room.summary().creator_id
        {
            return Err("invalid_room_projection");
        }
        if let Err(code) = self.check_room_policy(&projection.summary) {
            // The channel policy can change after forwarding a request. Answer
            // its original caller without publishing the now-forbidden state.
            let Some(mut reply) = output.reply else { return Err(code); };
            reply.result = RoomResult::Error { code: code.into() };
            return Ok(self.finish_host_output(id, output.revision, Some(reply), false));
        }
        // Check its transport leases at the domain boundary, never trust a host to name another room's flows.
        let endpoints = self.identity.endpoints();
        let sessions = endpoints.len();
        let max_tree_edges = sessions.saturating_sub(1);
        // A writer can originate its own content. Its relay role always requires a service grant.
        let server_writer = self.server_writer();
        let service_only = server_writer.filter(|id| *id != binding.session());
        let participant = |session: &Uuid| {
            Some(*session) != service_only
                && projection.views.get(session).is_some_and(|view| view.reads())
        };
        if projection.views.len() > sessions
            || projection.voice.len() > sessions
            || projection.participant_session_ids.len() > sessions
            || projection
                .participant_session_ids
                .iter()
                .any(|session| !participant(session))
            || projection.voice.iter().any(|voice| {
                voice.room_id != id || !participant(&voice.session_id)
            })
        {
            return Err("invalid_room_projection");
        }
        // The room nominates relays inside its existing participant and service grants.
        let service_endpoint = self.service_transit;
        let policy = self.transit_policy;
        let relay_scope = RemoteRoom::projected_sessions(binding, projection, service_endpoint, None);
        let service = service_endpoint
            .filter(|_| projection.allow_service_relay)
            .map(|service| service.session_id);
        let linked_limits = shared_forwarding::Groups::endpoint_limits(&self.identity);
        if projection.relay_session_ids.len() > sessions
            || !projection.relay_session_ids.is_subset(&relay_scope)
            || projection.relay_session_ids.iter().any(|id| {
                !endpoints.get(id).is_some_and(|e| e.can_use_peer_transport)
                    || projection.relay_override(*id, &linked_limits) == Some(0)
                    || Some(*id) != service && (Some(*id) == server_writer
                        || self.hosting_mode == HostingMode::Hosted && *id == binding.session())
            })
        {
            return Err("invalid_room_projection");
        }
        let mut watch_ids = BTreeSet::new();
        let mut unadmitted = BTreeMap::new();
        for activity in &projection.watch_activities {
            let viewers: BTreeSet<_> = activity.viewers.iter().map(|viewer| viewer.session_id).collect();
            let subscribed: BTreeSet<_> = projection
                .views
                .iter()
                .filter_map(|(session, view)| {
                    (view.reads()
                        && view
                            .watch_subscriptions
                            .iter()
                            .any(|subscription| subscription.id == activity.id))
                    .then_some(*session)
                })
                .collect();
            if !watch_ids.insert(activity.id)
                || activity.room_id != id
                || activity.playback.validate_clock().is_err()
                || activity.source.validate_urls().is_err()
                || activity.viewers.len() > sessions
                || viewers.len() != activity.viewers.len()
                || viewers.contains(&activity.session_id)
                || viewers != subscribed
                || !participant(&activity.session_id)
                || !endpoints
                    .get(&activity.session_id)
                    .is_some_and(|e| e.member.user_id == activity.user_id)
            {
                return Err("invalid_room_projection");
            }
            if let Some(source) = &activity.byte_source {
                // Recovery retains an admitted source, never an offline replacement.
                let retained = room.projection().is_some_and(|previous| {
                    previous.watch_activities.iter().any(|previous| {
                        previous.id == activity.id
                            && previous.session_id == activity.session_id
                            && previous.byte_source.as_ref() == Some(source)
                    })
                });
                let provider = endpoints.get(&source.session_id).ok_or("invalid_room_projection")?;
                if !provider.can_use_peer_transport || provider.member.user_id != activity.user_id || !participant(&source.session_id) {
                    return Err("invalid_room_projection");
                }
                if !retained && (!provider.connected || !binding.unadmitted.is_empty()) {
                    let key = (activity.session_id, source.clone());
                    let pending = binding.unadmitted.get(&activity.id) == Some(&key);
                    let selected = binding.selected_source(&output, activity.session_id, activity.id, source);
                    if !provider.connected && !selected && !pending {
                        return Err("invalid_room_projection");
                    }
                    if !provider.connected || pending && !selected {
                        unadmitted.insert(activity.id, key);
                    }
                }
            }
        }
        let mut watch_trees: BTreeMap<_, BTreeMap<_, _>> = BTreeMap::new();
        let mut file_trees = BTreeMap::new();
        for (recipient, view) in &projection.views {
            let ordinary = participant(recipient);
            if view.file_availability.is_some() && !(ordinary && view.reading)
                || view.transit_endpoint.is_some_and(|endpoint| {
                    !projection.allow_service_relay
                        || Some(endpoint) != service_endpoint
                        || view.transits_bytes() && policy.files == crate::host::TransitMode::Off
                })
            {
                return Err("invalid_room_projection");
            }
            if !endpoints.contains_key(recipient)
                || view.transit_endpoint.is_some()
                    && (Some(*recipient) != service_endpoint.map(|service| service.session_id)
                        || !(projection.flows.iter().any(|flow| {
                                flow.sender == *recipient || flow.receiver == *recipient
                            })
                            || view.transits_bytes()))
                || !self.writer_may_say(view, endpoints[recipient].member.user_id, &projection.summary)
                || view.members.is_some() && !view.manages()
                || view.handoffs.iter().any(|p| !ordinary || match p.target {
                    crate::wire::ViewSource::Screen(id) => !projection.publications.iter().any(|publication| publication.kind == Kind::Screen && publication.id == id),
                    crate::wire::ViewSource::Watch(id) => !watch_ids.contains(&id),
                })
                || view
                    .watch_subscriptions
                    .iter()
                    .map(|s| s.id)
                    .collect::<BTreeSet<_>>()
                    .len()
                    != view.watch_subscriptions.len()
                || view
                    .watch_subscriptions
                    .iter()
                    .any(|subscription| !watch_ids.contains(&subscription.id))
                || view.helper_session_id.is_some_and(|helper| {
                    !ordinary || endpoints[recipient].helper_session_id != Some(helper)
                        || !local_helper_pair(*recipient, helper, &endpoints) || !participant(&helper)
                })
                || (!ordinary
                    && (view.reading
                        || !view.watch_subscriptions.is_empty()
                        || view.transit_endpoint.is_none() && !view.watch_bytes.is_empty()
                        || !view.subscriptions.is_empty()
                        || view.transit_endpoint.is_none() && !view.files.is_empty()))
            {
                return Err("invalid_room_projection");
            }
            if view.transits_bytes() && view.transit_endpoint.is_none()
                && (Some(*recipient) == server_writer
                    || !(view.reading
                        || binding.session() == *recipient
                        || projection.participant_session_ids.contains(recipient)
                        || view.helper_session_id.is_some()
                        || projection.views.values().any(|view| view.helper_session_id == Some(*recipient))
                        || view.receives_or_supplies_bytes(*recipient)))
            {
                return Err("invalid_room_projection");
            }
            for plan in &view.watch_bytes {
                if !ordinary
                    && (plan.receiving
                        || plan.source.session_id == *recipient
                        || plan.upstream.is_none()
                        || plan.downstream.is_empty())
                    || plan.room_id != id
                    || !projection.watch_activities.iter().any(|a| {
                        a.id == plan.activity_id && a.byte_source.as_ref() == Some(&plan.source)
                    })
                    || plan.receiving
                        != view.watch_subscriptions.iter().any(|s| {
                            s.id == plan.activity_id && s.mode == crate::wire::WatchMode::Peer
                        })
                    || plan.downstream.len() > max_tree_edges
                {
                    return Err("invalid_room_projection");
                }
                if watch_trees
                    .entry(plan.activity_id)
                    .or_default()
                    .insert(
                        *recipient,
                        ByteBranch {
                            source: Some(plan.source.session_id),
                            upstream: plan.upstream,
                            downstream: &plan.downstream,
                            receiving: plan.receiving,
                        },
                    )
                    .is_some()
                {
                    return Err("invalid_room_projection");
                }
            }
            for file in &view.files {
                if file.room_id != id
                    || !ordinary
                        && (file.receiving
                            || file.source_id == Some(*recipient)
                            || file.upstream.is_none()
                            || file.downstream.is_empty())
                    || file.message_seq == 0
                    || file.attachment.validate_byte_descriptor().is_err()
                    || file.downstream.len() > max_tree_edges
                    || file.source_id.is_some_and(|source| {
                        !endpoints.get(&source).is_some_and(|endpoint| endpoint.member.user_id == file.author_id)
                            || !projection
                            .views
                            .get(&source)
                            .is_some_and(|view| view.reads())
                    })
                {
                    return Err("invalid_room_projection");
                }
                let key = (file.message_seq, file.attachment.id);
                let descriptor = (file.author_id, &file.attachment);
                let (identity, tree) = file_trees
                    .entry(key)
                    .or_insert_with(|| (descriptor, BTreeMap::new()));
                if *identity != descriptor
                    || tree
                        .insert(
                            *recipient,
                            ByteBranch {
                                source: file.source_id,
                                upstream: file.upstream,
                                downstream: &file.downstream,
                                receiving: file.receiving,
                            },
                        )
                        .is_some()
                {
                    return Err("invalid_room_projection");
                }
            }
        }
        // A room may finish planning a confirmed path after another room reports its loss.
        // Validate its lineage and grants, then retire it before publishing the projection.
        let mut retired = BTreeSet::new();
        // Signaling can reconnect while the same admitted transport continues delivering.
        let mut current_pair = |parent: Uuid, child: Uuid| {
            let pair = pair(parent, child);
            let admitted = self.transports.has_pair(pair);
            let lost = !admitted && !binding.pair_failed(pair)
                && crate::transport::DiscoveryEdge::current(pair, &self.identity)
                    .is_some_and(|current| self.transports.rejected(&current));
            if lost { retired.insert(pair); }
            (self.transports.is_confirmed(pair, &self.identity) || lost, admitted)
        };
        let local_helpers = projection.local_helpers();
        let previous_view =
            |child: Uuid| room.projection().and_then(|p| p.views.get(&child));
        for ((seq, _), ((author, attachment), tree)) in &file_trees {
            if !valid_byte_tree(tree, policy.files.path(service), &local_helpers, |parent, child| {
                let (confirmed_or_retired, admitted) = current_pair(parent, child);
                confirmed_or_retired
                    || admitted
                        && previous_view(child).is_some_and(|v| {
                            v.files.iter().any(|old| {
                                old.message_seq == *seq
                                    && old.author_id == *author
                                    && &old.attachment == *attachment
                                    && old.source_id == tree[&child].source
                                    && old.upstream == Some(parent)
                            })
                        })
            }) {
                return Err("invalid_room_projection");
            }
        }
        let mut stale_watch_edges = BTreeSet::new();
        for (activity, tree) in &watch_trees {
            // Keep validating the tree's shape. A discarded source grants no
            // route, so it cannot require a still-live link to settle its reply.
            let discarded = unadmitted.contains_key(activity);
            if !valid_byte_tree(tree, policy.files.path(service), &local_helpers, |parent, child| {
                if discarded { return true; }
                let (confirmed_or_retired, admitted) = current_pair(parent, child);
                if confirmed_or_retired { return true; }
                if admitted && previous_view(child).is_some_and(|v| v.watch_bytes.iter().any(|old| {
                    old.activity_id == *activity && old.upstream == Some(parent)
                        && projection.watch_activities.iter().any(|a|
                            a.id == *activity && a.byte_source.as_ref() == Some(&old.source))
                })) { return true; }
                // The writer's tree can outlive a link the channel never granted
                // to this activity. Keep the demand, but publish no route until confirmed.
                stale_watch_edges.insert((*activity, parent, child));
                true
            }) {
                return Err("invalid_room_projection");
            }
        }
        let mut publications = BTreeMap::new();
        for publication in &projection.publications {
            if publications.insert(publication.id, publication).is_some()
                || validate_video_settings(publication.kind, publication.video_settings).is_err()
                || (publication.kind == Kind::Screen) != publication.screen.is_some()
                || publication.room_id != id
                || publication.audience.len() > sessions
                || (publication.kind != Kind::Screen && !publication.audience.is_empty())
                || publication
                    .audience
                    .iter()
                    .map(|viewer| viewer.session_id)
                    .collect::<BTreeSet<_>>()
                    .len()
                    != publication.audience.len()
                || publication.audience.iter().any(|viewer| {
                    viewer.controlling || viewer.session_id == publication.session_id
                        || !projection
                            .views
                            .get(&viewer.session_id)
                            .is_some_and(|view| {
                                view.reads() && view.subscriptions.contains(&publication.id)
                            })
                })
                || !endpoints
                    .get(&publication.session_id)
                    .is_some_and(|e| e.member.user_id == publication.user_id)
                || !participant(&publication.session_id)
            {
                return Err("invalid_room_projection");
            }
        }
        let others = self.remote.iter()
            .filter(|(other_id, _)| other_id.as_str() != id)
            .filter_map(|(_, other)| other.projection());
        let consumers = projection.media_receivers(policy, &local_helpers);
        let empty = BTreeSet::new();
        let transit = |id| projection.views.get(&id).is_some_and(|v| v.transit_endpoint.is_some());
        media_proof::validate(&projection.flows, &publications, room.projection(), others, |flow, retained| {
            let (confirmed_or_retired, admitted) = current_pair(flow.sender, flow.receiver);
            (confirmed_or_retired || admitted && retained)
                && publications.get(&flow.publication_id).is_some_and(|p| {
                    let scope = crate::routes::ActivityScope::new(&local_helpers, consumers.get(&p.id).unwrap_or(&empty))
                        .with_video(p.video_settings, &endpoints);
                    let mode = policy.media(p.kind);
                    let allowed = |id| {
                        let Some(view) = projection.views.get(&id) else { return false };
                        if (Some(id) == server_writer || transit(id)) && flow.through(id, &view.subscriptions) {
                            transit(id) && mode != crate::host::TransitMode::Off
                        } else {
                            participant(&id)
                        }
                    };
                    allowed(flow.sender) && allowed(flow.receiver)
                        && mode.path(service).permits(p.session_id, flow.sender, flow.receiver, scope)
                })
                && flow.sender != flow.receiver
                && endpoints.contains_key(&flow.sender)
                && endpoints.contains_key(&flow.receiver)
        })?;
        if !projection.frontiers_valid(sessions, &relay_scope, policy, service) {
            return Err("invalid_room_projection");
        }
        // The creation policy can change while a creator-only turn is in flight.
        // Restore missing sessions from the writer's grants, not today's policy.
        let hidden_private = room.hidden_private();
        let refresh_members = hidden_private && {
            let grants = projection.views.get(&session).and_then(|v| v.members.as_deref());
            if !projection.summary.hidden || projection.summary.access != RoomAccess::Private {
                self.identity.sessions.keys().any(|id| !projection.views.contains_key(id))
            } else {
                grants != room.writer_grants() && grants.is_some_and(|users|
                    self.identity.sessions.values().any(|s|
                        !projection.views.contains_key(&s.id) && users.contains(&s.user_id)))
            }
        };
        let restoring_routes = !binding.routes_current();
        // Resolve grants after validating the writer, before publishing any of its turn.
        // Media-only revisions keep the same grants and need no directory I/O.
        let grants_changed = self.room_scoped_presence && store.is_some()
            && !room.projection().into_iter().flat_map(|p| Self::projected_members(p, &self.identity))
                .eq(Self::projected_members(projection, &self.identity));
        if let Some(store) = store.filter(|_| grants_changed) {
            let missing: BTreeSet<_> = Self::projected_members(projection, &self.identity)
                .filter(|id| !self.identity.knows(id)).collect();
            let mut summaries = Vec::new();
            for id in missing {
                if let Some(user) = store.member(id)? { summaries.push(user.summary()); }
            }
            for summary in summaries { self.identity.remember_summary(summary); }
        }
        // Keep the rest of the writer's turn, but never project an unadmitted
        // source or any branch of its byte tree.
        if !unadmitted.is_empty() {
            for view in output.projection.views.values_mut() {
                view.watch_bytes.retain(|plan| !unadmitted.contains_key(&plan.activity_id));
            }
            for activity in &mut output.projection.watch_activities {
                if unadmitted.contains_key(&activity.id) { activity.byte_source = None; }
            }
        }
        let detached = output.projection.retire_watch_edges(&stale_watch_edges);
        if !unadmitted.is_empty() || !stale_watch_edges.is_empty() {
            output.projection.retain_waiting_frontiers(policy, service);
        }
        let directory_change = self.room_change(id);
        let room = self.remote.get_mut(id).unwrap();
        room.binding_mut().unwrap().unadmitted = unadmitted;
        let previous_scope = room.pair_sessions(service_endpoint, None);
        let previous_pairs = self.transports.confirmed_in(&self.identity, &previous_scope);
        let summary_changed = room.summary() != &output.projection.summary;
        let previous = room.apply_output(output.revision, output.projection, hidden_private.then_some(&self.identity));
        let change = previous.map_or(HostStateChange::All, |previous| {
            let current = room.projection().unwrap();
            let has_controllers = current.publications.iter().any(|p| self.input_presence.contains_key(&p.id));
            current.state_change(previous, restoring_routes, has_controllers)
        });
        let mut invalidated = false;
        let binding = room.binding_mut().unwrap();
        for edge in detached {
            if !binding.pair_failed(edge) {
                binding.retire_pair(edge);
                invalidated = true;
            }
        }
        // A room can project a lease after another activity exhausted this edge.
        for (first, second) in retired {
            invalidated |= room.failed_pair(first, second);
        }
        let change = match change {
            _ if invalidated => HostStateChange::All,
            HostStateChange::All => directory_change,
            other => other,
        };
        if grants_changed { self.release_members(); }
        let state_change = self.reconcile_host(id, change, now);
        let mut accepted = self.finish_host_output(id, output.revision, output.reply, true);
        accepted.summary_changed = summary_changed;
        accepted.state_change = state_change;
        // A room output can grant access to an already confirmed pair in another room.
        let current_scope = self.remote[id]
            .pair_sessions(self.service_transit, None);
        if invalidated || refresh_members
            || previous_pairs != self.transports.confirmed_in(&self.identity, &current_scope)
        {
            // This synchronous turn preserves the live binding; Sync needs no reply slot.
            accepted.repair_input = Some(self.host_input(id, HostAction::Sync, now)
                .expect("the accepted host output retains its live binding"));
        }
        Ok(accepted)
    }

    // Capture the old audience before bind or apply_output can discard views or grants.
    fn room_change(&self, id: &str) -> HostStateChange {
        match self.remote.get(id) {
            Some(room) if self.room_scoped_presence() && room.hidden_private() =>
                HostStateChange::Room { users: self.directory_users(room).chain([self.identity.owner_id]).collect() },
            _ => HostStateChange::All,
        }
    }

    fn reconcile_host(&mut self, id: &str, mut change: HostStateChange, now: u64) -> HostStateChange {
        let room_users = match &mut change {
            HostStateChange::Room { users } if self.remote[id].hidden_private() => {
                users.extend(self.directory_users(&self.remote[id]));
                Some(users)
            }
            HostStateChange::Room { .. } | HostStateChange::All => {
                self.reconcile(now);
                return HostStateChange::All;
            }
            _ => None,
        };
        let Some(changed_pairs) = self.scoped_changes(now, &BTreeSet::new(), None, room_users, None) else {
            return HostStateChange::All;
        };
        // A peer pair is visible only to its endpoints.
        for endpoint in changed_pairs.into_iter().flat_map(|(a, b)| [a, b]) {
            match &mut change {
                HostStateChange::Room { users } => {
                    if let Some(session) = self.identity.sessions.get(&endpoint) {
                        users.insert(session.user_id);
                    }
                }
                HostStateChange::Routes { sessions } => { sessions.insert(endpoint); }
                HostStateChange::Readers { .. } if self.remote[id].projection()
                    .is_some_and(|room| room.has_reader(endpoint)) => {}
                _ => return HostStateChange::All,
            }
        }
        change
    }

    // A presence update carries users only. A change to shared forwarding
    // requires a wider refresh unless the caller can also address sessions.
    fn reconcile_scoped(&mut self, now: u64, covered: &BTreeSet<String>) -> Option<BTreeSet<(Uuid, Uuid)>> {
        self.scoped_changes(now, covered, None, None, None)
    }

    fn scoped_changes(
        &mut self, now: u64, covered: &BTreeSet<String>, recovery: Option<&mut Recovery>,
        room_users: Option<&mut BTreeSet<Uuid>>, sessions: Option<&mut BTreeSet<Uuid>>,
    ) -> Option<BTreeSet<(Uuid, Uuid)>> {
        let service = self.service_transit;
        let groups = self.shared_forwarding.clone();
        let (changed, unscoped) = self.reconcile_tracking(now, Some(covered), recovery, room_users);
        if unscoped || self.service_transit != service { return None; }
        if self.shared_forwarding != groups {
            self.shared_forwarding.extend_scope(&groups, sessions?, self.remote.values(), &self.transports);
        }
        Some(changed)
    }

    fn scope_reconciled(
        &mut self,
        now: u64,
        covered: &BTreeSet<String>,
        users: BTreeSet<Uuid>,
        mut sessions: BTreeSet<Uuid>,
        recovery: Option<&mut Recovery>,
    ) -> BroadcastScope {
        let Some(changed_pairs) = self.scoped_changes(now, covered, recovery, None, Some(&mut sessions)) else {
            return BroadcastScope::All;
        };
        for (a, b) in changed_pairs {
            sessions.extend([a, b]);
        }
        if users.is_empty() && sessions.is_empty() {
            BroadcastScope::None
        } else {
            BroadcastScope::Scoped { users, sessions }
        }
    }

    fn finish_host_output(
        &mut self,
        id: &str,
        revision: u64,
        reply: Option<RoomReply>,
        projection_applied: bool,
    ) -> HostAcceptance {
        let identity = &self.identity;
        let binding = self.remote.get_mut(id).unwrap().binding_mut().unwrap();
        let replies = binding.settle_reply(revision, reply, |context, member| {
            identity.session_for_connection(context.connection) == Some(context.session_id)
                && identity.member(member.user_id).ok().as_ref() == Some(member)
        });
        HostAcceptance {
            projection_applied,
            replies,
            ..HostAcceptance::default()
        }
    }

    fn host_online(identity: &Identity, room: &RemoteRoom) -> bool {
        room.binding().is_some_and(|b| {
            identity
                .sessions
                .get(&b.session())
                .is_some_and(|s| s.connection == Some(b.connection()))
        })
    }

    pub(crate) fn service_relay(&self, room: &crate::host::RoomProjection, session: Uuid) -> Option<ServiceRelay> {
        let viewer = room.views.get(&session)?;
        if !viewer.reads() { return None; }
        let required = self.transit_policy.required_payloads();
        (viewer.manages() || !required.is_empty()).then_some(ServiceRelay {
            required,
            enabled: room.allow_service_relay,
            available: self.service_transit.is_some(),
        })
    }

    pub(crate) fn room_topology(
        &self,
        id: &str,
        session: Uuid,
        publication_id: Option<Uuid>,
    ) -> Result<crate::topology::RoomTopology, &'static str> {
        use crate::topology::{RoomPair, RoomTopology, ScreenEdge, ScreenTopology};
        let member = self.identity.member(
            self.identity
                .sessions
                .get(&session)
                .ok_or("session_expired")?
                .user_id,
        )?;
        let room = self.remote.get(id).ok_or("room_unavailable")?;
        if !Self::host_online(&self.identity, room) {
            return Err("room_unavailable");
        }
        let binding = room.binding().ok_or("room_unavailable")?;
        // Screen diagnostics can show the writer’s last applied graph during a route wake.
        if !binding.read_policy_current() || (publication_id.is_none() && !binding.routes_current()) {
            return Err("room_unavailable");
        }
        let view = room
            .snapshot(member, session, true)
            .ok_or("room_unavailable")?;
        if !view.room.reads() {
            return Err("room_access_required");
        }
        let projection = room.projection().ok_or("room_unavailable")?;
        // A report from either end masks readiness without retiring the route or its scope.
        let disconnected: BTreeSet<_> = self.transports.disconnected_pairs(&self.identity)
            .map(|(a, b)| pair(a, b)).collect();
        let screen = publication_id
            .map(|publication_id| {
                let publication = view
                    .publications
                    .iter()
                    .find(|publication| {
                        publication.id == publication_id && publication.kind == Kind::Screen
                    })
                    .ok_or("publication_unavailable")?;
                Ok::<_, &'static str>(ScreenTopology {
                    publication_id,
                    source_session_id: publication.session_id,
                    edges: projection
                        .flows
                        .iter()
                        .filter(|flow| flow.publication_id == publication_id)
                        .map(|flow| ScreenEdge {
                            sender: flow.sender,
                            receiver: flow.receiver,
                            selected: flow.selected,
                            proof: flow.proof.filter(|_| !disconnected.contains(&pair(flow.sender, flow.receiver))),
                            presentation: flow.presentation,
                        })
                        .collect(),
                })
            })
            .transpose()?;
        let mut scope = room.planning_sessions(self.service_transit);
        // A confirmed physical pair can outlive either current signaling socket.
        let confirmed: BTreeSet<_> = self
            .transports
            .confirmed_pairs(&self.identity)
            .chain(self.transports.recovering_pairs(&self.identity))
            .filter(|(first, second)| scope.contains(first) && scope.contains(second))
            .collect();
        let connected_by_pair: BTreeSet<_> = confirmed
            .iter()
            .flat_map(|&(first, second)| [first, second])
            .collect();
        scope.retain(|id| {
            connected_by_pair.contains(id)
                || self
                    .identity
                    .sessions
                    .get(id)
                    .is_some_and(|s| s.connection.is_some())
        });
        let pairs = self
            .transports
            .admitted_pairs()
            .filter(|(first, second)| scope.contains(first) && scope.contains(second))
            .map(|(first, second)| RoomPair {
                first,
                second,
                confirmed: confirmed.contains(&(first, second)) && !disconnected.contains(&(first, second)),
            })
            .collect();
        Ok(RoomTopology {
            binding_id: binding.id(),
            transit_session: projection
                .views
                .iter()
                .find_map(|(session, view)| view.transit_endpoint.is_some().then_some(*session)),
            session_ids: scope.into_iter().collect(),
            pairs,
            screen,
        })
    }

    pub(crate) fn room_scoped_presence(&self) -> bool {
        self.room_scoped_presence && self.hosting_mode == HostingMode::Lightweight
            && self.room_creation_policy == RoomCreationPolicy::InviteOnly
    }

    pub(crate) fn presence(&self, session_id: Uuid) -> Option<Presence> {
        self.presence_in(session_id, self.remote.values())
    }

    fn presence_in<'a>(&self, session_id: Uuid, rooms: impl Iterator<Item = &'a RemoteRoom>) -> Option<Presence> {
        if !self.room_scoped_presence() { return None; }
        let mut visible = Presence::default();
        let Some(member) = self.snapshot_member(session_id) else { return Some(visible); };
        visible.viewer = member.user_id;
        visible.users.insert(member.user_id);
        for room in rooms.filter(|room| self.in_directory(member, room)) {
            let Some((binding, projection)) = room.projected_binding() else { continue; };
            if room.online_read_access(member, session_id) != Some(true) { continue; }
            visible.sessions.insert(binding.session());
            visible.sessions.extend(projection.views.iter().filter_map(|(&id, peer)| peer.reads().then_some(id)));
            // A manager's offline grants are directory entries, never proof of presence.
            if let Some(members) = projection.views.get(&session_id).and_then(|view| view.members.as_ref()) {
                visible.users.extend(members);
            }
        }
        visible.users.extend(visible.sessions.iter().filter_map(|id|
            self.identity.sessions.get(id).map(|session| session.user_id)));
        Some(visible)
    }

    fn snapshot_member(&self, session_id: Uuid) -> Option<crate::identity::Member> {
        let session = self.identity.sessions.get(&session_id)?;
        self.identity.member(session.user_id).ok()
    }

    fn in_directory(&self, member: crate::identity::Member, room: &RemoteRoom) -> bool {
        !room.is_reserved() && (member.user_id == room.summary().creator_id
            || self.room_creation_policy.permits(Some(self.identity.owner_id), room.summary()))
    }

    fn directory_users<'a>(&'a self, room: &'a RemoteRoom) -> impl Iterator<Item = Uuid> + 'a {
        room.directory_sessions()
            .filter_map(|id| self.identity.sessions.get(id).map(|s| s.user_id))
            .chain([room.summary().creator_id])
    }

    pub(crate) fn broadcast_directory(&self, recipients: impl Iterator<Item = Uuid>) -> BroadcastDirectory<'_> {
        // Offline creators and unrelated rooms need no list for this broadcast.
        let mut directory = BroadcastDirectory {
            by_user: recipients.map(|user| (user, RecipientDirectory::default())).collect(),
            shared: Vec::new(),
        };
        if directory.by_user.is_empty() { return directory; }
        // Include recovering devices too. Only the recipient's own sessions are
        // visible before a room grants read access.
        if self.room_scoped_presence() {
            for session in self.identity.sessions.values() {
                if let Some(entry) = directory.by_user.get_mut(&session.user_id) {
                    entry.sessions.push(session.id);
                }
            }
        }
        for room in self.remote.values() {
            let creator = room.summary().creator_id;
            if room.is_reserved() || room.creator_only() {
                directory.include(creator, room);
            } else if self.room_scoped_presence() && room.listed_summary().hidden {
                for user in self.directory_users(room) {
                    directory.include(user, room);
                }
            } else {
                directory.shared.push(room);
            }
        }
        directory
    }

    fn broadcast_rooms<'a, 'd>(
        &'a self, session: &crate::identity::Session, directory: &'d BroadcastDirectory<'a>,
    ) -> std::borrow::Cow<'d, [&'a RemoteRoom]> {
        // The site owner can remove other people's unlisted rooms.
        if self.manages_site(session.user_id) && !self.lightweight_writer(session.id) {
            return self.remote.values().collect::<Vec<_>>().into();
        }
        directory.for_user(session.user_id)
    }

    pub(crate) fn publish_profile(&self, user: Uuid, effects: &mut crate::Effects) {
        let readers = self.identity.sessions.values().filter_map(|session| {
            let connection = session.connection?;
            matches!(session.snapshot_form, SnapshotForm::Full).then_some((connection, session))
        });
        let directory = self.broadcast_directory(readers.clone().map(|(_, s)| s.user_id));
        for (connection, session) in readers {
            let rooms = self.broadcast_rooms(session, &directory);
            let candidates = rooms.iter().copied();
            let presence = self.presence_in(session.id, candidates.clone());
            // Use the same visibility as the snapshot, including other devices and
            // members a room manager can see without an active room session.
            if presence.as_ref().is_some_and(|p| !p.users.contains(&user)) {
                continue;
            }
            let state = self.snapshot_with_presence(session.id, candidates, presence, Some(&directory));
            effects.events.push((connection, Event::State { state }));
        }
    }

    pub(crate) fn broadcast_event(&self, session: &crate::identity::Session, directory: &BroadcastDirectory<'_>) -> Event {
        let rooms = self.broadcast_rooms(session, directory);
        self.state_in(session.id, session.snapshot_form, rooms.iter().copied(), Some(directory))
    }

    pub(crate) fn state_event<'a>(&self, session: Uuid, form: SnapshotForm, rooms: impl Iterator<Item = &'a RemoteRoom> + Clone) -> Event {
        self.state_in(session, form, rooms, None)
    }

    fn state_in<'a>(
        &self, session: Uuid, form: SnapshotForm, rooms: impl Iterator<Item = &'a RemoteRoom> + Clone,
        directory: Option<&BroadcastDirectory<'_>>,
    ) -> Event {
        let presence = self.presence_in(session, rooms.clone());
        match form {
            SnapshotForm::Full => Event::State { state: self.snapshot_with_presence(session, rooms, presence, directory) },
            SnapshotForm::Conversation => Event::ConversationState { state: self.conversation_in(session, rooms, presence, directory) },
        }
    }

    /// A removed room that can be restored has no current creator grant.
    fn removal(&self, member: crate::identity::Member, creator: Option<Uuid>) -> Option<Permission> {
        (self.manages_site(member.user_id) || creator == Some(member.user_id)).then_some(Permission::Remove)
    }

    fn pages_removable_rooms(&self, session_id: Uuid, member: crate::identity::Member) -> bool {
        self.manages_site(member.user_id) && !self.lightweight_writer(session_id)
            && self.identity.sessions.get(&session_id).is_some_and(|session|
                matches!(session.snapshot_form, SnapshotForm::Full) && session.capabilities.can_page_room_removals)
    }

    fn unlisted_room<'a>(
        &self, member: crate::identity::Member, room: &'a RemoteRoom, listed: impl FnOnce(&RemoteRoom) -> bool,
    ) -> Option<&'a RoomSummary> {
        (!room.is_reserved() && self.removal(member, Some(room.summary().creator_id)).is_some() && !listed(room))
            .then(|| room.listed_summary())
    }

    fn removable_room(id: &str, summary: Option<&RoomSummary>) -> RemovableRoom {
        RemovableRoom {
            id: id.to_owned(),
            name: summary.map(|summary| summary.name.clone()),
            icon: summary.map(|summary| summary.icon.clone()),
        }
    }

    pub(crate) fn removable_room_page(
        &self, session_id: Uuid, after: Option<&str>,
    ) -> Result<ReplyResult, &'static str> {
        use std::ops::Bound::{Excluded, Unbounded};
        let member = self.snapshot_member(session_id)
            .filter(|&m| self.pages_removable_rooms(session_id, m)).ok_or("forbidden")?;
        if after.is_some_and(|id| !valid_id(id)) {
            return Err("invalid_room_id");
        }
        // The last ID is a lower bound even if the room has since disappeared.
        // Each hosting mode has only one source of entries without a summary.
        let range = (after.map_or(Unbounded, Excluded), Unbounded);
        let candidates = self.remote.range::<str, _>(range).map(|(_, room)| room);
        let listed = |room: &RemoteRoom| self.in_directory(member, room)
            && room.has_directory_row(member, session_id, Self::host_online(&self.identity, room));
        let mut live = candidates.filter_map(|room| self.unlisted_room(member, room, listed)).peekable();
        let retired = match self.hosting_mode {
            HostingMode::Lightweight => &self.restorable_rooms,
            HostingMode::Hosted => &self.pending_room_deletions,
        };
        let mut ids = retired.range::<str, _>(range).map(|(id, _)| id).peekable();
        let mut entries = std::iter::from_fn(|| {
            if live.peek().is_some_and(|room| ids.peek().is_none_or(|id| room.id.as_str() < id.as_str())) {
                live.next().map(|room| (&room.id, Some(room)))
            } else {
                ids.next().map(|id| (id, None))
            }
        });
        let rooms: Vec<_> = entries.by_ref().take(REMOVABLE_ROOM_PAGE_SIZE)
            .map(|(id, summary)| Self::removable_room(id, summary)).collect();
        let next_cursor = rooms.last().filter(|_| entries.next().is_some()).map(|room| room.id.clone());
        Ok(ReplyResult::RemovableRooms { rooms, next_cursor })
    }

    pub(crate) fn conversation_snapshot(&self, session_id: Uuid) -> ConversationSnapshot {
        self.conversation_in(session_id, self.remote.values(), self.presence(session_id), None)
    }

    fn session_rows<T>(
        &self, presence: Option<Presence>, directory: Option<&BroadcastDirectory<'_>>,
        row: impl Fn(&crate::identity::Session) -> T,
    ) -> Vec<T> {
        let sessions = &self.identity.sessions;
        let Some(mut scope) = presence else { return sessions.values().map(row).collect() };
        let Some(own) = directory.and_then(|d| d.by_user.get(&scope.viewer)) else {
            return sessions.values().filter(|session| scope.includes(session)).map(row).collect();
        };
        // Union once in session ID order, including devices already in a room.
        scope.sessions.extend(own.sessions.iter().copied());
        scope.sessions.iter().filter_map(|id| sessions.get(id)).map(row).collect()
    }

    fn conversation_in<'a>(
        &self, session_id: Uuid, candidates: impl Iterator<Item = &'a RemoteRoom> + Clone,
        presence: Option<Presence>, directory: Option<&BroadcastDirectory<'_>>,
    ) -> ConversationSnapshot {
        let rooms = self.snapshot_member(session_id).into_iter().flat_map(|member| {
            candidates.clone().filter(move |room| self.in_directory(member, room)).filter_map(move |room| {
                let mut row = room.conversation_snapshot(member, session_id, Self::host_online(&self.identity, room))?;
                row.can.extend(self.removal(member, Some(room.summary().creator_id)));
                Some(row)
            })
        }).collect();
        ConversationSnapshot {
            channel: ConversationChannelInfo { hosting_mode: self.hosting_mode, rooms },
            sessions: self.session_rows(presence, directory, |session| ConversationSession {
                id: session.id,
                version: session.version,
            }),
        }
    }

    pub fn snapshot(&self, session_id: Uuid) -> Snapshot {
        self.snapshot_with_presence(session_id, self.remote.values(), self.presence(session_id), None)
    }

    fn snapshot_with_presence<'a>(
        &self, session_id: Uuid, candidates: impl Iterator<Item = &'a RemoteRoom> + Clone,
        presence: Option<Presence>, directory: Option<&BroadcastDirectory<'_>>,
    ) -> Snapshot {
        let member = self.snapshot_member(session_id);
        let background = self.lightweight_writer(session_id);
        let mut rooms = Vec::new();
        let mut publications = Vec::new();
        let mut watch_activities = Vec::new();
        let mut watch_bytes = Vec::new();
        let mut watch_subscriptions = BTreeSet::new();
        let mut voice = Vec::new();
        let mut files = Vec::new();
        let mut linked_outputs = crate::wire::LinkedOutputs::default();
        let mut subscriptions = BTreeSet::new();
        if let Some(member) = member {
            for room in candidates.clone().filter(|room| self.in_directory(member, room)) {
                if let Some(projection) =
                    room.projection().filter(|_| room.is_bound())
                {
                    projection.collect_linked_outputs(session_id, &mut linked_outputs);
                    if let Some(view) = projection
                        .views
                        .get(&session_id)
                        .filter(|view| view.transit_endpoint.is_some() && !view.reads())
                    {
                        publications.extend(
                            projection
                                .publications
                                .iter()
                                .filter(|publication| {
                                    projection.flows.iter().any(|flow| {
                                        flow.publication_id == publication.id
                                            && (flow.sender == session_id
                                                || flow.receiver == session_id)
                                    })
                                })
                                .cloned()
                                .map(|mut publication| {
                                    publication.audience.clear();
                                    if let Some(screen) = &mut publication.screen {
                                        screen.title = None;
                                        screen.source.name = None;
                                    }
                                    publication
                                }),
                        );
                        files.extend(view.files.clone());
                        watch_bytes.extend(view.watch_bytes.clone());
                    }
                }
                if let Some(mut snapshot) =
                    room.snapshot(member, session_id, Self::host_online(&self.identity, room))
                {
                    snapshot.room.can.extend(self.removal(member, Some(room.summary().creator_id)));
                    if let Some((binding, projection)) =
                        room.projected_binding().filter(|_| snapshot.room.reads())
                    {
                        snapshot.room.delivery = Some(binding.delivery());
                        if snapshot.room.available && binding.routes_current() {
                            snapshot.room.service_relay = self.service_relay(projection, session_id);
                        }
                    }
                    rooms.push(snapshot.room);
                    publications.extend(snapshot.publications);
                    watch_activities.extend(snapshot.watch_activities);
                    watch_bytes.extend(snapshot.watch_bytes);
                    watch_subscriptions.extend(snapshot.watch_subscriptions);
                    voice.extend(snapshot.voice);
                    files.extend(snapshot.files);
                    subscriptions.extend(snapshot.subscriptions);
                }
            }
        }
        for publication in &mut publications {
            for person in &mut publication.audience {
                person.controlling = !publication.paused && self.input_presence.get(&publication.id).is_some_and(|controllers| {
                    controllers.iter().any(|controller| controller.controller_session_id == person.session_id
                        && self.selected_input(controller.controller_session_id, publication.id)
                            .is_some_and(|(_, p, leaf)| leaf == controller.flow_id && p.session_id == publication.session_id))
                });
            }
        }
        let channel_users;
        let user_ids = if let Some(scope) = &presence {
            &scope.users
        } else {
            channel_users = self.identity.sessions.values()
                .map(|session| session.user_id)
                .chain(rooms.iter().map(|room| room.creator_id))
                .chain(std::iter::once(self.identity.owner_id))
                .collect::<BTreeSet<_>>();
            &channel_users
        };
        let users: Vec<_> = user_ids.iter().filter_map(|id| self.identity.summary(id)).collect();
        let (user_count, directory_version) = if presence.is_some() {
            // Only the viewer's directory can invalidate their pages. Keep the version exact in JS.
            use std::hash::{DefaultHasher, Hash, Hasher};
            let mut version = DefaultHasher::new();
            for user in &users { (user.id, user.unlisted).hash(&mut version); }
            (users.iter().filter(|user| !user.unlisted).count(), version.finish() >> (u64::BITS - f64::MANTISSA_DIGITS))
        } else {
            (self.identity.listed_user_count(), self.directory_version)
        };
        let mut removable_rooms = Vec::new();
        let mut removable_room_count = None;
        if let Some(member) = member.filter(|_| !background) {
            let listed: BTreeSet<_> = rooms.iter().map(|row| &row.id).collect();
            let live = candidates.clone().filter_map(|room|
                self.unlisted_room(member, room, |r| listed.contains(&r.summary().id)));
            if self.pages_removable_rooms(session_id, member) {
                removable_room_count = Some(live.count() + self.restorable_rooms.len() + self.pending_room_deletions.len());
            } else {
                removable_rooms.extend(live.map(|room| Self::removable_room(&room.id, Some(room))));
                let restorable = self.removal(member, None).into_iter().flat_map(|_| self.restorable_rooms.keys());
                let pending = self.pending_room_deletions.iter().filter_map(|(id, creator)|
                    self.removal(member, Some(*creator)).map(|_| id));
                removable_rooms.extend(restorable.chain(pending).map(|id| Self::removable_room(id, None)));
            }
        }
        let pairs = self.transports.snapshot(
                session_id,
                |pair_id, peer| self.udp_preparation(pair_id, session_id, peer),
                |peer| {
                    self.identity
                        .sessions
                        .get(&peer)
                        .map(|session| session.capabilities)
                        .unwrap_or_default()
                },
            );
        Snapshot {
            linked_forwarding: self.shared_forwarding.snapshot(session_id),
            recipient_owners: self.shared_forwarding.recipient_owners(
                pairs.iter().filter(|pair| !pair.outgoing.is_empty()).map(|pair| pair.peer_id)
                    .chain(files.iter().flat_map(|plan| plan.downstream.iter().copied()))
                    .chain(watch_bytes.iter().flat_map(|plan| plan.downstream.iter().copied()))
                    // A refused branch disappears before the receiver can link or unlink.
                    // Keep the quota identity of already visible business participants too.
                    .chain(rooms.iter().flat_map(|r| r.participant_session_ids.iter().copied()))
                    .chain(rooms.iter().flat_map(|r| r.file_activity.iter().filter(|a| a.receiving).map(|a| a.session_id)))
                    .chain(watch_activities.iter().flat_map(|a| a.viewers.iter().map(|v| v.session_id)))),
            linked_outputs,
            watch_activities,
            watch_bytes,
            watch_subscriptions: watch_subscriptions.into_iter().collect(),
            files,
            channel: ChannelInfo {
                room_invite_codes: true,
                conversation_fanout: true,
                hosting_mode_change: member.and_then(|m| self.hosting_mode_change(m.user_id)),
                hosting_mode: self.hosting_mode,
                room_creation_policy: self.room_creation_policy,
                ask_unnamed_member_name: self.ask_unnamed_member_name,
                can: member.map_or_else(Vec::new, |member| self.permissions(member.user_id)),
                removable_rooms,
                removable_room_count,
                managed_room_ids: if background {
                    candidates.filter(|room| room.summary().creator_id == self.identity.owner_id)
                        .map(|room| room.summary().id.clone()).collect()
                } else if member.is_some_and(|member| self.manages_site(member.user_id)) {
                    self.remote
                        .keys()
                        .chain(self.restorable_rooms.keys())
                        .chain(self.pending_room_deletions.keys())
                        .cloned()
                        .collect()
                } else {
                    Vec::new()
                },
                user_count,
                directory_version,
                history_window: HISTORY_WINDOW,
                id: self.id,
                name: self.name.clone(),
                icon: self.icon.clone().into(),
                owner_id: Some(self.identity.owner_id),
                rooms,
            },
            users,
            sessions: self.session_rows(presence, directory, |session| SessionInfo {
                id: session.id,
                user_id: session.user_id,
                online: session.connection.is_some(),
                helper_session_id: session.helper_session_id,
                version: session.version,
            }),
            publications,
            voice,
            subscriptions: subscriptions.into_iter().collect(),
            pairs,
            ice_servers: self.ice_servers.clone(),
            invitation_origin: None,
            invitation_status: None,
        }
    }
}

#[derive(Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DurableState {
    pub(crate) version: u32,
    #[serde(flatten)]
    pub(crate) header: DomainStateHeader,
    pub(crate) users: Vec<StoredUser>,
}

#[derive(Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DomainStateHeader {
    pub(crate) hosting_mode: HostingMode,
    pub(crate) room_creation_policy: RoomCreationPolicy,
    pub(crate) ask_unnamed_member_name: bool,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub(crate) restorable_rooms: BTreeMap<String, Uuid>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub(crate) pending_room_deletions: BTreeMap<String, Uuid>,
    pub(crate) id: Uuid,
    pub(crate) name: String,
    pub(crate) icon: IdentityIcon,
    pub(crate) owner_id: Uuid,
    #[serde(deserialize_with = "crate::backup::reject_ignored")]
    pub(crate) hosted_rooms: BTreeMap<String, DirectoryRoom>,
}

/// The Domain's directory row. A room admitted before its first registration has no accepted
/// installation yet. The installation is the copy's history lineage, which the room's readers
/// receive: it names the copy the Domain accepted and authorizes nothing by being known.
#[derive(Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct DirectoryRoom {
    pub(crate) summary: RoomSummary,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub(crate) installation: Option<Uuid>,
}

impl DurableState {
    pub(crate) const VERSION: u32 = 7;

    /// The same channel and owner IDs returned by Authority::identity.
    pub fn identity(&self) -> (Uuid, Uuid) {
        (self.header.id, self.header.owner_id)
    }

    pub fn hosting_mode(&self) -> HostingMode {
        self.header.hosting_mode
    }
}

impl RoomCreationPolicy {
    pub fn permits(self, owner_id: Option<Uuid>, room: &RoomSummary) -> bool {
        self.permits_request(Some(room.creator_id) == owner_id, Some(room))
    }

    // Before an upload is read, only the requesting user's role is available.
    fn permits_request(self, is_owner: bool, settings: Option<&RoomSummary>) -> bool {
        is_owner || match self {
            Self::Ordinary => true,
            Self::InviteOnly => settings.is_none_or(|room| {
                room.access == RoomAccess::Private && room.hidden && !room.has_password
            }),
            Self::OwnerOnly => false,
        }
    }
}

impl DomainStateHeader {
    pub(crate) fn creators(&self) -> impl Iterator<Item = Uuid> + '_ {
        self.hosted_rooms.values().map(|room| room.summary.creator_id)
            .chain(self.restorable_rooms.values().copied())
            .chain(self.pending_room_deletions.values().copied())
    }

    pub(crate) fn validate(&self) -> Result<(), &'static str> {
        if self.id.is_nil()
            || self.owner_id.is_nil()
            || title(&self.name).is_none()
            || self.pending_room_deletions.iter().any(|(id, creator)| {
                self.hosting_mode != HostingMode::Hosted
                    || !valid_id(id)
                    || creator.is_nil()
                    || self.hosted_rooms.contains_key(id)
                    || self.restorable_rooms.contains_key(id)
            })
            || self.restorable_rooms.iter().any(|(id, creator)| {
                self.hosting_mode != HostingMode::Lightweight
                    || !valid_id(id)
                    || creator.is_nil()
                    || *creator == self.owner_id
                    || self.hosted_rooms.contains_key(id)
            })
            || self
                .hosted_rooms
                .iter()
                .any(|(id, room)| id != &room.summary.id || !valid_id(id) || room.summary.creator_id.is_nil() || room.installation.is_some_and(|id| id.is_nil()))
        {
            return Err("invalid_state");
        }
        Ok(())
    }
}

#[cfg(test)]
#[path = "channel_tests.rs"]
mod tests;
