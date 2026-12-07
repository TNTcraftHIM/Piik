//! The same room command owner runs in the service or a Browser/App host.
//! Adapters serialize inputs, commit requested storage, then publish `finish`.
use crate::{
    history::{HistoryRequest, HistoryResult},
    identity::{Endpoint, Member},
    room::{RoomRecipient, RoomRuntime, RoomSnapshot},
    transport::{pair, Flow},
    wire::{Command, FlowState, PublicationInfo, Room, RoomAccess, RoomCapabilities, VoiceInfo},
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

#[derive(Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestContext {
    pub connection: Uuid,
    pub session_id: Uuid,
    pub request_id: Option<String>,
    pub now: u64,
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

/// The site operator's startup forwarding policy for one class of payload.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TransitMode {
    #[default]
    Off,
    Auto,
    Required,
}

impl TransitMode {
    pub(crate) fn path(self, service: Option<Uuid>) -> crate::routes::ActivityPath {
        match self {
            Self::Required => crate::routes::ActivityPath::ViaService(service),
            Self::Auto | Self::Off => crate::routes::ActivityPath::PeerFirst,
        }
    }
}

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

    pub(crate) fn has_required(self) -> bool {
        [self.screen, self.voice, self.files].contains(&TransitMode::Required)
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
    #[serde(default)]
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

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RoomProjection {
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

#[derive(Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliveryFrontier {
    pub source: Uuid,
    pub waiting: BTreeSet<Uuid>,
    pub before: BTreeMap<Uuid, Uuid>,
    pub after: Vec<Uuid>,
    pub suffix: Vec<u8>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub terminal: BTreeSet<(usize, usize)>,
    pub bridges: Vec<u8>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub terminal_bridges: BTreeSet<(usize, usize)>,
}

mod frontier_wire {
    use super::*;
    // Endpoint IDs are common across activities in this projection. The table also
    // covers a selected service when it has no ordinary authorized recipient view.
    #[derive(Deserialize, Serialize)]
    struct Indexed {
        source: usize,
        waiting: Vec<usize>,
        before: Vec<(usize, usize)>,
        after: Vec<usize>,
        suffix: Vec<u8>,
        bridges: Vec<u8>,
        #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
        terminal: BTreeSet<(usize, usize)>,
        #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
        terminal_bridges: BTreeSet<(usize, usize)>,
    }
    pub fn serialize<S: serde::Serializer>(
        frontiers: &[DeliveryFrontier],
        serializer: S,
    ) -> Result<S::Ok, S::Error> {
        let ids = frontiers
            .iter()
            .flat_map(|f| f.before.keys().chain(&f.after))
            .copied()
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect::<Vec<_>>();
        let index = |id: &Uuid| {
            ids.binary_search(id)
                .map_err(|_| serde::ser::Error::custom("unknown frontier endpoint"))
        };
        let mut entries = Vec::new();
        for f in frontiers {
            entries.push(Indexed {
                source: index(&f.source)?,
                waiting: f
                    .waiting
                    .iter()
                    .map(index)
                    .collect::<Result<_, S::Error>>()?,
                before: f
                    .before
                    .iter()
                    .map(|(a, b)| Ok((index(a)?, index(b)?)))
                    .collect::<Result<_, S::Error>>()?,
                after: f.after.iter().map(index).collect::<Result<_, S::Error>>()?,
                suffix: f.suffix.clone(),
                bridges: f.bridges.clone(),
                terminal: f.terminal.clone(),
                terminal_bridges: f.terminal_bridges.clone(),
            });
        }
        (ids, entries).serialize(serializer)
    }
    pub fn deserialize<'de, D: serde::Deserializer<'de>>(
        deserializer: D,
    ) -> Result<Vec<DeliveryFrontier>, D::Error> {
        let (ids, entries) = <(Vec<Uuid>, Vec<Indexed>)>::deserialize(deserializer)?;
        if !ids.windows(2).all(|w| w[0] < w[1]) {
            return Err(serde::de::Error::custom("invalid frontier endpoints"));
        }
        let lookup = |i: usize| {
            ids.get(i)
                .copied()
                .ok_or_else(|| serde::de::Error::custom("unknown frontier endpoint"))
        };
        entries
            .into_iter()
            .map(|f| {
                if f.after.len() > ids.len() || !f.after.windows(2).all(|w| w[0] < w[1]) {
                    return Err(serde::de::Error::custom("invalid frontier columns"));
                }
                Ok(DeliveryFrontier {
                    source: lookup(f.source)?,
                    waiting: f
                        .waiting
                        .into_iter()
                        .map(lookup)
                        .collect::<Result<_, D::Error>>()?,
                    before: f
                        .before
                        .into_iter()
                        .map(|(a, b)| Ok((lookup(a)?, lookup(b)?)))
                        .collect::<Result<_, D::Error>>()?,
                    after: f
                        .after
                        .into_iter()
                        .map(lookup)
                        .collect::<Result<_, D::Error>>()?,
                    suffix: f.suffix,
                    bridges: f.bridges,
                    terminal: f.terminal,
                    terminal_bridges: f.terminal_bridges,
                })
            })
            .collect()
    }
}

pub(crate) struct ConfirmedTails<'a> {
    after: &'a [Uuid],
    incoming: Vec<Vec<(usize, bool)>>,
}

impl ConfirmedTails<'_> {
    pub(crate) fn tail(&self, receiver: Uuid) -> BTreeMap<Uuid, Uuid> {
        let Ok(index) = self.after.binary_search(&receiver) else {
            return BTreeMap::new();
        };
        let mut queue = std::collections::VecDeque::from([index]);
        let mut parents = BTreeMap::from([(receiver, receiver)]);
        while let Some(at) = queue.pop_front() {
            for &(i, terminal) in &self.incoming[at] {
                if terminal && at != index {
                    continue;
                }
                if let std::collections::btree_map::Entry::Vacant(slot) =
                    parents.entry(self.after[i])
                {
                    slot.insert(self.after[at]);
                    queue.push_back(i);
                }
            }
        }
        parents
    }
}

impl DeliveryFrontier {
    pub(crate) fn confirmed_tails(
        &self,
        confirmed: impl Fn(Uuid, Uuid) -> bool,
    ) -> ConfirmedTails<'_> {
        let mut incoming = vec![Vec::new(); self.after.len()];
        for (byte, &bits) in self.suffix.iter().enumerate() {
            let mut rest = bits;
            while rest != 0 {
                let index = byte * 8 + rest.trailing_zeros() as usize;
                rest &= rest - 1;
                let (i, j) = (index / self.after.len(), index % self.after.len());
                if i < self.after.len() && confirmed(self.after[i], self.after[j]) {
                    incoming[j].push((i, false));
                }
            }
        }
        for &(i, j) in &self.terminal {
            if confirmed(self.after[i], self.after[j]) {
                incoming[j].push((i, true));
            }
        }
        ConfirmedTails {
            after: &self.after,
            incoming,
        }
    }
    fn crossing(&self, row: usize, column: usize) -> Option<bool> {
        let bit = row * self.after.len() + column;
        if self.bridges[bit / 8] & (1 << (bit % 8)) != 0 {
            Some(false)
        } else {
            self.terminal_bridges
                .contains(&(row, column))
                .then_some(true)
        }
    }

    pub(crate) fn crossings(&self) -> impl Iterator<Item = (Uuid, Uuid, bool)> + '_ {
        self.before.keys().enumerate().flat_map(move |(i, &from)| {
            self.after
                .iter()
                .enumerate()
                .filter_map(move |(j, &to)| self.crossing(i, j).map(|leaf| (from, to, leaf)))
        })
    }

    #[cfg(test)]
    pub(crate) fn candidates(&self, target: Uuid) -> impl Iterator<Item = (Uuid, Uuid)> + '_ {
        self.crossings().filter_map(move |(from, to, terminal)| {
            (!terminal || to == target).then_some((from, to))
        })
    }
}

/// Unmet uses of one physical pair. A shared pair can have both kinds of demand.
#[derive(Clone, Copy, Default)]
pub(crate) struct PairDemand {
    pub waiting_route: bool,
    pub waiting_direct: bool,
}

impl PairDemand {
    pub(crate) fn routed(waiting: bool) -> Self {
        Self { waiting_route: waiting, ..Self::default() }
    }

    pub(crate) fn direct(waiting: bool) -> Self {
        Self { waiting_direct: waiting, ..Self::default() }
    }

    pub(crate) fn waiting(self) -> bool {
        self.waiting_route || self.waiting_direct
    }
}

impl RoomProjection {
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
        let selected: BTreeSet<_> = self
            .flows
            .iter()
            .filter(|f| f.selected)
            .map(|f| (f.publication_id, f.receiver))
            .collect();
        let helpers = self.local_helpers();
        let mut pairs = BTreeMap::<_, PairDemand>::new();
        let mut request = |source: Uuid, receiver: Uuid, demand: PairDemand| {
            if source != receiver {
                let pair = pairs.entry(pair(source, receiver)).or_default();
                pair.waiting_route |= demand.waiting_route;
                pair.waiting_direct |= demand.waiting_direct;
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
                        !selected.contains(&(*id, receiver)), &mut request);
                } else {
                    let upstream_receiver = view.screen_helper(*id, publication.kind).unwrap_or(receiver);
                    let receivers = BTreeSet::from([receiver]);
                    let scope = crate::routes::ActivityScope::new(&helpers, &receivers);
                    policy.media(publication.kind).path(service).request(publication.session_id, upstream_receiver, scope,
                        !selected.contains(&(*id, upstream_receiver)), &mut request);
                    // Screen presentation remains a separate local display rule.
                    request(upstream_receiver, receiver, PairDemand::direct(!selected.contains(&(*id, receiver))));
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
        identity: &crate::identity::Identity,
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
            match scope.output(p.session_id, sender, flow.receiver, input, false) {
                OutputClass::Internal => { result.local_media.insert(flow.id); }
                OutputClass::Origin if sender != p.session_id => { result.source_media.insert(flow.id); }
                _ => {}
            }
        }
        for file in &view.files {
            let Some(source_id) = file.source_id else { continue; };
            let source_contributes = identity.sessions.get(&source_id).is_none_or(|source| source.user_id != file.author_id);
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
                (source_contributes || sender != source_id)
                    && scope.output(source_id, sender, peer, file.upstream, source_contributes) != OutputClass::Contribution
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
                sender != source && scope.output(source, sender, peer, plan.upstream, false) != OutputClass::Contribution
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

pub(crate) struct RoomOperation {
    pub result: RoomResult,
    pub history: Option<HistoryRequest>,
    pub policy_changed: bool,
}

impl RoomRuntime {
    /// Only domain-authenticated context reaches this shared room dispatch.
    pub(crate) fn command(
        &mut self,
        member: Member,
        session: Uuid,
        command: Command,
        endpoints: &BTreeMap<Uuid, Endpoint>,
    ) -> Result<RoomOperation, &'static str> {
        let mut op = RoomOperation {
            result: RoomResult::Done,
            history: None,
            policy_changed: false,
        };
        let needs_peer = matches!(&command,
            Command::Publish { .. } | Command::Subscribe { enabled: true, .. }
            | Command::Voice { joined: true, .. } | Command::FileOffer { available: true, .. }
            | Command::FileReceive { enabled: true, .. }
            | Command::JoinWatch { mode: Some(crate::wire::WatchMode::Peer), .. });
        if needs_peer && !endpoints.get(&session).is_some_and(Endpoint::online_peer) {
            return Err("peer_transport_unavailable");
        }
        match command {
            Command::Browse { active, .. } => self.browse(member, session, active)?,
            Command::ObserveFiles {
                observation_id,
                keys,
                ..
            } => self.observe_files(member, session, observation_id, keys)?,
            Command::FileOffer {
                message_seq,
                attachment_id,
                available,
                ..
            } => {
                op.history =
                    self.file_command(member, session, message_seq, attachment_id, true, available)?
            }
            Command::ByteBranchRefused { target, downstream_id, .. } =>
                self.refuse_byte_branch(member, session, target, downstream_id)?,
            Command::ForwardingAvailable { kind, .. } => self.forwarding_available(session, kind),
            Command::FileReceive {
                message_seq,
                attachment_id,
                enabled,
                ..
            } => {
                op.history =
                    self.file_command(member, session, message_seq, attachment_id, false, enabled)?
            }
            Command::UpdateRoom {
                name,
                icon,
                picture,
                access,
                hidden,
                password,
                voice_bitrate,
                relay_capacity,
                allow_service_relay,
                ..
            } => {
                if relay_capacity == Some(Some(0)) {
                    return Err("invalid_relay_capacity");
                }
                let appearance = crate::RoomAppearance {
                    icon: icon.unwrap_or_else(|| self.policy().appearance.icon.clone()),
                    picture: picture.unwrap_or_else(|| self.policy().appearance.picture.clone()),
                };
                self.update(
                    member,
                    name.unwrap_or_else(|| self.policy().name.clone()),
                    appearance,
                    access.unwrap_or(self.policy().access),
                    hidden.unwrap_or(self.policy().hidden),
                    password,
                    voice_bitrate,
                )?;
                if let Some(capacity) = relay_capacity {
                    self.set_default_relay_capacity(capacity);
                }
                if let Some(allowed) = allow_service_relay {
                    self.set_service_relay_preference(allowed);
                }
                op.policy_changed = true;
            }
            Command::RelayCapacity { capacity, .. } => {
                self.set_relay_capacity(member, session, capacity)?
            }
            Command::RoomInvite { .. } => {
                op.result = RoomResult::Invite {
                    key: self.invite(member)?,
                };
                op.policy_changed = true;
            }
            Command::GetRoomInvite { .. } => {
                op.result = RoomResult::InviteState {
                    invitation: self.invitation(member)?,
                };
            }
            Command::StartWatch {
                previous_id,
                id,
                replace_id,
                source,
                playback,
                byte_source,
                ..
            } => self.start_watch(
                member,
                session,
                id,
                replace_id,
                source,
                playback,
                byte_source,
                endpoints,
                previous_id,
            )?,
            Command::UpdateWatch { id, playback, .. } => {
                self.update_watch(member, session, id, playback)?
            }
            Command::SetWatchByteSource {
                id, byte_source, ..
            } => self.set_watch_byte_source(member, session, id, byte_source, endpoints)?,
            Command::ReportWatchViewing { id, mode, state, .. } => self.report_watch_viewing(member, session, id, mode, state)?,
            Command::JoinWatch { id, mode, .. } => self.join_watch(member, session, id, mode)?,
            Command::StopWatch { id, successor_screen_id, .. } => {
                if let Some(next) = successor_screen_id {
                    if !self.publication(next).is_some_and(|p| p.kind == crate::wire::Kind::Screen && p.user_id == member.user_id) {
                        return Err("publication_unavailable");
                    }
                    if self.watch_owner(id) == Some(session) {
                        self.handoff(crate::wire::ViewSource::Watch(id), crate::wire::ViewSource::Screen(next));
                    }
                }
                self.stop_watch(member, session, id)?;
            }
            Command::Publish { publication } => self.publish(
                member,
                session,
                publication.id,
                publication.kind,
                publication.video_settings,
                publication.source,
                publication.previous_id,
            )?,
            Command::Unpublish { publication_id, successor_watch_id } => {
                if let Some(next) = successor_watch_id {
                    self.authorize(member, crate::RoomPermission::Read)?;
                    if self.watch_user(next) != Some(member.user_id) || !self.publication(publication_id).is_some_and(|p| p.kind == crate::wire::Kind::Screen) {
                        return Err("watch_identity_conflict");
                    }
                    if self.publication(publication_id).is_some_and(|p| p.session_id == session) {
                        self.handoff(crate::wire::ViewSource::Screen(publication_id), crate::wire::ViewSource::Watch(next));
                    }
                }
                self.unpublish(session, publication_id)?;
            }
            Command::SetScreenDirectLimit {
                publication_id,
                limit,
            } => self.set_screen_direct_limit(session, publication_id, limit)?,
            Command::SetTitle {
                publication_id,
                title,
            } => self.set_title(session, publication_id, title)?,
            Command::SetPaused {
                publication_id,
                paused,
            } => {
                self.set_paused(session, publication_id, paused)?;
            }
            Command::TransferSource {
                publication_id,
                to_session_id,
            } => self.transfer_source(member, session, publication_id, to_session_id, endpoints)?,
            Command::Subscribe {
                publication_id,
                enabled,
            } => {
                self.subscribe(member, session, publication_id, enabled)?;
            }
            Command::Voice {
                joined,
                muted,
                deafened,
                ..
            } => self.set_voice(member, session, joined, muted, deafened)?,
            _ => return Err("invalid_room_command"),
        }
        Ok(op)
    }
}

struct Pending {
    before: RoomRuntime,
    action: HostAction,
    reply: Option<RoomReply>,
}

struct RoomAuthority {
    // Peer turns reconcile routing on the channel's clock alongside this endpoint snapshot.
    channel_now: u64,
    confirmed_pairs: BTreeSet<(Uuid, Uuid)>,
    channel_owner_id: Uuid,
    binding_id: Uuid,
    host_session_id: Uuid,
    revision: u64,
    endpoints: BTreeMap<Uuid, Endpoint>,
    reaction_nonces: BTreeMap<Uuid, u64>,
}

pub struct RoomHost {
    authority: Option<RoomAuthority>,
    room: RoomRuntime,
    // A failed admission rolls back room changes but still consumes its password attempt.
    password_retry_at: BTreeMap<Uuid, u64>,
    pending: Option<Pending>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wire::Request;

    #[test]
    fn terminal_edges_round_trip_once_per_directed_pair() {
        #[derive(Serialize, Deserialize)]
        struct Advice(#[serde(with = "frontier_wire")] Vec<DeliveryFrontier>);

        let [source, relay, viewer, other] = [1, 2, 3, 4].map(Uuid::from_u128);
        let frontier = DeliveryFrontier {
            source,
            waiting: [viewer, other].into(),
            before: [(source, source)].into(),
            after: vec![relay, viewer, other],
            suffix: vec![1 << 5, 0], // viewer -> other
            bridges: vec![0],
            terminal: [(0, 1)].into(),
            terminal_bridges: [(0, 1)].into(),
        };
        let original = serde_json::to_value(Advice(vec![frontier])).unwrap();
        let mut duplicate_column = original.clone();
        let columns = duplicate_column[1][0]["after"].as_array_mut().unwrap();
        columns.push(columns[1].clone());
        assert!(serde_json::from_value::<Advice>(duplicate_column).is_err());
        let mut repeated = original.clone();
        for name in ["terminal", "terminal_bridges"] {
            let arcs = repeated[1][0][name].as_array_mut().unwrap();
            arcs.push(arcs[0].clone());
        }
        let decoded: Advice = serde_json::from_value(repeated).unwrap();
        let result = &decoded.0[0];
        assert_eq!(result.terminal.len(), 1);
        assert_eq!(result.terminal_bridges.len(), 1);
        let tails = result.confirmed_tails(|_, _| true);
        assert_eq!(tails.tail(viewer)[&relay], viewer);
        assert_eq!(tails.tail(other), [(other, other), (viewer, other)].into());
        assert_eq!(result.candidates(viewer).collect::<Vec<_>>(), [(source, viewer)]);
        assert_eq!(serde_json::to_value(decoded).unwrap(), original);
    }

    #[test]
    fn hosted_writer_sync_plans_cold_file_and_voice_between_participants() {
        let id = Uuid::from_u128;
        let (writer, source, receiver) = (id(1), id(2), id(3));
        let member = Member { user_id: source };
        let endpoints: BTreeMap<_, _> = [writer, source, receiver, id(6)]
            .into_iter()
            .map(|session| {
                (
                    session,
                    Endpoint {
                        helper_session_id: None,
                        linked_forwarding_limit: None,
                        member: Member { user_id: session },
                        can_use_peer_transport: true,
                        connected: true,
                    },
                )
            })
            .collect();
        for voice in [false, true] {
            let mut host = RoomHost::new(
                RoomState::new(
                    "room".into(),
                    "Room".into(),
                    Default::default(),
                    source,
                    crate::wire::RoomAccess::Public,
                    false,
                    None,
                )
                .unwrap(),
            );
            let mut input = HostInput {
                hosting_mode: crate::wire::HostingMode::Hosted,
                channel_owner_id: writer,
                service_endpoint: None,
                transit_policy: Default::default(),
                now: 0,
                binding_id: id(4),
                host_session_id: writer,
                revision: 1,
                confirmed_pairs: Default::default(),
                disconnected_pairs: Default::default(),
                failed_pairs: vec![],
                endpoints: endpoints.clone(),
                action: HostAction::Sync,
            };
            host.dispatch(input.clone()).unwrap();
            assert!(
                host.finish(None)
                    .unwrap()
                    .projection
                    .capabilities
                    .attachments
            );
            // A chat reader is available before either participant starts delivery.
            let reader = Member { user_id: id(6) };
            host.room.browse(reader, id(6), true).unwrap();
            if voice {
                host.room.set_relay_capacity(reader, id(6), Some(0)).unwrap();
            }
            host.room.reconcile_with_pairs(&endpoints, 0, &Default::default());
            assert!(host.room.flows().next().is_none());
            if voice {
                for session in [source, receiver] {
                    host.room
                        .set_voice(Member { user_id: session }, session, true, true, false)
                        .unwrap();
                }
                host.room
                    .publish(member, source, id(5), crate::wire::Kind::Voice, None, None, None)
                    .unwrap();
            } else {
                let attachment = crate::AttachmentDescriptor {
                    id: id(5),
                    name: "file".into(),
                    media_type: "application/octet-stream".into(),
                    size: 3,
                    sha256: crate::attachment::sha256_hex(b"abc"),
                };
                host.room
                    .finish_file(source, 1, source, attachment.clone(), true, true)
                    .unwrap();
                host.room
                    .finish_file(receiver, 1, source, attachment, false, true)
                    .unwrap();
            }
            input.revision += 1;
            host.dispatch(input.clone()).unwrap();
            let waiting = host.finish(None).unwrap().projection;
            assert!(waiting.requested_pairs(Default::default(), None)[&(source, receiver)].waiting_route);
            assert!(waiting.flows.is_empty());
            if !voice {
                assert_eq!(waiting.views[&receiver].files[0].upstream, None);
            }
            input.revision += 1;
            input.confirmed_pairs.insert((source, receiver));
            host.dispatch(input.clone()).unwrap();
            let projection = host.finish(None).unwrap().projection;
            if voice {
                assert!(projection
                    .flows
                    .iter()
                    .any(|flow| flow.sender == source && flow.receiver == receiver));
            } else {
                assert_eq!(projection.views[&receiver].files[0].upstream, Some(source));
                // When the direct pair fails, the available reader can carry the same request.
                input.revision += 1;
                input.failed_pairs.push(PairFailure {
                    first: source,
                    second: receiver,
                    revision: input.revision,
                });
                input.confirmed_pairs = [(source, id(6)), (receiver, id(6))].into();
                host.dispatch(input).unwrap();
                let projection = host.finish(None).unwrap().projection;
                assert_eq!(projection.views[&receiver].files[0].upstream, Some(id(6)));
                assert_eq!(projection.views[&id(6)].files[0].upstream, Some(source));
            }
        }
    }

    #[test]
    fn counted_reactions_commit_once_and_follow_each_live_source_lifetime() {
        use crate::wire::ViewSource;
        use crate::conversation::{
            ConversationAddress, ConversationCommand, ConversationRecord, ConversationRequest,
            ConversationResult, ConversationWork, ReactionSnapshot, ReactionTarget, ConversationPacket,
            INTERACTION_REACTIONS,
        };
        let owner = Member {
            user_id: Uuid::new_v4(),
        };
        let sharer = Member {
            user_id: Uuid::new_v4(),
        };
        let (local, first, second, binding) = (
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
        );

        let endpoints = [(local, owner), (first, sharer), (second, sharer)]
            .into_iter()
            .map(|(session, member)| {
                (
                    session,
                    Endpoint {
                        helper_session_id: None,
                        linked_forwarding_limit: None,
                        member,
                        can_use_peer_transport: true,
                        connected: true,
                    },
                )
            })
            .collect();
        let mut host = RoomHost::new(
            RoomState::new(
                "room".into(),
                "Room".into(),
                Default::default(),
                owner.user_id,
                RoomAccess::Public,
                false,
                None,
            )
            .unwrap(),
        );
        host.dispatch(HostInput {
            hosting_mode: Default::default(),
            channel_owner_id: Uuid::nil(),
            service_endpoint: None,
            transit_policy: Default::default(),
            now: 0,
            binding_id: binding,
            host_session_id: local,
            revision: 1,
            endpoints,
            confirmed_pairs: Default::default(),
            disconnected_pairs: Default::default(),
            failed_pairs: vec![],
            action: HostAction::Sync,
        })
        .unwrap();
        host.finish(None).unwrap();
        let (a, b) = (Uuid::new_v4(), Uuid::new_v4());
        let settings = serde_json::from_value(serde_json::json!({"ceiling":{"resolution":{"width":640,"height":360},"maxFramerate":30,"maxBitrate":1000000},"degradationPreference":"balanced"})).unwrap();
        host.room
            .publish(
                sharer,
                first,
                a,
                crate::wire::Kind::Screen,
                Some(settings),
                Some(crate::wire::ScreenSource::default()),
                None,
            )
            .unwrap();
        host.room
            .publish(
                sharer,
                second,
                b,
                crate::wire::Kind::Screen,
                Some(settings),
                Some(crate::wire::ScreenSource::default()),
                None,
            )
            .unwrap();
        let send = |host: &mut RoomHost, nonce, target, reaction: &str, now, fail| {
            let request = ConversationRequest {
                address: ConversationAddress {
                    room_id: "room".into(),
                    binding_id: binding,
                    sender: local,
                    recipient: local,
                    request_id: format!("action-{nonce}"),
                },
                command: ConversationCommand::React {
                    nonce,
                    target,
                    reaction: reaction.into(),
                },
            };
            let prepared = host
                .prepare_peer(&ConversationPacket::from_message(&request).unwrap(), now)
                .unwrap();
            let result = if fail {
                Err("storage_failed")
            } else {
                prepared.work.map(|work| match work {
                    ConversationWork::Immediate(record) => ConversationResult::Immediate(record),
                    _ => panic!("live reaction needs no history write"),
                })
            };
            host.finish_peer(prepared.address, result)
                .replies()
                .unwrap()
                .remove(0)
                .content()
                .clone()
        };
        let target = ReactionTarget::Source { source: ViewSource::Screen(a) };
        assert!(matches!(
            send(&mut host, 1, target.clone(), "poop", 1000, true),
            ConversationRecord::Error { .. }
        ));
        assert!(host
            .room
            .source_reaction(ViewSource::Screen(a))
            .unwrap()
            .reactions
            .counts
            .is_empty());
        let first_event = send(&mut host, 1, target.clone(), "poop", 1000, false);
        assert!(first_event.broadcast().is_some());
        assert!(send(&mut host, 1, target.clone(), "poop", 1001, false)
            .broadcast()
            .is_none());
        assert!(
            matches!(send(&mut host, 2, target.clone(), "poop", 1001, false), ConversationRecord::Error { ref code } if code=="rate_limited")
        );
        let other = send(
            &mut host,
            2,
            ReactionTarget::Source { source: ViewSource::Screen(b) },
            "poop",
            1800,
            false,
        );
        assert!(
            matches!(other, ConversationRecord::Reaction { snapshot: Some(ReactionSnapshot::Source(ref value)), .. } if value.source == ViewSource::Screen(b)&&value.reactions.counts["poop"]==1)
        );
        for (index, reaction) in INTERACTION_REACTIONS.iter().enumerate() {
            let nonce = index as u64 + 3;
            assert!(send(
                &mut host,
                nonce,
                target.clone(),
                reaction,
                nonce * 800 + 200,
                false
            )
            .broadcast()
            .is_some());
        }
        assert_eq!(
            host.room
                .source_reaction(ViewSource::Screen(a))
                .unwrap()
                .reactions
                .counts
                .len(),
            16
        );
        assert_eq!(
            host.room.source_reaction(ViewSource::Screen(a)).unwrap().reactions.counts["poop"],
            2
        );
        host.room.set_paused(first, a, true).unwrap();
        host.room
            .publish(
                sharer,
                first,
                a,
                crate::wire::Kind::Screen,
                Some(settings),
                Some(crate::wire::ScreenSource::default()),
                None,
            )
            .unwrap();
        assert_eq!(
            host.room
                .source_reaction(ViewSource::Screen(a))
                .unwrap()
                .reactions
                .revision,
            17
        );
        let person = send(
            &mut host,
            19,
            ReactionTarget::Person {
                user_id: sharer.user_id,
            },
            "poop",
            16000,
            false,
        );
        assert!(matches!(
            person,
            ConversationRecord::Reaction {
                event: Some(_),
                snapshot: None,
                ..
            }
        ));
        assert_eq!(
            host.room
                .source_reaction(ViewSource::Screen(b))
                .unwrap()
                .reactions
                .revision,
            1
        );
        host.room.unpublish(first, a).unwrap();
        assert!(
            matches!(send(&mut host, 20, target, "poop", 16800, false), ConversationRecord::Error { ref code } if code=="publication_unavailable")
        );
        assert_eq!(host.room.source_reactions().len(), 1);
        let fresh = Uuid::new_v4();
        host.room
            .publish(
                sharer,
                first,
                fresh,
                crate::wire::Kind::Screen,
                Some(settings),
                Some(crate::wire::ScreenSource::default()),
                None,
            )
            .unwrap();
        assert!(host
            .room
            .source_reaction(ViewSource::Screen(fresh))
            .unwrap()
            .reactions
            .counts
            .is_empty());

        // A synchronized Watch and a screen can use the same opaque ID.
        let watch = ReactionTarget::Source { source: ViewSource::Watch(b) };
        assert!(matches!(send(&mut host, 21, watch.clone(), "heart", 17600, false),
            ConversationRecord::Error { ref code } if code == "target_unavailable"));
        host.room.start_watch(sharer, second, b, None,
            crate::wire::WatchSource::Media { url: "https://video.example/fixture.mp4".into() },
            crate::wire::WatchPlayback { timeline: crate::wire::WatchTimeline::Media,
                position: 0.0, paused: true, rate: 1.0, anchor_time: 0 },
            None, &BTreeMap::new(), None).unwrap();
        let accepted = send(&mut host, 21, watch.clone(), "heart", 17600, false);
        assert!(matches!(accepted, ConversationRecord::Reaction {
            snapshot: Some(ReactionSnapshot::Source(ref value)), ..
        } if value.source == ViewSource::Watch(b) && value.reactions.counts["heart"] == 1));
        assert!(accepted.broadcast().is_some());
        let retried = send(&mut host, 21, watch.clone(), "heart", 17601, false);
        assert!(matches!(retried, ConversationRecord::Reaction {
            event: None, snapshot: Some(ReactionSnapshot::Source(ref value)), ..
        } if value.reactions.revision == 1));
        assert!(retried.broadcast().is_none());
        let ready = ConversationRequest {
            address: ConversationAddress {
                room_id: "room".into(), binding_id: binding, sender: local, recipient: local,
                request_id: "ready".into(),
            },
            command: ConversationCommand::InteractionReady,
        };
        let ready = host.prepare_peer(&ConversationPacket::from_message(&ready).unwrap(), 17602).unwrap();
        assert!(matches!(ready.work,
            Ok(ConversationWork::Immediate(ConversationRecord::InteractionReady { ref source_reactions, .. }))
            if source_reactions.iter().any(|value| value.source == ViewSource::Watch(b) && value.reactions.counts["heart"] == 1)));
        assert_eq!(host.room.source_reaction(ViewSource::Screen(b)).unwrap().reactions.revision, 1);
        host.room.stop_watch(sharer, second, b).unwrap();
        assert!(host.room.source_reaction(ViewSource::Watch(b)).is_err());
        assert!(matches!(send(&mut host, 22, watch, "heart", 18400, false),
            ConversationRecord::Error { ref code } if code == "target_unavailable"));
    }

    #[test]
    fn authorized_entry_projects_a_new_endpoint_without_a_policy_write() {
        let owner = Member {
            user_id: Uuid::new_v4(),
        };
        let friend = Member {
            user_id: Uuid::new_v4(),
            ..owner
        };
        let host_session = Uuid::new_v4();
        let browser = Uuid::new_v4();
        let native = Uuid::new_v4();
        let binding = Uuid::new_v4();
        let mut host = RoomHost::new(
            RoomState::new(
                "room".into(),
                "Private room".into(),
                Default::default(),
                owner.user_id,
                RoomAccess::Private,
                true,
                Some("secret".into()),
            )
            .unwrap(),
        );
        let endpoint = |member| Endpoint {
            helper_session_id: None,
            linked_forwarding_limit: None,
            member,
            can_use_peer_transport: true,
            connected: true,
        };
        for (revision, session, password) in [(1, browser, Some("secret")), (2, native, None)] {
            let before = serde_json::to_value(host.policy()).unwrap();
            let mut endpoints =
                BTreeMap::from([(host_session, endpoint(owner)), (browser, endpoint(friend))]);
            if session == native {
                endpoints.insert(native, endpoint(friend));
            }
            let input = HostInput {
                hosting_mode: Default::default(),
                channel_owner_id: Uuid::nil(),
                service_endpoint: None,
                transit_policy: Default::default(),
                now: 0,
                binding_id: binding,
                host_session_id: host_session,
                revision,
                confirmed_pairs: Default::default(),
                disconnected_pairs: Default::default(),
                failed_pairs: Vec::new(),
                endpoints,
                action: HostAction::Command {
                    context: RequestContext {
                        connection: Uuid::new_v4(),
                        session_id: session,
                        request_id: Some(Uuid::new_v4().to_string()),
                        now: 0,
                    },
                    command: Command::EnterRoom {
                        room_id: "room".into(),
                        password: password.map(str::to_owned),
                        invite_key: None,
                    },
                },
            };
            assert_eq!(
                host.dispatch(input).unwrap().policy.is_some(),
                session == browser
            );
            let output = host.finish(None).unwrap();
            let room = output.projection.snapshot(session, true).unwrap().room;
            assert!(room.reads() && room.hidden);
            assert!(!room.reading);
            if session == native {
                assert_eq!(serde_json::to_value(host.policy()).unwrap(), before);
            }
        }
    }

    #[test]
    fn forwarded_room_updates_preserve_or_clear_the_password_and_picture() {
        let owner = Member {
            user_id: Uuid::new_v4(),
        };
        let session = Uuid::new_v4();
        let mut host = RoomHost::new(
            RoomState::new(
                "private".into(),
                "Original".into(),
                Default::default(),
                owner.user_id,
                RoomAccess::Private,
                true,
                Some("secret".into()),
            )
            .unwrap(),
        );
        let image = "data:image/png;base64,iVBORw0KGgo=";
        for (request, has_password, picture, capacity) in [
            (
                r#"{"type":"update_room","icon":"star","picture":"data:image/png;base64,iVBORw0KGgo=","roomId":"private","name":"Original","access":"private","hidden":true,"voiceBitrate":96000,"relayCapacity":3}"#,
                true,
                Some(image), Some(3),
            ),
            (
                r#"{"type":"update_room","icon":"couch","roomId":"private","name":"Renamed","access":"private","hidden":true,"voiceBitrate":96000}"#,
                true,
                Some(image), Some(3),
            ),
            (
                r#"{"type":"update_room","icon":"couch","roomId":"private","name":"Renamed","access":"private","hidden":true,"password":null,"picture":null,"relayCapacity":null}"#,
                false,
                None, None,
            ),
        ] {
            let input = HostInput {
                hosting_mode: Default::default(),
                channel_owner_id: Uuid::nil(),
                service_endpoint: None,
                transit_policy: Default::default(),
                now: 0,
                binding_id: Uuid::new_v4(),
                host_session_id: session,
                revision: 1,
                confirmed_pairs: Default::default(),
                disconnected_pairs: Default::default(),
                failed_pairs: Vec::new(),
                endpoints: BTreeMap::from([(
                    session,
                    Endpoint {
                        helper_session_id: None,
                        linked_forwarding_limit: None,
                        member: owner,
                        can_use_peer_transport: true,
                        connected: true,
                    },
                )]),
                action: HostAction::Command {
                    context: RequestContext {
                        connection: Uuid::new_v4(),
                        session_id: session,
                        request_id: None,
                        now: 0,
                    },
                    command: Request::parse(request).ok().unwrap().command,
                },
            };
            // This is the actual domain -> WebSocket -> Browser Rust boundary.
            let input = serde_json::from_str(&serde_json::to_string(&input).unwrap()).unwrap();
            assert!(host.dispatch(input).unwrap().policy.is_some());
            let output = host.finish(None).unwrap();
            assert_eq!(output.projection.summary.has_password, has_password);
            assert_eq!(output.projection.summary.voice_bitrate, 96_000);
            let restored: RoomState =
                serde_json::from_str(&serde_json::to_string(host.policy()).unwrap()).unwrap();
            assert_eq!(restored.voice_bitrate, 96_000);
            assert_eq!(restored.relay_capacity, capacity);
            assert_eq!(restored.appearance.picture.as_deref(), picture);
        }
    }

    #[test]
    fn room_voice_bitrate_requires_manage_and_rejects_invalid_without_policy_changes() {
        let owner = Member {
            user_id: Uuid::new_v4(),
        };
        let other = Member {
            user_id: Uuid::new_v4(),
            ..owner
        };
        let mut room = RoomRuntime::new(
            RoomState::new(
                "voice".into(),
                "Voice".into(),
                Default::default(),
                owner.user_id,
                RoomAccess::Public,
                false,
                None,
            )
            .unwrap(),
        );
        assert_eq!(room.policy().voice_bitrate, crate::DEFAULT_VOICE_BITRATE);
        for (member, bitrate, expected) in [
            (other, 96_000, "forbidden"),
            (owner, crate::MIN_AUDIO_SEND_BITRATE - 1, "invalid_audio_bitrate"),
            (owner, crate::MAX_AUDIO_SEND_BITRATE + 1, "invalid_audio_bitrate"),
        ] {
            assert_eq!(
                room.update(
                    member,
                    "Changed".into(),
                    Default::default(),
                    RoomAccess::Public,
                    false,
                    None,
                    Some(bitrate)
                ),
                Err(expected)
            );
            assert_eq!(room.policy().name, "Voice");
            assert_eq!(room.policy().voice_bitrate, crate::DEFAULT_VOICE_BITRATE);
        }
        for bitrate in [crate::MIN_AUDIO_SEND_BITRATE, crate::MAX_AUDIO_SEND_BITRATE] {
            room.update(
                owner,
                "Voice".into(),
                Default::default(),
                RoomAccess::Public,
                false,
                None,
                Some(bitrate),
            )
            .unwrap();
            assert_eq!(room.policy().voice_bitrate, bitrate);
        }
    }
}

impl RoomHost {
    pub fn new(policy: RoomState) -> Self {
        Self {
            authority: None,
            room: RoomRuntime::new(policy),
            password_retry_at: BTreeMap::new(),
            pending: None,
        }
    }
    pub fn installation(&self) -> Uuid { self.room.history_lineage }

    pub fn seed_history(&mut self, history_lineage: Uuid, last_seq: u64) -> Result<(), &'static str> {
        if history_lineage.is_nil() || last_seq > crate::history::MAX_HISTORY_SEQ {
            return Err("invalid_history_seed");
        }
        self.room.history_lineage = history_lineage;
        self.room.last_message_seq = last_seq;
        Ok(())
    }
    pub fn policy(&self) -> &RoomState {
        self.room.policy()
    }
    pub fn summary(&self) -> RoomSummary {
        RoomSummary::from_policy(self.policy())
    }

    /// Called inside the adapter's existing serialized room storage turn.
    /// Only the authenticated domain input can replace these authority facts.
    pub fn prepare_peer(
        &mut self,
        packet: &crate::conversation::ConversationPacket,
        now: u64,
    ) -> Result<crate::conversation::PreparedConversation, &'static str> {
        use crate::conversation::{
            ConversationCommand, ConversationRecord,
            ConversationBody, ConversationWork, PreparedConversation, ReactionSnapshot,
            ReactionTarget, INTERACTION_REACTIONS,
        };
        let authority = self.authority.as_ref().ok_or("room_host_offline")?;
        let endpoint = authority
            .endpoints
            .get(&packet.address.sender)
            .ok_or("session_expired")?;
        let address = packet.address.clone();
        if address.recipient != authority.host_session_id
            || address.binding_id != authority.binding_id
            || address.room_id != self.room.policy().id
            || !crate::wire::valid_id(&address.request_id)
        {
            return Err("invalid_conversation_scope");
        }
        let body = ConversationBody::read(packet, &address, authority.host_session_id)?;
        if body.role != crate::conversation::ConversationRole::Command {
            return Err("invalid_conversation_scope");
        }
        let command = match serde::Deserialize::deserialize(body.raw) {
            Ok(command) => command,
            Err(_) => {
                return Ok(PreparedConversation {
                    address,
                    work: Err("invalid_conversation"),
                })
            }
        };
        let actor = endpoint.member.user_id;
        let moderator = self.room.policy().moderates(actor, authority.channel_owner_id);
        let work = match command {
            ConversationCommand::Unknown => self
                .room
                .authorize(endpoint.member, crate::RoomPermission::Read)
                .and(Err("unsupported")),
            ConversationCommand::EditMessage { message_seq, message_id, text, mentions } => self.room.authorize(endpoint.member, crate::RoomPermission::Read).map(|()| ConversationWork::History(HistoryRequest::EditMessage {
                room_id: self.room.policy().id.clone(), message_seq, message_id, author_id: actor, text, mentions, now,
            })),
            ConversationCommand::DeleteMessage {
                message_seq,
                message_id,
            } => self
                .room
                .authorize(endpoint.member, crate::RoomPermission::Read)
                .and_then(|()| {
                    if message_seq == 0 || message_seq > self.room.last_message_seq {
                        return Err("message_unavailable");
                    }
                    Ok(ConversationWork::History(HistoryRequest::DeleteMessage {
                        room_id: self.room.policy().id.clone(),
                        message_seq,
                        message_id,
                        author_id: (!moderator).then_some(actor),
                    }))
                }),
            ConversationCommand::ClearHistory { through_seq } => self
                .room
                .authorize(endpoint.member, crate::RoomPermission::Read)
                .and_then(|()| {
                    if !moderator {
                        return Err("forbidden");
                    }
                    if through_seq > self.room.last_message_seq {
                        return Err("message_unavailable");
                    }
                    Ok(ConversationWork::History(HistoryRequest::ClearHistory {
                        room_id: self.room.policy().id.clone(),
                        through_seq,
                    }))
                }),
            ConversationCommand::InteractionReady => self
                .room
                .authorize(endpoint.member, crate::RoomPermission::Read)
                .map(|()| {
                    ConversationWork::Immediate(ConversationRecord::InteractionReady {
                        server_time: now,
                        reaction_ids: INTERACTION_REACTIONS
                            .iter()
                            .map(|id| (*id).into())
                            .collect(),
                        source_reactions: self.room.source_reactions(),
                    })
                }),
            ConversationCommand::React {
                nonce,
                target,
                reaction,
            } => (|| {
                self.room
                    .authorize(endpoint.member, crate::RoomPermission::Read)?;
                if nonce == 0 {
                    return Err("invalid_reaction_nonce");
                }
                let repeated = nonce
                    <= authority
                        .reaction_nonces
                        .get(&packet.address.sender)
                        .copied()
                        .unwrap_or(0);
                let event = if repeated {
                    None
                } else {
                    Some(self.room.reaction(
                        endpoint.member,
                        packet.address.sender,
                        reaction,
                        target.clone(),
                        &authority.endpoints,
                        now,
                    )?)
                };
                if let ReactionTarget::Message {
                    message_seq,
                    message_id,
                } = target
                {
                    return Ok(ConversationWork::History(HistoryRequest::React {
                        room_id: self.room.policy().id.clone(),
                        message_seq,
                        message_id,
                        nonce,
                        event,
                    }));
                }
                let snapshot = match target {
                    ReactionTarget::Source { source } if repeated => Some(
                        ReactionSnapshot::Source(self.room.source_reaction(source)?),
                    ),
                    _ => None,
                };
                Ok(ConversationWork::Immediate(ConversationRecord::Reaction {
                    nonce,
                    event,
                    snapshot,
                }))
            })(),
            ConversationCommand::Chat {
                mentions,
                reply,
                inline_images,
                text,
                nonce,
                attachments,
            } => self
                .room
                .chat(
                    endpoint.member,
                    text,
                    nonce,
                    attachments,
                    inline_images,
                    mentions,
                    reply,
                    now,
                )
                .map(ConversationWork::History),
            ConversationCommand::History { before, parts } => self
                .room
                .history(
                    endpoint.member,
                    before,
                    parts
                        .iter()
                        .any(|part| part == crate::conversation::HISTORY_INLINE_IMAGES),
                )
                .map(ConversationWork::History),
            ConversationCommand::HistorySeek { after } => self
                .room
                .seek_history(endpoint.member, after)
                .map(ConversationWork::History),
        };
        Ok(PreparedConversation {
            address,
            work,
        })
    }

    /// The adapter's serialized room turn calls this only after its storage
    /// transaction completes. Failed work consumes neither a nonce nor a live effect.
    pub fn finish_peer(
        &mut self,
        address: crate::conversation::ConversationAddress,
        mut result: Result<crate::conversation::ConversationResult, &'static str>,
    ) -> crate::conversation::ConversationOutcome {
        use crate::conversation::{ConversationRecord, ConversationResult};
        let authority = self.authority.as_mut().expect("dispatched room input");
        if let Ok(ConversationResult::History(HistoryResult::Sent(confirmation))) = &result {
            self.room.last_message_seq = self
                .room
                .last_message_seq
                .max(confirmation.message.message.seq);
        }
        let removed_files = match &result {
            Ok(ConversationResult::History(HistoryResult::MessageDeleted { message_seq })) => {
                Some(self.room.remove_message_files(*message_seq, *message_seq))
            }
            Ok(ConversationResult::History(HistoryResult::HistoryCleared { through_seq })) => {
                Some(self.room.remove_message_files(0, *through_seq))
            }
            _ => None,
        };
        let update_projection = removed_files
            .as_ref()
            .is_some_and(|participants| !participants.is_empty());
        if update_projection {
            self.room.reconcile_with_pairs(
                &authority.endpoints,
                authority.channel_now,
                &authority.confirmed_pairs,
            );
        }
        let committed = match &mut result {
            Ok(ConversationResult::History(HistoryResult::Reacted(confirmation))) => confirmation
                .event
                .as_ref()
                .map(|event| (confirmation.nonce, event, None)),
            Ok(ConversationResult::Immediate(ConversationRecord::Reaction {
                nonce,
                event,
                snapshot,
            })) => event.as_ref().map(|event| (*nonce, event, Some(snapshot))),
            _ => None,
        };
        if let Some((nonce, event, snapshot)) = committed {
            match self.room.commit_reaction(address.sender, event) {
                Ok(current) => {
                    if let Some(snapshot) = snapshot {
                        *snapshot = current;
                    }
                    authority.reaction_nonces.insert(address.sender, nonce);
                }
                Err(code) => result = Err(code),
            }
        }
        let edited = matches!(&result, Ok(ConversationResult::History(HistoryResult::MessageEdited(_))));
        crate::conversation::ConversationOutcome {
            address,
            result,
            projection_update: update_projection.then(|| self.output(None)),
            notice_recipients: removed_files.map_or_else(|| if edited { self.current_readers() } else { Vec::new() }, |participants| {
                self.readers_and_file_participants(&participants)
            }),
        }
    }

    /// Called inside the host adapter's serialized room turn.
    pub fn media_clear_request(&self) -> HistoryRequest {
        HistoryRequest::ClearMedia {
            room_id: self.policy().id.clone(),
            history_lineage: self.room.history_lineage,
            through_seq: self.room.last_message_seq,
        }
    }

    pub fn media_clear_replies(
        &self,
        through_seq: u64,
    ) -> Vec<crate::conversation::ConversationReply> {
        use crate::conversation::{ConversationAddress, ConversationRecord, ConversationReply};
        let Some(authority) = &self.authority else {
            return vec![];
        };
        let request_id = Uuid::new_v4().to_string();
        self.current_readers()
            .into_iter()
            .map(|recipient| ConversationReply {
                address: ConversationAddress {
                    room_id: self.policy().id.clone(),
                    binding_id: authority.binding_id,
                    sender: authority.host_session_id,
                    recipient,
                    request_id: request_id.clone(),
                },
                body: crate::conversation::WriterBody::Notice(
                    ConversationRecord::RoomMediaCleared { through_seq },
                ),
            })
            .collect()
    }

    pub fn current_readers(&self) -> Vec<Uuid> {
        self.readers_and_file_participants(&BTreeSet::new())
    }

    fn readers_and_file_participants(&self, participants: &BTreeSet<Uuid>) -> Vec<Uuid> {
        self.authority
            .as_ref()
            .map(|authority| {
                authority
                    .endpoints
                    .iter()
                    .filter_map(|(session, endpoint)| {
                        (endpoint.connected
                            && (self.room.reading(*session) || participants.contains(session))
                            && self
                                .room
                                .authorize(endpoint.member, crate::RoomPermission::Read)
                                .is_ok())
                        .then_some(*session)
                    })
                    .collect()
            })
            .unwrap_or_default()
    }

    pub fn dispatch(&mut self, input: HostInput) -> Result<HostWork, &'static str> {
        if self
            .authority
            .as_ref()
            .is_some_and(|authority| authority.binding_id != input.binding_id)
        {
            self.room.reset_routes();
        }
        self.room
            .disconnected_pairs
            .clone_from(&input.disconnected_pairs);
        self.room.transit_policy = input.transit_policy;
        self.room.service_endpoint(
            input.service_endpoint,
            &input.endpoints,
            input.now,
            &input.confirmed_pairs,
        );
        let applied = self
            .authority
            .as_ref()
            .filter(|authority| authority.binding_id == input.binding_id)
            .map_or(0, |authority| authority.revision);
        for pair in input
            .failed_pairs
            .iter()
            .filter(|pair| pair.revision > applied)
        {
            self.room.failed_pair(pair.first, pair.second);
        }
        let mut reaction_nonces = self
            .authority
            .as_mut()
            .filter(|authority| authority.binding_id == input.binding_id)
            .map(|authority| std::mem::take(&mut authority.reaction_nonces))
            .unwrap_or_default();
        reaction_nonces.retain(|session, _| input.endpoints.contains_key(session));
        self.room
            .set_writer(input.host_session_id, input.hosting_mode);
        self.room
            .reconcile_with_pairs(&input.endpoints, input.now, &input.confirmed_pairs);
        if matches!(&input.action, HostAction::Sync) {
            self.room
                .commit_ready_switches(input.now, &input.disconnected_pairs);
        }
        let before = self.room.clone();
        let mut work = HostWork {
            policy: None,
            history: None,
            delete: false,
        };
        let context = input.action.request_context();
        let apply = (|| -> Result<RoomResult, &'static str> {
            let member = context
                .map(|c| {
                    input
                        .endpoints
                        .get(&c.session_id)
                        .map(|e| e.member)
                        .ok_or("session_expired")
                })
                .transpose()?;
            match &input.action {
                // Every dispatch has reconciled, and so expired, each publication above.
                HostAction::Unknown => unreachable!(),
                HostAction::Sync | HostAction::RouteWake => {}
                HostAction::RemoveHostedRoom { .. } => {
                    work.delete = true;
                    return Ok(RoomResult::Deleted { data_removed: true });
                }
                HostAction::RoomDataState {
                    context,
                    peer,
                    ready,
                } => {
                    self.room.room_data_state(context.session_id, *peer, *ready);
                }
                HostAction::Command { command: Command::EnterRoom { password, invite_key, .. }, .. } => {
                    if self.room.enter(
                        member.unwrap(), password.as_deref(), invite_key.as_deref(),
                        input.now, &mut self.password_retry_at,
                    )? {
                        work.policy = Some(self.policy().clone());
                    }
                }
                HostAction::Command { context, command } => {
                    if matches!(
                        command,
                        Command::DeleteRoom {
                            delete_data: true,
                            ..
                        }
                    ) {
                        self.room
                            .authorize(member.unwrap(), crate::RoomPermission::Manage)?;
                        work.delete = true;
                        return Ok(RoomResult::Deleted { data_removed: true });
                    }
                    let op = self.room.command(
                        member.unwrap(),
                        context.session_id,
                        command.clone(),
                        &input.endpoints,
                    )?;
                    if op.policy_changed {
                        work.policy = Some(self.policy().clone());
                    }
                    work.history = op.history;
                    return Ok(
                        if matches!(
                            command,
                            Command::StartWatch { .. } | Command::JoinWatch { mode: Some(_), .. }
                        ) {
                            RoomResult::WatchReady {
                                server_time: context.now,
                            }
                        } else {
                            op.result
                        },
                    );
                }
                HostAction::Revoke { target, .. } => {
                    self.room.revoke(member.unwrap(), *target)?;
                    work.policy = Some(self.policy().clone());
                }
                HostAction::FlowState {
                    context,
                    flow_id,
                    sender,
                    receiver,
                    state,
                } => {
                    if !state.permits_report(context.session_id, *sender, *receiver) {
                        return Err("unassigned_flow");
                    }
                    self.room.flow_state(
                        *flow_id,
                        *receiver,
                        *sender,
                        *state,
                        input.now,
                        &input.disconnected_pairs,
                    )?;
                }
            }
            Ok(RoomResult::Done)
        })();
        let result = match apply {
            Ok(result) => result,
            Err(code) => {
                self.room = before.clone();
                work = HostWork {
                    policy: None,
                    history: None,
                    delete: false,
                };
                RoomResult::Error { code: code.into() }
            }
        };
        let reply = context.cloned().map(|context| RoomReply { context, result });
        self.room
            .reconcile_with_pairs(&input.endpoints, input.now, &input.confirmed_pairs);
        self.authority = Some(RoomAuthority {
            channel_now: input.now,
            confirmed_pairs: input.confirmed_pairs,
            channel_owner_id: input.channel_owner_id,
            binding_id: input.binding_id,
            host_session_id: input.host_session_id,
            revision: input.revision,
            endpoints: input.endpoints,
            reaction_nonces,
        });
        self.pending = Some(Pending {
            before,
            action: input.action,
            reply,
        });
        Ok(work)
    }

    pub fn finish(&mut self, history: Option<HistoryResult>) -> Result<HostOutput, &'static str> {
        let mut pending = self.pending.take().ok_or("no_room_operation")?;
        if let Some(result) = history {
            let HistoryResult::Attachment {
                author_id,
                message_seq,
                attachment,
            } = result
            else {
                unreachable!()
            };
            let HostAction::Command { context, command } = &pending.action else {
                unreachable!()
            };
            let result = match command {
                Command::FileOffer { sha256, .. }
                    if !attachment.sha256.eq_ignore_ascii_case(sha256) =>
                {
                    Err("attachment_content_mismatch")
                }
                Command::FileOffer { available, .. } => self.room.finish_file(
                    context.session_id,
                    message_seq,
                    author_id,
                    attachment,
                    true,
                    *available,
                ),
                Command::FileReceive { enabled, .. } => self.room.finish_file(
                    context.session_id,
                    message_seq,
                    author_id,
                    attachment,
                    false,
                    *enabled,
                ),
                _ => unreachable!(),
            };
            if let Err(code) = result {
                pending.reply.as_mut().unwrap().result = RoomResult::Error { code: code.into() };
            }
            let authority = self.authority.as_ref().expect("dispatched room input");
            self.room.reconcile_with_pairs(
                &authority.endpoints,
                context.now,
                &authority.confirmed_pairs,
            );
        }
        Ok(self.output(pending.reply))
    }

    pub fn abort(&mut self, code: String) -> Result<HostOutput, &'static str> {
        let mut pending = self.pending.take().ok_or("no_room_operation")?;
        self.room = pending.before;
        if let Some(reply) = &mut pending.reply {
            reply.result = RoomResult::Error { code };
        }
        Ok(self.output(pending.reply))
    }

    fn output(&self, reply: Option<RoomReply>) -> HostOutput {
        let authority = self.authority.as_ref().expect("dispatched room input");
        HostOutput {
            binding_id: authority.binding_id,
            revision: authority.revision,
            projection: self.room.projection(&authority.endpoints, authority.channel_owner_id),
            reply,
        }
        .within_domain_frame()
    }
}
