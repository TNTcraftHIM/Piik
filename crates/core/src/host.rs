//! The same room command owner runs in the service or a Browser/App host.
//! Adapters serialize inputs, commit requested storage, then publish `finish`.
mod writer;
pub use writer::RoomHost;

use crate::{
    history::{HistoryRequest, HistoryResult},
    identity::{Endpoint, Member},
    routes::{frontier_wire, PairDemand},
    transport::{pair, Flow},
    wire::{
        Command, FlowState, Kind, Permission, PublicationInfo, Room, RoomAccess, RoomCapabilities,
        ViewSource, VoiceInfo,
    },
    RoomState,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use uuid::Uuid;

#[derive(Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomSummary {
    pub id: String,
    pub name: String,
    pub icon: crate::wire::RoomIcon,
    pub creator_id: Uuid,
    pub access: RoomAccess,
    pub hidden: bool,
    pub has_password: bool,
    pub voice_bitrate: u32,
    #[serde(deserialize_with = "Option::deserialize")]
    pub relay_capacity: Option<u32>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomCreationSettings {
    pub name: String,
    icon: crate::wire::RoomIcon,
    access: RoomAccess,
    hidden: bool,
    #[serde(default = "default_voice_bitrate")]
    voice_bitrate: u32,
    relay_capacity: Option<u32>,
}

fn default_voice_bitrate() -> u32 { crate::DEFAULT_VOICE_BITRATE }

impl RoomCreationSettings {
    pub(crate) fn assigned(self, id: String, creator_id: Uuid, has_password: bool) -> RoomSummary {
        RoomSummary {
            id, creator_id, has_password, name: self.name, icon: self.icon,
            access: self.access, hidden: self.hidden, voice_bitrate: self.voice_bitrate,
            relay_capacity: self.relay_capacity,
        }
    }
}

/// Settings sent to a writer after the site has allocated the room identity.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewRoom {
    pub id: String,
    #[serde(flatten)]
    settings: RoomCreationSettings,
    picture: Option<String>,
    password: Option<String>,
    allow_service_relay: Option<bool>,
}

impl NewRoom {
    pub fn from_summary(
        room: &RoomSummary,
        password: Option<String>,
        picture: Option<String>,
        allow_service_relay: Option<bool>,
    ) -> Self {
        Self { id: room.id.clone(), settings: room.creation_settings(), password, picture, allow_service_relay }
    }

    pub fn into_policy(self, creator_id: Uuid) -> Result<RoomState, &'static str> {
        let settings = self.settings;
        let mut policy = RoomState::new(
            self.id, settings.name, settings.icon, creator_id, settings.access, settings.hidden, self.password,
        )?;
        policy.relay_capacity = settings.relay_capacity;
        policy.voice_bitrate = settings.voice_bitrate;
        policy.validate_media_settings()?;
        policy.appearance.picture = self.picture;
        if let Some(allowed) = self.allow_service_relay {
            policy.allow_service_relay = allowed;
        }
        policy.validate()?;
        Ok(policy)
    }
}

impl RoomSummary {
    pub fn creation_settings(&self) -> RoomCreationSettings {
        RoomCreationSettings {
            name: self.name.clone(), icon: self.icon.clone(), access: self.access, hidden: self.hidden,
            voice_bitrate: self.voice_bitrate, relay_capacity: self.relay_capacity,
        }
    }

    pub fn new_policy(
        &self,
        password: Option<String>,
        picture: Option<String>,
        allow_service_relay: Option<bool>,
    ) -> Result<RoomState, &'static str> {
        NewRoom::from_summary(self, password, picture, allow_service_relay)
            .into_policy(self.creator_id)
    }

    pub fn from_policy(policy: &RoomState) -> Self {
        Self {
            id: policy.id.clone(),
            name: policy.name.clone(),
            icon: policy.appearance.icon.clone(),
            creator_id: policy.creator_id,
            access: policy.access,
            hidden: policy.hidden,
            has_password: policy.has_password(),
            voice_bitrate: policy.voice_bitrate,
            relay_capacity: policy.relay_capacity,
        }
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestContext {
    pub connection: Uuid,
    pub session_id: Uuid,
    pub request_id: Option<String>,
    pub now: u64,
}

impl RequestContext {
    /// Correlate the original request, not later metadata an older writer can omit.
    pub(crate) fn same_request(&self, other: &Self) -> bool {
        self.connection == other.connection
            && self.session_id == other.session_id
            && self.request_id == other.request_id
            && self.now == other.now
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum HostAction {
    Sync,
    RouteWake,
    RemoveHostedRoom {
        context: RequestContext,
    },
    RedeemRoomCode {
        context: RequestContext,
        digest: [u8; 32],
        password: Option<String>,
    },
    Command {
        context: RequestContext,
        command: Command,
    },
    Revoke {
        context: RequestContext,
        target: Member,
    },
    FlowState {
        context: RequestContext,
        flow_id: Uuid,
        sender: Uuid,
        receiver: Uuid,
        state: FlowState,
    },
    RoomDataState {
        context: RequestContext,
        peer: Uuid,
        ready: bool,
    },
    #[serde(other, skip_serializing)]
    Unknown,
}

impl HostAction {
    pub(crate) fn request_context(&self) -> Option<&RequestContext> {
        match self {
            Self::Command { context, .. }
            | Self::RedeemRoomCode { context, .. }
            | Self::RemoveHostedRoom { context }
            | Self::Revoke { context, .. }
            | Self::FlowState { context, .. }
            | Self::RoomDataState { context, .. } => Some(context),
            Self::Sync | Self::RouteWake | Self::Unknown => None,
        }
    }

    pub fn is_unsupported(&self) -> bool {
        match self {
            Self::Unknown | Self::FlowState { state: FlowState::Unknown, .. } => true,
            Self::Command { command, .. } => command.is_unsupported(),
            _ => false,
        }
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairFailure {
    pub first: Uuid,
    pub second: Uuid,
    pub revision: u64,
}

/// The service's current authenticated socket, not a durable user capability.
#[derive(Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceEndpoint {
    pub session_id: Uuid,
    pub connection_id: Uuid,
}

pub use crate::routes::{DeliveryFrontier, TransitMode};

/// Files include attachment payloads and original video bytes for watching together.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
pub struct TransitPolicy {
    pub screen: TransitMode,
    pub voice: TransitMode,
    pub files: TransitMode,
}

impl TransitPolicy {
    pub const fn uniform(mode: TransitMode) -> Self { Self { screen: mode, voice: mode, files: mode } }

    pub(crate) fn media(self, kind: crate::wire::Kind) -> TransitMode {
        match kind {
            crate::wire::Kind::Screen => self.screen,
            crate::wire::Kind::Voice => self.voice,
        }
    }

    pub(crate) fn required_payloads(self) -> Vec<String> {
        [("screen", self.screen), ("voice", self.voice), ("files", self.files)]
            .into_iter()
            .filter_map(|(kind, mode)| (mode == TransitMode::Required).then(|| kind.to_owned()))
            .collect()
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostInput {
    pub hosting_mode: crate::wire::HostingMode,
    pub channel_owner_id: Uuid,
    pub now: u64,
    pub binding_id: Uuid,
    pub host_session_id: Uuid,
    pub revision: u64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub failed_pairs: Vec<PairFailure>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub confirmed_pairs: BTreeSet<(Uuid, Uuid)>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub disconnected_pairs: BTreeSet<(Uuid, Uuid)>,
    pub endpoints: BTreeMap<Uuid, Endpoint>,
    #[serde(default)]
    pub service_endpoint: Option<ServiceEndpoint>,
    pub transit_policy: TransitPolicy,
    pub action: HostAction,
}

impl HostInput {
    pub fn unsupported_rejection(&self, room_id: &str) -> Option<Command> {
        self.action.is_unsupported().then(|| Command::HostUnsupported {
            room_id: room_id.to_owned(),
            binding_id: self.binding_id,
            revision: self.revision,
        })
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum RoomResult {
    WatchReady {
        server_time: u64,
    },
    Done,
    Deleted {
        data_removed: bool,
    },
    Invite {
        key: String,
    },
    InviteState {
        invitation: crate::wire::RoomInvitation,
    },
    Error {
        code: String,
    },
    #[serde(other, rename = "unknown_outcome")]
    Unknown,
}

impl RoomResult {
    fn read<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        Ok(match Self::deserialize(d)? {
            Self::InviteState { invitation: crate::wire::RoomInvitation::Unknown } => Self::Unknown,
            result => result,
        })
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomReply {
    pub context: RequestContext,
    #[serde(deserialize_with = "RoomResult::read")]
    pub result: RoomResult,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq)]
pub struct SourceHandoff {
    pub predecessor: ViewSource,
    pub target: ViewSource,
}

fn read_handoffs<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<SourceHandoff>, D::Error> {
    #[derive(Deserialize)]
    struct Handoff {
        predecessor: crate::wire::ViewSourceHint,
        target: crate::wire::ViewSourceHint,
    }

    Ok(Vec::<Handoff>::deserialize(d)?.into_iter().filter_map(|hint| {
        Some(SourceHandoff { predecessor: hint.predecessor.0?, target: hint.target.0? })
    }).collect())
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomSnapshot {
    pub watch_activities: Vec<crate::wire::WatchActivity>,
    pub watch_subscriptions: Vec<crate::wire::WatchSubscription>,
    pub watch_bytes: Vec<crate::wire::WatchBytePlan>,
    pub files: Vec<crate::file_room::FilePlan>,
    pub room: Room,
    pub publications: Vec<PublicationInfo>,
    pub voice: Vec<VoiceInfo>,
    pub subscriptions: Vec<Uuid>,
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RoomRecipient {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub helper_session_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Vec::is_empty", deserialize_with = "read_handoffs")]
    pub handoffs: Vec<SourceHandoff>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transit_endpoint: Option<ServiceEndpoint>,
    pub watch_subscriptions: Vec<crate::wire::WatchSubscription>,
    pub watch_bytes: Vec<crate::wire::WatchBytePlan>,
    /// What the room's writer lets this recipient ask for.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub can: Vec<Permission>,
    pub reading: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_availability: Option<crate::wire::FileAvailability>,
    pub relay_override: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub members: Option<Vec<Uuid>>,
    pub files: Vec<crate::file_room::FilePlan>,
    pub subscriptions: Vec<Uuid>,
}

impl RoomRecipient {
    pub(crate) fn screen_helper(&self, publication: Uuid, kind: Kind) -> Option<Uuid> {
        self.helper_session_id.filter(|_| kind == Kind::Screen && self.subscriptions.contains(&publication))
    }

    pub fn reads(&self) -> bool {
        self.can.contains(&Permission::Read)
    }

    pub fn manages(&self) -> bool {
        self.can.contains(&Permission::Manage)
    }

    pub(crate) fn transits_bytes(&self) -> bool {
        self.files
            .iter()
            .any(|file| file.upstream.is_some() && !file.downstream.is_empty())
            || self
                .watch_bytes
                .iter()
                .any(|plan| plan.upstream.is_some() && !plan.downstream.is_empty())
    }

    /// This session receives or supplies the bytes of a file or of a watched video.
    pub(crate) fn receives_or_supplies_bytes(&self, session: Uuid) -> bool {
        self.files.iter().any(|plan| plan.receiving || plan.source_id == Some(session))
            || self.watch_bytes.iter().any(|plan| plan.receiving || plan.source.session_id == session)
    }
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RoomProjection {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub invitation_digest: Option<[u8; 32]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub password_code_digest: Option<[u8; 32]>,
    /// Search results for currently undelivered activities. Each prefix edge appears once per tree.
    #[serde(with = "frontier_wire", default, skip_serializing_if = "Vec::is_empty")]
    pub delivery_frontiers: Vec<DeliveryFrontier>,
    pub relay_session_ids: BTreeSet<Uuid>,
    pub allow_service_relay: bool,
    pub watch_activities: Vec<crate::wire::WatchActivity>,
    pub history_lineage: Uuid,
    pub last_message_seq: u64,
    pub next_route_deadline: Option<u64>,
    pub summary: RoomSummary,
    #[serde(
        default,
        deserialize_with = "crate::wire::projected_picture",
        skip_serializing_if = "Option::is_none"
    )]
    pub picture: Option<String>,
    pub capabilities: RoomCapabilities,
    pub participant_session_ids: Vec<Uuid>,
    pub publications: Vec<PublicationInfo>,
    pub voice: Vec<VoiceInfo>,
    pub views: BTreeMap<Uuid, RoomRecipient>,
    pub flows: Vec<Flow>,
}

impl RoomProjection {
    // Only required transit distinguishes the final hop to a subscribed helper's peer.
    pub(crate) fn media_receivers(&self, policy: TransitPolicy, helpers: &BTreeMap<Uuid, Uuid>)
        -> BTreeMap<Uuid, BTreeSet<Uuid>>
    {
        let mut receivers = BTreeMap::new();
        if helpers.is_empty() || self.flows.is_empty() {
            return receivers;
        }
        for publication in &self.publications {
            if policy.media(publication.kind) == TransitMode::Required {
                receivers.insert(publication.id, BTreeSet::new());
            }
        }
        if !receivers.is_empty() {
            for (&session, view) in &self.views {
                if !view.reads() { continue; }
                for id in &view.subscriptions {
                    if let Some(members) = receivers.get_mut(id) {
                        members.insert(session);
                    }
                }
            }
        }
        receivers
    }

    pub(crate) fn retain_waiting_frontiers(&mut self, policy: TransitPolicy, service: Option<Uuid>) {
        if self.delivery_frontiers.is_empty() { return; }
        let waiting = self.requested_pairs(policy, service);
        self.delivery_frontiers.retain_mut(|frontier| {
            frontier.waiting.retain(|&id| waiting.get(&pair(frontier.source, id)).is_some_and(|d| d.waiting_route));
            !frontier.waiting.is_empty()
        });
    }

    pub(crate) fn advance_history(&mut self, seq: u64) -> bool {
        if seq <= self.last_message_seq {
            return false;
        }
        self.last_message_seq = seq;
        true
    }

    /// Every delivery frontier is well formed for a channel of `sessions` sessions
    /// whose relays beyond the nominated ones may come only from `relay_scope`.
    pub(crate) fn frontiers_valid(&self, sessions: usize, relay_scope: &BTreeSet<Uuid>, policy: TransitPolicy, service: Option<Uuid>) -> bool {
        if self.delivery_frontiers.is_empty() {
            return true;
        }
        let waiting = self.requested_pairs(policy, service);
        let relays = self.frontier_relays();
        !self.delivery_frontiers.iter().any(|f| {
            let ordinary = |id: &Uuid| relays.contains(id);
            f.before.get(&f.source) != Some(&f.source) || f.before.len()+f.after.len() > sessions
                || !f.after.windows(2).all(|w| w[0]<w[1])
                || f.before.iter().any(|(id,parent)| (*id != f.source && !ordinary(id)) || !f.before.contains_key(parent))
                || f.after.iter().any(|id| f.before.contains_key(id) || (!ordinary(id) && !relay_scope.contains(id)))
                || f.waiting.iter().any(|&id| f.after.binary_search(&id).is_err()
                    || !waiting.get(&pair(f.source, id)).is_some_and(|demand| demand.waiting_route))
                || f.before.len().checked_mul(f.after.len()).is_none_or(|bits| bits.div_ceil(8) != f.bridges.len())
                || f.terminal_bridges.iter().any(|&(i,j)| i >= f.before.len() || j >= f.after.len())
                || f.after.len().checked_mul(f.after.len()).is_none_or(|bits| bits.div_ceil(8) != f.suffix.len())
                || f.terminal.iter().any(|&(i,j)| i >= f.after.len() || j >= f.after.len() || !ordinary(&f.after[i]))
        })
    }

    /// Each physical pair has one demand entry. A waiting delivery can use a repair trial.
    pub(crate) fn requested_pairs(&self, policy: TransitPolicy, service: Option<Uuid>) -> BTreeMap<(Uuid, Uuid), PairDemand> {
        let publishers: BTreeMap<_, _> = self
            .publications
            .iter()
            .filter(|publication| !publication.paused)
            .map(|publication| (publication.id, publication))
            .collect();
        let selected: BTreeMap<_, _> = self
            .flows
            .iter()
            .filter(|f| f.selected)
            .map(|f| ((f.publication_id, f.receiver), f.sender))
            .collect();
        let helpers = self.local_helpers();
        let mut pairs = BTreeMap::<_, PairDemand>::new();
        let mut request = |source: Uuid, receiver: Uuid, demand: PairDemand| {
            if source != receiver {
                let pair = pairs.entry(pair(source, receiver)).or_default();
                pair.waiting_route |= demand.waiting_route;
                pair.waiting_direct |= demand.waiting_direct;
                pair.direct_recovery |= demand.direct_recovery;
            }
        };
        for (&receiver, view) in self.views.iter().filter(|(_, view)| view.reads()) {
            for id in &view.subscriptions {
                let Some(publication) = publishers.get(id) else {
                    continue;
                };
                if policy.media(publication.kind) == TransitMode::Required {
                    let receivers = BTreeSet::from([receiver]);
                    let scope = crate::routes::ActivityScope::new(&helpers, &receivers);
                    policy.media(publication.kind).path(service).request(publication.session_id, receiver, scope,
                        !selected.contains_key(&(*id, receiver)), &mut request);
                } else {
                    let upstream_receiver = view.screen_helper(*id, publication.kind).unwrap_or(receiver);
                    let receivers = BTreeSet::from([receiver]);
                    let scope = crate::routes::ActivityScope::new(&helpers, &receivers);
                    let waiting = !selected.contains_key(&(*id, upstream_receiver));
                    policy.media(publication.kind).path(service).request(publication.session_id, upstream_receiver, scope,
                        waiting, &mut request);
                    if !waiting
                        && publication.kind == Kind::Screen
                        && policy.media(publication.kind) == TransitMode::Auto
                        && Self::routed_via_service(*id, publication.session_id, upstream_receiver, &selected, service)
                    {
                        request(publication.session_id, upstream_receiver, PairDemand::direct_recovery());
                    }
                    // A playing fallback does not satisfy the local display leg.
                    request(upstream_receiver, receiver,
                        PairDemand::direct(selected.get(&(*id, receiver)) != Some(&upstream_receiver)));
                }
            }
            let files = view
                .files
                .iter()
                .filter(|plan| plan.receiving)
                .filter_map(|plan| Some((plan.source_id?, plan.upstream.is_none())));
            let watch_sources = view
                .watch_bytes
                .iter()
                .filter(|plan| plan.receiving)
                .map(|plan| (plan.source.session_id, plan.upstream.is_none()));
            for (source, waiting) in files.chain(watch_sources) {
                let receivers = BTreeSet::from([receiver]);
                let scope = crate::routes::ActivityScope::new(&helpers, &receivers);
                policy.files.path(service).request(source, receiver, scope, waiting, &mut request);
            }
        }
        pairs
    }

    fn routed_via_service(
        publication: Uuid,
        source: Uuid,
        mut node: Uuid,
        selected: &BTreeMap<(Uuid, Uuid), Uuid>,
        service: Option<Uuid>,
    ) -> bool {
        let Some(server) = service.filter(|&server| server != source) else {
            return false;
        };
        for _ in 0..selected.len() {
            let Some(&parent) = selected.get(&(publication, node)) else {
                return false;
            };
            if parent == server {
                return true;
            }
            if parent == source {
                return false;
            }
            node = parent;
        }
        false
    }

    pub(crate) fn local_helpers(&self) -> BTreeMap<Uuid, Uuid> {
        self.views.iter().filter_map(|(&session, view)| {
            view.helper_session_id.filter(|helper| view.reads()
                && self.views.get(helper).is_some_and(|helper| helper.reads()))
                .map(|helper| (session, helper))
        }).collect()
    }

    pub(crate) fn frontier_relays(&self) -> BTreeSet<Uuid> {
        self.relay_session_ids.iter().copied()
            .chain(self.local_helpers().into_iter().flat_map(|(page, app)| [page, app]))
            .collect()
    }

    pub(crate) fn collect_linked_outputs(
        &self,
        sender: Uuid,
        result: &mut crate::wire::LinkedOutputs,
    ) {
        use crate::routes::{ActivityScope, OutputClass};
        let Some(view) = self.views.get(&sender).filter(|view| view.reads()) else { return; };
        let helpers = self.local_helpers();
        if helpers.is_empty() { return; }

        for flow in self.flows.iter().filter(|flow| flow.sender == sender) {
            let Some(p) = self.publications.iter().find(|p| p.id == flow.publication_id) else { continue; };
            let consumers = self.views.get(&flow.receiver).filter(|view| {
                view.reads() && view.subscriptions.contains(&p.id)
            }).map(|_| flow.receiver).into_iter().collect();
            let scope = ActivityScope::new(&helpers, &consumers);
            let input = self.flows.iter().find(|input| Some(input.id) == flow.input_flow_id).map(|input| input.sender);
            match scope.output(p.session_id, sender, flow.receiver, input) {
                OutputClass::Internal => { result.local_media.insert(flow.id); }
                OutputClass::Origin if sender != p.session_id => { result.source_media.insert(flow.id); }
                _ => {}
            }
        }
        for file in &view.files {
            let Some(source_id) = file.source_id else { continue; };
            let target = crate::wire::ByteBranchTarget::File {
                message_seq: file.message_seq, attachment_id: file.attachment.id, source_id,
            };
            let receivers = file.downstream.iter().copied().filter(|peer| {
                self.views.get(peer).is_some_and(|view| view.reads() && view.files.iter().any(|candidate| {
                    candidate.receiving && candidate.source_id == Some(source_id) && candidate.upstream == Some(sender)
                        && candidate.message_seq == file.message_seq && candidate.attachment.id == file.attachment.id
                }))
            }).collect();
            let scope = ActivityScope::new(&helpers, &receivers);
            result.bytes.extend(file.downstream.iter().copied().filter(|&peer| {
                sender != source_id
                    && scope.output(source_id, sender, peer, file.upstream) != OutputClass::Contribution
            }).map(|peer| (file.room_id.clone(), target.clone(), peer)));
        }
        for plan in &view.watch_bytes {
            let target = crate::wire::ByteBranchTarget::Watch { activity_id: plan.activity_id, source: plan.source.clone() };
            let receivers = plan.downstream.iter().copied().filter(|peer| {
                self.views.get(peer).is_some_and(|view| view.reads() && view.watch_bytes.iter().any(|candidate| {
                    candidate.receiving && candidate.source == plan.source && candidate.upstream == Some(sender)
                        && candidate.activity_id == plan.activity_id
                }))
            }).collect();
            let scope = ActivityScope::new(&helpers, &receivers);
            let source = plan.source.session_id;
            result.bytes.extend(plan.downstream.iter().copied().filter(|&peer| {
                sender != source && scope.output(source, sender, peer, plan.upstream) != OutputClass::Contribution
            }).map(|peer| (plan.room_id.clone(), target.clone(), peer)));
        }
    }

    fn file_activity(&self) -> Vec<crate::wire::FileActivity> {
        self.views
            .iter()
            .filter(|(_, view)| view.reads())
            .filter_map(|(session, view)| {
                let sending = view
                    .files
                    .iter()
                    .any(|file| file.source_id == Some(*session));
                let receiving = view.files.iter().any(|file| file.receiving);
                (sending || receiving).then_some(crate::wire::FileActivity {
                    session_id: *session,
                    sending,
                    receiving,
                })
            })
            .collect()
    }

    pub(crate) fn visible_recipient(&self, view: &RoomRecipient) -> bool {
        view.reads() || (!self.summary.hidden && view.transit_endpoint.is_none())
    }

    /// Assemble only the recipient's authorized view; the host owns these rights.
    pub fn snapshot(&self, session: Uuid, available: bool) -> Option<RoomSnapshot> {
        self.recipient_snapshot(self.views.get(&session)?, available)
    }

    pub(crate) fn recipient_snapshot(&self, view: &RoomRecipient, available: bool) -> Option<RoomSnapshot> {
        if !self.visible_recipient(view) {
            return None;
        }
        let mut snapshot = RoomSnapshot {
            watch_activities: if view.reads() {
                self.watch_activities.clone()
            } else {
                vec![]
            },
            watch_subscriptions: view.watch_subscriptions.clone(),
            watch_bytes: view.watch_bytes.clone(),
            room: Room {
                history_lineage: (available && view.reads()).then_some(self.history_lineage),
                last_message_seq: if view.reads() {
                    self.last_message_seq
                } else {
                    0
                },
                id: self.summary.id.clone(),
                name: self.summary.name.clone(),
                icon: self.summary.icon.clone(),
                picture: if available && view.reads() && view.reading {
                    self.picture.clone()
                } else {
                    None
                },
                creator_id: self.summary.creator_id,
                access: self.summary.access,
                hidden: self.summary.hidden,
                has_password: self.summary.has_password,
                voice_bitrate: self.summary.voice_bitrate,
                relay_capacity: self.summary.relay_capacity,
                relay_override: view.relay_override,
                service_relay: None,
                can: view.can.clone(),
                reading: view.reading,
                available,
                offline_reason: Default::default(),
                delivery: None,
                members: view.members.clone(),
                capabilities: self.capabilities.clone(),
                file_availability: view
                    .file_availability
                    .clone()
                    .filter(|_| view.reads() && view.reading && available),
                participant_session_ids: if view.reads() && available {
                    self.participant_session_ids.clone()
                } else {
                    vec![]
                },
                file_activity: if view.reads() && available {
                    self.file_activity()
                } else {
                    vec![]
                },
            },
            publications: if view.reads() {
                self.publications.clone()
            } else {
                vec![]
            },
            voice: if view.reads() {
                self.voice.clone()
            } else {
                vec![]
            },
            files: view.files.clone(),
            subscriptions: view.subscriptions.clone(),
        };
        for pending in &view.handoffs {
            match pending.target {
                crate::wire::ViewSource::Screen(id) => {
                    if let Some(screen) = snapshot.publications.iter_mut().find(|p| p.id == id).and_then(|p| p.screen.as_mut()) {
                        screen.predecessor = Some(pending.predecessor);
                    }
                }
                crate::wire::ViewSource::Watch(id) => {
                    if let Some(watch) = snapshot.watch_activities.iter_mut().find(|w| w.id == id) {
                        watch.predecessor = Some(pending.predecessor);
                    }
                }
            }
        }
        Some(snapshot)
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostOutput {
    pub binding_id: Uuid,
    pub revision: u64,
    pub projection: RoomProjection,
    pub reply: Option<RoomReply>,
}

impl HostOutput {
    /// Preserve the complete authority reply. Discovery advice may use only the bytes
    /// that remain in the actual Domain command carrying it.
    pub(crate) fn within_domain_frame(self) -> Self {
        if self.projection.delivery_frontiers.is_empty() {
            return self;
        }
        let mut frame = crate::wire::Command::HostOutput {
            room_id: self.projection.summary.id.clone(),
            output: self,
        };
        fn fits(frame: &crate::wire::Command) -> bool {
            serde_json::to_vec(frame)
                .is_ok_and(|bytes| bytes.len() <= crate::wire::CHANNEL_MESSAGE_BYTES)
        }
        fn hints(frame: &mut crate::wire::Command) -> &mut Vec<DeliveryFrontier> {
            let crate::wire::Command::HostOutput { output, .. } = frame else {
                unreachable!()
            };
            &mut output.projection.delivery_frontiers
        }
        if !fits(&frame) {
            let all = std::mem::take(hints(&mut frame));
            // A previously oversized authority reply retains its original behavior.
            if fits(&frame) {
                let (mut low, mut high) = (0, all.len() - 1);
                while low < high {
                    let count = (low + high).div_ceil(2);
                    *hints(&mut frame) = all[..count].to_vec();
                    if fits(&frame) {
                        low = count;
                    } else {
                        high = count - 1;
                    }
                }
                *hints(&mut frame) = all.into_iter().take(low).collect();
            }
        }
        let crate::wire::Command::HostOutput { output, .. } = frame else {
            unreachable!()
        };
        output
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostWork {
    pub policy: Option<RoomState>,
    pub history: Option<HistoryRequest>,
    pub delete: bool,
}
