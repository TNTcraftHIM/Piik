//! Select room-authorized connections and retain in-progress paths until delivery takes over.
use super::Channel;
use crate::StandbyScope;
use crate::host::{RoomProjection, TransitPolicy};
use crate::routes::{ConfirmedTails, DeliveryFrontier, PairDemand, TransitMode};
use crate::identity::{Endpoint, Identity};
use crate::transport::{pair, DiscoveryEdge, Interest, TransportBook};
use crate::remote::RemoteRoom;
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::rc::Rc;
use uuid::Uuid;

#[derive(Clone, Default)]
pub(super) struct Repair {
    segments: BTreeSet<DiscoveryEdge>,
    trial: Option<DiscoveryEdge>,
    joined: bool,
}

impl Repair {
    fn retain_frontiers(
        &mut self,
        source: Uuid,
        viewer: Uuid,
        links: &BTreeSet<(Uuid, Uuid)>,
        proposal: impl Fn((Uuid, Uuid)) -> DiscoveryEdge,
    ) -> bool {
        self.segments.clear();
        self.joined = false;
        let mut trial_sides = 0;
        let mut neighbors = BTreeMap::<Uuid, Vec<Uuid>>::new();
        for &(a, b) in links {
            neighbors.entry(a).or_default().push(b);
            neighbors.entry(b).or_default().push(a);
        }
        for (root, other) in [(source, viewer), (viewer, source)] {
            let mut parent = BTreeMap::from([(root, root)]);
            let mut queue = VecDeque::from([root]);
            while let Some(at) = queue.pop_front() {
                for &next in neighbors.get(&at).into_iter().flatten() {
                    if let std::collections::btree_map::Entry::Vacant(entry) = parent.entry(next) {
                        entry.insert(at);
                        queue.push_back(next);
                    }
                }
            }
            // Retain the delivery path or the confirmed prefix leading to this trial.
            let target = if parent.contains_key(&other) {
                Some(other)
            } else {
                self.trial.as_ref().and_then(|trial| {
                    let (a, b) = trial.endpoints;
                    [a, b].into_iter().find(|id| parent.contains_key(id))
                })
            };
            if let Some(mut at) = target {
                while at != root {
                    let previous = parent[&at];
                    self.segments.insert(proposal(pair(at, previous)));
                    at = previous;
                }
                if target == Some(other) {
                    self.joined = true;
                    break;
                }
                trial_sides += 1;
            }
        }
        trial_sides == 2
    }
}

type Pair = (Uuid, Uuid);
// A crossing is a missing pair from a reached forwarder to an unreached node.
// Confirmed first, then an in-progress delivery spare, then other pending or fresh
// candidates. A newly connected tail must not replace that spare with another
// waiter's still-unproved direct leg. Depth and endpoints break the remaining ties.
type CrossingRank = (bool, bool, bool, Option<u64>, usize, Pair);
fn path_segments(
    prefix: &BTreeSet<Pair>,
    mut at: Uuid,
    tail: &BTreeMap<Uuid, Uuid>,
) -> BTreeSet<Pair> {
    let mut segments = prefix.clone();
    while tail[&at] != at {
        let next = tail[&at];
        segments.insert(pair(at, next));
        at = next;
    }
    segments
}
pub(super) type Repairs = BTreeMap<(String, DiscoveryEdge), Repair>;
#[derive(Default)]
struct DiscoveryPlan {
    retained: BTreeSet<(String, DiscoveryEdge)>,
    relevant_failures: BTreeSet<DiscoveryEdge>,
    interests: BTreeMap<DiscoveryEdge, Interest>,
    completions: Vec<(DiscoveryEdge, BTreeSet<Pair>)>,
    required_retries: BTreeSet<DiscoveryEdge>,
    direct_retries: BTreeSet<DiscoveryEdge>,
    advised: BTreeSet<(String, DiscoveryEdge)>,
    spare: Vec<(DiscoveryEdge, DiscoveryEdge, BTreeSet<Pair>)>,
    temporary: BTreeSet<Pair>,
}

impl DiscoveryPlan {
    fn keep(&mut self, edge: DiscoveryEdge, interest: Interest) {
        self.interests
            .entry(edge)
            .and_modify(|old| *old = (*old).max(interest))
            .or_insert(interest);
    }

    fn finish_repairs<'a>(
        &self,
        book: &mut TransportBook,
        identity: &Identity,
        repairs: &mut Repairs,
        now: u64,
        changed: &mut BTreeSet<Pair>,
        room: impl Fn(&str) -> Option<(&'a RoomProjection, BTreeSet<Uuid>)>,
    ) {
        for key @ (room_id, direct) in &self.advised {
            let Some(repair) = repairs.get_mut(key) else {
                continue;
            };
            let Some(preferred) = repair.trial.take() else {
                continue;
            };
            if book.pending(&preferred) {
                repair.trial = Some(preferred);
                continue;
            }
            repair.segments.clear();
            let Some((projection, scope)) = room(room_id) else {
                continue;
            };
            let (a, b) = direct.endpoints;
            let confirmed = book.confirmed_pairs(identity).collect();
            let discovery = Discovery {
                identity,
                transports: book,
                confirmed,
            };
            let mut choices = Vec::new();
            let mut tails = Vec::new();
            for f in &projection.delivery_frontiers {
                let target = if f.source == a {
                    b
                } else if f.source == b {
                    a
                } else {
                    continue;
                };
                if !f.waiting.contains(&target) {
                    continue;
                }
                let tail = discovery.confirmed_tails(f, &scope, projection).tail(target);
                let index = tails.len();
                for (rank, edge, prefix, to, terminal) in
                    discovery.crossings(f, &scope)
                {
                    if edge.endpoints != direct.endpoints
                        && edge.endpoints != preferred.endpoints
                        && tail.contains_key(&to)
                        && (!terminal || to == target)
                    {
                        choices.push((rank, edge, index, prefix, to));
                    }
                }
                tails.push(tail);
            }
            choices.sort_by_key(|entry| entry.0);
            for (_, edge, index, prefix, to) in choices {
                let prefix = path_segments(&prefix, to, &tails[index]);
                if book.try_completion(&edge, &prefix, Interest::Activity, now, changed) {
                    repair.trial = Some(edge);
                    repair.segments = prefix
                        .into_iter()
                        .filter_map(|p| DiscoveryEdge::current(p, identity))
                        .collect();
                    break;
                }
            }
        }
        book.finish_completions(&self.temporary, changed);
    }

    fn retain_direct(&mut self, discovery: &Discovery<'_>, pair: Pair, waiting: bool) {
        let interest = if waiting { Interest::Delivery } else { Interest::Activity };
        self.keep(discovery.proposal(pair), interest);
    }
}
struct Discovery<'a> {
    identity: &'a Identity,
    transports: &'a TransportBook,
    confirmed: BTreeSet<Pair>,
}

fn scoped_pairs(pairs: &BTreeSet<Pair>, peers: &BTreeSet<Uuid>) -> BTreeSet<Pair> {
    if peers.is_empty() || pairs.is_empty() {
        return BTreeSet::new();
    }
    // Each ordered pair belongs to exactly one first-endpoint range. When
    // there are fewer edges than peers, scan those edges directly instead.
    if peers.len() >= pairs.len() {
        return pairs
            .iter()
            .copied()
            .filter(|(a, b)| peers.contains(a) && peers.contains(b))
            .collect();
    }
    peers
        .iter()
        .flat_map(|&a| pairs.range((a, Uuid::nil())..=(a, Uuid::max())))
        .filter(|(_, b)| peers.contains(b))
        .copied()
        .collect()
}

fn confirmed_prefix(
    confirmed: &BTreeSet<Pair>,
    scope: &BTreeSet<Uuid>,
    frontier: &DeliveryFrontier,
    mut at: Uuid,
) -> Option<BTreeSet<Pair>> {
    let mut prefix = BTreeSet::new();
    while at != frontier.source {
        let &next = frontier.before.get(&at)?;
        let key = pair(at, next);
        if !scope.contains(&next) || !confirmed.contains(&key) || !prefix.insert(key) {
            return None;
        }
        at = next;
    }
    Some(prefix)
}

impl Discovery<'_> {
    fn confirmed_tails<'a>(
        &self,
        frontier: &'a DeliveryFrontier,
        scope: &BTreeSet<Uuid>,
        projection: &RoomProjection,
    ) -> ConfirmedTails<'a> {
        let relays = projection.frontier_relays();
        frontier.confirmed_tails(|a, b| {
            scope.contains(&a)
                && scope.contains(&b)
                && relays.contains(&a)
                && self.confirmed.contains(&pair(a, b))
        })
    }

    /// `depth` is how many hops below the source the offered parent sits.
    fn rank(&self, edge: &DiscoveryEdge, depth: usize) -> CrossingRank {
        (
            !self.confirmed.contains(&edge.endpoints),
            !self.transports.pending_spare(edge),
            !self.transports.pending(edge),
            self.transports.retry_after(edge),
            depth,
            edge.endpoints,
        )
    }

    fn crossings<'a>(
        &'a self,
        frontier: &'a DeliveryFrontier,
        scope: &'a BTreeSet<Uuid>,
    ) -> impl Iterator<Item = (CrossingRank, DiscoveryEdge, Rc<BTreeSet<Pair>>, Uuid, bool)> + 'a
    {
        let mut prefixes = BTreeMap::new();
        frontier.crossings().filter_map(move |(from, to, terminal)| {
            if !scope.contains(&from) || !scope.contains(&to) {
                return None;
            }
            let key = pair(from, to);
            let edge = DiscoveryEdge::current(key, self.identity)?;
            if self.transports.has_pair(key)
                && !self.transports.pending(&edge)
                && !self.confirmed.contains(&key)
            {
                return None;
            }
            let prefix = prefixes
                .entry(from)
                .or_insert_with(|| {
                    confirmed_prefix(&self.confirmed, scope, frontier, from).map(Rc::new)
                })
                .as_ref()?;
            // The prefix is the offered parent's confirmed path up to the source.
            let rank = self.rank(&edge, prefix.len());
            Some((rank, edge, prefix.clone(), to, terminal))
        })
    }

    // Keep proven paths beyond the sparse standby graph, and let eligible
    // attempts finish. Neither operation starts a new attempt.
    fn retain_existing(
        &self,
        confirmed: impl IntoIterator<Item = Pair>,
        pending: impl IntoIterator<Item = Pair>,
        online: &BTreeSet<Uuid>,
        interest: Interest,
        plan: &mut DiscoveryPlan,
    ) {
        let both_online = |&(a, b): &Pair| online.contains(&a) && online.contains(&b);
        for pair in confirmed.into_iter().filter(both_online) {
            plan.keep(self.proposal(pair), interest);
        }
        for pair in pending.into_iter().filter(both_online) {
            if let Some(edge) = DiscoveryEdge::current(pair, self.identity)
                .filter(|edge| self.transports.pending(edge))
            {
                plan.keep(edge, Interest::Idle);
            }
        }
    }

    fn standby(
        &self,
        peers: &BTreeSet<Uuid>,
        links: &BTreeSet<Pair>,
        interest: Interest,
        plan: &mut DiscoveryPlan,
    ) {
        for pair in crate::connectivity::standby(peers, links, |pair| {
            self.transports.rejected(&self.proposal(pair))
        }) {
            plan.keep(self.proposal(pair), interest);
        }
    }
    fn proposal(&self, endpoints: Pair) -> DiscoveryEdge {
        DiscoveryEdge::current(endpoints, self.identity).unwrap()
    }
    fn current(&self, edge: &DiscoveryEdge) -> bool {
        DiscoveryEdge::current(edge.endpoints, self.identity).as_ref() == Some(edge)
    }
    fn carry(
        &self,
        projection: &RoomProjection,
        demand: &BTreeSet<Pair>,
        scope: &BTreeSet<Uuid>,
        repairs: &Repairs,
        plan: &mut DiscoveryPlan,
    ) {
        for (key, repair) in repairs {
            let (room, edge) = key;
            if *room == projection.summary.id
                && demand.contains(&edge.endpoints)
                && scope.contains(&edge.endpoints.0)
                && scope.contains(&edge.endpoints.1)
                && self.current(edge)
            {
                plan.retained.insert(key.clone());
                let carried_edge = |e: &DiscoveryEdge| {
                    scope.contains(&e.endpoints.0)
                        && scope.contains(&e.endpoints.1)
                        && self.current(e)
                };
                let joined = repair.joined && repair.segments.iter().all(|edge| {
                    carried_edge(edge) && self.confirmed.contains(&edge.endpoints)
                });
                let carried =
                    repair
                        .segments
                        .iter()
                        .chain(repair.trial.iter())
                        .filter(|e| carried_edge(e) && self.confirmed.contains(&e.endpoints));
                for edge in carried {
                    let interest = if joined && repair.segments.contains(edge) {
                        Interest::Delivery
                    } else {
                        Interest::Activity
                    };
                    plan.keep(edge.clone(), interest);
                }
                if let Some(e) = repair.trial.as_ref().filter(|e| {
                    carried_edge(e)
                        && self.transports.pending(e)
                        && !self.confirmed.contains(&e.endpoints)
                }) {
                    plan.keep(e.clone(), Interest::Activity);
                    let mut pending = Repair {
                        trial: Some(e.clone()),
                        ..Repair::default()
                    };
                    let links = repair
                        .segments
                        .iter()
                        .filter_map(|edge| {
                            (carried_edge(edge) && self.confirmed.contains(&edge.endpoints))
                                .then_some(edge.endpoints)
                        })
                        .collect();
                    let (source, viewer) = edge.endpoints;
                    if pending.retain_frontiers(source, viewer, &links, |p| self.proposal(p)) {
                        plan.completions.push((
                            e.clone(),
                            pending.segments.iter().map(|edge| edge.endpoints).collect(),
                        ));
                    }
                }
            }
        }
    }
    fn room_suggestions(
        &self,
        projection: &RoomProjection,
        scope: &BTreeSet<Uuid>,
        requested: &BTreeMap<Pair, PairDemand>,
    ) -> BTreeMap<Pair, (DiscoveryEdge, BTreeSet<Pair>)> {
        let mut suggestions = BTreeMap::new();
        let mut chosen = BTreeMap::<Pair, CrossingRank>::new();
        for frontier in &projection.delivery_frontiers {
            let source = frontier.source;
            if !scope.contains(&source) {
                continue;
            }
            let targets: Vec<_> = frontier
                .waiting
                .iter()
                .copied()
                .filter(|&t| {
                    let direct = pair(source, t);
                    scope.contains(&t)
                        && requested.get(&direct).is_some_and(|demand| demand.waiting_route)
                })
                .collect();
            if targets.is_empty() {
                continue;
            }
            // Keep one extra option because a receiver's direct pair has its own request.
            let mut entering = BTreeMap::<(Uuid, bool), Vec<_>>::new();
            for (rank, edge, prefix, to, terminal) in self.crossings(frontier, scope) {
                let edges = entering.entry((to, terminal)).or_default();
                let pos = edges.partition_point(|(r, _, _)| *r <= rank);
                if pos < 2 {
                    edges.insert(pos, (rank, edge, prefix));
                    edges.truncate(2);
                }
            }
            let tails = self.confirmed_tails(frontier, scope, projection);
            for target in targets {
                let direct = pair(source, target);
                let tail = tails.tail(target);
                let best = entering
                    .iter()
                    .filter(|((to, leaf), _)| tail.contains_key(to) && (!*leaf || *to == target))
                    .filter_map(|(&(to, _), options)| {
                        options
                            .iter()
                            .find(|(_, e, _)| e.endpoints != direct)
                            .map(|(r, e, prefix)| (r, e, prefix, to))
                    })
                    .min_by_key(|(r, _, _, _)| **r);
                if let Some((r, edge, prefix, at)) = best {
                    if chosen.get(&direct).is_some_and(|old| old <= r) {
                        continue;
                    }
                    let segments = path_segments(prefix, at, &tail);
                    chosen.insert(direct, *r);
                    suggestions.insert(direct, (edge.clone(), segments));
                }
            }
        }
        suggestions
    }
    fn repair(
        &self,
        projection: &RoomProjection,
        scope: &BTreeSet<Uuid>,
        requested: &BTreeMap<Pair, PairDemand>,
        demand: &mut BTreeSet<Pair>,
        repairs: &mut Repairs,
        plan: &mut DiscoveryPlan,
    ) {
        let before = plan.advised.len();
        let mut suggestions = self.room_suggestions(projection, scope, requested);
        // A terminal direct failure opens one room-local recovery trial.
        for (&pair @ (source, viewer), request) in requested {
            let allowed =
                |id| id == viewer || id == source || projection.relay_session_ids.contains(&id);
            plan.relevant_failures.extend(
                self.transports
                    .failures()
                    .filter(|edge| {
                        allowed(edge.endpoints.0) && allowed(edge.endpoints.1) && self.current(edge)
                    })
                    .cloned(),
            );
            if !scope.contains(&viewer) || !scope.contains(&source) {
                continue;
            }
            let direct = self.proposal(pair);
            if request.waiting_direct {
                plan.required_retries.insert(direct.clone());
                plan.keep(direct.clone(), Interest::Activity);
                if !request.waiting_route {
                    demand.remove(&pair);
                    continue;
                }
            }
            let view = std::cell::LazyCell::new(|| {
                let eligible: BTreeSet<_> =
                    scope.iter().copied().filter(|id| allowed(*id)).collect();
                let links = scoped_pairs(&self.confirmed, &eligible);
                (eligible, links)
            });
            if request.waiting_route {
                let mut proven = self
                    .transports
                    .failures()
                    .chain(self.transports.pending_edges())
                    .filter(|edge| self.current(edge) && self.transports.previously_confirmed(edge))
                    .map(|edge| {
                        (
                            edge.endpoints,
                            self.transports.retry_after(edge).unwrap_or(0),
                        )
                    })
                    .peekable();
                if proven.peek().is_some() {
                    let (eligible, links) = &*view;
                    if let Some(key) =
                        crate::connectivity::retry_candidate(eligible, links, pair, proven)
                    {
                        let edge = self.proposal(key);
                        plan.required_retries.insert(edge.clone());
                        plan.keep(edge.clone(), Interest::Activity);
                        let mut restore = Repair {
                            trial: Some(edge.clone()),
                            ..Repair::default()
                        };
                        let completes =
                            restore.retain_frontiers(source, viewer, links, |p| self.proposal(p));
                        for segment in &restore.segments {
                            plan.keep(segment.clone(), Interest::Activity);
                        }
                        if completes {
                            let prefix = restore.segments.iter().map(|e| e.endpoints).collect();
                            plan.completions.push((edge, prefix));
                        }
                    }
                }
            }
            let confirmed_gap = request.waiting_route
                && self.confirmed.contains(&pair)
                && projection.delivery_frontiers.iter().any(|f| {
                    (f.source == source && f.waiting.contains(&viewer))
                        || (f.source == viewer && f.waiting.contains(&source))
                });
            if !self.transports.rejected(&direct) && !confirmed_gap {
                if !self.confirmed.contains(&pair) {
                    if request.waiting_route {
                        if let Some((missing, segments)) = suggestions.remove(&pair) {
                            if !segments.is_empty() && !self.transports.rejected(&missing) {
                                for segment in &segments {
                                    plan.keep(self.proposal(*segment), Interest::Activity);
                                }
                                if self.transports.pending(&missing) {
                                    plan.keep(missing.clone(), Interest::Spare);
                                } else if self.confirmed.contains(&missing.endpoints) {
                                    plan.keep(missing.clone(), Interest::Activity);
                                }
                                plan.spare.push((direct.clone(), missing, segments));
                            }
                        }
                        plan.completions.push((direct.clone(), BTreeSet::new()));
                    }
                    if request.direct_recovery {
                        plan.direct_retries.insert(direct.clone());
                    }
                    plan.keep(direct, Interest::Activity);
                }
                continue;
            }
            if !request.waiting_route {
                if request.direct_recovery && !self.confirmed.contains(&pair) {
                    plan.direct_retries.insert(direct.clone());
                    plan.keep(direct, Interest::Activity);
                }
                continue;
            }
            let (eligible, links) = &*view;
            demand.remove(&pair);
            let key = (projection.summary.id.clone(), direct);
            plan.retained.insert(key.clone());
            let repair = repairs.entry(key.clone()).or_default();
            repair.trial = None;
            repair.joined = false;
            let suggestion = suggestions.remove(&pair);
            if let Some((edge, prefix)) = &suggestion {
                if links.contains(&edge.endpoints) {
                    repair.joined = true;
                    repair.segments = prefix.iter().map(|&key| self.proposal(key)).collect();
                    repair.segments.insert(edge.clone());
                    for leg in &repair.segments {
                        plan.keep(leg.clone(), Interest::Delivery);
                    }
                    continue;
                }
            }
            let fresh = suggestion
                .as_ref()
                .filter(|(e, _)| !self.transports.rejected(e))
                .map(|(e, _)| e.endpoints);
            let trial = fresh
                .or_else(|| {
                    crate::connectivity::repair_candidate(
                        eligible,
                        links,
                        &[pair].into(),
                        |a, b| {
                            let e = self.proposal((a, b));
                            !links.contains(&(a, b))
                                && !self.transports.rejected(&e)
                                && (self.transports.pending(&e)
                                    || !self.transports.has_pair((a, b)))
                        },
                    )
                })
                .or_else(|| {
                    let failures = self.transports.failures().filter_map(|edge| {
                        if !self.current(edge) || self.transports.has_pair(edge.endpoints) {
                            return None;
                        }
                        Some((edge.endpoints, self.transports.retry_after(edge)?))
                    });
                    let physical =
                        crate::connectivity::retry_candidate(eligible, links, pair, failures);
                    let suggested = suggestion.as_ref().map(|(e, _)| e.endpoints);
                    physical
                        .into_iter()
                        .chain(suggested)
                        .min_by_key(|&p| self.transports.retry_after(&self.proposal(p)))
                });
            if let Some(edge) = trial {
                let trial = self.proposal(edge);
                if self.transports.rejected(&trial) {
                    plan.required_retries.insert(trial.clone());
                }
                plan.keep(trial.clone(), Interest::Activity);
                repair.trial = Some(trial);
            }
            if let Some((trial, prefix)) = suggestion
                .as_ref()
                .filter(|(e, _)| repair.trial.as_ref() == Some(e))
            {
                repair.joined = false;
                repair.segments = prefix.iter().map(|p| self.proposal(*p)).collect();
                if self.transports.pending(trial) {
                    for edge in &repair.segments {
                        plan.keep(edge.clone(), Interest::Activity);
                    }
                }
                plan.advised.insert(key);
                plan.completions.push((trial.clone(), prefix.clone()));
                continue;
            }
            let bridges =
                repair.retain_frontiers(source, viewer, links, |pair| self.proposal(pair));
            let interest = if repair.joined {
                Interest::Delivery
            } else {
                Interest::Activity
            };
            for edge in &repair.segments {
                plan.keep(edge.clone(), interest);
            }
            if let Some(trial) = repair.trial.as_ref().filter(|_| !repair.joined && bridges) {
                let prefix = repair.segments.iter().map(|edge| edge.endpoints).collect();
                plan.completions.push((trial.clone(), prefix));
            }
        }
        if plan.advised.len() > before {
            for &key in &self.confirmed {
                if scope.contains(&key.0) && scope.contains(&key.1) {
                    plan.keep(self.proposal(key), Interest::Recovering);
                    plan.temporary.insert(key);
                }
            }
        }
    }

    fn ordinary(
        &self,
        scope: &BTreeSet<Uuid>,
        graph: &BTreeSet<Pair>,
        demand: &BTreeSet<Pair>,
        plan: &mut DiscoveryPlan,
    ) {
        let available = |a: Uuid, b: Uuid| {
            let pair = pair(a, b);
            !self.transports.has_pair(pair) || self.transports.pending(&self.proposal(pair))
        };
        if let Some(first) = crate::connectivity::candidate(scope, graph, demand, available) {
            let edge = self.proposal(first);
            // Keep one alternative while the primary is unconfirmed.
            if self.transports.pending(&edge) || self.transports.rejected(&edge) {
                if let Some(next) = crate::connectivity::candidate(scope, graph, demand, |a, b| {
                    (a, b) != first && available(a, b)
                }) {
                    plan.keep(self.proposal(next), Interest::Activity);
                }
            }
            plan.keep(edge, Interest::Activity);
        }
    }
}
impl Channel {
    pub(super) fn reconcile_transports(&mut self, endpoints: &BTreeMap<Uuid, Endpoint>, now: u64) -> BTreeSet<Pair> {
        let service = self.service_transit;
        let discovery = Discovery {
            identity: &self.identity,
            transports: &self.transports,
            confirmed: self.transports.confirmed_pairs(&self.identity).collect(),
        };
        let mut plan = DiscoveryPlan::default();
        let online: BTreeSet<_> = endpoints
            .iter()
            .filter_map(|(&id, endpoint)| endpoint.online_peer().then_some(id))
            .collect();
        let peer_standby = self.transit_policy != TransitPolicy::uniform(TransitMode::Required);
        let channel_standby = peer_standby && self.standby_scope == StandbyScope::Channel;
        let prepare_alternatives = self.standby_scope != StandbyScope::Activity;
        let both_online = |(a, b): Pair| online.contains(&a) && online.contains(&b);
        if channel_standby {
            discovery.retain_existing(
                discovery.confirmed.iter().copied(),
                self.transports.pending_edges().map(|edge| edge.endpoints),
                &online, Interest::Channel, &mut plan,
            );
            discovery.standby(&online, &discovery.confirmed, Interest::Channel, &mut plan);
        }
        let pending = std::cell::LazyCell::new(|| {
            self.transports.pending_edges().map(|edge| edge.endpoints).collect::<BTreeSet<_>>()
        });
        for room in self
            .remote
            .values()
            .filter(|room| Self::host_online(&self.identity, room))
        {
            let Some(projection) = room.projection() else {
                continue;
            };
            let selected_service = service.filter(|_| projection.allow_service_relay).map(|s| s.session_id);
            let requested = projection.requested_pairs(self.transit_policy, selected_service);
            let mut demand: BTreeSet<_> = requested.keys().copied().collect();
            let mut scope = room.planning_sessions(service, None);
            scope.retain(|id| online.contains(id));
            // While the host acknowledges a failed pair, only carry existing uses
            // from that projection. Other invalidations wait for fresh room grants.
            if let Some(binding) = room
                .binding()
                .filter(|binding| scope.is_empty() && binding.awaiting_pair_failure())
            {
                for &pair in discovery.confirmed.intersection(&demand) {
                    plan.retain_direct(&discovery, pair, requested[&pair].waiting());
                }
                let retained_scope = RemoteRoom::projected_sessions(
                    binding,
                    projection,
                    service,
                    None,
                );
                discovery.carry(
                    projection,
                    &demand,
                    &retained_scope,
                    &self.repairs,
                    &mut plan,
                );
            }
            let graph = scoped_pairs(&discovery.confirmed, &scope);
            // A suspended projection can retain in-flight delivery but cannot open new links.
            if peer_standby && self.standby_scope == StandbyScope::Room {
                let retained = room.binding().filter(|_| scope.is_empty())
                    .map(|binding| RemoteRoom::projected_sessions(binding, projection, service, None));
                let peers = retained.as_ref().unwrap_or(&scope);
                let retained_graph = retained.as_ref().map(|ids| scoped_pairs(&discovery.confirmed, ids));
                discovery.retain_existing(
                    retained_graph.as_ref().unwrap_or(&graph).iter().copied(),
                    scoped_pairs(&pending, peers),
                    &online, Interest::Room, &mut plan,
                );
            } else if scope.is_empty() && self.standby_scope == StandbyScope::Activity {
                discovery.retain_existing(
                    discovery.confirmed.intersection(&demand).copied(),
                    demand.iter().copied(),
                    &online, Interest::Delivery, &mut plan,
                );
            }
            if peer_standby && self.standby_scope != StandbyScope::Activity {
                discovery.standby(&scope, &graph, Interest::Room, &mut plan);
            }
            for &pair in graph.intersection(&demand) {
                plan.retain_direct(&discovery, pair, requested[&pair].waiting());
            }
            discovery.repair(
                projection,
                &scope,
                &requested,
                &mut demand,
                &mut self.repairs,
                &mut plan,
            );
            // Anticipatory bridges need standby retention. Without it, confirming
            // an unused bridge drops it and immediately exposes the same gap.
            if prepare_alternatives {
                discovery.ordinary(&scope, &graph, &demand, &mut plan);
            }
        }
        if peer_standby {
            let eligible = |edge: &DiscoveryEdge| discovery.current(edge) && both_online(edge.endpoints);
            // Remember rejected socket generations independently of permission to start new attempts.
            plan.relevant_failures.extend(self.transports.failures().filter(|edge| eligible(edge)).cloned());
        }
        self.repairs.retain(|key, _| plan.retained.contains(key));
        plan.relevant_failures
            .extend(plan.interests.keys().cloned());
        self.transports.retain_failures(&plan.relevant_failures);
        // A covering projection acknowledges delivery. Keep that receipt for
        // this binding only while the physical failure still applies.
        for binding in self
            .remote
            .values_mut()
            .filter_map(|room| room.binding_mut())
        {
            binding.forget_acknowledged_failures(|pair| {
                DiscoveryEdge::current(pair, &self.identity)
                    .is_some_and(|edge| self.transports.rejected(&edge))
            });
        }
        let bound_projections = self
            .remote
            .values()
            .filter(|room| room.is_bound())
            .filter_map(|room| room.projection());
        let mut changed = self.transports.reconcile_with_standby(
            bound_projections
                .clone()
                .flat_map(|projection| projection.flows.iter().cloned()),
            bound_projections.flat_map(RoomProjection::room_data_grants),
            &plan.interests,
            &plan.completions,
            &plan.required_retries,
            &plan.direct_retries,
            &self.transports.recovering_pairs(&self.identity),
            now,
        );
        plan.finish_repairs(&mut self.transports, &self.identity, &mut self.repairs, now, &mut changed, |id| {
            let room = self.remote.get(id)?;
            Some((
                room.projection()?,
                room.planning_sessions(service, None).intersection(&online).copied().collect(),
            ))
        });
        for (direct, missing, segments) in plan.spare {
            if prepare_alternatives && self.transports.pending(&direct)
                && !self.transports.has_pair(missing.endpoints)
                && segments.iter().all(|&key| self.transports.is_confirmed(key, &self.identity))
            {
                self.transports.try_completion(&missing, &segments, Interest::Spare, now, &mut changed);
            }
        }
        if channel_standby {
            self.transports.grow_idle(&online, &self.identity, &mut changed);
        }
        changed
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::identity::{Admission, PeerCapabilities};

    #[test]
    fn scoped_pairs_match_full_filter_for_every_room_subset() {
        let ids = [Uuid::nil(), Uuid::from_u128(1), Uuid::from_u128(2), Uuid::max()];
        let [a, b, c, d] = ids;
        let pairs = [(a, b), (a, d), (b, d), (c, d)].into();
        for mask in 0..16 {
            let peers: BTreeSet<_> = ids.iter().enumerate()
                .filter_map(|(i, &id)| (mask & (1 << i) != 0).then_some(id))
                .collect();
            let actual = scoped_pairs(&pairs, &peers);
            let expected = pairs.iter().copied()
                .filter(|(x, y)| peers.contains(x) && peers.contains(y))
                .collect::<BTreeSet<_>>();
            assert_eq!(actual, expected);
        }
    }

    #[test]
    fn retention_keeps_only_current_online_attempts_at_idle_priority() {
        let mut identity = Identity::new(String::new());
        let [a, b, c, offline, stale] = join(&mut identity, ["a", "b", "c", "offline", "stale"]);
        let mut book = TransportBook::default();
        let pending = [pair(a, c), pair(a, offline), pair(b, stale)];
        let attempts = pending.map(|p| (DiscoveryEdge::current(p, &identity).unwrap(), Interest::Activity));
        book.reconcile_with_standby(
            [], [], &attempts.into(), &[], &BTreeSet::new(), &BTreeSet::new(), &BTreeSet::new(), 0,
        );
        assert_eq!(book.pending_edges().count(), pending.len());
        identity.sessions.get_mut(&stale).unwrap().connection = Some(Uuid::new_v4());
        let discovery = Discovery {
            identity: &identity,
            transports: &book,
            confirmed: [pair(a, b), pair(b, offline)].into(),
        };
        for interest in [Interest::Channel, Interest::Room, Interest::Delivery] {
            let mut plan = DiscoveryPlan::default();
            discovery.retain_existing(
                discovery.confirmed.iter().copied(),
                pending.into_iter().chain([pair(b, c)]),
                &[a, b, c, stale].into(),
                interest,
                &mut plan,
            );
            assert!(plan.interests == [
                (discovery.proposal(pair(a, b)), interest),
                (discovery.proposal(pair(a, c)), Interest::Idle),
            ].into());
        }
    }

    #[test]
    fn repair_reserves_the_trial_prefix_without_pinning_idle_neighbors() {
        let id = Uuid::from_u128;
        let edge = |pair| DiscoveryEdge { endpoints: pair, sockets: pair };
        let mut repair = Repair::default();
        repair.trial = Some(edge((id(2), id(4))));
        let links = [(id(1), id(2)), (id(1), id(3))].into();
        assert!(repair.retain_frontiers(id(1), id(4), &links, edge));
        assert_eq!(repair.segments.len(), 1);
        assert!(repair.segments.contains(&edge((id(1), id(2)))));
        assert!(!repair.joined);

        repair.trial = Some(edge((id(2), id(5))));
        assert!(!repair.retain_frontiers(id(1), id(4), &links, edge));
        assert!(!repair.joined);

        let mut linked = links;
        linked.insert((id(2), id(4)));
        assert!(!repair.retain_frontiers(id(1), id(4), &linked, edge));
        assert!(repair.joined);
        assert_eq!(repair.segments.len(), 2);
    }

    #[test]
    fn pending_direct_delivery_uses_either_confirmed_relay_leg() {
        use crate::{access::RoomState, room::RoomRuntime, wire::{HostingMode, Kind, RoomAccess}};

        for (source_leg_confirmed, can_prepare_udp) in [(true, false), (false, false), (false, true)] {
            let mut ch = Channel::new(String::new(), vec![serde_json::json!({"urls":["stun:a.test","stun:b.test"]})]);
            let mut peers = join(&mut ch.identity, ["writer", "source", "relay", "viewer", "display", "publisher"]);
            peers.sort();
            let [writer, relay, source, viewer, publisher, display] = peers;
            let helper = if source_leg_confirmed { viewer } else { source };
            for id in peers {
                ch.identity.sessions.get_mut(&id).unwrap().capabilities.can_prepare_udp = can_prepare_udp;
            }
            let user = ch.identity.sessions[&helper].user_id;
            ch.identity.sessions.get_mut(&display).unwrap().user_id = user;
            ch.identity.sessions.get_mut(&display).unwrap().helper_session_id = Some(helper);
            let ep = ch.identity.endpoints();
            let mut policy = RoomState::new("r".into(), "Room".into(), Default::default(),
                ep[&writer].member.user_id, RoomAccess::Public, false, None).unwrap();
            policy.grants.extend(ep.values().map(|endpoint| endpoint.member.user_id));
            let mut room = RoomRuntime::new(policy);
            room.set_writer(writer, HostingMode::Lightweight);
            for peer in peers {
                room.browse(ep[&peer].member, peer, true).unwrap();
                room.set_relay_capacity(ep[&peer].member, peer, Some(u32::from(peer == relay))).unwrap();
            }
            let support = if source_leg_confirmed { pair(source, relay) } else { pair(viewer, relay) };
            let spare = pair(helper, relay);
            let direct = pair(source, viewer);
            let required = pair(helper, display);
            let row = |ch: &Channel, (left, right)| ch.transports.snapshot(left, |_, _| None, |_| Default::default())
                .into_iter().find(|p| p.peer_id == right).map(|p| p.id);
            // Leave only the three contested pairs unconfirmed.
            let mut interests = BTreeMap::new();
            for (index, left) in peers.iter().enumerate() {
                for &right in &peers[index + 1..] {
                    let key = pair(*left, right);
                    if [spare, direct, pair(viewer, display)].contains(&key) || (!source_leg_confirmed &&
                        [required, pair(publisher, display), pair(publisher, relay)].contains(&key)) { continue; }
                    let edge = DiscoveryEdge::current(key, &ch.identity).unwrap();
                    interests.insert(edge.clone(), Interest::Activity);
                    ch.transports.reconcile_with_standby([], [], &interests, &[], &Default::default(),
                        &Default::default(), &Default::default(), 0);
                    let id = row(&ch, key).unwrap();
                    let (a, b) = edge.sockets;
                    ch.transports.connected(key.0, a, Some(b), id);
                    ch.transports.connected(key.1, b, Some(a), id);
                }
            }
            let publish = |room: &mut RoomRuntime, sender| {
                let publication = Uuid::new_v4();
                room.publish(ep[&sender].member, sender, publication, Kind::Screen,
                    Some(crate::wire::VideoSettings {
                        degradation_preference: crate::wire::DegradationPreference::Balanced,
                        ceiling: crate::wire::VideoCeiling {
                            resolution: crate::wire::VideoResolution { width: 640, height: 480 },
                            max_framerate: 30., max_bitrate: 1_000_000,
                        },
                    }), Some(Default::default()), None).unwrap();
                publication
            };
            let publication = publish(&mut room, source);
            room.subscribe(ep[&viewer].member, viewer, publication, true).unwrap();
            let projection = room.projection(&ep, Uuid::nil());
            ch.remote.insert("r".into(), RemoteRoom::hosted_for_test(
                crate::remote::Binding::for_test(
                    Uuid::new_v4(), writer, ch.identity.sessions[&writer].connection.unwrap(), 1, 1,
                ),
                projection,
            ));
            let turn = |ch: &mut Channel, room: &mut RoomRuntime, now| {
                room.reconcile_with_pairs(&ep, now, &ch.transports.confirmed_pairs(&ch.identity).collect());
                ch.remote.get_mut("r").unwrap().replace_projection(room.projection(&ep, Uuid::nil()));
                ch.reconcile_transports(&ep, now);
            };
            turn(&mut ch, &mut room, 1);
            let direct_id = row(&ch, direct).unwrap();
            let support_id = row(&ch, support).unwrap();
            let spare_id = row(&ch, spare).expect("pending relay leg");
            let spare_edge = DiscoveryEdge::current(spare, &ch.identity).unwrap();
            assert!(ch.transports.pending(&spare_edge));
            turn(&mut ch, &mut room, 2);
            assert_eq!(row(&ch, spare), Some(spare_id));
            assert!(ch.transports.pending(&spare_edge));

            if source_leg_confirmed { continue; }
            let second = publish(&mut room, publisher);
            room.subscribe(ep[&display].member, display, second, true).unwrap();
            turn(&mut ch, &mut room, 3);
            let required_id = row(&ch, required).expect("necessary display connection admitted");
            assert_eq!(row(&ch, spare), Some(spare_id));
            assert!(ch.transports.pending(&spare_edge));
            let (a, b) = DiscoveryEdge::current(required, &ch.identity).unwrap().sockets;
            assert!(!ch.transports.connected(required.0, a, Some(b), required_id));
            assert!(ch.transports.connected(required.1, b, Some(a), required_id));
            assert_eq!(row(&ch, direct), Some(direct_id));
            assert_eq!(row(&ch, support), Some(support_id));
        }
    }

    #[test]
    fn a_confirmed_waiter_tail_keeps_a_live_delivery_spare() {
        use crate::{access::RoomState, room::RoomRuntime, wire::{HostingMode, Kind, RoomAccess}};
        let mut ch = Channel::new(String::new(), vec![]);
        let mut peers = join(&mut ch.identity, ["host", "source", "reader", "viewer"]);
        peers.sort();
        let [host, source, reader, viewer] = peers;
        let ep = ch.identity.endpoints();
        let mut policy = RoomState::new("r".into(), "Room".into(), Default::default(),
            ep[&host].member.user_id, RoomAccess::Public, false, None).unwrap();
        policy.grants.extend(ep.values().map(|endpoint| endpoint.member.user_id));
        let mut room = RoomRuntime::new(policy);
        room.set_writer(host, HostingMode::Lightweight);
        for id in peers { room.browse(ep[&id].member, id, true).unwrap(); }
        for id in [source, reader, viewer] { room.set_voice(ep[&id].member, id, true, id != source, false).unwrap(); }
        room.publish(ep[&source].member, source, Uuid::new_v4(), Kind::Voice, None, None, None).unwrap();
        let row = |ch: &Channel, (a,b)| ch.transports.snapshot(a, |_, _| None, |_| Default::default())
            .into_iter().find(|p| p.peer_id == b).map(|p| p.id);
        let supply = pair(source, host);
        let edge = DiscoveryEdge::current(supply, &ch.identity).unwrap();
        ch.transports.reconcile_with_standby([], [], &[(edge.clone(), Interest::Activity)].into(), &[],
            &Default::default(), &Default::default(), &Default::default(), 0);
        let id = row(&ch, supply).unwrap();
        ch.transports.connected(supply.0, edge.sockets.0, Some(edge.sockets.1), id);
        ch.transports.connected(supply.1, edge.sockets.1, Some(edge.sockets.0), id);
        room.reconcile_with_pairs(&ep, 0, &ch.transports.confirmed_pairs(&ch.identity).collect());
        ch.remote.insert("r".into(), RemoteRoom::hosted_for_test(
            crate::remote::Binding::for_test(Uuid::new_v4(), host, ch.identity.sessions[&host].connection.unwrap(), 1, 1),
            room.projection(&ep, Uuid::nil())));
        let turn = |ch: &mut Channel, room: &mut RoomRuntime, now| {
            room.reconcile_with_pairs(&ep, now, &ch.transports.confirmed_pairs(&ch.identity).collect());
            ch.remote.get_mut("r").unwrap().replace_projection(room.projection(&ep, Uuid::nil()));
            ch.reconcile_transports(&ep, now);
        };
        turn(&mut ch, &mut room, 1);
        let direct_reader = row(&ch, pair(source, reader)).unwrap();
        let direct_viewer = row(&ch, pair(source, viewer)).unwrap();
        let spare = pair(host, reader);
        let spare_id = row(&ch, spare).expect("the established source prefix offers a spare");
        let tail = pair(reader, viewer);
        let tail_id = row(&ch, tail).expect("the two waiting participants have a normal pending pair");
        let tail_edge = DiscoveryEdge::current(tail, &ch.identity).unwrap();
        ch.transports.connected(tail.0, tail_edge.sockets.0, Some(tail_edge.sockets.1), tail_id);
        ch.transports.connected(tail.1, tail_edge.sockets.1, Some(tail_edge.sockets.0), tail_id);
        turn(&mut ch, &mut room, 2);
        assert_eq!(row(&ch, spare), Some(spare_id), "a new confirmed tail must not replace the live spare with another unproved source leg");
        assert_eq!(row(&ch, pair(source, reader)), Some(direct_reader));
        assert_eq!(row(&ch, pair(source, viewer)), Some(direct_viewer));
        assert!(ch.transports.pending(&DiscoveryEdge::current(spare, &ch.identity).unwrap()));

        // A former spare has no special lease after failure, lost forwarding scope or demand.
        let spare_edge = DiscoveryEdge::current(spare, &ch.identity).unwrap();
        assert!(ch.transports.pending_spare(&spare_edge));
        let mut failed = ch.clone();
        failed.transports.retire(spare_id, &failed.identity, 3);
        let mut failed_room = room.clone();
        turn(&mut failed, &mut failed_room, 3);
        assert!(!failed.transports.pending_spare(&spare_edge));
        let mut revoked = ch.clone();
        let mut revoked_room = room.clone();
        revoked_room.set_relay_capacity(ep[&host].member, host, Some(0)).unwrap();
        turn(&mut revoked, &mut revoked_room, 3);
        assert!(!revoked.transports.pending_spare(&spare_edge));
        let mut stopped = ch.clone();
        let mut stopped_room = room.clone();
        for id in [reader, viewer] { stopped_room.set_voice(ep[&id].member, id, false, true, false).unwrap(); }
        turn(&mut stopped, &mut stopped_room, 3);
        assert!(!stopped.transports.pending_spare(&spare_edge));

        // A real completed delivery wins over the spare; preserving work is not pinning it.
        let direct = pair(source, reader);
        let edge = DiscoveryEdge::current(direct, &ch.identity).unwrap();
        ch.transports.connected(direct.0, edge.sockets.0, Some(edge.sockets.1), direct_reader);
        ch.transports.connected(direct.1, edge.sockets.1, Some(edge.sockets.0), direct_reader);
        turn(&mut ch, &mut room, 3);
        assert!(room.flows().any(|flow| flow.sender == source && flow.receiver == reader && flow.selected));
        assert!(room.flows().any(|flow| flow.receiver == viewer && flow.selected));
        assert!(room.projection(&ep, Uuid::nil()).delivery_frontiers.is_empty());
    }
    fn join<const N: usize>(identity: &mut Identity, names: [&str; N]) -> [Uuid; N] {
        names.map(|name| {
            identity
                .admit(
                    &Default::default(),
                    Admission {
                        app_forwarding_limit: None,
                        app_forwarding_seq: 0,
                        version: crate::PRODUCT_VERSION,
                        snapshot_form: Default::default(),
                        name,
                        avatar: None,
                        capabilities: PeerCapabilities {
                            can_use_peer_transport: true,
                            ..PeerCapabilities::default()
                        },
                        credential: None,
                        owner_key: None,
                        resume: None,
                    },
                    Uuid::new_v4(),
                    0,
                )
                .unwrap()
                .session_id
        })
    }

    #[test]
    fn recovery_reconnects_the_writer_and_relay_between_confirmed_end_legs() {
        use crate::{access::RoomState, room::RoomRuntime, wire::{HostingMode, RoomAccess}};
        let mut identity = Identity::new(String::new());
        let [source, writer, relay, viewer] = join(&mut identity, ["Source", "Host", "Relay", "Viewer"]);
        let endpoints = identity.endpoints();
        let mut room = RoomRuntime::new(RoomState::new(
            "room".into(), "Room".into(), Default::default(), endpoints[&writer].member.user_id,
            RoomAccess::Public, false, None,
        ).unwrap());
        room.set_writer(writer, HostingMode::Lightweight);
        for browser in [source, relay, viewer] {
            room.browse(endpoints[&browser].member, browser, true).unwrap();
        }
        let projection = room.projection(&endpoints, Uuid::nil());
        assert!(!projection.views[&writer].reading);
        let pair = |a: Uuid, b: Uuid| (a.min(b), a.max(b));
        let direct = pair(source, viewer);
        let mut transports = TransportBook::default();
        // The network fixture blocks the three shortcuts throughout the outage.
        for key in [direct, pair(source, relay), pair(writer, viewer)] {
            let edge = DiscoveryEdge::current(key, &identity).unwrap();
            transports.reconcile_with_standby([], [], &[(edge, Interest::Activity)].into(),
                &[], &BTreeSet::new(), &BTreeSet::new(), &BTreeSet::new(), 0);
            let attempt = transports.snapshot(key.0, |_, _| None, |_| Default::default())[0].id;
            transports.retire(attempt, &identity, 0);
        }
        let discovery = Discovery {
            identity: &identity, transports: &transports,
            confirmed: [pair(source, writer), pair(relay, viewer)].into(),
        };
        let mut plan = DiscoveryPlan::default();
        discovery.repair(
            &projection, &[source, writer, relay, viewer].into(), &[(direct, PairDemand::routed(true))].into(),
            &mut [direct].into(), &mut Repairs::new(), &mut plan,
        );
        let middle = DiscoveryEdge::current(pair(writer, relay), &identity).unwrap();
        assert!(plan.completions.iter().any(|(edge, prefix)|
            *edge == middle && *prefix == discovery.confirmed));

        // Before the UDP outage the middle leg was proven by both sockets.
        let request = [(middle.clone(), Interest::Activity)].into();
        transports.reconcile_with_standby([], [], &request, &[], &BTreeSet::new(),
            &BTreeSet::new(), &BTreeSet::new(), 1);
        let middle_id = transports.snapshot(writer, |_, _| None, |_| Default::default())[0].id;
        let (a, b) = middle.endpoints;
        let (left, right) = middle.sockets;
        transports.connected(a, left, Some(right), middle_id);
        assert!(transports.connected(b, right, Some(left), middle_id));
        transports.retire(middle_id, &identity, 50_000);

        // The disconnected direct shortcut is already retrying when the middle leg cools down.
        let shortcut = DiscoveryEdge::current(direct, &identity).unwrap();
        transports.reconcile_with_standby([], [], &[(shortcut.clone(), Interest::Activity)].into(),
            &[], &[shortcut.clone()].into(), &BTreeSet::new(), &BTreeSet::new(), 50_001);
        let discovery = Discovery {
            identity: &identity, transports: &transports,
            confirmed: [pair(source, writer), pair(relay, viewer)].into(),
        };
        assert!(transports.pending(&shortcut));
        // A display needs this exact pair. A simultaneous routed delivery can also use the middle hop.
        for (waiting_route, waiting_direct) in [(false, false), (true, false), (false, true), (true, true)] {
            let demand = PairDemand { waiting_route, waiting_direct, direct_recovery: false };
            let mut plan = DiscoveryPlan::default();
            discovery.repair(&projection, &[source, writer, relay, viewer].into(),
                &[(direct, demand)].into(), &mut [direct].into(), &mut Repairs::new(), &mut plan);
            assert_eq!(plan.required_retries.contains(&middle), waiting_route);
            assert_eq!(plan.required_retries.contains(&shortcut), waiting_direct);
        }

        // The viewer's last hop also worked before the outage. Its first
        // recovery attempt reports failure while UDP is still blocked.
        let last = DiscoveryEdge::current(pair(relay, viewer), &identity).unwrap();
        let request = [(last.clone(), Interest::Activity)].into();
        transports.reconcile_with_standby([], [], &request, &[], &BTreeSet::new(),
            &BTreeSet::new(), &BTreeSet::new(), 50_002);
        let original = transports.snapshot(relay, |_, _| None, |_| Default::default())[0].id;
        let (a, b) = last.endpoints;
        let (left, right) = last.sockets;
        transports.connected(a, left, Some(right), original);
        assert!(transports.connected(b, right, Some(left), original));
        transports.retire(original, &identity, 50_003);
        let retries = [last.clone()].into();
        transports.reconcile_with_standby([], [], &request, &[], &retries,
            &BTreeSet::new(), &BTreeSet::new(), 55_003);
        assert!(transports.pending(&last));
        let attempt = transports.snapshot(relay, |_, _| None, |_| Default::default())[0].id;
        transports.retire(attempt, &identity, 75_003);

        // Once the writer–relay leg returns, the old viewer leg can finish
        // delivery. The never-confirmed shortcuts are still candidates.
        let discovery = Discovery {
            identity: &identity, transports: &transports,
            confirmed: [pair(source, writer), middle.endpoints].into(),
        };
        let mut plan = DiscoveryPlan::default();
        discovery.repair(&projection, &[source, writer, relay, viewer].into(),
            &[(direct, PairDemand::routed(true))].into(), &mut [direct].into(), &mut Repairs::new(), &mut plan);
        assert!(plan.required_retries.contains(&last));
        assert!(plan.completions.iter().any(|(edge, prefix)|
            *edge == last && *prefix == discovery.confirmed));
    }

    struct FileRing {
        room: crate::room::RoomRuntime,
        book: TransportBook,
        keep: BTreeMap<DiscoveryEdge, Interest>,
        ring: BTreeSet<Pair>,
        projection: RoomProjection,
        item: crate::AttachmentDescriptor,
    }

    fn refused_file_ring(identity: &Identity, peers: [Uuid; 6]) -> FileRing {
        use crate::{access::RoomState, room::RoomRuntime, wire::{ByteBranchTarget, RoomAccess}};
        let [src, left, left_block, dst, right_block, right] = peers;
        let endpoints = identity.endpoints();
        let mut room = RoomRuntime::new(
            RoomState::new(
                "room".into(),
                "Room".into(),
                Default::default(),
                endpoints[&src].member.user_id,
                RoomAccess::Public,
                false,
                None,
            )
            .unwrap(),
        );
        for &id in &peers {
            room.browse(endpoints[&id].member, id, true).unwrap();
        }
        let item = crate::AttachmentDescriptor {
            id: Uuid::new_v4(),
            name: "file".into(),
            size: 3,
            media_type: "application/octet-stream".into(),
            sha256: crate::attachment::sha256_hex(b"abc"),
        };
        for (p, offer) in [(src, true), (dst, false)] {
            room.finish_file(
                p,
                1,
                endpoints[&src].member.user_id,
                item.clone(),
                offer,
                true,
            )
            .unwrap();
        }
        let edge = |p| DiscoveryEdge::current(p, identity).unwrap();
        let direct = pair(src, dst);
        let ring: BTreeSet<_> = (0..6).map(|i| pair(peers[i], peers[(i + 1) % 6])).collect();
        let mut book = TransportBook::default();
        let mut keep = BTreeMap::new();
        for key in ring.iter().copied().chain([direct]) {
            let e = edge(key);
            keep.insert(e.clone(), Interest::Activity);
            book.reconcile_with_standby(
                [],
                [],
                &keep,
                &[],
                &BTreeSet::new(),
                &BTreeSet::new(),
                &BTreeSet::new(),
                0,
            );
            let id = book
                .snapshot(key.0, |_, _| None, |_| Default::default())
                .into_iter()
                .find(|p| p.peer_id == key.1)
                .unwrap()
                .id;
            if key == direct {
                book.retire(id, identity, 0);
                keep.remove(&e);
            } else {
                book.connected(key.0, e.sockets.0, Some(e.sockets.1), id);
                assert!(book.connected(key.1, e.sockets.1, Some(e.sockets.0), id));
            }
        }
        let target = ByteBranchTarget::File {
            message_seq: 1,
            attachment_id: item.id,
            source_id: src,
        };
        for _ in 0..2 {
            room.reconcile_with_pairs(&endpoints, 1, &ring);
            let parent = room.projection(&endpoints, Uuid::nil()).views[&dst].files[0]
                .upstream
                .unwrap();
            assert!([left_block, right_block].contains(&parent));
            room.refuse_byte_branch(endpoints[&parent].member, parent, target.clone(), dst)
                .unwrap();
        }
        room.reconcile_with_pairs(&endpoints, 2, &ring);
        let projection: RoomProjection =
            serde_json::from_value(serde_json::to_value(room.projection(&endpoints, Uuid::nil())).unwrap())
                .unwrap();
        assert_eq!(
            projection.delivery_frontiers[0]
                .candidates(dst)
                .filter(|&(a, b)| pair(a, b) != direct)
                .collect::<BTreeSet<_>>(),
            [(left, dst), (right, dst)].into()
        );
        FileRing { room, book, keep, ring, projection, item }
    }

    #[test]
    fn refused_file_rotates_terminal_pairs_and_commits_only_after_confirmation() {
        let mut identity = Identity::new(String::new());
        let peers = join(&mut identity, ["1", "2", "3", "4", "5", "6"]);
        let [src, left, _, dst, _, right] = peers;
        let endpoints = identity.endpoints();
        let direct = pair(src, dst);
        let FileRing { mut room, mut book, keep, ring, projection, .. } = refused_file_ring(&identity, peers);
        let mut revoked = room.clone();
        revoked
            .set_relay_capacity(endpoints[&left].member, left, Some(0))
            .unwrap();
        revoked.reconcile_with_pairs(&endpoints, 2, &ring);
        assert!(revoked
            .projection(&endpoints, Uuid::nil())
            .delivery_frontiers
            .iter()
            .all(|f| f.candidates(dst).all(|(a, b)| a != left && b != left)));

        let mut attempted = BTreeSet::new();
        let mut repairs = Repairs::new();
        for step in 0..2 {
            let discovery = Discovery {
                identity: &identity,
                transports: &book,
                confirmed: book.confirmed_pairs(&identity).collect(),
            };
            let mut plan = DiscoveryPlan::default();
            discovery.repair(
                &projection,
                &peers.into(),
                &projection.requested_pairs(Default::default(), None),
                &mut [direct].into(),
                &mut repairs,
                &mut plan,
            );
            let (e, prefix) = plan
                .completions
                .iter()
                .find(|(e, _)| e.endpoints != direct)
                .unwrap()
                .clone();
            let (a, b) = e.endpoints;
            let sender = if a == dst { b } else { a };
            assert!([left, right].contains(&sender) && attempted.insert(sender));
            assert_eq!(prefix, [pair(src, sender)].into());
            plan.interests.extend(keep.clone());
            book.reconcile_with_standby(
                [],
                [],
                &plan.interests,
                &plan.completions,
                &plan.required_retries,
                &plan.direct_retries,
                &BTreeSet::new(),
                3 + step,
            );
            let id = book
                .snapshot(a, |_, _| None, |_| Default::default())
                .into_iter()
                .find(|p| p.peer_id == b)
                .unwrap()
                .id;
            if step == 0 {
                book.retire(id, &identity, 3);
                continue;
            }
            assert!(!book.connected(a, e.sockets.0, Some(e.sockets.1), id));
            assert_eq!(book.confirmed_pairs(&identity).count(), 6);
            assert!(book.connected(b, e.sockets.1, Some(e.sockets.0), id));
            room.reconcile_with_pairs(&endpoints, 5, &book.confirmed_pairs(&identity).collect());
            let delivered = room.projection(&endpoints, Uuid::nil());
            assert_eq!(delivered.views[&dst].files[0].upstream, Some(sender));
            assert!(delivered.delivery_frontiers.is_empty());
        }
    }

    #[test]
    fn additional_room_completion_shares_an_endpoint_with_existing_room_grants() {
        use crate::{access::RoomState, room::RoomRuntime, wire::RoomAccess};
        let mut identity = Identity::new(String::new());
        let peers = join(&mut identity, ["1", "2", "3", "4", "5", "6"]);
        let [src, left, _, dst, _, right] = peers;
        let extra = join(&mut identity, ["extra"; 62]);
        let endpoints = identity.endpoints();
        let direct = pair(src, dst);
        let edge = |p| DiscoveryEdge::current(p, &identity).unwrap();
        let FileRing { mut room, mut book, keep, ring, projection, item } = refused_file_ring(&identity, peers);
        let first = if pair(left, dst) < pair(right, dst) {
            left
        } else {
            right
        };
        let protected: Vec<_> = ring
            .iter()
            .copied()
            .chain(extra.iter().map(|&x| pair(first, x)))
            .map(|p| (p, String::from("stable-room-use")))
            .collect();
        book.reconcile_with_standby(
            [],
            protected.clone(),
            &keep,
            &[],
            &Default::default(),
            &Default::default(),
            &Default::default(),
            2,
        );
        assert_eq!(
            book.admitted_pairs()
                .filter(|&(a, b)| a == first || b == first)
                .count(),
            64
        );
        let mut stable_room = RoomRuntime::new(
            RoomState::new(
                "stable-room-use".into(),
                "Other".into(),
                Default::default(),
                endpoints[&src].member.user_id,
                RoomAccess::Public,
                false,
                None,
            )
            .unwrap(),
        );
        for (i, &(key, _)) in protected.iter().enumerate() {
            let row = book
                .snapshot(key.0, |_, _| None, |_| Default::default())
                .into_iter()
                .find(|p| p.peer_id == key.1)
                .unwrap();
            let e = edge(key);
            book.connected(key.0, e.sockets.0, Some(e.sockets.1), row.id);
            book.connected(key.1, e.sockets.1, Some(e.sockets.0), row.id);
            let mut file = item.clone();
            file.id = Uuid::new_v4();
            let owner = if key.0 == first { key.1 } else { key.0 };
            let receiver = if key.0 == owner { key.1 } else { key.0 };
            for (id, offer) in [(owner, true), (receiver, false)] {
                stable_room
                    .finish_file(
                        id,
                        i as u64 + 1,
                        endpoints[&owner].member.user_id,
                        file.clone(),
                        offer,
                        true,
                    )
                    .unwrap();
            }
        }
        stable_room.reconcile_with_pairs(&endpoints, 2, &book.confirmed_pairs(&identity).collect());
        let stable = stable_room.projection(&endpoints, Uuid::nil());
        assert_eq!(
            stable
                .room_data_grants()
                .filter(|((a, b), _)| *a == first || *b == first)
                .count(),
            64
        );
        let mut channel = Channel::new(String::new(), vec![]);
        channel.identity = identity.clone();
        channel.transports = book;
        for next in [projection, stable] {
            let binding = crate::remote::Binding::for_test(
                Uuid::new_v4(),
                src,
                identity.sessions[&src].connection.unwrap(),
                1,
                1,
            );
            channel.remote.insert(
                next.summary.id.clone(),
                RemoteRoom::hosted_for_test(binding, next),
            );
        }
        let chosen = edge(pair(first, dst));
        let stable_ids = |book: &TransportBook| {
            book.snapshot(first, |_, _| None, |_| Default::default())
                .into_iter()
                .map(|pair| (pair.peer_id, pair.id))
                .collect::<BTreeMap<_, _>>()
        };
        let occupied = stable_ids(&channel.transports);
        let mut attempt = None;
        for now in [3, 4, 5] {
            channel.reconcile_transports(&endpoints, now);
            assert!(channel.transports.pending(&chosen));
            let repair = &channel.repairs[&("room".into(), edge(direct))];
            assert!(repair.trial.as_ref() == Some(&chosen));
            assert!(repair.segments == [edge(pair(src, first))].into());
            let id = channel
                .transports
                .snapshot(dst, |_, _| None, |_| Default::default())
                .into_iter()
                .find(|p| p.peer_id == first)
                .unwrap()
                .id;
            assert_eq!(*attempt.get_or_insert(id), id);
            let current = stable_ids(&channel.transports);
            assert!(occupied.iter().all(|(peer, id)| current.get(peer) == Some(id)));
        }
        let id = attempt.unwrap();
        let (a, b) = chosen.endpoints;
        let (sa, sb) = chosen.sockets;
        assert!(!channel.transports.connected(a, sa, Some(sb), id));
        assert!(channel.transports.connected(b, sb, Some(sa), id));
        channel.reconcile_transports(&endpoints, 5);
        room.reconcile_with_pairs(
            &endpoints,
            6,
            &channel.transports.confirmed_pairs(&identity).collect(),
        );
        let delivered = room.projection(&endpoints, Uuid::nil());
        assert_eq!(delivered.views[&dst].files[0].upstream, Some(first));
        channel.remote.get_mut("room").unwrap().replace_projection(delivered);
        channel.reconcile_transports(&endpoints, 5);
        assert!(!channel.repairs.contains_key(&("room".into(), edge(direct))));
    }

    #[test]
    fn a_waiting_receiver_is_offered_the_shallowest_fresh_parent() {
        use crate::{access::RoomState, room::RoomRuntime, wire::RoomAccess};
        let mut identity = Identity::new(String::new());
        let mut peers = join(&mut identity, ["a", "b", "c", "d"]);
        peers.sort_unstable();
        // Identifiers prefer the deeper parent; the confirmed depth must win.
        let [far, near, source, viewer] = peers;
        let peers = [source, near, far, viewer];
        let endpoints = identity.endpoints();
        let mut room = RoomRuntime::new(
            RoomState::new(
                "room".into(),
                "Room".into(),
                Default::default(),
                endpoints[&source].member.user_id,
                RoomAccess::Public,
                false,
                None,
            )
            .unwrap(),
        );
        for id in peers {
            room.browse(endpoints[&id].member, id, true).unwrap();
        }
        let item = crate::AttachmentDescriptor {
            id: Uuid::new_v4(),
            name: "file".into(),
            size: 3,
            media_type: "application/octet-stream".into(),
            sha256: crate::attachment::sha256_hex(b"abc"),
        };
        // `near` receives from the source; `far` only reads the room.
        for (id, offer) in [(source, true), (near, false), (viewer, false)] {
            room.finish_file(
                id,
                1,
                endpoints[&source].member.user_id,
                item.clone(),
                offer,
                true,
            )
            .unwrap();
        }
        let pair = |a: Uuid, b: Uuid| (a.min(b), a.max(b));
        // source - near - far: `near` is one hop below the source, `far` two.
        let confirmed: BTreeSet<_> = [pair(source, near), pair(near, far)].into();
        room.reconcile_with_pairs(&endpoints, 0, &confirmed);
        let projection = room.projection(&endpoints, Uuid::nil());
        assert_eq!(projection.delivery_frontiers.len(), 1);
        assert_eq!(projection.delivery_frontiers[0].waiting, [viewer].into());
        // The viewer's own pair with the source has failed.
        let mut book = TransportBook::default();
        let direct = pair(source, viewer);
        let edge = DiscoveryEdge::current(direct, &identity).unwrap();
        book.reconcile_with_standby(
            [],
            [],
            &[(edge, Interest::Activity)].into(),
            &[],
            &BTreeSet::new(),
            &BTreeSet::new(),
            &BTreeSet::new(),
            0,
        );
        let attempt = book.snapshot(direct.0, |_, _| None, |_| Default::default())[0].id;
        book.retire(attempt, &identity, 1);
        let discovery = Discovery {
            identity: &identity,
            transports: &book,
            confirmed,
        };
        let suggestions = discovery.room_suggestions(
            &projection,
            &peers.into(),
            &projection.requested_pairs(Default::default(), None),
        );
        // Both relays offer a pair never tried. The shallower one is asked.
        assert_ne!(pair(far, viewer), pair(near, viewer));
        assert_eq!(suggestions[&direct].0.endpoints, pair(near, viewer));
    }

    #[test]
    fn shared_suffix_suggests_one_completion_for_each_waiter() {
        use crate::{access::RoomState, room::RoomRuntime, wire::RoomAccess};
        let mut identity = Identity::new(String::new());
        let peers = join(
            &mut identity,
            ["source", "prefix", "bridge", "fresh", "failed"],
        );
        let [source, head, tail, fresh, failed] = peers;
        let endpoints = identity.endpoints();
        let mut room = RoomRuntime::new(
            RoomState::new(
                "room".into(),
                "Room".into(),
                Default::default(),
                endpoints[&source].member.user_id,
                RoomAccess::Public,
                false,
                None,
            )
            .unwrap(),
        );
        for id in peers {
            room.browse(endpoints[&id].member, id, true).unwrap();
        }
        let item = crate::AttachmentDescriptor {
            id: Uuid::new_v4(),
            name: "file".into(),
            size: 3,
            media_type: "application/octet-stream".into(),
            sha256: crate::attachment::sha256_hex(b"abc"),
        };
        for (id, offer) in [(source, true), (fresh, false), (failed, false)] {
            room.finish_file(
                id,
                1,
                endpoints[&source].member.user_id,
                item.clone(),
                offer,
                true,
            )
            .unwrap();
        }
        let pair = |a: Uuid, b: Uuid| (a.min(b), a.max(b));
        let target = crate::wire::ByteBranchTarget::File {
            message_seq: 1,
            attachment_id: item.id,
            source_id: source,
        };
        room.reconcile_with_pairs(
            &endpoints,
            0,
            &[pair(source, head), pair(head, fresh)].into(),
        );
        room.refuse_byte_branch(endpoints[&head].member, head, target, fresh)
            .unwrap();
        let confirmed = [pair(source, head), pair(tail, fresh), pair(tail, failed)].into();
        room.reconcile_with_pairs(&endpoints, 0, &confirmed);
        let projection = room.projection(&endpoints, Uuid::nil());
        assert_eq!(projection.delivery_frontiers.len(), 1);
        assert_eq!(
            projection.delivery_frontiers[0].waiting,
            [fresh, failed].into()
        );
        let mut book = TransportBook::default();
        let key = pair(source, failed);
        let edge = DiscoveryEdge::current(key, &identity).unwrap();
        book.reconcile_with_standby(
            [],
            [],
            &[(edge, Interest::Activity)].into(),
            &[],
            &BTreeSet::new(),
            &BTreeSet::new(),
            &BTreeSet::new(),
            0,
        );
        let id = book.snapshot(key.0, |_, _| None, |_| Default::default())[0].id;
        book.retire(id, &identity, 1);
        let discovery = Discovery {
            identity: &identity,
            transports: &book,
            confirmed,
        };
        let suggestions =
            discovery.room_suggestions(&projection, &peers.into(), &projection.requested_pairs(Default::default(), None));
        assert_eq!(
            suggestions.keys().copied().collect::<BTreeSet<_>>(),
            [key, pair(source, fresh)].into()
        );
        assert_ne!(suggestions[&key].0.endpoints, key);
    }

    #[test]
    fn host_frame_keeps_the_full_reply_and_only_advice_that_fits() {
        use crate::{
            access::RoomState,
            host::{DeliveryFrontier, HostOutput},
            room::RoomRuntime,
            wire::{Command, RoomAccess, CHANNEL_MESSAGE_BYTES},
        };
        let mut identity = Identity::new(String::new());
        let [source, viewer] = join(&mut identity, ["source", "viewer"]);
        let endpoints = identity.endpoints();
        let room = RoomRuntime::new(
            RoomState::new(
                "room".into(),
                "Room".into(),
                Default::default(),
                endpoints[&source].member.user_id,
                RoomAccess::Public,
                false,
                None,
            )
            .unwrap(),
        );
        let mut output = HostOutput {
            binding_id: source,
            revision: 17,
            projection: room.projection(&endpoints, Uuid::nil()),
            reply: None,
        };
        let hint = DeliveryFrontier {
            source,
            before: [(source, source)].into(),
            after: vec![viewer],
            waiting: [viewer].into(),
            suffix: vec![0],
            bridges: vec![1],
            ..Default::default()
        };
        let frame = |output: &HostOutput| {
            serde_json::to_vec(&Command::HostOutput {
                room_id: output.projection.summary.id.clone(),
                output: output.clone(),
            })
            .unwrap()
        };
        output.projection.picture = Some(String::new());
        output.projection.delivery_frontiers.push(hint.clone());
        let padding = CHANNEL_MESSAGE_BYTES - frame(&output).len();
        output.projection.picture = Some("x".repeat(padding));
        assert_eq!(frame(&output).len(), CHANNEL_MESSAGE_BYTES);
        let expected = frame(&output);
        output.projection.delivery_frontiers.push(hint);
        assert!(frame(&output).len() > CHANNEL_MESSAGE_BYTES);
        let fitted = output.within_domain_frame();
        assert_eq!(fitted.projection.delivery_frontiers.len(), 1);
        assert_eq!(frame(&fitted), expected);
    }

    #[test]
    fn pending_direct_demand_also_proposes_the_missing_relay_leg() {
        let mut identity = Identity::new(String::new());
        let [source, relay, viewer] = join(&mut identity, ["Source", "Relay", "Viewer"]);
        let direct = pair(source, viewer);
        let edge = DiscoveryEdge::current(direct, &identity).unwrap();
        let mut transports = TransportBook::default();
        transports.reconcile_with_standby([], [], &[(edge.clone(), Interest::Activity)].into(),
            &[], &BTreeSet::new(), &BTreeSet::new(), &BTreeSet::new(), 0);
        let discovery = Discovery { identity: &identity, transports: &transports,
            confirmed: [pair(source, relay)].into() };
        let mut plan = DiscoveryPlan::default();
        discovery.ordinary(&[source, relay, viewer].into(), &discovery.confirmed, &[direct].into(), &mut plan);
        assert_eq!(plan.interests.keys().map(|e| e.endpoints).collect::<BTreeSet<_>>(),
            [direct, pair(relay, viewer)].into());
    }

    #[test]
    fn first_room_demand_proposes_only_the_authorized_pair() {
        let mut identity = Identity::new(String::new());
        let [source, receiver, outsider] = join(&mut identity, ["Source", "Receiver", "Outsider"]);
        let direct = (source.min(receiver), source.max(receiver));
        let outside = (source.min(outsider), source.max(outsider));
        let discovery = Discovery {
            identity: &identity,
            transports: &TransportBook::default(),
            confirmed: BTreeSet::new(),
        };
        let mut plan = DiscoveryPlan::default();
        discovery.ordinary(
            &[source, receiver].into(),
            &discovery.confirmed,
            &[direct, outside].into(),
            &mut plan,
        );
        assert_eq!(plan.interests.len(), 1);
        assert!(plan.interests.get(&discovery.proposal(direct)) == Some(&Interest::Activity));
    }
}
