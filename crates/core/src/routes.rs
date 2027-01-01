use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use uuid::Uuid;

mod confirmed;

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
    pub(crate) fn path(self, service: Option<Uuid>) -> ActivityPath {
        match self {
            Self::Required => ActivityPath::ViaService(service),
            Self::Auto | Self::Off => ActivityPath::PeerFirst,
        }
    }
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

pub(crate) mod frontier_wire {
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
        let mut queue = VecDeque::from([index]);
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

    pub(crate) fn parents_for(&self, to: Uuid, terminal: bool) -> impl Iterator<Item = Uuid> + '_ {
        self.after.binary_search(&to).into_iter().flat_map(move |column| {
            self.before.keys().enumerate().filter_map(move |(row, &from)| {
                (self.crossing(row, column) == Some(terminal)).then_some(from)
            })
        })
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
    pub direct_recovery: bool,
}

impl PairDemand {
    pub(crate) fn routed(waiting: bool) -> Self {
        Self { waiting_route: waiting, ..Self::default() }
    }

    pub(crate) fn direct(waiting: bool) -> Self {
        Self { waiting_direct: waiting, ..Self::default() }
    }

    pub(crate) fn direct_recovery() -> Self {
        Self { direct_recovery: true, ..Self::default() }
    }

    pub(crate) fn waiting(self) -> bool {
        self.waiting_route || self.waiting_direct
    }
}

/// The room-approved links and actual consumers of one activity.
#[derive(Clone, Copy, Default)]
pub(crate) struct ActivityScope<'a> {
    helpers: Option<&'a BTreeMap<Uuid, Uuid>>,
    receivers: Option<&'a BTreeSet<Uuid>>,
    strict_video: Option<&'a BTreeMap<Uuid, crate::identity::Endpoint>>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum OutputClass {
    Internal,
    Origin,
    Contribution,
}

impl<'a> ActivityScope<'a> {
    pub fn new(helpers: &'a BTreeMap<Uuid, Uuid>, receivers: &'a BTreeSet<Uuid>) -> Self {
        Self { receivers: Some(receivers), ..Self::links(helpers) }
    }

    pub fn links(helpers: &'a BTreeMap<Uuid, Uuid>) -> Self {
        Self { helpers: Some(helpers).filter(|links| !links.is_empty()), ..Self::default() }
    }

    pub fn has_links(self) -> bool {
        self.helpers.is_some()
    }

    pub fn with_video(mut self, settings: Option<crate::wire::VideoSettings>,
        endpoints: &'a BTreeMap<Uuid, crate::identity::Endpoint>) -> Self {
        self.strict_video = settings.and_then(|s| s.strict_codec).map(|_| endpoints);
        self
    }

    pub fn output(self, source: Uuid, sender: Uuid, receiver: Uuid, input: Option<Uuid>) -> OutputClass {
        let consumes = self.receivers.is_some_and(|receivers| receivers.contains(&receiver));
        self.output_to(source, sender, receiver, input, consumes)
    }

    /// A single flow's owner can supply its subscription directly.
    pub fn output_to(self, source: Uuid, sender: Uuid, receiver: Uuid, input: Option<Uuid>, consumes: bool) -> OutputClass {
        if (sender == source || consumes) && self.linked(sender, receiver) {
            return OutputClass::Internal;
        }
        self.external_output(source, sender, input)
    }

    fn external_output(self, source: Uuid, sender: Uuid, input: Option<Uuid>) -> OutputClass {
        if sender == source || self.carries_source(source, sender, input) {
            OutputClass::Origin
        } else {
            OutputClass::Contribution
        }
    }

    pub fn linked(self, a: Uuid, b: Uuid) -> bool {
        self.helpers.is_some_and(|helpers| helpers.get(&a) == Some(&b) || helpers.get(&b) == Some(&a))
    }

    pub fn carries_source(self, source: Uuid, carrier: Uuid, input: Option<Uuid>) -> bool {
        input == Some(source) && self.linked(source, carrier)
    }

    fn linked_to(self, session: Uuid) -> impl Iterator<Item = Uuid> + 'a {
        self.helpers.into_iter().flat_map(move |helpers| {
            helpers.get(&session).copied().into_iter().chain(
                helpers.iter().filter_map(move |(&page, &app)| (app == session).then_some(page)))
        })
    }

    pub fn final_delivery(self, sender: Uuid, receiver: Uuid) -> bool {
        self.receivers.is_some_and(|receivers| receivers.contains(&receiver)) && self.linked(sender, receiver)
    }
}

/// The endpoints a room can use for inter-participant delivery under site policy.
/// A required service can be absent or declined while local carriage continues.
#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub(crate) enum ActivityPath {
    #[default]
    PeerFirst,
    ViaService(Option<Uuid>),
}

impl ActivityPath {
    pub(crate) fn request(self, source: Uuid, receiver: Uuid, scope: ActivityScope<'_>, waiting: bool,
        mut request: impl FnMut(Uuid, Uuid, PairDemand)) {
        if source == receiver { return; }
        let source_carriers = || scope.linked_to(source);
        let receiver_carriers = || scope.linked_to(receiver).filter(move |&peer| scope.final_delivery(peer, receiver));
        for (local, carrier) in source_carriers().map(|id| (source, id))
            .chain(receiver_carriers().map(|id| (receiver, id)))
        {
            request(local, carrier, PairDemand::direct(waiting));
        }
        match self {
            Self::PeerFirst => request(source, receiver, PairDemand::routed(waiting)),
            Self::ViaService(service) => {
                if let Some(service) = service {
                    // Browser activity need not wait for its optional App; either
                    // endpoint can provide the service-facing leg when reachable.
                    for sender in std::iter::once(source).chain(source_carriers()) {
                        request(sender, service, PairDemand::direct(waiting));
                    }
                    for receiver in std::iter::once(receiver).chain(receiver_carriers()) {
                        request(service, receiver, PairDemand::direct(waiting));
                    }
                }
            }
        }
    }

    pub fn permits(self, source: Uuid, sender: Uuid, receiver: Uuid, scope: ActivityScope<'_>) -> bool {
        // Only intermediate copies require a forwarding promise. A page can still
        // watch its own App's presentation, even when it cannot forward to others.
        if let Some(endpoints) = scope.strict_video {
            let presentation = scope.receivers.is_some_and(|viewers| viewers.contains(&receiver))
                && scope.helpers.is_some_and(|helpers| helpers.get(&receiver) == Some(&sender));
            if sender != source && !presentation && !endpoints.get(&sender).is_some_and(|e| e.can_forward_strict_video) {
                return false;
            }
        }
        match self {
            Self::PeerFirst => true,
            Self::ViaService(service) =>
                sender == source && scope.linked(source, receiver)
                || scope.final_delivery(sender, receiver)
                || service.is_some_and(|id| sender == id
                    || receiver == id && (sender == source || scope.linked(source, sender))),
        }
    }
}

#[derive(Clone, Default)]
pub(crate) struct RelayLimits<'a> {
    pub activity_path: ActivityPath,
    pub activity_scope: ActivityScope<'a>,
    pub endpoints: Option<&'a BTreeMap<Uuid, crate::identity::Endpoint>>,
    /// A relay that a new assignment gives only receivers no participant path reaches,
    /// taking a scarce output from a participant path only when that serves more
    /// receivers. A complete incumbent path through it is kept like any other.
    pub fallback: Option<Uuid>,
    pub shared: BTreeMap<Uuid, BTreeSet<Uuid>>,
    pub source_direct_limit: Option<usize>,
    pub default: Option<usize>,
    pub overrides: BTreeMap<Uuid, usize>,
}
impl<'a> RelayLimits<'a> {
    pub(crate) fn room(
        endpoints: &'a BTreeMap<Uuid, crate::identity::Endpoint>, default: Option<u32>,
        fallback: Option<Uuid>, overrides: impl Iterator<Item = (Uuid, Option<u32>)>,
    ) -> Self {
        RelayLimits {
            activity_path: Default::default(),
            activity_scope: Default::default(),
            endpoints: Some(endpoints),
            fallback,
            shared: Default::default(),
            source_direct_limit: None,
            default: default.map(|n| n as usize),
            overrides: overrides.filter_map(|(session, capacity)| {
                if endpoints.get(&session).is_some_and(|endpoint| endpoint.linked_forwarding_limit.is_some()) {
                    return None;
                }
                capacity.map(|capacity| (session, capacity as usize))
            }).chain(endpoints.iter().filter_map(|(&session, endpoint)| {
                endpoint.linked_forwarding_limit.and_then(|group| group.limit).map(|limit| (session, limit as usize))
            })).collect(),
        }
    }

    pub fn for_kind(&self, mode: TransitMode) -> Self {
        Self {
            activity_path: mode.path(self.fallback),
            fallback: self.fallback.filter(|_| mode == TransitMode::Auto),
            ..self.clone()
        }
    }

    pub fn for_activity<'b>(self, helpers: &'b BTreeMap<Uuid, Uuid>, receivers: &'b BTreeSet<Uuid>) -> RelayLimits<'b>
    where 'a: 'b {
        RelayLimits {
            activity_path: self.activity_path,
            activity_scope: ActivityScope::new(helpers, receivers),
            endpoints: self.endpoints,
            fallback: self.fallback,
            shared: self.shared,
            source_direct_limit: self.source_direct_limit,
            default: self.default,
            overrides: self.overrides,
        }
    }

    pub(crate) fn for_publication<'b>(
        self,
        helpers: &'b BTreeMap<Uuid, Uuid>,
        receivers: &'b BTreeSet<Uuid>,
        info: &crate::wire::PublicationInfo,
        endpoints: &'b BTreeMap<Uuid, crate::identity::Endpoint>,
    ) -> RelayLimits<'b> where 'a: 'b {
        let mut limits = self.for_activity(helpers, receivers);
        limits.activity_scope = limits.activity_scope.with_video(info.video_settings, endpoints);
        limits.source_direct_limit = info.screen.as_ref().and_then(|s| s.direct_limit).map(|n| n as usize);
        limits
    }

    pub fn participant(&self, session: Uuid) -> Uuid {
        self.endpoints.and_then(|endpoints| endpoints.get(&session))
            .and_then(|endpoint| endpoint.linked_forwarding_limit)
            .map_or(session, |group| group.owner)
    }

    pub fn permits(&self, source: Uuid, sender: Uuid, receiver: Uuid) -> bool {
        self.activity_path.permits(source, sender, receiver, self.activity_scope)
    }

    pub fn output(&self, source: Uuid, sender: Uuid, receiver: Uuid, input: Option<Uuid>) -> OutputClass {
        self.activity_scope.output(source, sender, receiver, input)
    }

    fn external_class(&self, source: Uuid, sender: Uuid, input: Option<Uuid>) -> OutputClass {
        self.activity_scope.external_output(source, sender, input)
    }

    pub fn output_limit(&self, class: OutputClass, sender: Uuid) -> Option<usize> {
        match class {
            OutputClass::Internal => None,
            OutputClass::Origin => self.source_direct_limit.or(self.default),
            OutputClass::Contribution => self.relay_limit(sender),
        }
    }

    pub fn relay_limit(&self, endpoint: Uuid) -> Option<usize> {
        let service = match self.activity_path {
            ActivityPath::ViaService(service) => service,
            ActivityPath::PeerFirst => self.fallback,
        };
        self.overrides.get(&endpoint).copied().or_else(|| {
            if service == Some(endpoint) { None } else { self.default }
        })
    }
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Readiness {
    Forwardable,
    Decoded,
}

// A capacity refusal concerns the physical sender, which can be upstream
// of the helper the viewer would have used. Preserve that copy's input.
#[derive(Clone, Copy)]
pub(crate) struct CapacityRefusal {
    pub sender: Uuid,
    receiver: Uuid,
    input: Option<Uuid>,
    limit: RefusedLimit,
}

#[derive(Clone, Copy)]
enum RefusedLimit {
    Unseen,
    Internal,
    Auto,
    Manual(usize),
}

impl CapacityRefusal {
    pub fn new(sender: Uuid, receiver: Uuid, input: Option<Uuid>) -> Self {
        Self { sender, receiver, input, limit: RefusedLimit::Unseen }
    }

    // Sample on the first reconciliation after the refusal. Both entering
    // and leaving Auto change admission: Auto must measure the copy again.
    pub fn retry(&mut self, source: Uuid, limits: &RelayLimits) -> bool {
        use RefusedLimit::*;
        let class = limits.output(source, self.sender, self.receiver, self.input);
        // Linking can make this exact copy local. Both Auto and local
        // have no numeric cap, but only the former needs a bandwidth check.
        let next = match class {
            OutputClass::Internal => Internal,
            _ => limits.output_limit(class, self.sender).map_or(Auto, Manual),
        };
        match (std::mem::replace(&mut self.limit, next), next) {
            (Manual(old), Manual(new)) => new > old,
            (Auto, Manual(new)) => new > 0,
            (Manual(_), Auto) | (Auto | Manual(_), Internal) => true,
            _ => false,
        }
    }
}

#[derive(Clone)]
struct RejectedPath {
    edge: (Uuid, Uuid),
    capacity: Option<CapacityRefusal>,
}

/// One source owns one acyclic tree. Shared physical transport ownership lives
/// above these plans: a source retiring must not close another source's pair.
#[derive(Clone)]
pub struct Plan {
    pub source: Uuid,
    pub parents: BTreeMap<Uuid, Uuid>,
    ready: BTreeMap<Uuid, Readiness>,
    // A refused parent retains the physical edge whose media attempt failed.
    failed_parents: BTreeMap<Uuid, BTreeMap<Uuid, RejectedPath>>,
}

pub(crate) struct ScreenDemand<'a> {
    pub order: &'a [Uuid],
    pub neighbors: &'a BTreeMap<Uuid, BTreeSet<Uuid>>,
    pub relays: &'a BTreeSet<Uuid>,
}

/// Select one activity's child-to-parent paths on the room's authorized confirmed pairs.
/// Byte owners pass their still-granted assignments for this source in `selected`.
/// Refusals identify directed (sender, receiver) outputs of this activity.
pub(crate) fn activity_parents(
    source: Uuid,
    receivers: &BTreeSet<Uuid>,
    selected: &BTreeMap<Uuid, Uuid>,
    neighbors: &BTreeMap<Uuid, BTreeSet<Uuid>>,
    relays: &BTreeSet<Uuid>,
    limits: &RelayLimits,
    refused: &BTreeSet<(Uuid, Uuid)>,
) -> BTreeMap<Uuid, Uuid> {
    let mut plan = Plan::new(source);
    for &(parent, child) in refused {
        plan.reject_parent(child, parent);
    }

    let order: Vec<_> = receivers.iter().copied().collect();
    let graph = ScreenDemand {
        order: &order,
        neighbors,
        relays,
    };
    plan.select_activity_paths(selected, &graph, &BTreeMap::new(), limits, |_| true, |_, _, _| true)
}

/// One byte activity's distribution tree: the root its branches were selected
/// from, child-to-parent branches, and directed outputs refused by forwarders.
/// Files and watch bytes each own one; their owners supply receivers and policy.
#[derive(Clone, Default)]
pub(crate) struct ByteTree {
    source: Option<Uuid>,
    parents: BTreeMap<Uuid, Uuid>,
    refused: BTreeSet<(Uuid, Uuid)>,
}
impl ByteTree {
    pub fn source(&self) -> Option<Uuid> {
        self.source
    }
    /// Current branches are extended only when they grew from the same root.
    pub fn branches(
        &self,
        source: Uuid,
        receivers: &BTreeSet<Uuid>,
        neighbors: &BTreeMap<Uuid, BTreeSet<Uuid>>,
        relays: &BTreeSet<Uuid>,
        limits: &RelayLimits,
    ) -> BTreeMap<Uuid, Uuid> {
        let empty = BTreeMap::new();
        let selected = if self.source == Some(source) { &self.parents } else { &empty };
        activity_parents(source, receivers, selected, neighbors, relays, limits, &self.refused)
    }
    pub fn commit(&mut self, source: Option<Uuid>, parents: BTreeMap<Uuid, Uuid>) {
        self.source = source;
        self.parents = parents;
    }
    pub fn clear_branches(&mut self) {
        self.parents.clear();
        self.refused.clear();
    }
    /// Records a forwarder refusing a branch this tree assigned to it from `source`.
    pub fn refuse(&mut self, source: Uuid, sender: Uuid, downstream: Uuid) -> bool {
        let assigned = self.source == Some(source) && self.parents.get(&downstream) == Some(&sender);
        if assigned {
            self.refused.insert((sender, downstream));
        }
        assigned
    }
    pub fn retain_refused(&mut self, receivers: &BTreeSet<Uuid>, routable: impl Fn(&Uuid) -> bool) {
        self.refused
            .retain(|(sender, peer)| !receivers.is_empty() && routable(sender) && routable(peer));
    }
    pub fn forwarding_available(&mut self, sender: Uuid) {
        self.refused.retain(|(from, _)| *from != sender);
    }
    pub fn retire_pair(&mut self, first: Uuid, second: Uuid) -> bool {
        for (child, parent) in [(first, second), (second, first)] {
            if self.parents.get(&child) == Some(&parent) {
                self.parents.remove(&child);
                return true;
            }
        }
        false
    }
    pub fn retire_endpoint(&mut self, endpoint: Uuid) {
        self.parents.retain(|child, parent| *child != endpoint && *parent != endpoint);
    }
    pub fn waiting(&self, receivers: &BTreeSet<Uuid>) -> bool {
        self.source.is_some_and(|source| {
            receivers
                .iter()
                .any(|peer| *peer != source && !self.parents.contains_key(peer))
        })
    }
    pub fn collect_frontiers(
        &self,
        receivers: &BTreeSet<Uuid>,
        unavailable: &BTreeSet<(Uuid, Uuid)>,
        neighbors: &BTreeMap<Uuid, BTreeSet<Uuid>>,
        relays: &BTreeSet<Uuid>,
        limits: &RelayLimits,
        frontiers: &mut Vec<DeliveryFrontier>,
    ) {
        if limits.activity_path != ActivityPath::PeerFirst { return; }
        if let Some(source) = self.source {
            Plan::byte_frontiers(source, receivers, &self.parents, &self.refused, unavailable,
                neighbors, relays, limits, frontiers);
        }
    }
    /// `session`'s (upstream, downstream, receiving) place under the root its
    /// owner announces, or `None` when it takes no part in this activity.
    pub fn branch(
        &self,
        source: Option<Uuid>,
        receivers: &BTreeSet<Uuid>,
        session: Uuid,
    ) -> Option<(Option<Uuid>, Vec<Uuid>, bool)> {
        if receivers.is_empty() {
            return None;
        }
        let upstream = self.parents.get(&session).copied();
        let downstream: Vec<_> = self
            .parents
            .iter()
            .filter_map(|(child, parent)| (*parent == session).then_some(*child))
            .collect();
        let receiving = receivers.contains(&session);
        (receiving || source == Some(session) || upstream.is_some() || !downstream.is_empty())
            .then_some((upstream, downstream, receiving))
    }
}

// Local to a full-tree walk. Keep single branch queries allocation-light.
struct Children(Vec<(Uuid, Uuid)>);

impl Children {
    fn is_leaf(&self, id: Uuid) -> bool {
        self.0.binary_search_by_key(&id, |&(parent, _)| parent).is_err()
    }

    fn of(&self, parent: Uuid) -> impl Iterator<Item = Uuid> + '_ {
        let first = self.0.partition_point(|&(p, _)| p < parent);
        self.0[first..].iter().take_while(move |&&(p, _)| p == parent).map(|&(_, child)| child)
    }

    fn subtree(&self, root: Uuid) -> Vec<Uuid> {
        self.subtree_where(root, |_| true)
    }

    fn subtree_where(&self, root: Uuid, include: impl Fn(Uuid) -> bool) -> Vec<Uuid> {
        let mut nodes = Vec::with_capacity(self.0.len() + 1);
        nodes.push(root);
        let mut index = 0;
        while index < nodes.len() {
            let parent = nodes[index];
            nodes.extend(self.of(parent).filter(|&child| include(child)));
            index += 1;
        }
        nodes
    }
}

impl Plan {
    pub(crate) fn activity_parents(
        &self,
        receivers: &BTreeSet<Uuid>,
        neighbors: &BTreeMap<Uuid, BTreeSet<Uuid>>,
        available: &BTreeMap<Uuid, BTreeSet<Uuid>>,
        relays: &BTreeSet<Uuid>,
        limits: &RelayLimits,
        helpers: &BTreeMap<Uuid, Uuid>,
        order: &[Uuid],
    ) -> BTreeMap<Uuid, Uuid> {
        let mut remaining = receivers.clone();
        let mut requested: Vec<_> = order
            .iter()
            .copied()
            .filter(|id| remaining.remove(id))
            .collect();
        requested.extend(remaining);
        let graph = ScreenDemand {
            order: &requested,
            neighbors: available,
            relays,
        };
        let mut plan = Plan::new(self.source);
        plan.failed_parents.clone_from(&self.failed_parents);
        let children = std::cell::LazyCell::new(|| self.children());
        plan.select_activity_paths(&self.parents, &graph, helpers, limits, |receiver| self.ready.contains_key(&receiver), |receiver, child, parent| {
            // A reader that starts watching can turn its existing relay input
            // into a presentation leaf. Replan the now-invalid branch together.
            if self.presentation_leaf(parent, child, helpers, limits) && !children.is_leaf(child) {
                return false;
            }
            neighbors.get(&parent).is_some_and(|peers| peers.contains(&child))
                || (self.ready.contains_key(&receiver) && self.ready.contains_key(&child))
        })
    }

    fn select_activity_paths(
        mut self,
        selected: &BTreeMap<Uuid, Uuid>,
        graph: &ScreenDemand<'_>,
        helpers: &BTreeMap<Uuid, Uuid>,
        limits: &RelayLimits,
        can_share_prefix: impl Fn(Uuid) -> bool,
        keep_input: impl Fn(Uuid, Uuid, Uuid) -> bool,
    ) -> BTreeMap<Uuid, Uuid> {
        // Keep complete incumbent paths first. A receiver that left can still be transit.
        for &receiver in graph.order {
            let mut child = receiver;
            let mut branch = Vec::new();
            let share = !self.parents.is_empty() && can_share_prefix(receiver);
            // A retained prefix already passed every grant. Only a receiver
            // without proof can still require stricter transport evidence.
            let rooted = |id| id == self.source || share && self.parents.contains_key(&id);
            while !rooted(child) {
                let Some(&parent) = selected.get(&child) else {
                    break;
                };
                if branch.len() >= selected.len()
                    || (parent != self.source && !graph.relays.contains(&parent))
                    || selected.get(&parent).is_some_and(|&input| self.presentation_leaf(input, parent, helpers, limits))
                    || !keep_input(receiver, child, parent)
                    || self
                        .failed_parents
                        .get(&child)
                        .is_some_and(|failed| failed.contains_key(&parent))
                    || !self.admit_output_from(parent, child, selected.get(&parent).copied(), limits)
                {
                    break;
                }
                branch.push((child, parent));
                child = parent;
            }
            if rooted(child) {
                self.parents.extend(branch);
            }
        }
        // A surviving assignment can serve its existing receiver through a signaling outage.
        // The scratch plan carries no payload proofs, so BFS only extends confirmed prefixes.
        // Participants serve first; the fallback reaches only receivers they leave waiting.
        // The joint tree, where the fallback may take a scarce slot, wins only by serving more.
        let first = limits.fallback.filter(|id| graph.relays.contains(id)).map(|fallback| {
            let mut participants = graph.relays.clone();
            participants.remove(&fallback);
            let mut first = self.clone();
            first.extend_confirmed(&ScreenDemand { relays: &participants, ..*graph }, helpers, limits);
            first.extend_confirmed(graph, helpers, limits);
            first
        });
        self.extend_confirmed(graph, helpers, limits);
        let served = |plan: &Plan| graph.order.iter().filter(|r| plan.parents.contains_key(r)).count();
        match first {
            Some(first) if served(&first) >= served(&self) => first.parents,
            _ => self.parents,
        }
    }

    pub fn new(source: Uuid) -> Self {
        Self {
            source,
            parents: BTreeMap::new(),
            ready: BTreeMap::new(),
            failed_parents: BTreeMap::new(),
        }
    }

    pub(crate) fn confirmed_path(
        &self,
        mut child: Uuid,
        parents: &BTreeMap<Uuid, Uuid>,
        neighbors: &BTreeMap<Uuid, BTreeSet<Uuid>>,
    ) -> bool {
        while child != self.source {
            let Some(parent) = parents.get(&child) else {
                return false;
            };
            if !neighbors.get(&child)
                .is_some_and(|peers| peers.contains(parent))
            {
                return false;
            }
            child = *parent;
        }
        true
    }

    pub(crate) fn path_uses_fallback(&self, child: Uuid, fallback: Option<Uuid>) -> bool {
        fallback.is_some_and(|fallback| {
            fallback != self.source
                && std::iter::successors(Some(child), |node| self.parents.get(node).copied())
                    .any(|node| node == fallback)
        })
    }

    pub(crate) fn delivery_frontiers(
        &self,
        receivers: &BTreeSet<Uuid>,
        neighbors: &BTreeMap<Uuid, BTreeSet<Uuid>>,
        relays: &BTreeSet<Uuid>,
        helpers: &BTreeMap<Uuid, Uuid>,
        limits: &RelayLimits,
        frontiers: &mut Vec<DeliveryFrontier>,
    ) {
        if neighbors.is_empty() {
            return;
        }
        // Without a confirmed leg through a relay only direct discovery can start.
        if self.parents.is_empty()
            && self.failed_parents.is_empty()
            && helpers.is_empty()
            && limits.activity_scope.linked_to(self.source).next().is_none()
            && receivers.iter().all(|id| limits.activity_scope.linked_to(*id).next().is_none())
            && limits.output_limit(limits.external_class(self.source, self.source, None), self.source) != Some(0)
            && relays.iter().all(|id| {
                *id == self.source
                    || limits.relay_limit(*id).is_none_or(|max| max > limits.shared.get(id).map_or(0, BTreeSet::len))
            })
            && !std::iter::once(&self.source)
                .chain(receivers)
                .any(|endpoint| {
                    neighbors
                        .get(endpoint)
                        .into_iter()
                        .flatten()
                        .any(|peer| relays.contains(peer) && *peer != self.source)
                })
        {
            return;
        }
        let mut waiting: BTreeSet<_> = receivers
            .iter()
            .copied()
            .filter(|id| *id != self.source && !self.parents.contains_key(id))
            .collect();
        if waiting.is_empty() {
            return;
        }
        let allowed = |from: Uuid, to: Uuid| {
            from != to
                && to != self.source
                && (from == self.source || relays.contains(&from))
                && self.parents.get(&to).is_none_or(|owner| *owner == from)
                && !self.branch_refused(from, to)
        };
        let mut before = BTreeMap::from([(self.source, self.source)]);
        let mut queue = VecDeque::from([self.source]);
        while let Some(at) = queue.pop_front() {
            for &next in neighbors.get(&at).into_iter().flatten() {
                if allowed(at, next) && self.admit_output_from(at, next, before.get(&at).copied(), limits) {
                    waiting.remove(&next);
                    if relays.contains(&next)
                        && !self.presentation_leaf(at, next, helpers, limits)
                        && !before.contains_key(&next)
                    {
                        before.insert(next, at);
                        queue.push_back(next);
                    }
                }
            }
        }
        if waiting.is_empty() {
            return;
        }
        // The room's parents are a single tree for all receivers. Describe its reachable
        // prefix once. Each remaining confirmed arc is represented by two compact indices.
        let mut outside = waiting.clone();
        outside.extend(relays.iter().filter(|id| !before.contains_key(id)).copied());
        let after: Vec<_> = outside.into_iter().collect();
        let mut suffix = vec![0u8; (after.len() * after.len()).div_ceil(8)];
        let mut terminal = BTreeSet::new();
        for (i, &from) in after.iter().enumerate() {
            for &to in neighbors.get(&from).into_iter().flatten() {
                let Ok(j) = after.binary_search(&to) else {
                    continue;
                };
                if allowed(from, to) && self.admit_output_from(from, to,
                    (limits.activity_scope.linked(self.source, from)).then_some(self.source), limits)
                {
                    let arc = (i, j);
                    if self.presentation_leaf(from, to, helpers, limits) {
                        terminal.insert(arc);
                    } else {
                        let bit = i * after.len() + j;
                        suffix[bit / 8] |= 1 << (bit % 8);
                    }
                }
            }
        }
        let mut bridges = vec![0u8; (before.len() * after.len()).div_ceil(8)];
        let mut terminal_bridges = BTreeSet::new();
        for (i, (&from, &input)) in before.iter().enumerate() {
            // One sender and input have one external output class. Only an installed
            // child can change the count by excluding its own reservation.
            let used = std::cell::OnceCell::new();
            let admits = |to| self.admit_with_count(from, to, Some(input), limits, |class| {
                if self.parents.contains_key(&to) {
                    self.count_outputs(class, from, Some(to), limits)
                } else {
                    *used.get_or_init(|| self.count_outputs(class, from, None, limits))
                }
            });
            for (j, &to) in after.iter().enumerate() {
                if allowed(from, to)
                    && admits(to)
                    && !neighbors
                        .get(&from)
                        .is_some_and(|peers| peers.contains(&to))
                {
                    let bit = i * after.len() + j;
                    if self.presentation_leaf(from, to, helpers, limits) {
                        terminal_bridges.insert((i, j));
                    } else {
                        bridges[bit / 8] |= 1 << (bit % 8);
                    }
                }
            }
        }
        if bridges.iter().any(|&b| b != 0) || !terminal_bridges.is_empty() {
            let frontier = DeliveryFrontier {
                source: self.source,
                waiting,
                before,
                after,
                suffix,
                terminal,
                bridges,
                terminal_bridges,
            };
            if !frontiers.contains(&frontier) {
                frontiers.push(frontier);
            }
        }
    }

    pub(crate) fn byte_frontiers(
        source: Uuid,
        receivers: &BTreeSet<Uuid>,
        parents: &BTreeMap<Uuid, Uuid>,
        refused: &BTreeSet<(Uuid, Uuid)>,
        unavailable: &BTreeSet<(Uuid, Uuid)>,
        neighbors: &BTreeMap<Uuid, BTreeSet<Uuid>>,
        relays: &BTreeSet<Uuid>,
        limits: &RelayLimits,
        frontiers: &mut Vec<DeliveryFrontier>,
    ) {
        let mut plan = Self::new(source);
        plan.parents.clone_from(parents);
        for &(sender, receiver) in refused {
            plan.reject_parent(receiver, sender);
        }
        plan.exclude_pairs(unavailable);
        plan.delivery_frontiers(
            receivers,
            neighbors,
            relays,
            &BTreeMap::new(),
            limits,
            frontiers,
        );
    }

    /// Whether some pair on `from`'s path up to the source is reported down:
    /// `down` holds directed `(child, parent)` observations, the child reporting.
    pub(crate) fn path_down(&self, from: Uuid, down: &BTreeSet<(Uuid, Uuid)>) -> bool {
        self.path_has(from, |child, parent| down.contains(&(child, parent)))
    }

    pub(crate) fn path_has(&self, from: Uuid, matches: impl Fn(Uuid, Uuid) -> bool) -> bool {
        let mut child = from;
        while let Some(&parent) = self.parents.get(&child) {
            if matches(child, parent) {
                return true;
            }
            child = parent;
        }
        false
    }

    pub(crate) fn candidate_parent_where(
        &self,
        child: Uuid,
        connected: &BTreeSet<Uuid>,
        helpers: &BTreeMap<Uuid, Uuid>,
        limits: &RelayLimits,
        allowed: impl Fn(Uuid) -> bool,
    ) -> Option<Uuid> {
        if child == self.source || !connected.contains(&self.source) || !connected.contains(&child) {
            return None;
        }
        // A descendant would close a cycle. A missing proof disqualifies the
        // whole branch. Prune both as we walk outwards in sibling order.
        let parents = self.children().subtree_where(self.source, |id| id != child && self.ready.contains_key(&id));
        self.best_parent(child, connected, helpers, limits, parents.into_iter().filter(|p| allowed(*p)))
    }

    fn best_parent(
        &self,
        child: Uuid,
        connected: &BTreeSet<Uuid>,
        helpers: &BTreeMap<Uuid, Uuid>,
        limits: &RelayLimits,
        parents: impl Iterator<Item = Uuid>,
    ) -> Option<Uuid> {
        let current = self.parents.get(&child);
        parents
            .filter(|parent| {
                !self.is_display(*parent, helpers, limits)
                    && connected.contains(parent)
                    && !self
                        .failed_parents
                        .get(&child)
                        .is_some_and(|failed| failed.contains_key(parent))
            })
            .filter(|parent| self.admitted_output(*parent, child, limits))
            // Readiness changes must not revoke a valid equal-depth reservation.
            .min_by_key(|parent| {
                (
                    self.path_uses_fallback(*parent, limits.fallback),
                    std::iter::successors(Some(*parent), |node| self.parents.get(node).copied())
                        .count(),
                    current != Some(parent),
                    self.output_count(*parent, Some(child), limits),
                )
            })
    }

    fn is_display(&self, child: Uuid, helpers: &BTreeMap<Uuid, Uuid>, limits: &RelayLimits) -> bool {
        self.parents.get(&child).is_some_and(|&input| self.presentation_leaf(input, child, helpers, limits))
    }

    fn presentation_leaf(&self, sender: Uuid, receiver: Uuid, helpers: &BTreeMap<Uuid, Uuid>, limits: &RelayLimits) -> bool {
        helpers.get(&receiver) == Some(&sender)
            && !limits.activity_scope.carries_source(self.source, receiver, Some(sender))
    }

    fn allowed_branch(&self, parent: Uuid, child: Uuid, limits: &RelayLimits) -> bool {
        !self.branch_refused(parent, child) && self.admitted_output(parent, child, limits)
    }

    fn branch_refused(&self, parent: Uuid, child: Uuid) -> bool {
        self.failed_parents.get(&child).is_some_and(|refused| refused.contains_key(&parent))
    }

    fn admitted_output(&self, parent: Uuid, child: Uuid, limits: &RelayLimits) -> bool {
        self.admit_output_from(parent, child, self.parents.get(&parent).copied(), limits)
    }

    fn admit_output_from(&self, parent: Uuid, child: Uuid, input: Option<Uuid>, limits: &RelayLimits) -> bool {
        self.admit_with_count(parent, child, input, limits, |class| {
            self.count_outputs(class, parent, Some(child), limits)
        })
    }

    fn admit_with_count(&self, parent: Uuid, child: Uuid, input: Option<Uuid>, limits: &RelayLimits,
        count: impl FnOnce(OutputClass) -> usize,
    ) -> bool {
        if !limits.permits(self.source, parent, child) {
            return false;
        }
        let class = limits.output(self.source, parent, child, input);
        let Some(limit) = limits.output_limit(class, parent) else { return true; };
        let shared = class == OutputClass::Contribution
            && limits.shared.get(&parent).is_some_and(|peers| peers.contains(&child));
        limit > 0 && (shared || count(class) < limit)
    }

    fn output_count(&self, parent: Uuid, excluding: Option<Uuid>, limits: &RelayLimits) -> usize {
        let class = limits.external_class(self.source, parent, self.parents.get(&parent).copied());
        self.count_outputs(class, parent, excluding, limits)
    }

    fn count_outputs(&self, class: OutputClass, parent: Uuid, excluding: Option<Uuid>, limits: &RelayLimits) -> usize {
        let shared = (class == OutputClass::Contribution).then(|| limits.shared.get(&parent)).flatten();
        shared.map_or(0, BTreeSet::len) + self.parents.iter().filter(|(child, sender)| {
            Some(**child) != excluding
                && (class == OutputClass::Origin || **sender == parent)
                && limits.output(self.source, **sender, **child, self.parents.get(sender).copied()) == class
                && !shared.is_some_and(|peers| peers.contains(child))
        }).count()
    }

    /// Move this receiver and its downstream branches behind a relay.
    pub fn through_relay(
        &self,
        viewer: Uuid,
        helper: Uuid,
        connected: &BTreeSet<Uuid>,
        helpers: &BTreeMap<Uuid, Uuid>,
        limits: &RelayLimits,
    ) -> Option<BTreeMap<Uuid, Uuid>> {
        // The source's own page can carry other viewers. Once it receives from
        // its helper, moving its children is a separate switch rooted at each child.
        if self.parents.get(&viewer) == Some(&helper)
            || !connected.contains(&viewer)
            || !connected.contains(&helper)
            || self
                .failed_parents
                .get(&viewer)
                .is_some_and(|parents| parents.contains_key(&helper))
        {
            return None;
        }
        let mut candidate = self.clone();
        candidate.parents.remove(&viewer);
        if helper != self.source && !candidate.subtree(self.source).contains(&helper) {
            candidate.parents.remove(&helper);
            let parent =
                candidate.candidate_parent_where(helper, connected, helpers, limits, |_| true)?;
            candidate.parents.insert(helper, parent);
        }
        for (child, parent) in &mut candidate.parents {
            if *parent == viewer && *child != helper {
                *parent = helper;
            }
        }
        candidate.parents.insert(viewer, helper);
        // Each installed node must still have one acyclic path to the source.
        for child in candidate.parents.keys() {
            let mut seen = BTreeSet::new();
            let mut current = *child;
            while current != self.source {
                if !seen.insert(current) {
                    return None;
                }
                current = *candidate.parents.get(&current)?;
            }
        }
        if candidate.parents == self.parents
            || candidate.parents.iter().any(|(&child, &parent)| !limits.permits(self.source, parent, child))
            || candidate.parents.iter().any(|(&child, &parent)| {
                candidate.is_display(parent, helpers, limits)
                    || limits.output_limit(limits.output(self.source, parent, child, candidate.parents.get(&parent).copied()), parent).is_some_and(|limit|
                        candidate.output_count(parent, None, limits)
                            > self.output_count(parent, None, limits).max(limit))
            })
        {
            return None;
        }
        Some(candidate.parents)
    }

    pub fn reject_parent(&mut self, child: Uuid, parent: Uuid) {
        self.reject_path(child, parent, (parent, child), None);
    }

    pub(crate) fn exclude_pairs(&mut self, unavailable: &BTreeSet<(Uuid, Uuid)>) {
        for &(a, b) in unavailable {
            self.reject_parent(a, b);
            self.reject_parent(b, a);
        }
    }

    pub fn reject_path(&mut self, child: Uuid, parent: Uuid, edge: (Uuid, Uuid), capacity: Option<CapacityRefusal>) {
        self.failed_parents.entry(child).or_default().insert(parent, RejectedPath { edge, capacity });
    }

    pub(crate) fn retry_capacity(&mut self, retry: impl Fn(&mut CapacityRefusal) -> bool) {
        self.failed_parents.retain(|_, parents| {
            parents.retain(|_, path| !path.capacity.as_mut().is_some_and(&retry));
            !parents.is_empty()
        });
    }

    pub fn retain_refusals(&mut self, neighbors: &BTreeMap<Uuid, BTreeSet<Uuid>>) {
        self.failed_parents.retain(|_, parents| {
            parents.retain(|_, path| {
                let (sender, receiver) = path.edge;
                neighbors.get(&sender).is_some_and(|peers| peers.contains(&receiver))
            });
            !parents.is_empty()
        });
    }

    pub(crate) fn retry_edge(&mut self, viewer: Uuid, sender: Uuid) {
        if let Some(parents) = self.failed_parents.get_mut(&viewer) {
            parents.remove(&sender);
            if parents.is_empty() {
                self.failed_parents.remove(&viewer);
            }
        }
    }

    pub fn retry_parent(&mut self, parent: Uuid) {
        self.failed_parents.retain(|_, parents| {
            parents.retain(|&candidate, path| path.capacity.map_or(candidate, |r| r.sender) != parent);
            !parents.is_empty()
        });
    }

    // Credit the one origin slot this branch will release before checking
    // the new output. No other viewer may depend on either leg.
    pub(crate) fn replace_cold_relay(&mut self, relay: Uuid, viewer: Uuid, limits: &RelayLimits) -> bool {
        if self.parents.get(&viewer) != Some(&relay) || self.parents.get(&relay) != Some(&self.source)
            || self.readiness(relay).is_some() || self.readiness(viewer).is_some()
            || self.parents.iter().any(|(&child, &parent)| parent == viewer || parent == relay && child != viewer)
        {
            return false;
        }
        self.parents.remove(&relay);
        if !self.allowed_branch(self.source, viewer, limits) {
            self.parents.insert(relay, self.source);
            return false;
        }
        self.parents.insert(viewer, self.source);
        true
    }

    pub fn within_capacity(&self, limits: &RelayLimits) -> bool {
        self.parents
            .iter()
            .all(|(child, parent)| self.admitted_output(*parent, *child, limits))
    }

    pub fn mark_ready(&mut self, child: Uuid, parent: Uuid, proof: Readiness) -> bool {
        if self.parents.get(&child) != Some(&parent) {
            return false;
        }
        if self
            .ready
            .get(&child)
            .is_some_and(|current| *current >= proof)
        {
            return false;
        }
        self.ready.insert(child, proof);
        true
    }

    pub fn needs_repair(&self, requested: &BTreeSet<Uuid>, connected: &BTreeSet<Uuid>) -> bool {
        connected.contains(&self.source)
            && requested.iter().any(|child| {
                *child != self.source
                    && connected.contains(child)
                    && !self.parents.contains_key(child)
            })
            && self.failed_parents.iter().any(|(child, parents)| {
                !self.parents.contains_key(child)
                    && connected.contains(child)
                    && parents.keys().any(|parent| connected.contains(parent))
            })
    }

    pub fn retry_required(&mut self, requested: &BTreeSet<Uuid>, connected: &BTreeSet<Uuid>) {
        if !self.needs_repair(requested, connected) {
            return;
        }
        // Detached transit can block a required path too. Keep every installed
        // parent's failure memory, including a healthy relay's failed shortcut.
        self.failed_parents.retain(|child, parents| {
            if !self.parents.contains_key(child) && connected.contains(child) {
                parents.retain(|parent, _| !connected.contains(parent));
            }
            !parents.is_empty()
        });
    }

    pub(crate) fn branches(&self) -> Branches<'_> {
        Branches { plan: self, children: Default::default(), ready: Default::default() }
    }
}

// One read-only walk of one plan. Keep the ready BFS separate from branch priority.
pub(crate) struct Branches<'a> {
    plan: &'a Plan,
    children: std::cell::OnceCell<Children>,
    ready: std::cell::OnceCell<Vec<Uuid>>,
}

impl Branches<'_> {
    fn children(&self) -> &Children {
        self.children.get_or_init(|| self.plan.children())
    }

    pub(crate) fn subtree(&self, root: Uuid) -> Vec<Uuid> {
        self.children().subtree(root)
    }

    /// Placed receivers in the order an optional move is offered: shallow
    /// first, and branch roots before leaves, since moving a branch benefits
    /// its descendants without spending another output.
    pub fn branches_first(&self) -> Vec<Uuid> {
        let children = self.children();
        let mut placed = children.subtree(self.plan.source);
        placed.sort_by_cached_key(|child| children.is_leaf(*child));
        placed
    }

    /// The best admitted parent that would place `child`'s proven branch
    /// strictly nearer the source than its present parent does.
    pub fn nearer_parent(
        &self,
        child: Uuid,
        connected: &BTreeSet<Uuid>,
        helpers: &BTreeMap<Uuid, Uuid>,
        limits: &RelayLimits,
        allowed: impl Fn(Uuid) -> bool,
    ) -> Option<Uuid> {
        let plan = self.plan;
        let hops = |node: Uuid| {
            std::iter::successors(Some(node), |node| plan.parents.get(node).copied()).count()
        };
        let present = hops(*plan.parents.get(&child)?);
        if present == 1 || !plan.ready.contains_key(&child) || plan.is_display(child, helpers, limits)
            || child == plan.source || !connected.contains(&plan.source) || !connected.contains(&child)
        {
            return None;
        }
        // A strictly shallower prefix cannot include the moving child or its descendants.
        let ready = self.ready.get_or_init(|| {
            self.children().subtree_where(plan.source, |id| plan.ready.contains_key(&id))
        });
        let end = ready.partition_point(|&id| hops(id) < present);
        plan.best_parent(child, connected, helpers, limits, ready[..end].iter().copied().filter(|&parent| {
            allowed(parent) && (!plan.path_uses_fallback(parent, limits.fallback)
                || plan.path_uses_fallback(child, limits.fallback))
        }))
    }
}

impl Plan {
    fn children(&self) -> Children {
        Self::index_children(&self.parents)
    }

    pub(crate) fn ordered_receivers(source: Uuid, parents: &BTreeMap<Uuid, Uuid>) -> impl Iterator<Item = Uuid> {
        Self::index_children(parents).subtree(source).into_iter().skip(1)
    }

    fn index_children(parents: &BTreeMap<Uuid, Uuid>) -> Children {
        // Preserve the UUID order of siblings in the child-to-parent map.
        let mut edges: Vec<_> = parents.iter().map(|(&child, &parent)| (parent, child)).collect();
        edges.sort_unstable();
        Children(edges)
    }

    pub fn subtree(&self, root: Uuid) -> Vec<Uuid> {
        let mut nodes = vec![root];
        let mut index = 0;
        while index < nodes.len() {
            let parent = nodes[index];
            nodes.extend(
                self.parents
                    .iter()
                    .filter_map(|(child, upstream)| (*upstream == parent).then_some(*child)),
            );
            index += 1;
        }
        nodes
    }

    pub fn readiness(&self, child: Uuid) -> Option<Readiness> {
        self.ready.get(&child).copied()
    }

    pub fn forget_ready(&mut self, child: Uuid) {
        self.ready.remove(&child);
    }

    pub fn adopt_branch(&mut self, proof: impl IntoIterator<Item = (Uuid, Uuid, Readiness)>) {
        for (child, parent, ready) in proof {
            self.parents.insert(child, parent);
            self.ready.insert(child, ready);
        }
    }

    pub fn preparing_edges(&self) -> impl Iterator<Item = (Uuid, Uuid)> + '_ {
        self.parents.iter().filter_map(|(child, parent)| {
            (!self.ready.contains_key(child)
                && (*parent == self.source || self.ready.contains_key(parent)))
            .then_some((*parent, *child))
        })
    }

    // Only the expired frontier edges refused delivery. Their descendants were waiting for input.
    pub(crate) fn fail_preparations(&mut self, mut expired: Vec<Uuid>) -> Vec<Uuid> {
        let children = self.children();
        for &receiver in &expired {
            self.reject_parent(receiver, self.parents[&receiver]);
        }
        let mut index = 0;
        while index < expired.len() {
            let receiver = expired[index];
            if self.parents.remove(&receiver).is_some() {
                self.ready.remove(&receiver);
                expired.extend(children.of(receiver));
            }
            index += 1;
        }
        expired
    }

    pub fn failed(&mut self, first: Uuid, second: Uuid) {
        let child = if self.parents.get(&first) == Some(&second) {
            Some(first)
        } else if self.parents.get(&second) == Some(&first) {
            Some(second)
        } else {
            None
        };
        if let Some(child) = child {
            self.reject_parent(child, self.parents[&child]);
            self.detach(child);
        }
    }

    pub fn failed_pair(&mut self, first: Uuid, second: Uuid) {
        // Physical admission belongs to TransportBook. Retire this instance's
        // media refusal and proof; a confirmed replacement may carry new media.
        self.failed_parents.retain(|_, parents| {
            parents.retain(|_, path| path.edge != (first, second) && path.edge != (second, first));
            !parents.is_empty()
        });
        for (child, parent) in [(first, second), (second, first)] {
            if self.parents.get(&child) == Some(&parent) {
                self.detach(child);
            }
        }
    }

    pub(crate) fn detach(&mut self, child: Uuid) {
        let mut pending = vec![child];
        while let Some(current) = pending.pop() {
            pending.extend(
                self.parents
                    .iter()
                    .filter_map(|(next, parent)| (*parent == current).then_some(*next)),
            );
            self.parents.remove(&current);
            self.ready.remove(&current);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_missing_incumbent_edge_uses_its_own_slot_without_freeing_it_for_a_new_viewer() {
        for (incumbent, waiting) in [(2, 3), (3, 2)] {
            let mut plan = Plan::new(id(1));
            plan.parents.insert(id(incumbent), id(1));
            let mut out = Vec::new();
            plan.delivery_frontiers(
                &set(&[waiting]), &confirmed_neighbors(&[(2, 3)]), &set(&[2, 3]),
                &BTreeMap::new(), &RelayLimits { source_direct_limit: Some(1), ..Default::default() },
                &mut out,
            );
            assert_eq!(out.len(), 1);
            assert_eq!(out[0].crossings().collect::<Vec<_>>(), [(id(1), id(incumbent), false)]);
        }
    }

    #[test]
    fn room_frontiers_can_propose_a_missing_middle_or_first_hop() {
        let id = Uuid::from_u128;
        let mut plan = Plan::new(id(1));
        plan.reject_parent(id(4), id(5));
        plan.reject_parent(id(3), id(2));
        let mut links = confirmed_neighbors(&[(1, 2), (2, 3), (3, 4), (4, 5), (1, 5)]);
        let relays = set(&[1, 2, 3, 4, 5]);
        let receivers = set(&[4]);
        let mut out = Vec::new();
        plan.delivery_frontiers(
            &receivers,
            &links,
            &relays,
            &Default::default(),
            &Default::default(),
            &mut out,
        );
        let choices: BTreeSet<_> = out[0].candidates(id(4)).collect();
        assert!(choices.contains(&(id(5), id(3))) && choices.contains(&(id(1), id(3))));
        assert_eq!(out[0].before.get(&id(5)), Some(&id(1)));
        assert_eq!(out[0].confirmed_tails(|_, _| true).tail(id(4)).get(&id(3)), Some(&id(4)));
        links.entry(id(5)).or_default().insert(id(3));
        links.entry(id(3)).or_default().insert(id(5));
        let parents = plan.activity_parents(
            &receivers,
            &links,
            &links,
            &relays,
            &Default::default(),
            &Default::default(),
            &[],
        );
        assert_eq!(parents.get(&id(4)), Some(&id(3)));
        assert_eq!(parents.get(&id(3)), Some(&id(5)));
    }

    #[test]
    fn retained_proof_on_a_shared_prefix_cannot_admit_an_unready_sibling() {
        let mut plan = Plan::new(id(1));
        plan.adopt_branch([(id(2), id(1), Readiness::Forwardable), (id(3), id(2), Readiness::Decoded)]);
        plan.parents.insert(id(4), id(2));
        let neighbors = confirmed_neighbors(&[(2, 3), (2, 4)]);
        let retained = |plan: &Plan| plan.activity_parents(&set(&[3, 4]), &neighbors, &neighbors,
            &set(&[2]), &RelayLimits::default(), &BTreeMap::new(), &[id(3), id(4)]);
        // 3 can keep 1 -> 2 on proof alone. 4 still needs confirmation back to 1.
        assert_eq!(retained(&plan), [(id(2), id(1)), (id(3), id(2))].into());
        plan.mark_ready(id(4), id(2), Readiness::Decoded);
        assert_eq!(retained(&plan), plan.parents);
    }

    #[test]
    fn retained_byte_carriage_is_internal_only_while_the_linked_peer_receives() {
        let selected = [(id(2), id(1)), (id(3), id(2)), (id(4), id(3))].into();
        let helpers = [(id(3), id(2))].into();
        let retained = |receivers: &BTreeSet<Uuid>| {
            let limits = RelayLimits { overrides: [(id(2), 0)].into(), ..Default::default() }
                .for_activity(&helpers, receivers);
            activity_parents(id(1), receivers, &selected, &BTreeMap::new(), &set(&[2, 3]),
                &limits, &BTreeSet::new())
        };
        // Bytes have no screen display map. 2 -> 3 is still a local delivery to 3.
        assert_eq!(retained(&set(&[3, 4])), selected);
        assert!(retained(&set(&[4])).is_empty());
        assert!(retained(&BTreeSet::new()).is_empty());
    }

    #[test]
    fn activity_parents_keep_live_inputs_without_extending_an_unconfirmed_prefix() {
        let (source, relay, live, pending, new) = (id(1), id(2), id(3), id(4), id(5));
        // The source-to-relay transport is absent from the fresh signaling snapshot.
        let mut neighbors: BTreeMap<Uuid, BTreeSet<Uuid>> = [
            (relay, [live, pending, new].into()),
            (live, [relay].into()),
            (pending, [relay].into()),
            (new, [relay].into()),
        ]
        .into();
        let mut plan = Plan::new(source);
        let granted: BTreeMap<_, _> = [(relay, source), (live, relay)].into();
        plan.parents = granted.clone();
        plan.parents.insert(pending, relay);
        plan.mark_ready(relay, source, Readiness::Forwardable);
        plan.mark_ready(live, relay, Readiness::Decoded);
        let receivers = [live, pending, new].into();
        let relays = [relay].into();
        let limits = RelayLimits {
            default: Some(3),
            ..Default::default()
        };
        let media = |graph: &_| {
            plan.activity_parents(&receivers, graph, graph, &relays, &limits, &BTreeMap::new(), &[])
        };
        let bytes = |graph: &_, grants: &_, relays: &_| {
            activity_parents(
                source,
                &receivers,
                grants,
                graph,
                relays,
                &limits,
                &BTreeSet::new(),
            )
        };
        assert_eq!(media(&neighbors), granted);
        assert_eq!(bytes(&neighbors, &granted, &relays), granted);
        assert!(bytes(&neighbors, &BTreeMap::new(), &relays).is_empty());
        assert!(bytes(&neighbors, &granted, &BTreeSet::new()).is_empty());

        neighbors.insert(source, [relay].into());
        neighbors.get_mut(&relay).unwrap().insert(source);
        let restored = [
            (relay, source),
            (live, relay),
            (pending, relay),
            (new, relay),
        ]
        .into();
        assert_eq!(media(&neighbors), restored);
        assert_eq!(bytes(&neighbors, &granted, &relays), restored);
    }

    #[test]
    fn activity_parents_honor_publication_order_proof_failures_and_display_outputs() {
        let (s, a, b) = (id(1), id(2), id(3));
        let neighbors = [(s, [a, b].into()), (a, [s].into()), (b, [s].into())].into();
        let mut plan = Plan::new(s);
        let receivers = [a, b].into();
        let query = |plan: &Plan, helpers: &_| {
            plan.activity_parents(
                &receivers,
                &neighbors,
                &neighbors,
                &BTreeSet::new(),
                &RelayLimits {
                    source_direct_limit: Some(1),
                    ..Default::default()
                }.for_activity(helpers, &receivers),
                helpers,
                &[b, a],
            )
        };
        assert_eq!(query(&plan, &BTreeMap::new()), [(b, s)].into());
        let display = [(a, s)].into();
        assert_eq!(query(&plan, &display), [(a, s), (b, s)].into());
        plan.reject_parent(b, s);
        assert_eq!(query(&plan, &display), [(a, s)].into());
    }

    #[test]
    fn activity_parents_keep_voice_chain_while_file_uses_new_direct_pair() {
        let (a, b, c) = (id(1), id(2), id(3));
        let mut neighbors: BTreeMap<_, BTreeSet<_>> =
            [(a, [b].into()), (b, [a, c].into()), (c, [b].into())].into();
        let limits = RelayLimits::default();
        let select_voice = |neighbors: &_, selected: &_| {
            activity_parents(
                a,
                &[c].into(),
                selected,
                neighbors,
                &[b].into(),
                &limits,
                &BTreeSet::new(),
            )
        };
        let voice = select_voice(&neighbors, &BTreeMap::new());
        assert_eq!(voice, [(b, a), (c, b)].into());

        neighbors.get_mut(&a).unwrap().insert(c);
        neighbors.get_mut(&c).unwrap().insert(a);
        let file = activity_parents(
            c,
            &[a].into(),
            &BTreeMap::new(),
            &neighbors,
            &[b].into(),
            &limits,
            &[(b, a)].into(),
        );
        assert_eq!(file, [(a, c)].into());
        assert_eq!(select_voice(&neighbors, &voice), voice);
    }

    #[test]
    fn activity_parents_respect_withdrawn_or_unavailable_outputs_and_preserve_other_receivers() {
        let (source, relay, a, b) = (id(1), id(2), id(3), id(4));
        let neighbors = [
            (source, [relay, a].into()),
            (relay, [source, a, b].into()),
            (a, [source, relay].into()),
            (b, [relay].into()),
        ]
        .into();
        let limits = RelayLimits::default();
        let selected = [(relay, source), (a, relay), (b, relay)].into();
        let choose = |selected: &_, relays: &_, limits: &_, refused: &_| {
            activity_parents(
                source,
                &[a, b].into(),
                selected,
                &neighbors,
                relays,
                limits,
                refused,
            )
        };
        assert_eq!(
            choose(&selected, &[relay].into(), &limits, &[(relay, a)].into()),
            [(a, source), (relay, source), (b, relay)].into()
        );
        assert_eq!(
            choose(&selected, &BTreeSet::new(), &limits, &BTreeSet::new()),
            [(a, source)].into()
        );
        let at_limit = RelayLimits {
            default: Some(2),
            shared: [(relay, [a, id(5)].into())].into(),
            ..limits
        };
        assert_eq!(
            choose(&selected, &[relay].into(), &at_limit, &BTreeSet::new()),
            [(a, relay), (relay, source)].into()
        );
        let cycle = [(b, relay), (relay, b)].into();
        assert_eq!(
            choose(
                &cycle,
                &[relay, b].into(),
                &RelayLimits::default(),
                &BTreeSet::new()
            ),
            [(a, source), (b, relay), (relay, source)].into()
        );
    }
    #[test]
    fn confirmed_viewer_reuses_slot_released_by_unconfirmed_input() {
        let id = Uuid::from_u128;
        let (source, exclusive, shared, viewer) = (id(1), id(2), id(3), id(4));
        let order = [exclusive, shared, viewer];
        let neighbors = [
            (source, [shared, viewer].into()),
            (shared, [source].into()),
            (viewer, [source].into()),
        ]
        .into();
        let mut plan = Plan::new(source);
        plan.parents.extend([(exclusive, source), (shared, source)]);
        let limits = RelayLimits {
            source_direct_limit: Some(2),
            shared: [(source, [shared].into())].into(),
            ..Default::default()
        };
        plan.parents = plan.activity_parents(
            &order.into(),
            &neighbors,
            &neighbors,
            &BTreeSet::new(),
            &limits,
            &BTreeMap::new(),
            &order,
        );
        assert_eq!(plan.parents, [(viewer, source), (shared, source)].into());
    }

    #[test]
    fn confirmed_relay_serves_new_viewer_without_displacing_pending_direct_slot() {
        let id = Uuid::from_u128;
        let (source, pending, relay, viewer) = (id(1), id(2), id(3), id(4));
        let order = [pending, relay, viewer];
        let neighbors = [
            (source, [pending, relay, viewer].into()),
            (pending, [source].into()),
            (relay, [source, viewer].into()),
            (viewer, [source, relay].into()),
        ]
        .into();
        let limits = RelayLimits {
            source_direct_limit: Some(2),
            default: Some(1),
            ..Default::default()
        };
        let mut plan = Plan::new(source);
        plan.parents.extend([(pending, source), (relay, source)]);
        plan.ready.insert(relay, Readiness::Decoded);

        plan.parents = plan.activity_parents(
            &order.into(),
            &neighbors,
            &neighbors,
            &[relay].into(),
            &limits,
            &BTreeMap::new(),
            &order,
        );

        assert_eq!(plan.parents.get(&pending), Some(&source));
        assert!(!plan.ready.contains_key(&pending));
        assert_eq!(plan.parents.get(&relay), Some(&source));
        assert!(matches!(plan.ready.get(&relay), Some(Readiness::Decoded)));
        assert_eq!(plan.parents.get(&viewer), Some(&relay));
        assert_eq!(
            plan.parents
                .values()
                .filter(|&&parent| parent == source)
                .count(),
            2
        );
        assert_eq!(
            plan.parents
                .values()
                .filter(|&&parent| parent == relay)
                .count(),
            1
        );
    }

    #[test]
    fn confirmed_chain_reuses_a_publishers_edge_to_the_only_leaf() {
        let neighbors = [
            (id(0), set(&[1, 2, 3])),
            (id(1), set(&[0, 2, 3, 4])),
            (id(2), set(&[0, 1, 3])),
            (id(3), set(&[0, 1, 2])),
            (id(4), set(&[1])),
        ]
        .into();
        let limits = RelayLimits {
            default: Some(1),
            shared: [(id(1), set(&[4]))].into(),
            ..Default::default()
        };
        let mut plan = Plan::new(id(0));
        let demand = ScreenDemand {
            order: &[id(1), id(2), id(3), id(4)],
            neighbors: &neighbors,
            relays: &set(&[1, 2, 3]),
        };
        plan.extend_confirmed(&demand, &BTreeMap::new(), &limits);
        assert_eq!(plan.parents.len(), 4);
        assert_eq!(plan.parents[&id(4)], id(1));
    }

    #[test]
    fn nearer_search_keeps_breadth_first_ties_and_per_viewer_refusals() {
        let mut plan = Plan::new(id(0));
        plan.adopt_branch([(1, 0), (2, 0), (3, 0), (8, 1), (7, 2), (4, 3), (5, 4), (6, 5), (9, 5)]
            .map(|(child, parent)| (id(child), id(parent), Readiness::Decoded)));
        let connected = (0..=9).map(id).collect();
        let helpers = BTreeMap::new();
        let limits = RelayLimits::default();
        let allowed = |parent| parent == id(7) || parent == id(8);
        plan.reject_parent(id(9), id(8));
        {
            let branches = plan.branches();
            // The path through 1 precedes 2 even though 8 sorts after 7.
            assert_eq!(branches.nearer_parent(id(6), &connected, &helpers, &limits, allowed), Some(id(8)));
            assert_eq!(branches.nearer_parent(id(9), &connected, &helpers, &limits, allowed), Some(id(7)));
        }
        assert_eq!(plan.branches().nearer_parent(id(6), &connected, &helpers, &limits, |p| p == id(0)), Some(id(0)));
        let mut missing = connected.clone();
        missing.remove(&id(0));
        assert_eq!(plan.branches().nearer_parent(id(6), &missing, &helpers, &limits, allowed), None);
        plan.forget_ready(id(1));
        assert_eq!(plan.branches().nearer_parent(id(6), &connected, &helpers, &limits, allowed), Some(id(7)));
    }

    #[test]
    fn full_tree_traversal_keeps_branch_order_and_skips_detached_receivers() {
        let mut plan = Plan::new(id(0));
        plan.parents = [(3, 0), (1, 0), (2, 0), (4, 3), (5, 2), (6, 5), (8, 7)]
            .map(|(child, parent)| (id(child), id(parent))).into();
        let children = plan.children();
        for root in 0..=8 {
            assert_eq!(children.subtree(id(root)), plan.subtree(id(root)));
        }
        // Branches before leaves, breadth first within each group.
        assert_eq!(plan.branches().branches_first(), [0, 2, 3, 5, 1, 4, 6].map(id));
    }

    #[test]
    fn confirmed_chain_uses_an_interior_viewer_before_the_only_leaf() {
        let graph = confirmed_neighbors(&[(0, 1), (0, 2), (1, 2), (1, 3), (1, 4), (2, 4)]);
        let viewers = set(&[1, 2, 3, 4]);
        let order = [1, 2, 3, 4].map(id);
        let helpers = BTreeMap::new();
        let limits = RelayLimits {
            default: Some(1),
            source_direct_limit: Some(1),
            ..Default::default()
        }.for_activity(&helpers, &viewers);
        let choose = |plan: &Plan, limits: &RelayLimits| {
            plan.activity_parents(&viewers, &graph, &graph, &viewers, limits, &helpers, &order)
        };
        let mut plan = Plan::new(id(0));
        let complete: BTreeMap<_, _> = [(id(2), id(0)), (id(4), id(2)), (id(1), id(4)), (id(3), id(1))].into();
        assert_eq!(choose(&plan, &limits), complete);

        let mut busy = limits.clone();
        busy.shared.insert(id(4), set(&[5]));
        assert_eq!(choose(&plan, &busy).len(), 3);
        plan.reject_parent(id(1), id(4));
        assert_eq!(choose(&plan, &limits).len(), 3);
        plan.retry_parent(id(4));

        // A decoded prefix stays in place even when a different cold start covers more viewers.
        plan.parents = [(id(2), id(0)), (id(1), id(2)), (id(3), id(1))].into();
        for (child, parent) in [(2, 0), (1, 2), (3, 1)] {
            assert!(plan.mark_ready(id(child), id(parent), Readiness::Decoded));
        }
        assert_eq!(choose(&plan, &limits), plan.parents);
    }

    #[test]
    fn confirmed_routes_on_five_nodes_match_simple_path_bounds() {
        // With one output per endpoint, any rooted delivery tree is a simple path.
        fn longest_path(graph: &BTreeMap<Uuid, BTreeSet<Uuid>>, path: &mut Vec<Uuid>) -> usize {
            let mut best = path.len() - 1;
            for next in &graph[path.last().unwrap()] {
                if !path.contains(next) {
                    path.push(*next);
                    best = best.max(longest_path(graph, path));
                    path.pop();
                }
            }
            best
        }

        let nodes = [0, 1, 2, 3, 4].map(Uuid::from_u128);
        let source = nodes[0];
        let viewers = &nodes[1..];
        let relays = viewers.iter().copied().collect();
        let limits = RelayLimits {
            default: Some(1),
            source_direct_limit: Some(1),
            ..Default::default()
        };
        let edges: Vec<_> = nodes
            .iter()
            .enumerate()
            .flat_map(|(i, &a)| nodes[i + 1..].iter().map(move |&b| (a, b)))
            .collect();
        let graph_count = 1 << edges.len();
        for mask in 0..graph_count {
            let mut graph: BTreeMap<_, _> = nodes.map(|id| (id, BTreeSet::new())).into();
            for (bit, &(a, b)) in edges.iter().enumerate() {
                if mask & (1 << bit) != 0 {
                    graph.get_mut(&a).unwrap().insert(b);
                    graph.get_mut(&b).unwrap().insert(a);
                }
            }
            let demand = ScreenDemand {
                order: viewers,
                neighbors: &graph,
                relays: &relays,
            };
            let mut plan = Plan::new(source);
            plan.extend_confirmed(&demand, &BTreeMap::new(), &limits);

            assert!(!plan.parents.contains_key(&source), "graph {mask}");
            let mut senders = BTreeSet::new();
            for (&child, &parent) in &plan.parents {
                assert!(
                    graph[&parent].contains(&child),
                    "unconfirmed edge in graph {mask}"
                );
                assert!(senders.insert(parent), "multiple outputs in graph {mask}");
                let mut seen = BTreeSet::new();
                let mut node = child;
                while node != source {
                    assert!(seen.insert(node), "cycle in graph {mask}");
                    node = *plan
                        .parents
                        .get(&node)
                        .expect("route must reach the source");
                }
            }
            // An eligible neighbor of the free tail could be served by one more hop.
            let tail = std::iter::once(&source)
                .chain(plan.parents.keys())
                .find(|node| !senders.contains(*node))
                .expect("a finite path has a tail");
            assert!(
                graph[tail]
                    .iter()
                    .all(|neighbor| *neighbor == source || plan.parents.contains_key(neighbor)),
                "unserved neighbor of the free tail in graph {mask}"
            );
            let optimum = longest_path(&graph, &mut vec![source]);
            assert_eq!(plan.parents.len(), optimum, "graph {mask}");
        }
    }

    #[test]
    fn installed_senders_break_load_ties_in_tree_order_and_spend_each_slot_once() {
        let graph = confirmed_neighbors(&[
            (0, 1), (0, 2), (1, 4), (2, 3),
            (3, 5), (4, 5), (3, 6), (4, 6), (3, 7), (1, 8),
        ]);
        let order = [5, 6, 7, 8].map(id);
        let relays = set(&[1, 2, 3, 4]);
        let demand = ScreenDemand { order: &order, neighbors: &graph, relays: &relays };
        let limits = RelayLimits { default: Some(2), overrides: [(id(3), 1), (id(4), 1)].into(), ..Default::default() };
        let mut plan = Plan::new(id(0));
        plan.parents = [(id(1), id(0)), (id(2), id(0)), (id(4), id(1)), (id(3), id(2))].into();
        plan.extend_confirmed(&demand, &BTreeMap::new(), &limits);

        // 0 -> 1 -> 4 precedes 0 -> 2 -> 3 despite the smaller UUID of 3.
        assert_eq!(plan.parents[&id(5)], id(4));
        assert_eq!(plan.parents[&id(6)], id(3));
        // Both outputs are spent. Missing 7 must still leave 8 reachable.
        assert!(!plan.parents.contains_key(&id(7)));
        assert_eq!(plan.parents[&id(8)], id(1));
        assert!(plan.within_capacity(&limits));
    }

    #[test]
    fn one_output_cold_walk_covers_more_without_trading_away_a_viewer() {
        let limits = RelayLimits { default: Some(1), source_direct_limit: Some(1), ..Default::default() };
        for (edges, expected) in [
            (vec![(0, 1), (0, 4), (1, 2), (1, 3), (1, 5), (2, 3), (2, 4)], vec![0, 4, 2, 3, 1, 5]),
            (vec![(0, 1), (0, 5), (1, 2), (1, 4), (1, 6), (2, 3), (2, 5), (3, 4)], vec![0, 5, 2, 3, 4, 1, 6]),
            // 0-5-1-3-4 would serve one more by abandoning 2.
            (vec![(0, 1), (0, 5), (1, 2), (1, 3), (1, 5), (3, 4)], vec![0, 5, 1, 2]),
        ] {
            let graph = confirmed_neighbors(&edges);
            let order: Vec<_> = graph.keys().copied().filter(|&v| v != id(0)).collect();
            let relays = order.iter().copied().collect();
            let demand = ScreenDemand { order: &order, neighbors: &graph, relays: &relays };
            let mut plan = Plan::new(id(0));
            plan.extend_confirmed(&demand, &BTreeMap::new(), &limits);
            let path: BTreeMap<_, _> = expected.windows(2).map(|edge| (id(edge[1]), id(edge[0]))).collect();
            assert_eq!(plan.parents, path);
            assert!(plan.within_capacity(&limits));

            for decoded in [false, true] {
                let mut live = Plan::new(id(0));
                live.parents.insert(id(1), id(0));
                if decoded {
                    assert!(live.mark_ready(id(1), id(0), Readiness::Decoded));
                }
                live.extend_confirmed(&demand, &BTreeMap::new(), &limits);
                assert_eq!(live.parents[&id(1)], id(0));
                assert!(live.readiness(id(1)) == decoded.then_some(Readiness::Decoded));
                assert!(live.within_capacity(&limits));
            }
        }
    }

    #[test]
    fn a_cold_order_can_save_the_only_bridge_without_replacing_a_live_prefix() {
        let graph = confirmed_neighbors(&[(0, 1), (0, 3), (1, 2), (1, 3), (1, 4), (2, 3)]);
        let viewers = set(&[1, 2, 3, 4]);
        let order = [1, 2, 3, 4].map(id);
        let demand = ScreenDemand { order: &order, neighbors: &graph, relays: &viewers };
        let limits = RelayLimits { default: Some(1), ..Default::default() };
        let mut cold = Plan::new(id(0));
        cold.extend_confirmed(&demand, &BTreeMap::new(), &limits);
        assert_eq!(cold.parents, [(id(3), id(0)), (id(2), id(3)), (id(1), id(2)), (id(4), id(1))].into());

        let mut live = Plan::new(id(0));
        live.parents.insert(id(1), id(0));
        assert!(live.mark_ready(id(1), id(0), Readiness::Decoded));
        live.extend_confirmed(&demand, &BTreeMap::new(), &limits);
        assert_eq!(live.parents[&id(1)], id(0));
        assert_eq!(live.parents.len(), 3);
    }

    #[test]
    fn waiting_screen_reuses_confirmed_chain_without_disturbing_other_viewers() {
        let mut plan = Plan::new(id(1));
        let viewers = set(&[4, 5]);
        route(&mut plan, &viewers, &[(1, 2), (1, 5), (2, 3)]);
        assert_eq!(plan.parents, [(id(5), id(1))].into());
        plan.mark_ready(id(5), id(1), Readiness::Decoded);
        route(&mut plan, &viewers, &[(1, 2), (1, 5), (2, 3), (3, 4)]);
        assert_eq!(
            plan.parents,
            [
                (id(2), id(1)),
                (id(3), id(2)),
                (id(4), id(3)),
                (id(5), id(1))
            ]
            .into()
        );
        assert!(plan.readiness(id(5)) == Some(Readiness::Decoded));
        assert!(plan.readiness(id(2)).is_none());
    }
    #[test]
    fn shared_relays_are_compared_after_remaining_viewers_join() {
        let id = Uuid::from_u128;
        let mut neighbors = BTreeMap::<_, BTreeSet<_>>::new();
        for (left, right) in [
            (0, 1),
            (0, 2),
            (0, 3),
            (0, 5),
            (0, 6),
            (1, 2),
            (5, 1),
            (5, 2),
            (6, 3),
            (6, 4),
        ] {
            neighbors.entry(id(left)).or_default().insert(id(right));
            neighbors.entry(id(right)).or_default().insert(id(left));
        }
        let order = [1, 2, 3, 4].map(id);
        let screen = ScreenDemand {
            order: &order,
            neighbors: &neighbors,
            relays: &[1, 5, 6].map(id).into(),
        };
        let mut plan = Plan::new(id(0));
        plan.extend_confirmed(&screen, &BTreeMap::new(), &RelayLimits::default());
        assert!(order.iter().all(|v| plan.confirmed_path(*v, &plan.parents, &neighbors)));
    }
    #[test]
    fn the_source_and_its_direct_carrier_spend_one_origin_allowance() {
        let [source, app, related, unrelated, relay] = [1, 2, 3, 4, 5].map(id);
        let helpers = [(source, app)].into();
        let receivers = [related, unrelated].into();
        let room = RelayLimits {
            source_direct_limit: Some(1),
            overrides: [(app, 0)].into(),
            ..Default::default()
        };
        let limits = room.for_activity(&helpers, &receivers);
        let routes = |pairs| activity_parents(source, &receivers, &BTreeMap::new(),
            &confirmed_neighbors(pairs), &[app, relay].into(), &limits, &BTreeSet::new());
        let parents = routes(&[(1, 2), (2, 3), (1, 4)]);
        assert_eq!(parents.keys().filter(|peer| receivers.contains(peer)).count(), 1);
        assert_eq!(routes(&[(1, 2), (2, 3)]), [(app, source), (related, app)].into());
        assert!(routes(&[(1, 5), (5, 2), (2, 3)]).is_empty());
    }

    #[test]
    fn personal_limits_apply_only_to_relays() {
        let id = Uuid::from_u128;
        let mut limits = RelayLimits {
            activity_path: Default::default(),
            activity_scope: Default::default(),
            endpoints: None,
            fallback: None,
            shared: Default::default(),
            source_direct_limit: None,
            default: Some(2),
            overrides: [(id(1), 1), (id(2), 4), (id(3), 3)].into(),
        };
        assert_eq!(limits.output_limit(limits.output(id(2), id(1), id(4), None), id(1)), Some(1));
        assert_eq!(limits.output_limit(limits.output(id(2), id(2), id(4), None), id(2)), Some(2));
        assert_eq!(limits.output_limit(limits.output(id(2), id(3), id(4), None), id(3)), Some(3));
        for endpoint in [id(1), id(2), id(3)] {
            limits.overrides.insert(endpoint, 0);
        }
        assert_eq!(limits.output_limit(limits.output(id(2), id(1), id(4), None), id(1)), Some(0));
        assert_eq!(limits.output_limit(limits.output(id(2), id(2), id(4), None), id(2)), Some(2));
        assert_eq!(limits.output_limit(limits.output(id(2), id(3), id(4), None), id(3)), Some(0));
    }

    #[test]
    fn new_receivers_prefer_a_participant_path_to_incumbent_service_transit() {
        let (source, service, via_service, peer, receiver) = (id(1), id(2), id(3), id(5), id(6));
        let selected = [(2, 1), (3, 2), (4, 1), (5, 4)]
            .map(|(child, parent)| (id(child), id(parent)))
            .into();
        let relays = set(&[2, 3, 4, 5]);
        let requested = set(&[3, 5, 6]);
        let limits = RelayLimits {
            fallback: Some(service),
            ..Default::default()
        };
        let mut pairs = vec![(1, 2), (2, 3), (1, 4), (4, 5), (3, 6)];
        for expected in [via_service, peer] {
            if expected == peer {
                pairs.push((5, 6));
            }
            let parents = activity_parents(
                source,
                &requested,
                &selected,
                &confirmed_neighbors(&pairs),
                &relays,
                &limits,
                &BTreeSet::new(),
            );
            assert_eq!(parents[&receiver], expected);
            assert_eq!(parents[&via_service], service);
            assert_eq!(parents[&peer], id(4));
        }
    }

    #[test]
    fn a_moved_child_takes_any_ready_participant_before_the_fallback() {
        let mut plan = Plan::new(id(1));
        plan.parents = [(2, 1), (3, 1), (4, 3), (9, 3)]
            .map(|(child, parent)| (id(child), id(parent)))
            .into();
        for (child, parent) in plan.parents.clone() {
            plan.mark_ready(child, parent, Readiness::Decoded);
        }
        let connected = set(&[1, 2, 3, 4, 9]);
        let choose = |limits: &RelayLimits| {
            plan.candidate_parent_where(id(9), &connected, &BTreeMap::new(), limits, |_| true)
        };
        // Every parent may keep one output, so 9 must leave 3.
        let limits = RelayLimits { default: Some(1), ..Default::default() };
        assert_eq!(choose(&limits), Some(id(2)), "the shallower participant wins");
        let limits = RelayLimits { fallback: Some(id(2)), ..limits };
        assert_eq!(choose(&limits), Some(id(4)));
    }

    #[test]
    fn a_moved_child_prefers_a_participant_path_to_service_transit() {
        let mut plan = Plan::new(id(1));
        plan.parents = [(2, 1), (3, 2), (4, 1), (5, 4), (6, 4)]
            .map(|(child, parent)| (id(child), id(parent)))
            .into();
        for (child, parent) in plan.parents.clone() {
            plan.mark_ready(child, parent, Readiness::Decoded);
        }
        let limits = RelayLimits {
            fallback: Some(id(2)),
            source_direct_limit: Some(2),
            default: Some(1),
            ..Default::default()
        };
        let parent = plan.candidate_parent_where(
            id(6),
            &set(&[1, 2, 3, 4, 5, 6]),
            &BTreeMap::new(),
            &limits,
            |_| true,
        );
        assert_eq!(parent, Some(id(5)));
    }

    #[test]
    fn a_missed_viewer_does_not_skip_the_next_admitted_service_path() {
        let [source, app, first, next, last, service] = [0, 1, 2, 3, 4, 9].map(id);
        let viewers = set(&[2, 3, 4]);
        let helpers = [(source, app)].into();
        let graph = confirmed_neighbors(&[
            (0, 1), (0, 2), (0, 3), (0, 4), (0, 9), (1, 9), (9, 2), (9, 3), (9, 4),
        ]);
        let limits = RelayLimits {
            fallback: Some(service),
            source_direct_limit: Some(1),
            overrides: [(app, 0), (service, 1)].into(),
            ..Default::default()
        }.for_kind(TransitMode::Required).for_activity(&helpers, &viewers);
        let mut plan = Plan::new(source);
        // All direct viewer links exist but require the service. Its direct ingress
        // failed, and it refused the first viewer. The App carries the source.
        plan.reject_parent(service, source);
        plan.reject_parent(first, service);
        for (a, b) in [(next, last), (last, next)] {
            let parents = plan.activity_parents(&viewers, &graph, &graph, &set(&[1, 9]),
                &limits, &helpers, &[first, a, b]);
            // The first placement spends the only service slot. Reusing the old
            // search for b would incorrectly admit a second child.
            assert_eq!(parents, [(app, source), (service, app), (a, service)].into());
        }
    }

    #[test]
    fn one_source_output_can_supply_three_receivers_through_the_service() {
        let (source, service) = (id(1), id(9));
        let neighbors = confirmed_neighbors(&[(1, 9), (9, 2), (9, 3), (9, 4)]);
        let limits = RelayLimits { fallback: Some(service), default: Some(1), ..Default::default() };
        for mode in [TransitMode::Required, TransitMode::Auto] {
            let parents = activity_parents(source, &set(&[2, 3, 4]), &BTreeMap::new(), &neighbors,
                &[service].into(), &limits.for_kind(mode), &BTreeSet::new());
            assert_eq!(parents, [(9, 1), (2, 9), (3, 9), (4, 9)].map(|(c, p)| (id(c), id(p))).into());
        }
    }

    #[test]
    fn the_fallback_takes_a_scarce_source_slot_when_that_serves_more_receivers() {
        // Listeners 2 and 3 reach only the source and forward nothing; 4 and 5
        // reach only the service 9. The source keeps two outputs.
        let (source, service) = (id(1), id(9));
        let neighbors = confirmed_neighbors(&[(1, 2), (1, 3), (1, 9), (9, 4), (9, 5)]);
        let limits = RelayLimits { fallback: Some(service), default: Some(2), ..Default::default() };
        let parents = activity_parents(
            source,
            &set(&[2, 3, 4, 5]),
            &BTreeMap::new(),
            &neighbors,
            &[service].into(),
            &limits,
            &BTreeSet::new(),
        );
        assert_eq!(parents, [(2, 1), (9, 1), (4, 9), (5, 9)].map(|(c, p)| (id(c), id(p))).into());
    }

    #[test]
    fn assisted_branch_reuses_the_parent_slot_and_keeps_two_wan_outputs() {
        let id = Uuid::from_u128;
        let connected = (1..=7).map(id).collect();
        let helpers = BTreeMap::from([(id(2), id(6))]);
        let mut plan = Plan::new(id(1));
        plan.parents = BTreeMap::from([
            (id(2), id(1)),
            (id(3), id(1)),
            (id(4), id(2)),
            (id(5), id(2)),
        ]);
        for (child, parent) in plan.parents.clone() {
            plan.mark_ready(child, parent, Readiness::Decoded);
        }
        let candidate = plan
            .through_relay(id(2), id(6), &connected, &helpers, &Default::default())
            .unwrap();
        assert_eq!(
            candidate,
            BTreeMap::from([
                (id(2), id(6)),
                (id(3), id(1)),
                (id(4), id(6)),
                (id(5), id(6)),
                (id(6), id(1)),
            ])
        );
        plan.adopt_branch(
            candidate
                .into_iter()
                .map(|(child, parent)| (child, parent, Readiness::Decoded)),
        );
        let receivers = [id(2)].into();
        let limits = RelayLimits::default().for_activity(&helpers, &receivers);
        assert_eq!(plan.output_count(id(6), None, &limits), 2);
        assert_eq!(
            plan.parents
                .values()
                .filter(|parent| **parent == id(6))
                .count(),
            3
        );
        let requested = [2, 3, 4, 5, 7].into_iter().map(id).collect();
        let neighbors =
            confirmed_neighbors(&[(1, 3), (1, 6), (2, 6), (4, 6), (5, 6), (2, 7), (3, 7)]);
        plan.parents = plan.activity_parents(
            &requested,
            &neighbors,
            &neighbors,
            &connected,
            &RelayLimits::default(),
            &helpers,
            &[],
        );
        assert_eq!(
            plan.parents[&id(7)],
            id(3),
            "the display leaf cannot become a WAN parent"
        );
        assert!(plan
            .branches()
            .nearer_parent(id(2), &connected, &helpers, &Default::default(), |_| true)
            .is_none());
        assert!(plan
            .through_relay(id(2), id(6), &connected, &helpers, &Default::default())
            .is_none());
        let source_helper = BTreeMap::from([(id(2), id(1))]);
        let candidate = plan
            .through_relay(
                id(2),
                id(1),
                &connected,
                &source_helper,
                &Default::default(),
            )
            .unwrap();
        assert_eq!(candidate[&id(2)], id(1));
        assert!(
            !candidate.contains_key(&id(1)),
            "a Native source needs no self input"
        );
    }

    #[test]
    fn equal_depth_forwarders_share_new_branches_and_keep_selected_ones() {
        let mut pairs = vec![(1, 2), (1, 3)];
        for child in 4..=9 {
            pairs.extend([(2, child), (3, child)]);
        }
        let neighbors = confirmed_neighbors(&pairs);
        let relays = set(&[2, 3]);
        let receivers: BTreeSet<_> = (2..=9).map(id).collect();
        let choose = |selected: &BTreeMap<Uuid, Uuid>, limits: &RelayLimits| {
            activity_parents(id(1), &receivers, selected, &neighbors, &relays, limits, &BTreeSet::new())
        };
        let limits = RelayLimits::default();
        let parents = choose(&BTreeMap::new(), &limits);
        let children = |parents: &BTreeMap<Uuid, Uuid>, parent| parents.values().filter(|p| **p == id(parent)).count();
        assert_eq!((children(&parents, 1), children(&parents, 2), children(&parents, 3)), (2, 3, 3));

        let mut selected = parents;
        for child in 4..=9 {
            selected.insert(id(child), id(2));
        }
        assert_eq!(choose(&selected, &limits), selected);
        let limits = RelayLimits { overrides: [(id(2), 2)].into(), ..limits };
        let parents = choose(&BTreeMap::new(), &limits);
        assert_eq!((children(&parents, 2), children(&parents, 3)), (2, 4));
    }

    #[test]
    fn search_requires_one_complete_kind_of_prefix_evidence() {
        let mut plan = Plan::new(id(1));
        plan.adopt_branch([(id(2), id(1), Readiness::Forwardable)]);
        plan.parents.insert(id(3), id(2));
        let mut neighbors = confirmed_neighbors(&[(2, 3), (3, 4)]);
        let relays = set(&[3]);
        let search = |plan: &Plan, neighbors: &_, fallback| {
            let graph = ScreenDemand { order: &[id(4)], neighbors, relays: &relays };
            let limits = RelayLimits { fallback, ..Default::default() };
            plan.search_paths(id(4), &graph, &BTreeMap::new(), &limits).get(&id(4)).copied()
        };
        // A proof on 1 -> 2 and a confirmed pair on 2 -> 3 do not compose.
        assert_eq!(search(&plan, &neighbors, None), None);
        plan.mark_ready(id(3), id(2), Readiness::Decoded);
        assert_eq!(search(&plan, &neighbors, None), Some(id(3)));
        assert_eq!(search(&plan, &neighbors, Some(id(2))), None);
        assert_eq!(search(&plan, &neighbors, Some(id(1))), Some(id(3)));
        plan.forget_ready(id(2));
        neighbors = confirmed_neighbors(&[(1, 2), (2, 3), (3, 4)]);
        assert_eq!(search(&plan, &neighbors, None), Some(id(3)));
    }

    #[test]
    fn search_preserves_branch_order_after_deduplicating_shared_and_internal_outputs() {
        let mut plan = Plan::new(id(1));
        plan.parents = [(2, 1), (3, 1), (8, 2), (7, 3), (9, 8), (10, 8), (11, 7)]
            .map(|(child, parent)| (id(child), id(parent))).into();
        let neighbors = confirmed_neighbors(&[(1, 2), (1, 3), (2, 8), (3, 7), (7, 12), (8, 12)]);
        let helpers = [(id(10), id(8))].into();
        let receivers = set(&[9, 10, 11, 12]);
        let mut limits = RelayLimits::default().for_activity(&helpers, &receivers);
        let graph = ScreenDemand { order: &[id(12)], neighbors: &neighbors, relays: &set(&[7, 8]) };
        let search = |limits: &RelayLimits| plan.search_paths(id(12), &graph, &helpers, limits)[&id(12)];
        // Both retain one external output even though those edges are no longer confirmed.
        // 8 precedes 7 through branch 2. Its local delivery to 10 costs no slot.
        limits.shared.insert(id(8), set(&[9]));
        assert_eq!(search(&limits), id(8));
        limits.shared.insert(id(8), set(&[9, 13]));
        assert_eq!(search(&limits), id(7));
    }

    #[test]
    fn a_short_display_path_does_not_hide_a_forwarding_path() {
        let [source, helper, page, viewer, relay] = [1, 2, 3, 4, 5].map(id);
        let neighbors = confirmed_neighbors(&[(1, 2), (2, 3), (3, 4), (1, 5), (5, 3)]);
        let helpers = [(page, helper)].into();
        let viewers = [page, viewer].into();
        let limits = RelayLimits::default().for_activity(&helpers, &viewers);
        let graph = ScreenDemand { order: &[viewer, page], neighbors: &neighbors, relays: &[helper, page, relay].into() };
        let plan = Plan::new(source);
        assert_eq!(plan.search_paths(page, &graph, &helpers, &limits)[&page], helper);
        let path = plan.search_paths(viewer, &graph, &helpers, &limits);
        assert_eq!((path[&viewer], path[&page]), (page, relay));

        let only_display = confirmed_neighbors(&[(1, 2), (2, 3), (3, 4)]);
        let mut cold = Plan::new(source);
        cold.extend_confirmed(&ScreenDemand { neighbors: &only_display, ..graph }, &helpers, &limits);
        assert_eq!(cold.parents, [(helper, source), (page, helper)].into());
    }

    fn confirmed_neighbors(pairs: &[(u128, u128)]) -> BTreeMap<Uuid, BTreeSet<Uuid>> {
        let mut neighbors = BTreeMap::<Uuid, BTreeSet<Uuid>>::new();
        for &(a, b) in pairs {
            neighbors.entry(id(a)).or_default().insert(id(b));
            neighbors.entry(id(b)).or_default().insert(id(a));
        }
        neighbors
    }

    fn route(plan: &mut Plan, viewers: &BTreeSet<Uuid>, pairs: &[(u128, u128)]) {
        let neighbors = confirmed_neighbors(pairs);
        let relays = neighbors.keys().copied().collect();
        plan.parents = plan.activity_parents(
            viewers,
            &neighbors,
            &neighbors,
            &relays,
            &RelayLimits::default(),
            &BTreeMap::new(),
            &[],
        );
        plan.ready
            .retain(|child, _| plan.parents.contains_key(child));
    }

    fn id(value: u128) -> Uuid {
        Uuid::from_u128(value)
    }
    fn set(values: &[u128]) -> BTreeSet<Uuid> {
        values.iter().map(|value| id(*value)).collect()
    }

    #[test]
    fn source_fanout_then_ready_subscriber_relay_and_sticky_healthy_edges() {
        let mut plan = Plan::new(id(1));
        let requested = set(&[2, 3, 4, 5]);
        let mut edges = vec![(1, 2), (1, 3)];
        route(&mut plan, &requested, &edges);
        assert_eq!(plan.parents.len(), 2);
        assert!(plan.mark_ready(id(2), id(1), Readiness::Forwardable));
        edges.extend([(2, 4), (2, 5)]);
        route(&mut plan, &requested, &edges);
        assert_eq!(plan.parents[&id(4)], id(2));
        assert_eq!(plan.parents[&id(5)], id(2));
        route(&mut plan, &requested, &edges);
        assert_eq!(plan.parents[&id(3)], id(1));
        assert_eq!(plan.parents[&id(4)], id(2));
    }

    #[test]
    fn relay_failure_retires_descendants_only_and_does_not_mutate_another_source() {
        let mut first = Plan::new(id(1));
        let mut second = Plan::new(id(2));
        let requested = set(&[2, 3, 4, 5]);
        let mut edges = vec![(1, 2), (1, 3), (2, 3), (2, 4), (2, 5)];
        route(&mut first, &requested, &edges);
        first.mark_ready(id(2), id(1), Readiness::Forwardable);
        route(&mut first, &requested, &edges);
        route(&mut second, &set(&[1, 3]), &edges);
        let second_before = second.parents.clone();
        first.failed(id(1), id(2));
        assert_eq!(first.parents, BTreeMap::from([(id(3), id(1))]));
        first.mark_ready(id(3), id(1), Readiness::Forwardable);
        edges.extend([(3, 4), (3, 5)]);
        route(&mut first, &requested, &edges);
        assert_eq!(first.parents[&id(3)], id(1));
        assert_ne!(first.parents.get(&id(2)), Some(&id(1)));
        assert_eq!(second.parents, second_before);
    }

    #[test]
    fn unwatch_keeps_required_transit_until_its_last_downstream_leaves() {
        let mut plan = Plan::new(id(1));
        route(&mut plan, &set(&[2, 3, 4]), &[(1, 2), (1, 3), (2, 4)]);
        plan.mark_ready(id(2), id(1), Readiness::Forwardable);
        route(&mut plan, &set(&[2, 3, 4]), &[(1, 2), (1, 3), (2, 4)]);
        let before = plan.parents.clone();
        route(&mut plan, &set(&[3, 4]), &[(1, 2), (1, 3), (2, 4)]);
        assert_eq!(plan.parents, before);
        assert!(
            !plan.mark_ready(id(2), id(1), Readiness::Forwardable),
            "existing transit proof is retained"
        );
        route(&mut plan, &set(&[3]), &[(1, 2), (1, 3), (2, 4)]);
        assert!(!plan.parents.contains_key(&id(2)));
        assert!(!plan.parents.values().any(|parent| *parent == id(2)));
        assert!(!plan.mark_ready(id(2), id(1), Readiness::Forwardable));
        assert_eq!(plan.parents, BTreeMap::from([(id(3), id(1))]));
    }

    #[test]
    fn view_toggles_do_not_retry_a_failed_parent() {
        let mut plan = Plan::new(id(1));
        route(&mut plan, &set(&[2]), &[(1, 2)]);
        plan.failed(id(1), id(2));
        route(&mut plan, &set(&[]), &[(1, 2)]);
        route(&mut plan, &set(&[2]), &[(1, 2)]);
        assert!(plan.parents.is_empty());
    }

    #[test]
    fn required_repair_retains_a_healthy_relays_failed_shortcut() {
        let mut plan = Plan::new(id(1));
        let requested = set(&[2, 3]);
        route(
            &mut plan,
            &requested,
            &[(1, 2), (1, 3), (2, 3), (1, 4), (2, 4), (3, 4)],
        );
        plan.mark_ready(id(2), id(1), Readiness::Decoded);
        plan.failed(id(1), id(3));
        route(
            &mut plan,
            &requested,
            &[(1, 2), (1, 3), (2, 3), (1, 4), (2, 4), (3, 4)],
        );
        assert_eq!(plan.parents[&id(3)], id(2));
        plan.mark_ready(id(3), id(2), Readiness::Decoded);
        let requested = set(&[2, 3, 4]);
        route(
            &mut plan,
            &requested,
            &[(1, 2), (1, 3), (2, 3), (1, 4), (2, 4), (3, 4)],
        );
        while let Some(parent) = plan.parents.get(&id(4)).copied() {
            plan.failed(parent, id(4));
            route(
                &mut plan,
                &requested,
                &[(1, 2), (1, 3), (2, 3), (1, 4), (2, 4), (3, 4)],
            );
        }
        let available = set(&[1, 2, 3, 4]);
        assert!(plan.needs_repair(&requested, &available));
        plan.retry_required(&requested, &available);
        route(
            &mut plan,
            &requested,
            &[(1, 2), (1, 3), (2, 3), (1, 4), (2, 4), (3, 4)],
        );
        assert_eq!(plan.parents[&id(4)], id(1));
        assert_eq!(plan.parents[&id(3)], id(2));
        assert!(plan
            .branches()
            .nearer_parent(id(3), &available, &BTreeMap::new(), &Default::default(), |_| true)
            .is_none());
        assert!(!plan.needs_repair(&requested, &available));
    }

    #[test]
    fn healthy_unwatch_rewatch_and_ancestor_loss_do_not_mark_a_leg_failed() {
        let mut plan = Plan::new(id(1));
        route(
            &mut plan,
            &set(&[2]),
            &[(1, 2), (1, 3), (2, 4), (2, 3), (3, 4)],
        );
        plan.mark_ready(id(2), id(1), Readiness::Forwardable);
        route(
            &mut plan,
            &set(&[]),
            &[(1, 2), (1, 3), (2, 4), (2, 3), (3, 4)],
        );
        route(
            &mut plan,
            &set(&[2]),
            &[(1, 2), (1, 3), (2, 4), (2, 3), (3, 4)],
        );
        assert_eq!(plan.parents[&id(2)], id(1));

        plan.mark_ready(id(2), id(1), Readiness::Forwardable);
        route(
            &mut plan,
            &set(&[2, 3, 4]),
            &[(1, 2), (1, 3), (2, 4), (2, 3), (3, 4)],
        );
        assert_eq!(plan.parents[&id(4)], id(2));
        plan.failed(id(1), id(2));
        assert!(plan.failed_parents[&id(2)].contains_key(&id(1)));
        assert!(plan
            .failed_parents
            .get(&id(4))
            .is_none_or(BTreeMap::is_empty));
        plan.mark_ready(id(3), id(1), Readiness::Forwardable);
        route(
            &mut plan,
            &set(&[2, 3, 4]),
            &[(1, 2), (1, 3), (2, 4), (2, 3), (3, 4)],
        );
        assert_eq!(plan.parents[&id(2)], id(3));
        assert!(plan.parents.contains_key(&id(4)));
    }
    #[test]
    fn exhausted_old_parents_do_not_block_a_new_ready_candidate() {
        let mut plan = Plan::new(id(1));
        let mut edges = vec![(1, 2), (1, 3), (2, 4), (3, 4)];
        let viewers = set(&[2, 3, 4]);
        route(&mut plan, &viewers, &edges);
        for (child, parent) in plan.parents.clone() {
            plan.mark_ready(child, parent, Readiness::Forwardable);
        }
        for _ in 0..2 {
            let parent = plan.parents[&id(4)];
            plan.failed(parent, id(4));
            route(&mut plan, &viewers, &edges);
        }
        assert!(!plan.parents.contains_key(&id(4)));
        edges.extend([(3, 5), (4, 5)]);
        route(&mut plan, &set(&[2, 3, 4, 5]), &edges);
        assert_eq!(plan.parents[&id(4)], id(5));
        plan.retry_parent(id(2));
        assert!(!plan.failed_parents[&id(4)].contains_key(&id(2)));
    }
}
