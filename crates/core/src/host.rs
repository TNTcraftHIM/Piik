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
    /// Placement of this writer. Server-owned rooms can coexist with lightweight participant rooms.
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
        Self::relays_bytes(&self.files, &self.watch_bytes)
    }

    pub(crate) fn relays_bytes(files: &[crate::file_room::FilePlan], watches: &[crate::wire::WatchBytePlan]) -> bool {
        files.iter().any(|file| file.upstream.is_some() && !file.downstream.is_empty())
            || watches.iter().any(|plan| plan.upstream.is_some() && !plan.downstream.is_empty())
    }

    /// Sources requested by this receiver and whether a route is still missing.
    pub(crate) fn byte_sources(&self) -> impl Iterator<Item = (Uuid, bool)> + '_ {
        let files = self
            .files
            .iter()
            .filter(|plan| plan.receiving)
            .filter_map(|plan| Some((plan.source_id?, plan.upstream.is_none())));
        let watch_sources = self
            .watch_bytes
            .iter()
            .filter(|plan| plan.receiving)
            .map(|plan| (plan.source.session_id, plan.upstream.is_none()));
        files.chain(watch_sources)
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

impl Flow {
    /// The service supplies an intermediate hop, distinct from publishing or viewing this media.
    pub(crate) fn through(&self, endpoint: Uuid, subscriptions: &[Uuid]) -> bool {
        self.sender == endpoint && self.input_flow_id.is_some()
            || self.receiver == endpoint && !subscriptions.contains(&self.publication_id)
    }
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
            if policy.media(publication.kind) == TransitMode::Required
                || publication.video_settings.is_some_and(|s| s.strict_codec.is_some())
            {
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

    pub(crate) fn selected_inputs(&self) -> BTreeMap<(Uuid, Uuid), &Flow> {
        self.flows.iter().filter(|flow| flow.selected)
            .map(|flow| ((flow.publication_id, flow.receiver), flow)).collect()
    }

    /// Each physical pair has one demand entry. A waiting delivery can use a repair trial.
    pub(crate) fn requested_pairs(&self, policy: TransitPolicy, service: Option<Uuid>) -> BTreeMap<(Uuid, Uuid), PairDemand> {
        self.requested_pairs_with_displays(policy, service, |_, _, _| {})
    }

    pub(crate) fn requested_pairs_with_displays(&self, policy: TransitPolicy, service: Option<Uuid>,
        mut waiting_display: impl FnMut(Uuid, Uuid, Uuid)) -> BTreeMap<(Uuid, Uuid), PairDemand> {
        let publishers: BTreeMap<_, _> = self
            .publications
            .iter()
            .filter(|publication| !publication.paused)
            .map(|publication| (publication.id, publication))
            .collect();
        let selected = self.selected_inputs();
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
                    if waiting && upstream_receiver != receiver && !selected.contains_key(&(*id, receiver)) {
                        waiting_display(publication.session_id, upstream_receiver, receiver);
                    }
                    policy.media(publication.kind).path(service).request(publication.session_id, upstream_receiver, scope,
                        waiting, &mut request);
                    if !waiting
                        && publication.kind == Kind::Screen
                        && policy.media(publication.kind) == TransitMode::Auto
                        && service.is_some_and(|server| server != publication.session_id
                            && Self::selected_path_has(&selected, publication, upstream_receiver, |f| f.sender == server))
                    {
                        request(publication.session_id, upstream_receiver, PairDemand::direct_recovery());
                    }
                    // A playing fallback does not satisfy the local display leg.
                    request(upstream_receiver, receiver,
                        PairDemand::direct(selected.get(&(*id, receiver)).map(|f| f.sender) != Some(upstream_receiver)));
                }
            }
            for (source, waiting) in view.byte_sources() {
                let receivers = BTreeSet::from([receiver]);
                let scope = crate::routes::ActivityScope::new(&helpers, &receivers);
                policy.files.path(service).request(source, receiver, scope, waiting, &mut request);
            }
        }
        pairs
    }

    pub(crate) fn selected_path_has(
        selected: &BTreeMap<(Uuid, Uuid), &Flow>,
        publication: &PublicationInfo,
        mut node: Uuid,
        matches: impl Fn(&Flow) -> bool,
    ) -> bool {
        for _ in 0..selected.len() {
            let Some(flow) = selected.get(&(publication.id, node)) else { return false; };
            if matches(flow) { return true; }
            if flow.sender == publication.session_id { return false; }
            node = flow.sender;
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

    // One physical trial per room. A receiver reporting a temporary interruption
    // keeps its old input until the writer admits a switch and the viewer proves it.
    pub(crate) fn screen_spare(
        &self,
        scope: &BTreeSet<Uuid>,
        endpoints: &BTreeMap<Uuid, Endpoint>,
        down: &BTreeSet<(Uuid, Uuid)>,
        service: Option<Uuid>,
        confirmed: impl Fn(Uuid, Uuid) -> bool,
        available: impl Fn(Uuid, Uuid) -> bool,
    ) -> Option<(Uuid, Uuid)> {
        use crate::routes::{OutputClass, Plan, Readiness, RelayLimits};

        if scope.is_empty() || self.relay_session_ids.is_empty() {
            return None;
        }
        let mut damaged = BTreeMap::<_, Vec<_>>::new();
        for flow in &self.flows {
            if flow.selected && !flow.presentation && flow.proof == Some(FlowState::Decoded)
                && down.contains(&(flow.receiver, flow.sender))
                && scope.contains(&flow.sender) && scope.contains(&flow.receiver)
                && confirmed(flow.receiver, flow.sender)
            {
                damaged.entry(flow.publication_id).or_default().push(flow);
            }
        }
        if damaged.is_empty() {
            return None;
        }
        let helpers = self.local_helpers();
        let healthy = |a, b| !down.contains(&(a, b)) && !down.contains(&(b, a));
        // A cut can affect many inputs of the same screen. Rebuild its projection
        // once, and only when a proven relay is still reachable.
        for screen in self.publications.iter().filter(|p| p.kind == Kind::Screen && !p.paused && scope.contains(&p.session_id)) {
            let Some(roots) = damaged.get(&screen.id) else { continue; };
            let tree = self.flows.iter().filter(|f| f.publication_id == screen.id);
            let live = |f: &Flow| !f.presentation && scope.contains(&f.receiver) && scope.contains(&f.sender)
                && healthy(f.sender, f.receiver) && confirmed(f.sender, f.receiver);
            let relay = |id| Some(id) != service && self.relay_session_ids.contains(&id);
            if tree.clone().any(|f| !f.selected)
                || !tree.clone().any(|f| f.proof == Some(FlowState::Decoded) && relay(f.receiver) && live(f))
            {
                continue;
            }
            let viewers = self.views.iter().filter_map(|(&id, view)|
                (view.reads() && view.subscriptions.contains(&screen.id)).then_some(id)
            ).collect::<BTreeSet<_>>();
            let mut plan = Plan::new(screen.session_id);
            for flow in tree.clone() {
                plan.parents.insert(flow.receiver, flow.sender);
                if live(flow) {
                    let proof = match flow.proof {
                        Some(FlowState::Decoded) => Readiness::Decoded,
                        Some(FlowState::Forwardable) => Readiness::Forwardable,
                        _ => continue,
                    };
                    plan.mark_ready(flow.receiver, flow.sender, proof);
                }
            }
            let mut limits = RelayLimits::room(endpoints, self.summary.relay_capacity, service,
                self.views.iter().map(|(&id, v)| (id, v.relay_override)))
                .for_publication(&helpers, &viewers, screen, endpoints);
            for flow in self.flows.iter().filter(|f| f.publication_id != screen.id) {
                let Some(other) = self.publications.iter().find(|p| p.id == flow.publication_id && p.kind == Kind::Screen) else { continue; };
                if self.output_class(&helpers, other, flow) == OutputClass::Contribution {
                    limits.shared.entry(flow.sender).or_default().insert(flow.receiver);
                }
            }
            // A healthy last hop can still depend on a receiver-reported cut.
            // Try the cut itself before reaching a viewer below it.
            let downstream = tree.filter(|flow| {
                live(flow) && flow.proof == Some(FlowState::Decoded)
                    && plan.path_down(flow.sender, down)
            });
            for root in roots.iter().copied().chain(downstream) {
                let target = root.receiver;
                if !viewers.contains(&target) || helpers.contains_key(&target) { continue; }
                for existing in [true, false] {
                    if let Some(parent) = plan.candidate_parent_where(target, scope, &helpers, &limits, |p| {
                        p != root.sender && relay(p) && plan.readiness(p) == Some(Readiness::Decoded)
                            && healthy(target, p) && if existing { confirmed(p, target) } else { available(p, target) }
                    }) {
                        return Some(pair(parent, target));
                    }
                }
            }
        }
        None
    }

    fn output_class(&self, helpers: &BTreeMap<Uuid, Uuid>, p: &PublicationInfo, flow: &Flow) -> crate::routes::OutputClass {
        let consumes = self.views.get(&flow.receiver).is_some_and(|view| {
            view.reads() && view.subscriptions.contains(&p.id)
        });
        let scope = crate::routes::ActivityScope::links(helpers);
        let input = flow.input_flow_id.and_then(|id| self.flows.iter().find(|input| input.id == id))
            .map(|input| input.sender);
        scope.output_to(p.session_id, flow.sender, flow.receiver, input, consumes)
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
            match self.output_class(&helpers, p, flow) {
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
                unanswered: false,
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
