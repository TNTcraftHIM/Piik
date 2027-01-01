use crate::wire::{FlowBinding, FlowState, PairInfo, UdpPreparation};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use uuid::Uuid;

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Interest {
    Idle,
    Recovering,
    Channel,
    Room,
    Spare,
    Activity,
    Delivery,
}

type PairKey = (Uuid, Uuid);

pub(crate) fn pair(a: Uuid, b: Uuid) -> PairKey {
    (a.min(b), a.max(b))
}

const REQUIRED_RETRY_MS: u64 = 5_000;

// A soft target for speculative channel links. Activity, recovery and the
// standby ring remain independent, even when all their peers are at target.
const IDLE_PEER_TARGET: usize = 12;

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Flow {
    pub id: Uuid,
    pub publication_id: Uuid,
    pub input_flow_id: Option<Uuid>,
    pub sender: Uuid,
    pub receiver: Uuid,
    pub selected: bool,
    // Refreshed from the room plan when projecting leases, never inferred by transport.
    #[serde(default, deserialize_with = "FlowState::read_proof")]
    pub proof: Option<FlowState>,
    pub presentation: bool,
}

#[derive(Clone, Default, PartialEq)]
struct Directions {
    forward: BTreeMap<Uuid, FlowBinding>,
    reverse: BTreeMap<Uuid, FlowBinding>,
    rooms: BTreeSet<String>,
}

#[derive(Clone, PartialEq)]
struct Pair {
    id: Uuid,
    flows: Directions,
    interest: Interest,
    confirmed_by: [Option<Uuid>; 2],
    disconnected_by: [Option<Uuid>; 2],
    was_confirmed: bool,
}

impl Pair {
    fn reported_disconnected(&self, from: Uuid, to: Uuid, identity: &crate::identity::Identity) -> bool {
        self.disconnected_by[usize::from(from > to)].is_some_and(|socket| {
            identity.sessions.get(&from).and_then(|s| s.connection) == Some(socket)
        })
    }

    fn live_for(&self, key: PairKey, identity: &crate::identity::Identity) -> bool {
        self.disconnected_by == [None, None] && self.confirmed_for(key, identity)
    }

    fn confirmed_for(&self, key: PairKey, identity: &crate::identity::Identity) -> bool {
        DiscoveryEdge::current(key, identity).is_some_and(|edge| {
            self.confirmed_by == [Some(edge.sockets.0), Some(edge.sockets.1)]
        })
    }

    fn recovering_for(&self, key: PairKey, identity: &crate::identity::Identity) -> bool {
        self.was_confirmed && [key.0, key.1].into_iter().all(|id|
            identity.sessions.get(&id).is_some_and(|s| s.capabilities.can_use_peer_transport))
            && !self.confirmed_for(key, identity)
    }
}

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct DiscoveryEdge {
    pub endpoints: (Uuid, Uuid),
    pub sockets: (Uuid, Uuid),
}

impl DiscoveryEdge {
    pub(crate) fn current(
        endpoints: (Uuid, Uuid),
        identity: &crate::identity::Identity,
    ) -> Option<Self> {
        let socket = |id| {
            identity
                .sessions
                .get(&id)
                .and_then(|session| session.connection)
        };
        Some(Self {
            endpoints,
            sockets: (socket(endpoints.0)?, socket(endpoints.1)?),
        })
    }
}

#[derive(Clone, PartialEq)]
struct Pending {
    edge: DiscoveryEdge,
    restoring: bool,
    optional: bool,
}

#[derive(Clone, PartialEq)]
struct Failure {
    retry_after: u64,
    was_confirmed: bool,
}

#[derive(Clone, Default, PartialEq)]
struct PairIndex {
    by_id: BTreeMap<Uuid, PairKey>,
    // The primary map already indexes the first endpoint.
    by_second: BTreeSet<PairKey>,
}

impl PairIndex {
    fn insert(&mut self, id: Uuid, (a, b): PairKey) {
        self.by_id.insert(id, (a, b));
        self.by_second.insert((b, a));
    }

    fn remove(&mut self, id: Uuid) {
        let (a, b) = self.by_id.remove(&id).unwrap();
        self.by_second.remove(&(b, a));
    }
}

/// Current physical attempts shared by flow, room and standby interests.
#[derive(Clone, Default, PartialEq)]
pub struct TransportBook {
    discovery: BTreeMap<PairKey, Pending>,
    // Keep failures while the same demand and socket generations justify them.
    rejected: BTreeMap<DiscoveryEdge, Failure>,
    next_required_retry: Option<u64>,
    pairs: BTreeMap<PairKey, Pair>,
    index: PairIndex,
}

impl TransportBook {
    pub(crate) fn pending(&self, edge: &DiscoveryEdge) -> bool {
        self.discovery
            .get(&edge.endpoints)
            .is_some_and(|pending| pending.edge == *edge)
    }

    pub(crate) fn pending_interest(&self, edge: &DiscoveryEdge) -> Option<Interest> {
        self.pending(edge).then(|| self.pairs[&edge.endpoints].interest)
    }

    pub(crate) fn pending_spare(&self, edge: &DiscoveryEdge) -> bool {
        self.pending_interest(edge) == Some(Interest::Spare)
    }

    pub(crate) fn pending_edges(&self) -> impl Iterator<Item = &DiscoveryEdge> {
        self.discovery.values().map(|pending| &pending.edge)
    }

    fn idle_attempts(&self) -> impl Iterator<Item = &DiscoveryEdge> {
        self.pending_edges().filter(|edge| self.pairs[&edge.endpoints].interest == Interest::Idle)
    }

    // Run after ordinary discovery and repair have decided which physical attempts they need.
    pub(crate) fn grow_idle(
        &mut self,
        online: &BTreeSet<Uuid>,
        components: &BTreeMap<Uuid, usize>,
        identity: &crate::identity::Identity,
        changed: &mut BTreeSet<PairKey>,
    ) {
        use std::hash::{BuildHasher, BuildHasherDefault, DefaultHasher};

        let mut free: BTreeMap<_, _> = online.iter().map(|&id| (id, (0usize, 0usize))).collect();
        for (&(a, b), pair) in &self.pairs {
            if !online.contains(&a) || !online.contains(&b) {
                continue;
            }
            if pair.live_for((a, b), identity) {
                for id in [a, b] {
                    if let Some((degree, _)) = free.get_mut(&id) {
                        *degree += 1;
                    }
                }
            } else if pair.interest != Interest::Idle {
                free.remove(&a);
                free.remove(&b);
            }
        }

        // A busy endpoint preempts speculative work. Never cancel an admitted
        // attempt just because the degree target changed while it was pending.
        let attempts: Vec<_> = self.idle_attempts().map(|edge| edge.endpoints).collect();
        for key @ (a, b) in attempts {
            if free.contains_key(&a) && free.contains_key(&b) {
                free.remove(&a);
                free.remove(&b);
            } else {
                self.release(key);
                changed.insert(key);
            }
        }
        if free.len() < 2 { return; }
        for edge in self.failures() {
            let (a, b) = edge.endpoints;
            if online.contains(&a) && online.contains(&b)
                && DiscoveryEdge::current((a, b), identity).as_ref() == Some(edge)
            {
                for id in [a, b] {
                    if let Some((_, failures)) = free.get_mut(&id) {
                        *failures += 1;
                    }
                }
            }
        }

        // Components use the root's index in the online list. Count busy
        // peers too: their confirmed links contribute to each degree.
        let mut sizes = vec![0; components.len()];
        for &root in components.values() {
            sizes[root] += 1;
        }
        // Break ties independently of the session-ordered ring. Including the
        // current degree keeps successive rounds from connecting the same cluster.
        let mut candidates = BTreeSet::new();
        for (id, (degree, failures)) in free {
            if failures >= IDLE_PEER_TARGET || (degree >= IDLE_PEER_TARGET && components.is_empty()) {
                continue;
            }
            let order = BuildHasherDefault::<DefaultHasher>::default().hash_one((id, degree));
            candidates.insert((degree, order, id, failures, components.get(&id).copied()));
        }

        // Try unused bridges first. Once a bridge fails, fill local gaps before
        // spending spare probes across the cut. A full peer can still answer one.
        enum Pass { Bridge, Local, Spare }
        let passes: &[Pass] = if components.is_empty() {
            &[Pass::Local]
        } else {
            &[Pass::Bridge, Pass::Local, Pass::Spare]
        };
        for pass in passes {
            if candidates.len() < 2 { break; }
            let mut deferred = BTreeSet::new();
            while let Some(&first @ (degree, _, a, failures, group)) = candidates.first() {
                if !matches!(pass, Pass::Bridge) && degree >= IDLE_PEER_TARGET { break; }
                candidates.pop_first();
                if (matches!(pass, Pass::Bridge) && failures != 0)
                    || (matches!(pass, Pass::Local) && group.is_some_and(|root| degree + 1 == sizes[root]))
                {
                    deferred.insert(first);
                    continue;
                }
                let mut other_group = false;
                let next = candidates.iter().find_map(|&other @ (count, _, b, failed, component)| {
                    let eligible = match pass {
                        Pass::Bridge => group != component && failed == 0,
                        Pass::Local => group == component && count < IDLE_PEER_TARGET,
                        Pass::Spare => group != component,
                    };
                    if !eligible { return None; }
                    // A blocked edge does not rule out the other endpoints in its group.
                    other_group = true;
                    let key = pair(a, b);
                    if self.has_pair(key) { return None; }
                    let edge = DiscoveryEdge::current(key, identity)?;
                    (!self.rejected(&edge)).then_some((other, edge))
                });
                if let Some((other, edge)) = next {
                    candidates.remove(&other);
                    self.insert_pair(edge.endpoints, Interest::Idle, Directions::default());
                    self.start_discovery(&edge, false);
                    changed.insert(edge.endpoints);
                } else {
                    deferred.insert(first);
                    // Only one eligible group remains in this cross-component pass.
                    if !matches!(pass, Pass::Local) && !other_group { break; }
                }
            }
            candidates.append(&mut deferred);
        }
    }

    pub(crate) fn failures(&self) -> impl Iterator<Item = &DiscoveryEdge> {
        self.rejected.keys()
    }
    pub(crate) fn retain_failures(&mut self, needed: &BTreeSet<DiscoveryEdge>) {
        self.rejected.retain(|edge, _| needed.contains(edge));
    }

    pub(crate) fn rejected(&self, edge: &DiscoveryEdge) -> bool {
        self.rejected.contains_key(edge)
    }

    pub(crate) fn retry_after(&self, edge: &DiscoveryEdge) -> Option<u64> {
        self.rejected.get(edge).map(|failure| failure.retry_after)
    }

    pub(crate) fn previously_confirmed(&self, edge: &DiscoveryEdge) -> bool {
        self.rejected
            .get(edge)
            .is_some_and(|failure| failure.was_confirmed)
            || self
                .discovery
                .get(&edge.endpoints)
                .is_some_and(|pending| pending.edge == *edge && pending.restoring)
    }

    pub(crate) fn has_pair(&self, endpoints: (Uuid, Uuid)) -> bool {
        self.pairs.contains_key(&endpoints)
    }

    pub(crate) fn admitted_pairs(&self) -> impl Iterator<Item = (Uuid, Uuid)> + '_ {
        self.pairs.keys().copied()
    }

    pub(crate) fn pairs_for(&self, endpoint: Uuid) -> impl Iterator<Item = PairKey> + '_ {
        self.endpoint_pairs(endpoint).map(|(key, _)| key)
    }

    fn endpoint_pairs(&self, endpoint: Uuid) -> impl Iterator<Item = (PairKey, &Pair)> {
        // Preserve PairKey order: smaller peers precede keys starting with this endpoint.
        let smaller = self.index.by_second
            .range((endpoint, Uuid::nil())..(endpoint, endpoint))
            .map(move |&(_, peer)| ((peer, endpoint), &self.pairs[&(peer, endpoint)]));
        smaller.chain(self.pairs_starting_at(endpoint))
    }

    fn pairs_starting_at(&self, endpoint: Uuid) -> impl Iterator<Item = (PairKey, &Pair)> {
        self.pairs.range((endpoint, Uuid::nil())..=(endpoint, Uuid::max()))
            .map(|(&key, pair)| (key, pair))
    }

    pub(crate) fn witnessed_sessions(&self, identity: &crate::identity::Identity) -> BTreeSet<Uuid> {
        self.pairs.iter().filter_map(|(&(a, b), pair)| {
            if !pair.was_confirmed {
                return None;
            }
            let (offline, side, socket) = match (identity.sessions.get(&a)?.connection,
                                                 identity.sessions.get(&b)?.connection) {
                (None, Some(socket)) => (a, 1, socket),
                (Some(socket), None) => (b, 0, socket),
                _ => return None,
            };
            (pair.confirmed_by[side] == Some(socket) && pair.disconnected_by[side] != Some(socket))
                .then_some(offline)
        }).collect()
    }

    /// Keep a proven transport available to its sessions while signaling is recovering.
    pub(crate) fn recovering_pairs(
        &self,
        identity: &crate::identity::Identity,
    ) -> BTreeSet<(Uuid, Uuid)> {
        self.pairs
            .iter()
            .filter_map(|(&key, pair)| pair.recovering_for(key, identity).then_some(key))
            .collect()
    }

    pub(crate) fn reconcile_with_standby(
        &mut self,
        flows: impl IntoIterator<Item = Flow>,
        room_grants: impl IntoIterator<Item = ((Uuid, Uuid), String)>,
        interests: &BTreeMap<DiscoveryEdge, Interest>,
        completions: &[(DiscoveryEdge, BTreeSet<(Uuid, Uuid)>)],
        required_retries: &BTreeSet<DiscoveryEdge>,
        direct_retries: &BTreeSet<DiscoveryEdge>,
        recovering: &BTreeSet<(Uuid, Uuid)>,
        now: u64,
    ) -> BTreeSet<PairKey> {
        let mut changed = BTreeSet::new();
        let mut needed = BTreeMap::<_, Directions>::new();
        for flow in flows {
            let directions = needed.entry(pair(flow.sender, flow.receiver)).or_default();
            if flow.sender < flow.receiver {
                &mut directions.forward
            } else {
                &mut directions.reverse
            }
            .insert(
                flow.id,
                FlowBinding {
                    id: flow.id,
                    publication_id: flow.publication_id,
                    input_flow_id: flow.input_flow_id,
                    selected: flow.selected,
                    presentation: flow.presentation,
                },
            );
        }
        for (pair, room) in room_grants {
            needed.entry(pair).or_default().rooms.insert(room);
        }
        self.next_required_retry = required_retries
            .iter()
            .chain(direct_retries.iter())
            .filter_map(|edge| self.retry_after(edge))
            .filter(|&deadline| deadline > now)
            .min();
        let requests: BTreeMap<_, _> = interests
            .iter()
            .filter(|(edge, &interest)| {
                let in_flight_optional = self
                    .discovery
                    .get(&edge.endpoints)
                    .is_some_and(|pending| pending.edge == **edge && pending.optional);
                if in_flight_optional {
                    return direct_retries.contains(edge)
                        || required_retries.contains(edge)
                        || interest == Interest::Activity;
                }
                self.retry_after(edge).is_none_or(|at| {
                    at <= now
                        && (required_retries.contains(edge) || direct_retries.contains(edge))
                })
            })
            .map(|(edge, &interest)| (edge.endpoints, (edge, interest)))
            .collect();
        self.pairs.retain(|key, pair| {
            let flows = needed.remove(key);
            let active = flows.is_some();
            let flows = flows.unwrap_or_default();
            if pair.flows != flows {
                pair.flows = flows;
                changed.insert(*key);
            }
            if active {
                pair.interest = Interest::Activity;
                return true;
            }
            if let Some(&(edge, interest)) = requests.get(key) {
                if pair.confirmed_by == [Some(edge.sockets.0), Some(edge.sockets.1)]
                    || self
                        .discovery
                        .get(key)
                        .is_some_and(|pending| pending.edge == *edge)
                {
                    pair.interest = interest;
                    return true;
                }
            }
            pair.interest = Interest::Recovering;
            if recovering.contains(key) {
                return true;
            }
            changed.insert(*key);
            self.index.remove(pair.id);
            false
        });
        let mut canceled_failures = Vec::new();
        self.discovery.retain(|key, pending| {
            let keep = self.pairs.contains_key(key)
                && requests
                    .get(key)
                    .is_some_and(|(edge, _)| **edge == pending.edge);
            if !keep && pending.optional {
                canceled_failures.push((
                    pending.edge.clone(),
                    Failure {
                        retry_after: now.saturating_add(REQUIRED_RETRY_MS),
                        was_confirmed: pending.restoring,
                    },
                ));
            }
            keep
        });
        for (edge, failure) in canceled_failures {
            self.rejected.entry(edge).or_insert(failure);
        }
        for (key, flows) in needed {
            self.insert_pair(key, Interest::Activity, flows);
            changed.insert(key);
        }
        let mut prefixes = BTreeMap::<_, Vec<_>>::new();
        for (edge, prefix) in completions {
            prefixes.entry(edge).or_default().push(prefix);
        }
        let mut busy: BTreeSet<_> = self
            .discovery
            .keys()
            .filter(|key| self.pairs.get(key).is_some_and(|pair| pair.interest != Interest::Idle))
            .flat_map(|&(a, b)| [a, b])
            .collect();
        // Preserve normal admission order. Optional direct retries sharing a
        // busy endpoint get their turn by oldest deadline, then by pair.
        // A spare for a still-selected stream comes after those retries.
        let mut regular = requests.values();
        let mut optional = std::collections::BinaryHeap::new();
        loop {
            let (edge, interest, deferred) = if let Some(&(edge, interest)) = regular.next() {
                if interest == Interest::Spare && !self.pending(edge) {
                    optional.push(std::cmp::Reverse((u64::MAX, edge, interest)));
                    continue;
                }
                if let Some(at) = self.retry_after(edge).filter(|_| {
                    direct_retries.contains(edge) && !required_retries.contains(edge)
                }) {
                    optional.push(std::cmp::Reverse((at, edge, interest)));
                    continue;
                }
                (edge, interest, false)
            } else if let Some(std::cmp::Reverse((_, edge, interest))) = optional.pop() {
                (edge, interest, true)
            } else {
                break;
            };
            let pending = self.pending(edge);
            if !pending
                && (self.has_pair(edge.endpoints)
                    || !matches!(
                        interest,
                        Interest::Activity | Interest::Room | Interest::Channel | Interest::Spare
                    ))
            {
                continue;
            }
            if deferred
                && (busy.contains(&edge.endpoints.0) || busy.contains(&edge.endpoints.1))
            {
                continue;
            }
            if let Some(paths) = prefixes.get(edge) {
                let mut ready = false;
                for path in paths {
                    if path.iter().all(|key| {
                        requests.get(key).is_some_and(|(edge, _)| {
                            self.pairs.get(key).is_some_and(|pair| {
                                pair.confirmed_by
                                    == [Some(edge.sockets.0), Some(edge.sockets.1)]
                            })
                        })
                    }) {
                        ready = true;
                        self.retain_path(path);
                    }
                }
                if !ready {
                    continue;
                }
            }
            if !pending {
                self.insert_pair(edge.endpoints, interest, Directions::default());
                self.start_discovery(edge, deferred && interest != Interest::Spare);
                changed.insert(edge.endpoints);
                if interest != Interest::Idle {
                    busy.insert(edge.endpoints.0);
                    busy.insert(edge.endpoints.1);
                }
            } else if required_retries.contains(edge) || prefixes.contains_key(edge) {
                if let Some(entry) = self.discovery.get_mut(&edge.endpoints) {
                    entry.optional = false;
                }
            }
        }
        changed
    }

    fn start_discovery(&mut self, edge: &DiscoveryEdge, optional: bool) {
        let restoring = self
            .rejected
            .remove(edge)
            .is_some_and(|failure| failure.was_confirmed);
        self.discovery.insert(
            edge.endpoints,
            Pending {
                edge: edge.clone(),
                restoring,
                optional,
            },
        );
    }

    pub(crate) fn try_completion(
        &mut self,
        edge: &DiscoveryEdge,
        prefix: &BTreeSet<PairKey>,
        interest: Interest,
        now: u64,
        changed: &mut BTreeSet<PairKey>,
    ) -> bool {
        if let Some(deadline) = self.retry_after(edge).filter(|&deadline| deadline > now) {
            self.next_required_retry = Some(
                self.next_required_retry
                    .map_or(deadline, |old| old.min(deadline)),
            );
            return false;
        }
        if !self.pending(edge) {
            if self.has_pair(edge.endpoints) {
                return false;
            }
            self.insert_pair(edge.endpoints, interest, Directions::default());
            self.start_discovery(edge, false);
            changed.insert(edge.endpoints);
        }
        if let Some(pair) = self.pairs.get_mut(&edge.endpoints) {
            pair.interest = pair.interest.max(interest);
        }
        self.retain_path(prefix);
        true
    }

    pub(crate) fn retain_path(&mut self, prefix: &BTreeSet<PairKey>) {
        for key in prefix {
            if let Some(pair) = self.pairs.get_mut(key) {
                pair.interest = pair.interest.max(Interest::Activity);
            }
        }
    }

    pub(crate) fn finish_completions(&mut self, temporary: &BTreeSet<PairKey>, changed: &mut BTreeSet<PairKey>) {
        for &key in temporary {
            if self
                .pairs
                .get(&key)
                .is_some_and(|p| p.interest == Interest::Recovering)
            {
                self.release(key);
                changed.insert(key);
            }
        }
    }

    fn release(&mut self, key: PairKey) {
        if let Some(pair) = self.pairs.remove(&key) {
            self.index.remove(pair.id);
        }
        self.discovery.remove(&key);
    }

    fn insert_pair(&mut self, key: PairKey, priority: Interest, flows: Directions) {
        let id = Uuid::new_v4();
        let replaced = self.pairs.insert(
            key,
            Pair {
                id,
                flows,
                interest: priority,
                confirmed_by: [None; 2],
                disconnected_by: [None; 2],
                was_confirmed: false,
            },
        );
        if let Some(old) = replaced {
            self.index.remove(old.id);
        }
        self.index.insert(id, key);
    }

    pub fn peer(&self, endpoint: Uuid, id: Uuid) -> Option<Uuid> {
        let &(first, second) = self.index.by_id.get(&id)?;
        if first == endpoint {
            Some(second)
        } else {
            (second == endpoint).then_some(first)
        }
    }

    pub(crate) fn pair_id(&self, sender: Uuid, receiver: Uuid) -> Option<Uuid> {
        self.pairs.get(&pair(sender, receiver)).map(|pair| pair.id)
    }

    pub fn flow(&self, id: Uuid, flow_id: Uuid) -> Option<Flow> {
        let &(first, second) = self.index.by_id.get(&id)?;
        let flows = &self.pairs[&(first, second)].flows;
        let (sender, receiver, binding) = if let Some(binding) = flows.forward.get(&flow_id) {
            (first, second, binding)
        } else {
            (second, first, flows.reverse.get(&flow_id)?)
        };
        Some(Flow {
            id: flow_id,
            publication_id: binding.publication_id,
            input_flow_id: binding.input_flow_id,
            sender,
            receiver,
            selected: binding.selected,
            proof: None,
            presentation: binding.presentation,
        })
    }

    pub fn serves_room(&self, id: Uuid, room: &str) -> bool {
        self.index.by_id.get(&id).is_some_and(|key| self.pairs[key].flows.rooms.contains(room))
    }

    /// Records a temporary disconnection from the caller's authenticated socket.
    pub(crate) fn observe_disconnected(
        &mut self,
        endpoint: Uuid,
        socket: Uuid,
        id: Uuid,
        disconnected: bool,
    ) -> bool {
        let key = self.index.by_id[&id];
        let pair = self.pairs.get_mut(&key).unwrap();
        let side = if key.0 == endpoint { 0 } else { 1 };
        let value = disconnected.then_some(socket);
        std::mem::replace(&mut pair.disconnected_by[side], value) != value
    }

    /// A new socket report may complete the evidence for this pair.
    pub fn connected(
        &mut self,
        endpoint: Uuid,
        connection: Uuid,
        peer_connection: Option<Uuid>,
        id: Uuid,
    ) -> bool {
        let key = self.index.by_id[&id];
        let pair = self.pairs.get_mut(&key).unwrap();
        let side = if key.0 == endpoint { 0 } else { 1 };
        if pair.confirmed_by[side] == Some(connection) {
            return false;
        }
        pair.confirmed_by[side] = Some(connection);
        let confirmed = peer_connection.is_some() && pair.confirmed_by[1 - side] == peer_connection;
        pair.was_confirmed |= confirmed;
        if confirmed {
            self.discovery.remove(&key);
        }
        confirmed
    }

    pub(crate) fn disconnected_pairs<'a>(
        &'a self,
        identity: &'a crate::identity::Identity,
    ) -> impl Iterator<Item = (Uuid, Uuid)> + 'a {
        self.pairs.iter().flat_map(move |(&(a, b), p)| {
            [(a, b), (b, a)].into_iter()
                .filter(move |&(from, to)| p.reported_disconnected(from, to, identity))
        })
    }

    pub(crate) fn is_live(&self, key: PairKey, identity: &crate::identity::Identity) -> bool {
        self.pairs.get(&key).is_some_and(|pair| pair.live_for(key, identity))
    }

    pub(crate) fn is_confirmed(&self, key: PairKey, identity: &crate::identity::Identity) -> bool {
        self.pairs
            .get(&key)
            .is_some_and(|pair| pair.confirmed_for(key, identity))
    }

    // Canonical keys are ordered by their smaller endpoint. Visiting it once in
    // scope order preserves the order of confirmed_pairs without collecting other rooms.
    pub(crate) fn confirmed_in(
        &self,
        identity: &crate::identity::Identity,
        scope: &BTreeSet<Uuid>,
    ) -> Vec<PairKey> {
        if scope.len() < 2 || self.pairs.is_empty() { return Vec::new(); }
        // On sparse graphs, scan once instead of seeking two bounds per endpoint.
        if scope.len() * 2 >= self.pairs.len() {
            return self.pairs.iter().filter_map(|(&key, pair)| {
                (scope.contains(&key.0) && scope.contains(&key.1) && pair.confirmed_for(key, identity))
                    .then_some(key)
            }).collect();
        }
        scope.iter().take(scope.len() - 1).flat_map(|&a| {
            self.pairs_starting_at(a).filter_map(|(key, pair)| {
                (scope.contains(&key.1) && pair.confirmed_for(key, identity)).then_some(key)
            })
        }).collect()
    }

    pub(crate) fn confirmed_pairs<'a>(
        &'a self,
        identity: &'a crate::identity::Identity,
    ) -> impl Iterator<Item = (Uuid, Uuid)> + 'a {
        self.pairs.iter().filter_map(|(&key, pair)| {
            pair.confirmed_for(key, identity).then_some(key)
        })
    }

    pub(crate) fn take_due_retry(&mut self, now: u64) -> bool {
        self.next_required_retry.take_if(|at| *at <= now).is_some()
    }

    pub fn retire(&mut self, id: Uuid, identity: &crate::identity::Identity, now: u64) {
        let endpoints = self.index.by_id[&id];
        let pair = &self.pairs[&endpoints];
        // A pair proved only under earlier sockets is not an attempt of the current ones.
        let recovering = pair.was_confirmed && !pair.confirmed_for(endpoints, identity);
        if let Some(edge) = DiscoveryEdge::current(endpoints, identity).filter(|_| !recovering) {
            let was_confirmed = self.previously_confirmed(&edge) || pair.was_confirmed;
            self.rejected.insert(
                edge,
                Failure {
                    retry_after: now.saturating_add(REQUIRED_RETRY_MS),
                    was_confirmed,
                },
            );
        }
        self.release(endpoints);
    }

    pub(crate) fn snapshot(
        &self,
        endpoint: Uuid,
        udp_preparation: impl Fn(Uuid, Uuid) -> Option<UdpPreparation>,
        capabilities: impl Fn(Uuid) -> crate::identity::PeerCapabilities,
    ) -> Vec<PairInfo> {
        self.endpoint_pairs(endpoint)
            .map(|((first, second), pair)| {
                let (peer, outgoing, incoming) = if first == endpoint {
                    (second, &pair.flows.forward, &pair.flows.reverse)
                } else {
                    (first, &pair.flows.reverse, &pair.flows.forward)
                };
                let capabilities = capabilities(peer);
                PairInfo {
                    id: pair.id,
                    udp_preparation: udp_preparation(pair.id, peer),
                    peer_id: peer,
                    can_receive_video_layers: capabilities.can_receive_video_layers,
                    can_receive_large_h264: capabilities.can_receive_large_h264,
                    rooms: pair.flows.rooms.iter().cloned().collect(),
                    outgoing: outgoing.values().copied().collect(),
                    incoming: incoming.values().copied().collect(),
                }
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::identity::PeerCapabilities;

    fn edge(a: u128, b: u128) -> DiscoveryEdge {
        DiscoveryEdge {
            endpoints: (Uuid::from_u128(a), Uuid::from_u128(b)),
            sockets: (Uuid::from_u128(a + 10), Uuid::from_u128(b + 10)),
        }
    }

    fn confirm(book: &mut TransportBook, edge: &DiscoveryEdge) -> Uuid {
        let id = book.pairs[&edge.endpoints].id;
        let (a, b) = edge.endpoints;
        let (sa, sb) = edge.sockets;
        assert!(!book.connected(a, sa, Some(sb), id));
        assert!(book.connected(b, sb, Some(sa), id));
        id
    }

    fn identity_for(e: &DiscoveryEdge) -> crate::identity::Identity {
        let mut identity = crate::identity::Identity::new(String::new());
        for (id, socket) in [(e.endpoints.0, e.sockets.0), (e.endpoints.1, e.sockets.1)] {
            identity.sessions.insert(
                id,
                crate::identity::Session {
                    helper_session_id: None,
                    app_forwarding_limit: None,
                    app_forwarding_seq: 0,
                    version: crate::PRODUCT_VERSION,
                    id,
                    user_id: id,
                    connection: Some(socket),
                    snapshot_form: Default::default(),
                    disconnected_at: None,
                    capabilities: PeerCapabilities {
                        can_use_peer_transport: true,
                        ..PeerCapabilities::default()
                    },
                },
            );
        }
        identity
    }

    fn fail(book: &mut TransportBook, e: &DiscoveryEdge, now: u64) {
        let id = book.pairs[&e.endpoints].id;
        book.retire(id, &identity_for(e), now);
    }

    #[test]
    fn room_confirmations_match_the_ordered_graph_before_and_after_a_socket_change() {
        let mut book = TransportBook::default();
        let mut identity = identity_for(&edge(1, 2));
        for (a, b) in [(1, 2), (1, 3), (1, 5), (2, 3), (2, 4), (2, 5), (3, 4), (4, 5)] {
            let e = edge(a, b);
            identity.sessions.extend(identity_for(&e).sessions);
            assert!(book.try_completion(&e, &BTreeSet::new(), Interest::Activity, 0, &mut BTreeSet::new()));
            if (a, b) != (2, 4) { confirm(&mut book, &e); }
        }
        for expected_count in [7, 4] {
            let all: Vec<_> = book.confirmed_pairs(&identity).collect();
            assert_eq!(all.len(), expected_count);
            for mask in 0..32 {
                let scope: BTreeSet<_> = (1..=5).filter(|i| mask & (1 << (i - 1)) != 0)
                    .map(Uuid::from_u128).collect();
                let expected: Vec<_> = all.iter().copied()
                    .filter(|(a, b)| scope.contains(a) && scope.contains(b)).collect();
                assert_eq!(book.confirmed_in(&identity, &scope), expected);
            }
            identity.sessions.get_mut(&Uuid::from_u128(2)).unwrap().connection = Some(Uuid::max());
        }
    }

    #[test]
    fn disconnection_reports_are_fenced_by_current_endpoint_socket() {
        let mut book = TransportBook::default();
        let e = edge(1, 2);
        book.reconcile_with_standby(
            [],
            [],
            &BTreeMap::from([(e.clone(), Interest::Channel)]),
            &[],
            &BTreeSet::new(),
            &BTreeSet::new(),
            &BTreeSet::new(),
            0,
        );
        let id = confirm(&mut book, &e);
        let (a, b) = e.endpoints;
        let (sa, sb) = e.sockets;
        let mut identity = identity_for(&e);
        assert!(book.observe_disconnected(a, sa, id, true));
        assert!(book.is_confirmed(e.endpoints, &identity));
        assert_eq!(
            book.confirmed_pairs(&identity).collect::<Vec<_>>(),
            vec![(a, b)]
        );
        assert_eq!(book.disconnected_pairs(&identity).collect::<Vec<_>>(), [(a, b)]);
        assert!(book.observe_disconnected(b, sb, id, true));
        assert_eq!(book.disconnected_pairs(&identity).collect::<Vec<_>>(), [(a, b), (b, a)]);
        assert!(book.observe_disconnected(b, sb, id, false));
        assert!(!book.is_live(e.endpoints, &identity));
        assert!(book.observe_disconnected(a, sa, id, false));
        assert!(book.is_live(e.endpoints, &identity));
        assert!(book.observe_disconnected(a, sa, id, true));
        identity.sessions.get_mut(&a).unwrap().connection = Some(Uuid::new_v4());
        assert!(book.disconnected_pairs(&identity).next().is_none());
        assert!(!book.is_confirmed(e.endpoints, &identity));
        assert!(!book.observe_disconnected(b, sb, id, false));
        assert!(!book.observe_disconnected(a, sa, id, true));
        assert_eq!(book.pairs[&e.endpoints].disconnected_by, [Some(sa), None]);
        assert!(book.observe_disconnected(a, sa, id, false));
        assert!(!book.connected(a, sa, None, id));
    }

    #[test]
    fn endpoint_snapshots_and_grants_follow_only_live_pair_ids() {
        let mut book = TransportBook::default();
        let [a, b, c, d, e] = [0, 1, 2, 3, u128::MAX].map(Uuid::from_u128);
        let reverse = Flow {
            id: Uuid::from_u128(21),
            publication_id: Uuid::from_u128(22),
            input_flow_id: None,
            sender: c,
            receiver: a,
            selected: true,
            proof: None,
            presentation: false,
        };
        let reconcile = |book: &mut TransportBook, keys: &[PairKey]| {
            book.reconcile_with_standby(
                [reverse.clone()],
                keys.iter().map(|&key| (key, "room".to_owned())),
                &BTreeMap::new(),
                &[],
                &BTreeSet::new(),
                &BTreeSet::new(),
                &BTreeSet::new(),
                0,
            );
        };
        let snapshot = |book: &TransportBook, endpoint| {
            book.snapshot(endpoint, |_, _| None, |_| PeerCapabilities::default())
        };
        let keys = [(c, e), (a, b), (b, c), (c, d), (a, c)];
        reconcile(&mut book, &keys);
        let pairs = snapshot(&book, c);
        assert_eq!(book.pairs_for(c).collect::<Vec<_>>(), [(a, c), (b, c), (c, d), (c, e)]);
        assert_eq!(pairs.iter().map(|p| p.peer_id).collect::<Vec<_>>(), [a, b, d, e]);
        let old = pairs[0].id;
        assert_eq!(book.peer(c, old), Some(a));
        assert_eq!(book.peer(a, old), Some(c));
        assert_eq!(book.peer(b, old), None);
        assert!(book.serves_room(old, "room"));
        assert!(!book.serves_room(old, "other"));
        assert!(book.flow(old, reverse.id).unwrap() == reverse);
        assert_eq!(pairs[0].outgoing[0].id, reverse.id);
        assert_eq!(snapshot(&book, a)[1].incoming[0].id, reverse.id);

        book.retire(old, &identity_for(&edge(0, 2)), 1);
        assert_eq!(snapshot(&book, c).len(), 3);
        reconcile(&mut book, &[(c, e), (a, c)]);
        let live = snapshot(&book, c);
        assert_eq!(live.len(), 2);
        assert_ne!(live[0].id, old);
        assert_eq!(live[1].id, pairs[3].id);
        assert!(book.serves_room(live[0].id, "room"));
        assert!(book.flow(old, reverse.id).is_none());
        for removed in &pairs[..3] {
            assert_eq!(book.peer(c, removed.id), None);
            assert!(!book.serves_room(removed.id, "room"));
        }
        assert!(snapshot(&book, b).is_empty());
    }

    #[test]
    fn selected_and_preparing_flows_reuse_their_pairs_alongside_discovery() {
        let mut book = TransportBook::default();
        let old = edge(1, 2);
        let next = edge(1, 3);
        let waiting = edge(1, 4);
        let make_flow = |pair: &DiscoveryEdge, n: u128, selected| Flow {
            id: Uuid::from_u128(n),
            publication_id: Uuid::from_u128(n),
            input_flow_id: None,
            sender: pair.endpoints.0,
            receiver: pair.endpoints.1,
            selected,
            proof: None,
            presentation: false,
        };
        let interests = [(waiting.clone(), Interest::Activity)].into();
        book.reconcile_with_standby(
            [
                make_flow(&old, 21, true),
                make_flow(&old, 22, false),
                make_flow(&next, 23, false),
            ],
            [],
            &interests,
            &[],
            &BTreeSet::new(),
            &BTreeSet::new(),
            &BTreeSet::new(),
            1,
        );
        let old_id = confirm(&mut book, &old);
        let next_id = confirm(&mut book, &next);
        assert!(book.flow(old_id, Uuid::from_u128(21)).unwrap().selected);
        assert!(!book.flow(old_id, Uuid::from_u128(22)).unwrap().selected);
        assert!(book.pending(&waiting));
        book.reconcile_with_standby(
            [make_flow(&next, 23, true)],
            [],
            &interests,
            &[],
            &BTreeSet::new(),
            &BTreeSet::new(),
            &BTreeSet::new(),
            2,
        );
        assert!(book.flow(next_id, Uuid::from_u128(23)).unwrap().selected);
        assert!(book.flow(old_id, Uuid::from_u128(21)).is_none());
        assert!(book.pending(&waiting));
    }

    #[test]
    fn completing_repairs_keep_their_confirmed_prefixes() {
        let mut book = TransportBook::default();
        let left = edge(1, 2);
        let right = edge(1, 3);
        let first_finish = edge(1, 4);
        let other_finish = edge(1, 5);
        let mut interests = BTreeMap::from([
            (left.clone(), Interest::Activity),
            (right.clone(), Interest::Activity),
        ]);
        book.reconcile_with_standby(
            [],
            [],
            &interests,
            &[],
            &BTreeSet::new(),
            &BTreeSet::new(),
            &BTreeSet::new(),
            0,
        );
        let first = confirm(&mut book, &left);
        book.reconcile_with_standby(
            [],
            [],
            &interests,
            &[],
            &BTreeSet::new(),
            &BTreeSet::new(),
            &BTreeSet::new(),
            1,
        );
        confirm(&mut book, &right);
        interests.insert(first_finish.clone(), Interest::Activity);
        interests.insert(other_finish.clone(), Interest::Activity);
        let proposals = [
            (first_finish.clone(), [left.endpoints].into()),
            (other_finish.clone(), [right.endpoints].into()),
        ];
        book.reconcile_with_standby(
            [],
            [],
            &interests,
            &proposals,
            &BTreeSet::new(),
            &BTreeSet::new(),
            &BTreeSet::new(),
            2,
        );
        assert!(book.pending(&first_finish));
        assert_eq!(book.pairs[&left.endpoints].id, first);
        assert!(book.has_pair(right.endpoints));
        let finishing = book.pairs[&first_finish.endpoints].id;
        book.reconcile_with_standby(
            [],
            [],
            &interests,
            &proposals,
            &BTreeSet::new(),
            &BTreeSet::new(),
            &BTreeSet::new(),
            8,
        );
        assert_eq!(book.pairs[&first_finish.endpoints].id, finishing);
        confirm(&mut book, &first_finish);
        interests.insert(left.clone(), Interest::Delivery);
        interests.insert(first_finish.clone(), Interest::Delivery);
        book.reconcile_with_standby(
            [],
            [],
            &interests,
            &proposals[1..],
            &BTreeSet::new(),
            &BTreeSet::new(),
            &BTreeSet::new(),
            9,
        );
        assert_eq!(book.pairs[&left.endpoints].id, first);
        assert_eq!(book.pairs[&first_finish.endpoints].id, finishing);
        assert!(book.pending(&other_finish));
        assert_eq!(book.failures().count(), 0);
    }

    #[test]
    fn room_and_channel_preparations_coexist() {
        let mut book = TransportBook::default();
        let neighbor = edge(1, 2);
        let channel = edge(1, 3);
        let room = edge(1, 4);
        let mut interests = [(neighbor.clone(), Interest::Channel)].into();
        book.reconcile_with_standby(
            [],
            [],
            &interests,
            &[],
            &BTreeSet::new(),
            &BTreeSet::new(),
            &BTreeSet::new(),
            0,
        );
        let retained = confirm(&mut book, &neighbor);
        interests.insert(channel.clone(), Interest::Channel);
        interests.insert(edge(1, 5), Interest::Channel);
        book.reconcile_with_standby(
            [],
            [],
            &interests,
            &[],
            &BTreeSet::new(),
            &BTreeSet::new(),
            &BTreeSet::new(),
            1,
        );
        interests.insert(room.clone(), Interest::Room);
        book.reconcile_with_standby(
            [],
            [],
            &interests,
            &[],
            &BTreeSet::new(),
            &BTreeSet::new(),
            &BTreeSet::new(),
            2,
        );
        assert!(book.pending(&room));
        assert_eq!(book.pairs[&neighbor.endpoints].id, retained);
        assert!(book.pending(&channel));
    }

    #[test]
    fn admission_waits_for_an_outcome_and_only_required_delivery_retries() {
        let mut book = TransportBook::default();
        let edge = edge(1, 2);
        let interests = [(edge.clone(), Interest::Activity)].into();
        let required = [edge.clone()].into();
        let reconcile = |book: &mut TransportBook, retries: &BTreeSet<_>, now| {
            book.reconcile_with_standby(
                [],
                [],
                &interests,
                &[],
                retries,
                &BTreeSet::new(),
                &BTreeSet::new(),
                now,
            )
        };
        let empty = BTreeSet::new();
        reconcile(&mut book, &empty, 0);
        let ordinary = book.pairs[&edge.endpoints].id;
        let failed_at = 60_000;
        assert!(!book.take_due_retry(failed_at - 1));
        assert!(!book.take_due_retry(failed_at));
        assert_eq!(book.pairs[&edge.endpoints].id, ordinary);
        fail(&mut book, &edge, failed_at);
        let retry_at = failed_at + REQUIRED_RETRY_MS;
        assert_eq!(book.retry_after(&edge), Some(retry_at));
        reconcile(&mut book, &required, failed_at);
        assert!(!book.take_due_retry(retry_at - 1));
        // A withdrawn request leaves only optional interest in the failed generation.
        let mut cancelled = book.clone();
        reconcile(&mut cancelled, &empty, retry_at - 1);
        assert!(!cancelled.take_due_retry(retry_at));
        assert!(!cancelled.has_pair(edge.endpoints));
        reconcile(&mut book, &required, retry_at - 1);
        assert!(book.take_due_retry(retry_at));
        reconcile(&mut book, &required, retry_at);
        assert!(!book.take_due_retry(retry_at + 1));
        assert!(book.pending(&edge));
        assert_ne!(book.pairs[&edge.endpoints].id, ordinary);
        assert!(!book.rejected(&edge));
        confirm(&mut book, &edge);
        assert!(!book.take_due_retry(u64::MAX));
    }

    #[test]
    fn a_required_leg_remembers_prior_delivery_through_blackout() {
        let mut book = TransportBook::default();
        let leg = edge(2, 3);
        let shortcut = edge(1, 2);
        let occupied = edge(3, 4);
        let mut identity = crate::identity::Identity::new(String::new());
        for (id, socket) in [
            (leg.endpoints.0, leg.sockets.0),
            (leg.endpoints.1, leg.sockets.1),
        ] {
            identity.sessions.insert(
                id,
                crate::identity::Session {
                    helper_session_id: None,
                    app_forwarding_limit: None,
                    app_forwarding_seq: 0,
                    version: crate::PRODUCT_VERSION,
                    id,
                    user_id: id,
                    connection: Some(socket),
                    snapshot_form: Default::default(),
                    disconnected_at: None,
                    capabilities: PeerCapabilities {
                        can_use_peer_transport: true,
                        ..PeerCapabilities::default()
                    },
                },
            );
        }
        let mut interests = BTreeMap::from([(leg.clone(), Interest::Activity)]);
        let required = BTreeSet::from([leg.clone()]);
        let completions = [(shortcut.clone(), BTreeSet::new())];
        let update = |book: &mut TransportBook, interests: &_, grants: Vec<_>, now| {
            book.reconcile_with_standby(
                [],
                grants,
                interests,
                &completions,
                &required,
                &BTreeSet::new(),
                &BTreeSet::new(),
                now,
            );
        };
        update(&mut book, &interests, vec![], 0);
        let old = confirm(&mut book, &leg);
        book.retire(old, &identity, 1);
        assert!(book.previously_confirmed(&leg));
        let mut next_generation = leg.clone();
        next_generation.sockets.0 = Uuid::new_v4();
        assert!(!book.previously_confirmed(&next_generation));
        interests.insert(shortcut.clone(), Interest::Activity);
        update(&mut book, &interests, vec![], REQUIRED_RETRY_MS);
        let shortcut_id = book.pairs[&shortcut.endpoints].id;
        let due = REQUIRED_RETRY_MS + 1;
        update(
            &mut book,
            &interests,
            vec![(occupied.endpoints, "occupied".into())],
            due,
        );
        assert_eq!(book.pairs[&shortcut.endpoints].id, shortcut_id);
        update(&mut book, &interests, vec![], due + 1);
        assert_eq!(book.pairs[&shortcut.endpoints].id, shortcut_id);
        let shortcut_failed = 60_000;
        assert!(!book.take_due_retry(shortcut_failed - 1));
        fail(&mut book, &shortcut, shortcut_failed);
        assert!(!book.previously_confirmed(&shortcut));
        update(&mut book, &interests, vec![], shortcut_failed);
        assert!(book.pending(&leg));
        assert!(book.previously_confirmed(&leg));
        let attempt = book.pairs[&leg.endpoints].id;
        book.retire(attempt, &identity, shortcut_failed + 1);
        assert!(book.previously_confirmed(&leg));
        let retry = shortcut_failed + 1 + REQUIRED_RETRY_MS;
        let fresh_shortcut = edge(1, 4);
        interests.insert(fresh_shortcut.clone(), Interest::Activity);
        book.reconcile_with_standby(
            [],
            [],
            &interests,
            &[(fresh_shortcut, BTreeSet::new())],
            &required,
            &BTreeSet::new(),
            &BTreeSet::new(),
            retry,
        );
        assert!(book.pending(&leg));
        assert!(book.confirmed_pairs(&identity).next().is_none());
        fail(&mut book, &leg, retry + 1);
        assert!(book.previously_confirmed(&leg));
        book.retain_failures(&BTreeSet::new());
        assert!(!book.previously_confirmed(&leg));
    }

    #[test]
    fn confirmed_demand_keeps_its_pair_and_releases_the_next_trial() {
        let edge = |start| DiscoveryEdge {
            endpoints: (Uuid::from_u128(start), Uuid::from_u128(start + 1)),
            sockets: (Uuid::new_v4(), Uuid::new_v4()),
        };
        let first = edge(1);
        let second = edge(3);
        let candidates = [
            (first.clone(), Interest::Activity),
            (second.clone(), Interest::Activity),
        ]
        .into();
        let mut book = TransportBook::default();
        book.reconcile_with_standby(
            [],
            [],
            &candidates,
            &[],
            &BTreeSet::new(),
            &BTreeSet::new(),
            &BTreeSet::new(),
            0,
        );
        let first_id = book.pairs[&first.endpoints].id;
        let (a, b) = first.endpoints;
        let (a_socket, b_socket) = first.sockets;
        assert!(!book.connected(a, a_socket, Some(b_socket), first_id));
        assert!(book.connected(b, b_socket, Some(a_socket), first_id));

        book.reconcile_with_standby(
            [],
            [],
            &candidates,
            &[],
            &BTreeSet::new(),
            &BTreeSet::new(),
            &BTreeSet::new(),
            1,
        );
        assert!(book.pending(&second));
        assert_eq!(book.pairs[&first.endpoints].id, first_id);
        assert!(book.has_pair(second.endpoints));

        book.reconcile_with_standby(
            [],
            [],
            &BTreeMap::new(),
            &[],
            &BTreeSet::new(),
            &BTreeSet::new(),
            &BTreeSet::new(),
            2,
        );
        assert!(book.discovery.is_empty());
        assert!(book.pairs.is_empty());
    }
    #[test]
    fn in_flight_completions_share_a_confirmed_prefix_until_the_last_use() {
        let mut book = TransportBook::default();
        let prefix = edge(1, 2);
        let first = edge(2, 3);
        let sibling = edge(2, 4);
        let competitor = edge(2, 5);
        let competitor_prefix = edge(5, 6);
        let mut interests = BTreeMap::from([
            (prefix.clone(), Interest::Activity),
            (competitor_prefix.clone(), Interest::Activity),
        ]);
        let update = |book: &mut TransportBook, interests: &_, completions: &[_], now| {
            book.reconcile_with_standby(
                [],
                [],
                interests,
                completions,
                &BTreeSet::new(),
                &BTreeSet::new(),
                &BTreeSet::new(),
                now,
            );
        };
        update(&mut book, &interests, &[], 0);
        let prefix_id = confirm(&mut book, &prefix);
        confirm(&mut book, &competitor_prefix);
        interests.extend(
            [first.clone(), sibling.clone(), competitor.clone()].map(|e| (e, Interest::Activity)),
        );
        let completions = [
            (first.clone(), [prefix.endpoints].into()),
            (sibling.clone(), [prefix.endpoints].into()),
            (competitor.clone(), [competitor_prefix.endpoints].into()),
        ];
        update(&mut book, &interests, &completions, 1);
        assert!(book.pending(&first));
        assert!(book.pending(&sibling));
        assert!(book.pending(&competitor));
        assert!(!book.rejected(&competitor));
        let sibling_id = book.pairs[&sibling.endpoints].id;
        interests.remove(&first);
        update(&mut book, &interests, &completions[1..], 2);
        assert!(!book.has_pair(first.endpoints));
        assert!(book.pending(&competitor));
        assert_eq!(book.pairs[&prefix.endpoints].id, prefix_id);
        assert_eq!(confirm(&mut book, &sibling), sibling_id);
        assert!(book.pairs[&prefix.endpoints].was_confirmed);
    }

    #[test]
    fn a_shared_completion_preserves_both_rooms_prefixes() {
        let mut book = TransportBook::default();
        let first_prefix = edge(1, 3);
        let leased_prefix = edge(2, 3);
        let trial = edge(3, 4);
        let mut interests = BTreeMap::from([
            (first_prefix.clone(), Interest::Activity),
            (leased_prefix.clone(), Interest::Activity),
        ]);
        let grant = (leased_prefix.endpoints, "second room".to_owned());
        let update = |book: &mut TransportBook, interests: &_, completions: &[_], now| {
            book.reconcile_with_standby(
                [],
                [grant.clone()],
                interests,
                completions,
                &BTreeSet::new(),
                &BTreeSet::new(),
                &BTreeSet::new(),
                now,
            );
        };
        update(&mut book, &interests, &[], 0);
        confirm(&mut book, &first_prefix);
        let leased_id = confirm(&mut book, &leased_prefix);
        interests.insert(trial.clone(), Interest::Activity);
        let completions = [
            (trial.clone(), [first_prefix.endpoints].into()),
            (trial.clone(), [leased_prefix.endpoints].into()),
        ];
        update(&mut book, &interests, &completions, 1);
        assert!(book.pending(&trial));
        assert!(book.has_pair(first_prefix.endpoints));
        assert_eq!(book.pairs[&leased_prefix.endpoints].id, leased_id);
        assert!(book.serves_room(leased_id, "second room"));
        assert_eq!(book.failures().count(), 0);
    }

    #[test]
    fn selected_completion_keeps_its_temporary_prefix_and_retires_unused_pairs() {
        let mut book = TransportBook::default();
        let prefix = edge(1, 2);
        let unused = edge(1, 3);
        let trial = edge(2, 4);
        let mut interests = [
            (prefix.clone(), Interest::Activity),
            (unused.clone(), Interest::Activity),
        ].into();
        book.reconcile_with_standby([], [], &interests, &[], &Default::default(), &Default::default(), &Default::default(), 0);
        let prefix_id = confirm(&mut book, &prefix);
        confirm(&mut book, &unused);
        interests.insert(prefix.clone(), Interest::Recovering);
        interests.insert(unused.clone(), Interest::Recovering);
        interests.insert(trial.clone(), Interest::Activity);
        let temporary = [prefix.endpoints, unused.endpoints].into();
        book.reconcile_with_standby([], [], &interests,
            &[(trial.clone(), [prefix.endpoints].into())], &Default::default(), &Default::default(), &temporary, 1);
        book.finish_completions(&temporary, &mut BTreeSet::new());
        assert!(book.pending(&trial));
        assert_eq!(book.pairs[&prefix.endpoints].id, prefix_id);
        assert!(!book.has_pair(unused.endpoints));
    }

    #[test]
    fn required_restoration_preserves_existing_pairs_and_sibling_deadlines() {
        let mut book = TransportBook::default();
        let trial = edge(1, 2);
        let idle = edge(1, 3);
        let restoration = edge(1, 4);
        let leased = edge(4, 5);
        let siblings = [edge(6, 7), edge(8, 9), edge(10, 11)];
        let mut interests = BTreeMap::from([(idle.clone(), Interest::Channel)]);
        let mut completions = Vec::new();
        let mut retries = BTreeSet::new();
        let update = |book: &mut TransportBook,
                      interests: &_,
                      completions: &[_],
                      retries: &_,
                      grants: Vec<_>,
                      now| {
            book.reconcile_with_standby(
                [],
                grants,
                interests,
                completions,
                retries,
                &BTreeSet::new(),
                &BTreeSet::new(),
                now,
            );
        };
        update(&mut book, &interests, &completions, &retries, vec![], 0);
        let idle_id = confirm(&mut book, &idle);
        // A same-generation failure from a previously confirmed connection.
        book.rejected.insert(
            restoration.clone(),
            Failure {
                retry_after: REQUIRED_RETRY_MS,
                was_confirmed: true,
            },
        );
        retries.insert(restoration.clone());
        interests.extend(siblings.iter().cloned().map(|e| (e, Interest::Activity)));
        interests.insert(restoration.clone(), Interest::Activity);
        interests.insert(trial.clone(), Interest::Room);
        completions.extend(siblings.iter().cloned().map(|e| (e, BTreeSet::new())));
        let grant = (leased.endpoints, "file room".to_owned());
        update(
            &mut book,
            &interests,
            &completions,
            &retries,
            vec![grant.clone()],
            1,
        );
        assert_eq!(book.discovery.len(), 4);
        let trial_id = book.pairs[&trial.endpoints].id;
        let siblings_ids = siblings.each_ref().map(|e| book.pairs[&e.endpoints].id);
        update(
            &mut book,
            &interests,
            &completions,
            &retries,
            vec![grant],
            REQUIRED_RETRY_MS,
        );
        assert_eq!(book.pairs[&trial.endpoints].id, trial_id);
        assert!(book.pending(&restoration));
        assert_eq!(book.pairs[&idle.endpoints].id, idle_id);

        update(
            &mut book,
            &interests,
            &completions,
            &retries,
            vec![],
            REQUIRED_RETRY_MS + 1,
        );
        assert_eq!(book.discovery.len(), siblings.len() + 2);
        assert!(book.pending(&restoration));
        assert!(book.previously_confirmed(&restoration));
        assert_eq!(book.pairs[&trial.endpoints].id, trial_id);
        assert_eq!(book.pairs[&idle.endpoints].id, idle_id);
        for (edge, id) in siblings.iter().zip(siblings_ids) {
            assert_eq!(book.pairs[&edge.endpoints].id, id);
            assert!(book.pending(edge));
        }
    }

    #[test]
    fn confirmation_and_terminal_failure_each_affect_only_their_pair() {
        let mut book = TransportBook::default();
        let prepared = edge(1, 2);
        let silent = edge(3, 4);
        let soon_ready = edge(5, 6);
        let candidates = [prepared.clone(), silent.clone(), soon_ready.clone()];
        let interests = candidates
            .iter()
            .cloned()
            .map(|e| (e, Interest::Activity))
            .collect();
        let mut completions = vec![(prepared.clone(), BTreeSet::new())];
        completions.extend(candidates.map(|e| (e, BTreeSet::new())));
        let update = |book: &mut TransportBook, completions: &[_], now| {
            book.reconcile_with_standby(
                [],
                [],
                &interests,
                completions,
                &BTreeSet::new(),
                &BTreeSet::new(),
                &BTreeSet::new(),
                now,
            );
        };
        update(&mut book, &completions, 0);
        assert_eq!(book.discovery.len(), 3);
        let old = book.pairs[&prepared.endpoints].id;
        let silent_id = book.pairs[&silent.endpoints].id;
        let ready_id = book.pairs[&soon_ready.endpoints].id;
        update(&mut book, &completions[1..], 60_000);
        assert_eq!(book.pairs[&prepared.endpoints].id, old);
        assert_eq!(book.pairs[&silent.endpoints].id, silent_id);
        assert_eq!(confirm(&mut book, &soon_ready), ready_id);
        assert!(!book.take_due_retry(60_001));
        fail(&mut book, &silent, 60_002);
        fail(&mut book, &prepared, 60_002);
        assert!(book.rejected(&silent));
        assert!(!book.has_pair(silent.endpoints));
        assert!(book.rejected(&prepared));
        assert!(!book.has_pair(prepared.endpoints));
        assert_eq!(book.pairs[&soon_ready.endpoints].id, ready_id);
        assert!(book.discovery.is_empty());
    }

    #[test]
    fn optional_retries_rotate_while_the_selected_path_stays_up() {
        let mut book = TransportBook::default();
        let selected = edge(1, 5);
        let trials = [edge(1, 2), edge(1, 3), edge(1, 4)];
        let direct = BTreeSet::from(trials.clone());
        let interests = direct.iter().chain([&selected])
            .map(|e| (e.clone(), Interest::Activity)).collect();
        let update = |book: &mut TransportBook, now| {
            book.reconcile_with_standby([], [(selected.endpoints, "live".into())],
                &interests, &[], &BTreeSet::new(), &direct, &BTreeSet::new(), now);
        };
        update(&mut book, 0);
        let active = confirm(&mut book, &selected);
        for e in &trials {
            fail(&mut book, e, 0);
        }
        update(&mut book, REQUIRED_RETRY_MS - 1);
        assert!(book.discovery.is_empty());
        for (i, e) in trials.iter().enumerate() {
            let now = REQUIRED_RETRY_MS + i as u64 * (REQUIRED_RETRY_MS + 1);
            update(&mut book, now);
            assert_eq!(book.discovery.len(), 1);
            assert!(book.pending(e));
            assert_eq!(book.pairs[&selected.endpoints].id, active);
            if i == trials.len() - 1 {
                confirm(&mut book, e);
            } else {
                fail(&mut book, e, now + REQUIRED_RETRY_MS + 1);
            }
        }
    }

    #[test]
    fn fresh_activity_and_eligible_retries_run_together() {
        let mut book = TransportBook::default();
        let first = edge(1, 2);
        let second = edge(1, 3);
        let fresh = edge(1, 4);
        let mut interests = BTreeMap::new();
        let required = [first.clone(), second.clone()].into();
        let update =
            |book: &mut TransportBook, interests: &BTreeMap<DiscoveryEdge, Interest>, now| {
                let completions = interests
                    .keys()
                    .cloned()
                    .map(|e| (e, BTreeSet::new()))
                    .collect::<Vec<_>>();
                book.reconcile_with_standby(
                    [],
                    [],
                    interests,
                    &completions,
                    &required,
                    &BTreeSet::new(),
                    &BTreeSet::new(),
                    now,
                );
            };
        interests.insert(first.clone(), Interest::Activity);
        update(&mut book, &interests, 0);
        interests.insert(second.clone(), Interest::Activity);
        update(&mut book, &interests, REQUIRED_RETRY_MS + 1);
        interests.insert(fresh.clone(), Interest::Activity);
        update(&mut book, &interests, REQUIRED_RETRY_MS + 2);
        let fresh_id = book.pairs[&fresh.endpoints].id;
        fail(&mut book, &first, 60_000);
        update(&mut book, &interests, 60_000 + REQUIRED_RETRY_MS);
        assert_eq!(book.pairs[&fresh.endpoints].id, fresh_id);
        assert!(book.pending(&first));
        assert!(book.pending(&second));
        fail(&mut book, &second, 90_000);
        fail(&mut book, &fresh, 90_000);
        assert!(book.pending(&first));
        assert!(book.rejected(&second));
        assert!(book.rejected(&fresh));

        interests.remove(&fresh);
        let other = edge(1, 5);
        interests.insert(other.clone(), Interest::Activity);
        update(
            &mut book,
            &interests,
            90_000 + REQUIRED_RETRY_MS,
        );
        assert!(book.pending(&other));
        assert!(book.pending(&first));
        assert!(book.pending(&second));
    }

    fn idle_batch(book: &mut TransportBook, identity: &crate::identity::Identity) -> Vec<DiscoveryEdge> {
        let online = identity.sessions.keys().copied().collect();
        let graph = book.confirmed_pairs(identity).collect();
        let components = crate::connectivity::standby(&online, &graph, true, |_| false).components;
        let mut changed = BTreeSet::new();
        book.grow_idle(&online, &components, identity, &mut changed);
        let batch: Vec<_> = book.idle_attempts().cloned().collect();
        let mut busy = BTreeSet::new();
        for e in &batch {
            assert!(busy.insert(e.endpoints.0) && busy.insert(e.endpoints.1));
            assert!(!book.rejected(e));
        }
        batch
    }

    #[test]
    fn idle_growth_finds_the_only_bridge_after_both_small_groups_have_failures() {
        // Two four-peer rings. All six cross-boundary ring and second-neighbor
        // probes failed, so neither side has a fresh endpoint for the first pass.
        for bridge in [None, Some(edge(2, 6))] {
            let mut book = TransportBook::default();
            let mut identity = identity_for(&edge(1, 2));
            for i in [3, 5, 7] {
                identity.sessions.extend(identity_for(&edge(i, i + 1)).sessions);
            }
            for (a, b) in [(1,2), (2,3), (3,4), (1,4), (5,6), (6,7), (7,8), (5,8)] {
                let e = edge(a, b);
                book.insert_pair(e.endpoints, Interest::Channel, Directions::default());
                confirm(&mut book, &e);
            }
            for (a, b) in [(1,8), (1,7), (2,8), (4,5), (3,5), (4,6)] {
                let e = edge(a, b);
                book.insert_pair(e.endpoints, Interest::Channel, Directions::default());
                fail(&mut book, &e, 0);
            }
            let mut seen = BTreeSet::new();
            loop {
                let batch = idle_batch(&mut book, &identity);
                if batch.is_empty() { break; }
                for e in batch {
                    assert!(seen.insert(e.clone()));
                    let (a, b) = e.endpoints;
                    if (a.as_u128() <= 4) == (b.as_u128() <= 4) || bridge.as_ref() == Some(&e) {
                        confirm(&mut book, &e);
                    } else {
                        fail(&mut book, &e, 0);
                    }
                }
            }
            assert_eq!(book.confirmed_pairs(&identity).count(), 12 + usize::from(bridge.is_some()));
            assert_eq!(book.failures().count(), 16 - usize::from(bridge.is_some()));
        }
    }

    #[test]
    fn full_idle_components_get_one_fresh_cross_attempt_without_retrying_to_exhaustion() {
        let size = IDLE_PEER_TARGET as u128 + 1;
        let mut identity = identity_for(&edge(1, 2));
        let mut book = TransportBook::default();
        for i in 1..=size {
            identity.sessions.extend(identity_for(&edge(i, i + size)).sessions);
            for j in i + 1..=size {
                for e in [edge(i, j), edge(i + size, j + size)] {
                    book.insert_pair(e.endpoints, Interest::Channel, Directions::default());
                    confirm(&mut book, &e);
                }
            }
        }
        let batch = idle_batch(&mut book, &identity);
        assert_eq!(batch.len(), size as usize);
        for e in batch {
            assert!(e.endpoints.0.as_u128() <= size && e.endpoints.1.as_u128() > size);
            fail(&mut book, &e, 0);
        }
        assert!(idle_batch(&mut book, &identity).is_empty());
        assert_eq!(book.failures().count(), size as usize);
    }

    #[test]
    fn replacing_one_socket_reopens_only_its_own_rejected_idle_pairs() {
        let mut identity = identity_for(&edge(1, 2));
        identity.sessions.extend(identity_for(&edge(3, 4)).sessions);
        let mut book = TransportBook::default();
        for a in 1..=4 {
            for b in a + 1..=4 {
                let e = edge(a, b);
                book.insert_pair(e.endpoints, Interest::Idle, Directions::default());
                fail(&mut book, &e, 0);
            }
        }
        assert!(idle_batch(&mut book, &identity).is_empty());
        let id = Uuid::from_u128(1);
        let socket = Uuid::from_u128(1000);
        identity.sessions.get_mut(&id).unwrap().connection = Some(socket);
        let mut peers = BTreeSet::new();
        loop {
            let batch = idle_batch(&mut book, &identity);
            if batch.is_empty() { break; }
            for e in batch {
                assert_eq!((e.endpoints.0, e.sockets.0), (id, socket));
                assert!(peers.insert(e.endpoints.1));
                confirm(&mut book, &e);
            }
        }
        assert_eq!(peers.len(), 3);
        for e in [edge(2,3), edge(2,4), edge(3,4)] {
            assert!(book.rejected(&e));
        }
    }

    #[test]
    fn connected_idle_growth_stops_only_when_no_two_free_peers_can_connect() {
        let n = IDLE_PEER_TARGET as u128 + 4;
        let mut identity = identity_for(&edge(1, 2));
        let mut book = TransportBook::default();
        for i in 2..=n {
            let e = edge(i - 1, i);
            identity.sessions.extend(identity_for(&e).sessions);
            book.insert_pair(e.endpoints, Interest::Channel, Directions::default());
            confirm(&mut book, &e);
        }
        let mut seen = BTreeSet::new();
        loop {
            let batch = idle_batch(&mut book, &identity);
            if batch.is_empty() { break; }
            for e in batch {
                assert!(seen.insert(e.clone()));
                confirm(&mut book, &e);
            }
        }
        for &a in identity.sessions.keys() {
            let degree = book.pairs_for(a).count();
            assert!(degree <= IDLE_PEER_TARGET);
            if degree < IDLE_PEER_TARGET {
                for &b in identity.sessions.keys().filter(|&&b| a < b) {
                    assert!(book.has_pair((a, b)) || book.pairs_for(b).count() == IDLE_PEER_TARGET);
                }
            }
        }
    }

    #[test]
    fn idle_saturation_counts_only_online_pairs_and_still_releases_stale_attempts() {
        let mut book = TransportBook::default();
        let mut identity = identity_for(&edge(1, 2));
        identity.sessions.extend(identity_for(&edge(3, 4)).sessions);
        let online = (1..=3).map(Uuid::from_u128).collect();
        for e in [edge(1, 2), edge(1, 3), edge(1, 4)] {
            book.insert_pair(e.endpoints, Interest::Channel, Directions::default());
            confirm(&mut book, &e);
        }
        let mut changed = BTreeSet::new();
        book.grow_idle(&online, &BTreeMap::new(), &identity, &mut changed);
        let gap = edge(2, 3);
        assert_eq!(changed, [gap.endpoints].into());
        confirm(&mut book, &gap);
        let stale = edge(3, 4);
        book.insert_pair(stale.endpoints, Interest::Idle, Directions::default());
        book.start_discovery(&stale, false);
        changed.clear();
        book.grow_idle(&online, &BTreeMap::new(), &identity, &mut changed);
        assert_eq!(changed, [stale.endpoints].into());
        assert!(!book.has_pair(stale.endpoints));
        changed.clear();
        book.grow_idle(&online, &BTreeMap::new(), &identity, &mut changed);
        assert!(changed.is_empty());
    }

    #[test]
    fn idle_yields_to_business_and_repair_without_rejecting_cancelled_edges() {
        let mut book = TransportBook::default();
        let [ab, cd, ef] = [edge(1,2),edge(3,4),edge(5,6)];
        let mut identity = identity_for(&ab);
        identity.sessions.extend(identity_for(&cd).sessions);
        identity.sessions.extend(identity_for(&ef).sessions);
        let online = identity.sessions.keys().copied().collect();
        let mut changed = BTreeSet::new();
        for e in [&ab, &cd, &ef] {
            book.insert_pair(e.endpoints, Interest::Idle, Directions::default());
            book.start_discovery(e, false);
        }
        let ab_id = book.pairs[&ab.endpoints].id;
        let mut interests: BTreeMap<_,_> = book.idle_attempts().map(|e| (e.clone(), Interest::Idle)).collect();
        interests.insert(ab.clone(),Interest::Activity);
        book.reconcile_with_standby([],[],&interests,&[],&Default::default(),&Default::default(),&Default::default(),0);
        let ce = edge(3,5);
        assert!(book.try_completion(&ce,&Default::default(),Interest::Activity,0,&mut changed));
        book.grow_idle(&online, &BTreeMap::new(), &identity, &mut changed);
        assert!(book.pending(&ce));
        assert_eq!(book.pairs[&ab.endpoints].id,ab_id);
        assert!(book.pairs[&ab.endpoints].interest == Interest::Activity);
        assert!(!book.has_pair(cd.endpoints) && !book.rejected(&cd));
        assert!(!book.has_pair(ef.endpoints) && !book.rejected(&ef));
        assert!(book.pending(&edge(4,6)));
        confirm(&mut book, &ab);
        book.grow_idle(&online, &BTreeMap::new(), &identity, &mut changed);
        // A healthy active transport continues to carry traffic while its endpoints fill other gaps.
        confirm(&mut book, &ce);
        book.grow_idle(&online, &BTreeMap::new(), &identity, &mut changed);
        assert!(book.pending(&edge(1, 3)) || book.pending(&edge(1, 5)));
        assert_eq!(book.pairs[&ab.endpoints].id,ab_id);
    }
}
