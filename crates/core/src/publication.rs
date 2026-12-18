use crate::{
    routes::{OutputClass, Plan, Readiness, RelayLimits},
    transport::Flow,
    wire::{FlowState, Kind, PublicationInfo},
};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use uuid::Uuid;

pub const SCREEN_PREPARE_MS: u64 = 20_000;
// Same lifetime as the existing viewer-quality evidence contract.
const QUALITY_EVIDENCE_MS: u64 = 5_000;

/// One committed tree and at most one prepared change. Flow identity includes
/// its input: promoting a prepared branch never rebinds a live sender.
#[derive(Clone)]
pub(crate) struct Publication {
    pub info: PublicationInfo,
    pub reactions: crate::history::MessageReactions,
    plan: Plan,
    leases: BTreeMap<Uuid, Flow>,
    operation: Option<RouteOperation>,
    pub(crate) watch_order: Vec<Uuid>,
    // (Viewer, nearer parent) -> the incumbent parent it was compared with.
    compared: BTreeMap<(Uuid, Uuid), Comparison>,
    // Flows their sender reports limited, and each (flow, parent) already tried to relieve one,
    // with the sender whose capacity refused the attempt.
    limited: BTreeSet<Uuid>,
    relief_tried: BTreeMap<(Uuid, Uuid), Option<Uuid>>,
    transit_helpers: BTreeSet<Uuid>,
    // A route retry does not erase the watching page's last delivery result.
    failed_receivers: BTreeSet<Uuid>,
    capacity_waiters: BTreeSet<Uuid>,
}

#[derive(Clone)]
struct Comparison {
    incumbent: Uuid,
    capacity_refused_by: Option<Uuid>,
    retry_after: Option<u64>,
}

#[derive(Clone)]
struct RouteOperation {
    deadline: u64,
    kind: OperationKind,
}

#[derive(Clone)]
enum OperationKind {
    Prepare {
        flow: Uuid,
    },
    Switch {
        root: Uuid,
        helper: Option<Uuid>,
        legs: BTreeMap<Uuid, Shadow>,
        retry_on_expire: bool,
    },
}

#[derive(Clone)]
struct Shadow {
    flow: Flow,
    replaces: Option<Uuid>,
    viewing: bool,
    proof: Option<Readiness>,
    presented_at: Option<u64>,
}

impl Shadow {
    fn record_proof(&mut self, state: FlowState, now: u64) -> bool {
        match state {
            FlowState::Forwardable => {
                self.proof = self.proof.max(Some(Readiness::Forwardable));
            }
            FlowState::Decoded => {
                self.proof = Some(Readiness::Decoded);
                self.presented_at = None;
            }
            FlowState::SwitchReady if self.viewing => {
                self.proof = Some(Readiness::Decoded);
                self.presented_at = Some(now);
            }
            FlowState::CapacityUnavailable
            | FlowState::Limited
            | FlowState::Clear
            | FlowState::SwitchReady
            | FlowState::Failed
            | FlowState::Unknown => return false,
        }
        true
    }

    fn ready(&self, incumbent: Option<Readiness>, unavailable: bool, now: u64) -> bool {
        if !self.viewing {
            return self.proof.is_some();
        }
        let fresh =
            |at: Option<u64>| at.is_some_and(|v| now.saturating_sub(v) < QUALITY_EVIDENCE_MS);
        self.proof == Some(Readiness::Decoded)
            && (unavailable || incumbent != Some(Readiness::Decoded) || fresh(self.presented_at))
    }
}

impl Publication {
    pub fn new(info: PublicationInfo) -> Self {
        Self {
            plan: Plan::new(info.session_id),
            info,
            reactions: Default::default(),
            leases: BTreeMap::new(),
            operation: None,
            watch_order: Vec::new(),
            compared: BTreeMap::new(),
            limited: BTreeSet::new(),
            relief_tried: BTreeMap::new(),
            transit_helpers: BTreeSet::new(),
            failed_receivers: BTreeSet::new(),
            capacity_waiters: BTreeSet::new(),
        }
    }

    pub fn retain_sessions(&mut self, authorized: &BTreeSet<Uuid>) {
        self.transit_helpers.retain(|id| authorized.contains(id));
        self.compared.retain(|(child, nearer), incumbent| {
            [child, nearer, &incumbent.incumbent].into_iter().all(|id| authorized.contains(id))
        });
    }

    pub fn reset_routes(&mut self) {
        self.plan = Plan::new(self.info.session_id);
        self.operation = None;
        self.leases.clear();
        self.compared.clear();
        self.limited.clear();
        self.relief_tried.clear();
        self.failed_receivers.clear();
        self.capacity_waiters.clear();
        self.transit_helpers.clear();
    }

    pub fn retire_transport(&mut self, session: Uuid) {
        if self
            .flows()
            .any(|flow| !flow.selected && (flow.sender == session || flow.receiver == session))
        {
            self.operation = None;
        }
        self.plan.detach(session);
        self.compared.retain(|&(child, nearer), comparison| {
            comparison.retry_after.is_none()
                || (child != session
                    && nearer != session
                    && self.plan.parents.get(&child) == Some(&comparison.incumbent))
        });
    }

    pub fn set_paused(&mut self, paused: bool) {
        self.info.paused = paused;
        if paused {
            self.limited.clear();
            self.relief_tried.clear();
            self.compared.retain(|_, comparison| comparison.retry_after.is_none());
            // A deliberate pause withdraws an unproved change, not the live tree.
            match self.operation.as_mut().map(|op| &mut op.kind) {
                Some(OperationKind::Switch {
                    root, helper: None, legs, ..
                }) => {
                    let parent = legs[root].flow.sender;
                    self.compared.remove(&(*root, parent));
                    if let Some(flow) = self.leases.get(root) {
                        self.relief_tried.remove(&(flow.id, parent));
                    }
                    self.operation = None;
                }
                _ => self.operation = None,
            }
        }
    }

    pub fn needs_repair(&self, requested: &BTreeSet<Uuid>, connected: &BTreeSet<Uuid>) -> bool {
        self.plan.needs_repair(requested, connected)
    }

    pub fn retry_required(&mut self, requested: &BTreeSet<Uuid>, connected: &BTreeSet<Uuid>) {
        self.plan.retry_required(requested, connected);
    }
    pub fn forwarding_available(&mut self, sender: Uuid) {
        self.plan.retry_parent(sender);
        self.compared.retain(|_, comparison| comparison.capacity_refused_by != Some(sender));
        self.relief_tried.retain(|_, refused| *refused != Some(sender));
    }

    pub fn waiting_for_capacity(&self, receiver: Uuid) -> bool {
        self.capacity_waiters.contains(&receiver)
    }

    pub fn delivery_failed(&self, receiver: Uuid) -> bool {
        self.failed_receivers.contains(&receiver)
    }

    pub fn has_decoded_lease(&self, receiver: Uuid) -> bool {
        self.leases.contains_key(&receiver) && self.plan.readiness(receiver) == Some(Readiness::Decoded)
    }

    fn fail_delivery(&mut self, receiver: Uuid) {
        if self.info.kind == Kind::Screen {
            for viewer in self.plan.subtree(receiver) {
                self.capacity_waiters.remove(&viewer);
                self.failed_receivers.insert(viewer);
            }
        }
    }

    pub fn transfer_source(&mut self, session: Uuid) {
        self.operation = None;
        self.failed_receivers.clear();
        self.capacity_waiters.clear();
        if self.info.session_id == session {
            // Retain proven paths; old-source preparation must prove a new lease.
            let preparing: BTreeSet<_> = self
                .plan
                .preparing_edges()
                .map(|(_, child)| child)
                .collect();
            self.leases.retain(|child, _| !preparing.contains(child));
        } else {
            self.info.session_id = session;
            self.reset_routes();
        }
    }

    fn switch_fits(&self, legs: &BTreeMap<Uuid, Shadow>, limits: &RelayLimits) -> bool {
        let mut forwarding = limits.shared.clone();
        let mut originating = BTreeSet::new();
        let source = self.plan.source;
        let flows: BTreeMap<_, _> = self.leases.values().chain(legs.values().map(|leg| &leg.flow))
            .map(|flow| (flow.id, flow)).collect();
        let class = |flow: &Flow| {
            let input = flow.input_flow_id.and_then(|id| flows.get(&id)).map(|input| input.sender);
            limits.output(source, flow.sender, flow.receiver, input)
        };
        for flow in flows.values() {
            match class(flow) {
                OutputClass::Internal => {}
                OutputClass::Origin => {
                    originating.insert(flow.receiver);
                }
                OutputClass::Contribution => {
                    forwarding.entry(flow.sender).or_default().insert(flow.receiver);
                }
            }
        }
        legs.values().all(|leg| {
            let Flow { sender, receiver, .. } = leg.flow;
            let class = class(&leg.flow);
            limits.permits(source, sender, receiver)
                && limits.output_limit(class, sender).is_none_or(|limit| {
                    match class {
                        OutputClass::Internal => true,
                        OutputClass::Origin => originating.len() <= limit,
                        OutputClass::Contribution => forwarding[&sender].len() <= limit,
                    }
                })
        })
    }

    pub(crate) fn contributions<'a>(&self, scope: crate::routes::ActivityScope<'a>) -> impl Iterator<Item = Flow> + 'a + use<'a> {
        let flows: Vec<_> = self.flows().collect();
        let inputs: BTreeMap<_, _> = flows.iter().map(|flow| (flow.id, flow.sender)).collect();
        let source = self.info.session_id;
        flows.into_iter().filter(move |flow| {
            let input = flow.input_flow_id.and_then(|id| inputs.get(&id).copied());
            scope.output(source, flow.sender, flow.receiver, input) == OutputClass::Contribution
        })
    }

    pub(crate) fn collect_frontiers(
        &self,
        receivers: &BTreeSet<Uuid>,
        neighbors: &BTreeMap<Uuid, BTreeSet<Uuid>>,
        down: &BTreeSet<(Uuid, Uuid)>,
        relays: &BTreeSet<Uuid>,
        helpers: &BTreeMap<Uuid, Uuid>,
        limits: &RelayLimits,
        frontiers: &mut Vec<crate::routes::DeliveryFrontier>,
    ) {
        let upstreams = receivers
            .iter()
            .map(|id| helpers.get(id).copied().unwrap_or(*id))
            .collect();
        let mut plan = std::borrow::Cow::Borrowed(&self.plan);
        if !down.is_empty() {
            plan.to_mut().exclude_pairs(down);
        }
        plan.delivery_frontiers(&upstreams, neighbors, relays, helpers, limits, frontiers);
    }

    pub fn reconcile(
        &mut self,
        down: &BTreeSet<(Uuid, Uuid)>,
        requested: &BTreeSet<Uuid>,
        connected: &BTreeSet<Uuid>,
        relays: &BTreeSet<Uuid>,
        helpers: &BTreeMap<Uuid, Uuid>,
        limits: &RelayLimits,
        neighbors: &BTreeMap<Uuid, BTreeSet<Uuid>>,
        available: &BTreeMap<Uuid, BTreeSet<Uuid>>,
        now: u64,
    ) {
        self.capacity_waiters.retain(|viewer| requested.contains(viewer));
        self.watch_order.retain(|viewer| requested.contains(viewer));
        self.expire(now);
        self.plan.retain_refusals(neighbors);
        self.failed_receivers
            .retain(|receiver| requested.contains(receiver));
        let confirmed = |parent, child| {
            neighbors
                .get(&parent)
                .is_some_and(|peers| peers.contains(&child))
        };
        self.transit_helpers
            .retain(|helper| self.plan.parents.values().any(|parent| parent == helper));
        self.transit_helpers.extend(helpers.values().copied());
        let relays: BTreeSet<_> = relays.union(&self.transit_helpers).copied().collect();
        let relays = &relays;
        let alternate = |plan: &Plan, child: Uuid, required: Option<Uuid>| {
            let old = *plan.parents.get(&child)?;
            if !down.contains(&(child, old)) || helpers.contains_key(&child) {
                return None;
            }
            plan.candidate_parent_where(child, connected, helpers, limits, |p| {
                !plan.path_down(p, down)
                    && required.is_none_or(|wanted| wanted == p)
                    && p != old
                    && (p == plan.source || relays.contains(&p))
                    && confirmed(p, child)
                    && !down.contains(&(child, p))
                    && !down.contains(&(p, child))
            })
        };
        let unavailable: Vec<_> = self
            .plan
            .parents
            .iter()
            .filter_map(|(&child, &parent)| {
                ((!confirmed(parent, child) && self.plan.readiness(child).is_none())
                    || (parent != self.plan.source
                        && !relays.contains(&parent)
                        && helpers.get(&child) != Some(&parent)))
                .then_some(child)
            })
            .collect();
        for child in unavailable {
            self.plan.detach(child);
        }
        let mut recovery_placement = None;
        if let Some(RouteOperation {
            kind: OperationKind::Switch { root, legs, .. },
            ..
        }) = &self.operation
        {
            if legs[root].replaces.is_none() {
                let mut proposed = self.plan.clone();
                proposed
                    .parents
                    .extend(legs.iter().map(|(r, l)| (*r, l.flow.sender)));
                let valid = connected.contains(&self.plan.source)
                    && self.current_switch(legs)
                    && legs.iter().all(|(r, l)| {
                        confirmed(l.flow.sender, *r)
                            && connected.contains(r)
                            && (l.flow.sender == self.plan.source
                                || relays.contains(&l.flow.sender))
                            && requested.contains(r) == l.viewing
                    })
                    && proposed.within_capacity(limits)
                    && self.switch_fits(legs, limits);
                if valid {
                    let mut remaining = requested.clone();
                    let mut available = relays.clone();
                    let mut reserved = limits.clone();
                    for (receiver, leg) in legs {
                        remaining.remove(receiver);
                        available.remove(receiver);
                        if !legs.contains_key(&leg.flow.sender) {
                            if leg.flow.sender != self.plan.source {
                                remaining.insert(leg.flow.sender);
                            }
                            if helpers.get(receiver) != Some(&leg.flow.sender) {
                                reserved
                                    .shared
                                    .entry(leg.flow.sender)
                                    .or_default()
                                    .insert(*receiver);
                            }
                        }
                    }
                    recovery_placement = Some((remaining, available, reserved));
                } else {
                    self.operation = None;
                }
            }
        }
        let (placement_demand, placement_relays, placement_limits) = recovery_placement
            .as_ref()
            .map(|(d, r, l)| (d, r, l))
            .unwrap_or((requested, relays, limits));
        self.plan.parents = self.plan.activity_parents(
            placement_demand,
            neighbors,
            available,
            placement_relays,
            placement_limits,
            helpers,
            &self.watch_order,
        );
        for (viewer, helper) in helpers {
            if !placement_demand.contains(viewer)
                || !placement_relays.contains(helper) && recovery_placement.is_some()
            {
                continue;
            }
            if let Some(parents) =
                self.plan
                    .through_relay(*viewer, *helper, connected, helpers, placement_limits)
            {
                if parents.iter().all(|(&c, &p)| confirmed(p, c))
                    && self.branch(&parents, requested).keys().all(|c| {
                        self.plan.readiness(*c).is_none()
                            && self.plan.confirmed_path(*c, &parents, available)
                    })
                {
                    self.plan.parents = parents;
                }
            }
        }
        let mut needed = BTreeSet::new();
        for receiver in placement_demand {
            let mut child = *receiver;
            while let Some(&parent) = self.plan.parents.get(&child) {
                if !needed.insert(child) {
                    break;
                }
                child = parent;
            }
        }
        self.plan.parents.retain(|child, _| needed.contains(child));
        self.compared.retain(|(child, nearer), incumbent| {
            confirmed(*nearer, *child)
                && self.plan.parents.get(child).is_none_or(|parent| *parent == incumbent.incumbent)
        });
        self.reconcile_leases();
        let live: BTreeSet<_> = self.flows().map(|flow| flow.id).collect();
        self.limited.retain(|flow| live.contains(flow));
        self.relief_tried.retain(|(flow, _), _| self.limited.contains(flow));
        if self.compared.values().any(|comparison| comparison.retry_after.is_some()) {
            let retire: Vec<_> = self
                .compared
                .iter()
                .filter_map(|(&(child, nearer), comparison)| {
                    comparison.retry_after?;
                    (!self.direct_over_service_eligible(
                        child,
                        nearer,
                        comparison.incumbent,
                        requested,
                        connected,
                        helpers,
                        limits,
                        available,
                    ))
                    .then_some((child, nearer))
                })
                .collect();
            for key in retire {
                self.compared.remove(&key);
            }
        }
        let recovery_pending = recovery_placement.is_some()
            && self
                .operation
                .as_ref()
                .is_some_and(|operation| match &operation.kind {
                    OperationKind::Switch { legs, .. } => {
                        self.current_switch(legs)
                            && Self::branch_inputs_current(&self.plan, &self.leases, legs)
                            && self.switch_fits(legs, limits)
                    }
                    _ => false,
                });
        if recovery_pending {
            return;
        }
        if self.info.paused {
            return;
        }
        if let Some(operation) = &self.operation {
            let current = match &operation.kind {
                OperationKind::Prepare { flow } => self.preparing_flows().any(|id| id == *flow),
                OperationKind::Switch { root, helper, legs, .. } => {
                    self.current_switch(legs)
                        && self.switch_fits(legs, limits)
                        && match helper {
                            Some(parent) if helpers.get(root) != Some(parent) => {
                                alternate(&self.plan, *root, Some(*parent)).is_some()
                            }
                            Some(helper) => {
                                helpers.get(root) == Some(helper)
                                    && self
                                        .plan
                                        .through_relay(*root, *helper, connected, helpers, limits)
                                        .is_some_and(|parents| {
                                            legs.iter().all(|(receiver, leg)| {
                                                parents.get(receiver) == Some(&leg.flow.sender)
                                            })
                                        })
                            }
                            None => {
                                let nearer = legs[root].flow.sender;
                                self.plan
                                    .nearer_parent(*root, connected, helpers, limits, |parent| {
                                        parent == nearer
                                            && (parent == self.plan.source || relays.contains(&parent))
                                    })
                                    .is_some()
                                    || self.crowded(*root, limits).is_some_and(|copy| {
                                        limits.participant(copy.sender) != limits.participant(nearer)
                                    })
                            }
                        }
                        && connected.contains(&self.plan.source)
                        && legs.iter().all(|(receiver, leg)| {
                            confirmed(leg.flow.sender, *receiver)
                                && (self.info.kind == Kind::Screen && requested.contains(receiver))
                                    == leg.viewing
                        })
                }
            };
            if current && matches!(operation.kind, OperationKind::Switch { .. }) {
                return;
            }
            if !current {
                if let OperationKind::Switch { root, helper: None, legs, .. } = &operation.kind {
                    if !self.switch_fits(legs, limits) {
                        self.compared.remove(&(*root, legs[root].flow.sender));
                    }
                }
                self.operation = None;
            }
        }
        if self.info.kind != Kind::Screen || !connected.contains(&self.plan.source) {
            return;
        }
        if self.operation.is_none() {
            for &root in &self.watch_order {
                let Some(parent) = alternate(&self.plan, root, None) else {
                    continue;
                };
                let mut parents = self.plan.parents.clone();
                parents.insert(root, parent);
                let legs = self.branch(&parents, requested);
                if self.switch_fits(&legs, limits)
                    && legs.values().all(|leg| confirmed(leg.flow.sender, leg.flow.receiver))
                {
                    self.operation = Some(RouteOperation {
                        deadline: now.saturating_add(SCREEN_PREPARE_MS),
                        kind: OperationKind::Switch {
                            root,
                            helper: Some(parent),
                            legs,
                            retry_on_expire: false,
                        },
                    });
                    return;
                }
            }
        }
        let assisted = helpers.iter().find_map(|(viewer, helper)| {
            let parents = self
                .plan
                .through_relay(*viewer, *helper, connected, helpers, limits)?;
            let legs = self.branch(&parents, requested);
            (!legs.is_empty()
                && self.switch_fits(&legs, limits)
                && legs
                    .iter()
                    .all(|(&receiver, leg)| confirmed(leg.flow.sender, receiver)
                        && (leg.replaces.is_some() || self.plan.confirmed_path(receiver, &parents, available))))
            .then_some((*viewer, Some(*helper), legs))
        });
        if let Some((root, helper, legs)) = assisted {
            self.operation = Some(RouteOperation {
                deadline: now.saturating_add(SCREEN_PREPARE_MS),
                kind: OperationKind::Switch {
                    root,
                    helper,
                    legs,
                    retry_on_expire: false,
                },
            });
            return;
        }
        if self.operation.is_some() {
            return;
        }
        let preparing = self.preparing_flows().next();
        if let Some(flow) = preparing {
            self.operation = Some(RouteOperation {
                deadline: now.saturating_add(SCREEN_PREPARE_MS),
                kind: OperationKind::Prepare { flow },
            });
            return;
        }
        // Each playing branch is compared once with each nearer parent it can reach,
        // prioritizing untried candidates before due direct-over-Server retries.
        let order = self.plan.branches_first();
        let candidate_legs = |root: Uuid, parent: Uuid| {
            let mut parents = self.plan.parents.clone();
            parents.insert(root, parent);
            let legs = self.branch(&parents, requested);
            (!legs.is_empty() && self.switch_fits(&legs, limits)).then_some(legs)
        };
        let untried = order.iter().copied().find_map(|root| {
            let parent = self.plan.nearer_parent(root, connected, helpers, limits, |parent| {
                (parent == self.plan.source || relays.contains(&parent))
                    && available.get(&parent).is_some_and(|peers| peers.contains(&root))
                    && !self.compared.contains_key(&(root, parent))
            })?;
            let playing = self.plan.subtree(root).iter().all(|receiver| {
                connected.contains(receiver)
                    && (!requested.contains(receiver)
                        || self.plan.readiness(*receiver) == Some(Readiness::Decoded))
            });
            playing
                .then(|| candidate_legs(root, parent))
                .flatten()
                .map(|legs| (root, parent, legs))
        });
        let due_retry = || {
            order
                .iter()
                .enumerate()
                .filter_map(|(rank, &root)| {
                    let parent = self.plan.source;
                    let retry_after = self.compared.get(&(root, parent))?.retry_after?;
                    (retry_after <= now).then_some((retry_after, rank, root, parent))
                })
                .min_by_key(|&(retry_after, rank, ..)| (retry_after, rank))
                .and_then(|(_, _, root, parent)| {
                    candidate_legs(root, parent).map(|legs| (root, parent, legs))
                })
        };
        let Some((root, parent, legs)) = untried.or_else(due_retry) else {
            return self.relieve(requested, connected, relays, helpers, limits, available, now);
        };
        let incumbent = self.plan.parents[&root];
        let retry_on_expire = parent == self.plan.source
            && self.plan.path_uses_fallback(incumbent, limits.fallback);
        self.compared.insert(
            (root, parent),
            Comparison {
                incumbent,
                capacity_refused_by: None,
                retry_after: None,
            },
        );
        self.operation = Some(RouteOperation {
            deadline: now.saturating_add(SCREEN_PREPARE_MS),
            kind: OperationKind::Switch {
                root,
                helper: None,
                legs,
                retry_on_expire,
            },
        });
    }

    fn direct_over_service_eligible(
        &self,
        root: Uuid,
        parent: Uuid,
        incumbent: Uuid,
        requested: &BTreeSet<Uuid>,
        connected: &BTreeSet<Uuid>,
        helpers: &BTreeMap<Uuid, Uuid>,
        limits: &RelayLimits,
        available: &BTreeMap<Uuid, BTreeSet<Uuid>>,
    ) -> bool {
        if self.info.kind != Kind::Screen
            || self.info.paused
            || parent != self.plan.source
            || !connected.contains(&self.plan.source)
            || self.plan.parents.get(&root) != Some(&incumbent)
            || !self.plan.path_uses_fallback(incumbent, limits.fallback)
        {
            return false;
        }
        if self
            .plan
            .nearer_parent(root, connected, helpers, limits, |candidate| {
                candidate == parent
                    && available.get(&parent).is_some_and(|peers| peers.contains(&root))
            })
            != Some(parent)
        {
            return false;
        }
        if !self.plan.subtree(root).iter().all(|receiver| {
            connected.contains(receiver)
                && (!requested.contains(receiver)
                    || self.plan.readiness(*receiver) == Some(Readiness::Decoded))
        }) {
            return false;
        }
        let mut parents = self.plan.parents.clone();
        parents.insert(root, parent);
        let legs = self.branch(&parents, requested);
        !legs.is_empty() && self.switch_fits(&legs, limits)
    }

    /// The viewer's copy, when at least two copies of this publication leave one logical
    /// participant and every one of them is limited: enough to try one viewer on another
    /// upstream. It does not say where the limit is, and it counts this publication's copies
    /// only, not what the participant sends for its other publications and rooms. The trial
    /// decides. Beside a clear copy, a limited one opens nothing.
    fn crowded(&self, receiver: Uuid, limits: &RelayLimits) -> Option<&Flow> {
        let copy = self.leases.get(&receiver)?;
        let source = self.plan.source;
        let owner = limits.participant(copy.sender);
        let leaves = |flow: &Flow| {
            let input = flow.input_flow_id.and_then(|id| self.leases.values().find(|other| other.id == id));
            limits.output(source, flow.sender, flow.receiver, input.map(|other| other.sender)) != OutputClass::Internal
        };
        let mut copies = self.leases.values().filter(|other| {
            limits.participant(other.sender) == owner && leaves(other)
        });
        // A copy between one participant's runtimes does not leave it: its receiver is not a viewer to move.
        (leaves(copy) && copies.clone().count() >= 2 && copies.all(|other| self.limited.contains(&other.id)))
            .then_some(copy)
    }

    /// A crowded sender keeps its copy until another upstream has proved the picture.
    /// The smallest branch moves, and among equals the viewer that came last. Another runtime
    /// of the incumbent's participant is no other upstream: its copy leaves through the same uplink.
    fn relieve(
        &mut self,
        requested: &BTreeSet<Uuid>,
        connected: &BTreeSet<Uuid>,
        relays: &BTreeSet<Uuid>,
        helpers: &BTreeMap<Uuid, Uuid>,
        limits: &RelayLimits,
        available: &BTreeMap<Uuid, BTreeSet<Uuid>>,
        now: u64,
    ) {
        let mut crowded: Vec<_> = self
            .leases
            .keys()
            .filter_map(|receiver| self.crowded(*receiver, limits).map(|flow| (*receiver, flow.id, flow.sender)))
            .collect();
        crowded.sort_by_key(|(receiver, ..)| {
            let arrival = self.watch_order.iter().position(|viewer| viewer == receiver);
            (self.plan.subtree(*receiver).len(), std::cmp::Reverse(arrival))
        });
        for (root, flow, incumbent) in crowded {
            let playing = self.plan.subtree(root).iter().all(|receiver| {
                connected.contains(receiver)
                    && (!requested.contains(receiver)
                        || self.plan.readiness(*receiver) == Some(Readiness::Decoded))
            });
            let parent = self.plan.candidate_parent_where(root, connected, helpers, limits, |parent| {
                limits.participant(parent) != limits.participant(incumbent)
                    && (parent == self.plan.source || relays.contains(&parent))
                    && available.get(&parent).is_some_and(|peers| peers.contains(&root))
                    && !self.relief_tried.contains_key(&(flow, parent))
            });
            let Some(parent) = parent.filter(|_| playing) else { continue };
            let mut parents = self.plan.parents.clone();
            parents.insert(root, parent);
            let legs = self.branch(&parents, requested);
            if !self.switch_fits(&legs, limits) {
                continue;
            }
            self.relief_tried.insert((flow, parent), None);
            self.operation = Some(RouteOperation {
                deadline: now.saturating_add(SCREEN_PREPARE_MS),
                kind: OperationKind::Switch {
                    root,
                    helper: None,
                    legs,
                    retry_on_expire: false,
                },
            });
            return;
        }
    }

    fn branch(
        &self,
        parents: &BTreeMap<Uuid, Uuid>,
        requested: &BTreeSet<Uuid>,
    ) -> BTreeMap<Uuid, Shadow> {
        self.planned_flows(parents)
            .into_iter()
            .filter_map(|(receiver, mut flow)| {
                let replaces = self.leases.get(&receiver).map(|old| old.id);
                if replaces == Some(flow.id) {
                    return None;
                }
                flow.selected = false;
                Some((
                    receiver,
                    Shadow {
                        flow,
                        replaces,
                        viewing: self.info.kind == Kind::Screen && requested.contains(&receiver),
                        proof: None,
                        presented_at: None,
                    },
                ))
            })
            .collect()
    }

    fn adopt(&mut self, legs: BTreeMap<Uuid, Shadow>) {
        self.plan.adopt_branch(
            legs.iter()
                .map(|(receiver, leg)| (*receiver, leg.flow.sender, leg.proof.unwrap())),
        );
        for (receiver, mut leg) in legs {
            leg.flow.selected = true;
            self.leases.insert(receiver, leg.flow);
            self.failed_receivers.remove(&receiver);
            self.capacity_waiters.remove(&receiver);
        }
    }

    fn reconcile_leases(&mut self) {
        let next = self.planned_flows(&self.plan.parents);
        for (receiver, flow) in &next {
            if self.leases.get(receiver).map(|old| old.id) != Some(flow.id) {
                self.plan.forget_ready(*receiver);
            }
        }
        self.leases = next;
    }

    fn planned_flows(&self, parents: &BTreeMap<Uuid, Uuid>) -> BTreeMap<Uuid, Flow> {
        let mut next = BTreeMap::<Uuid, Flow>::new();
        let mut pending = VecDeque::from([self.plan.source]);
        while let Some(sender) = pending.pop_front() {
            let input_flow_id = next.get(&sender).map(|flow| flow.id);
            for (receiver, _) in parents.iter().filter(|(_, parent)| **parent == sender) {
                let lease = self
                    .leases
                    .get(receiver)
                    .filter(|flow| flow.sender == sender && flow.input_flow_id == input_flow_id)
                    .cloned()
                    .unwrap_or_else(|| Flow {
                        id: Uuid::new_v4(),
                        publication_id: self.info.id,
                        input_flow_id,
                        sender,
                        receiver: *receiver,
                        selected: true,
                        proof: None,
                        presentation: false,
                    });
                next.insert(*receiver, lease);
                pending.push_back(*receiver);
            }
        }
        next
    }

    fn preparing_flows(&self) -> impl Iterator<Item = Uuid> + '_ {
        self.plan
            .preparing_edges()
            .filter_map(|(_, child)| self.leases.get(&child).map(|f| f.id))
    }

    fn branch_inputs_current(
        plan: &Plan,
        leases: &BTreeMap<Uuid, Flow>,
        legs: &BTreeMap<Uuid, Shadow>,
    ) -> bool {
        legs.values().all(|leg| {
            let sender = leg.flow.sender;
            sender == plan.source
                || legs
                    .get(&sender)
                    .is_some_and(|parent| Some(parent.flow.id) == leg.flow.input_flow_id)
                || plan.parents.contains_key(&sender)
                    && leases.get(&sender).map(|flow| flow.id) == leg.flow.input_flow_id
        })
    }

    fn current_switch(&self, legs: &BTreeMap<Uuid, Shadow>) -> bool {
        legs.iter().all(|(receiver, leg)| {
            self.leases.get(receiver).map(|old| old.id) == leg.replaces
                && self
                    .leases
                    .get(receiver)
                    .is_none_or(|old| self.plan.parents.get(receiver) == Some(&old.sender))
        }) && self.leases.values().all(|flow| {
            legs.contains_key(&flow.receiver)
                || flow
                    .input_flow_id
                    .is_none_or(|input| !legs.values().any(|leg| leg.replaces == Some(input)))
        })
    }

    pub fn deadline(&self) -> Option<u64> {
        self.operation.as_ref().map(|op| op.deadline).or_else(|| {
            (!self.info.paused)
                .then(|| {
                    self.compared
                        .values()
                        .filter_map(|comparison| comparison.retry_after)
                        .min()
                })
                .flatten()
        })
    }

    pub fn expire(&mut self, now: u64) -> bool {
        if self.operation.as_ref().is_none_or(|op| op.deadline > now) {
            return false;
        }
        match self.operation.take().unwrap().kind {
            OperationKind::Switch {
                root,
                helper,
                legs,
                retry_on_expire,
            } => {
                if let Some(helper) = helper {
                    self.plan.reject_parent(root, helper);
                } else if retry_on_expire && legs[&root].replaces.is_some() {
                    // Reuse SCREEN_PREPARE_MS as the post-expiration quiet interval before
                    // re-entering direct-over-Server comparison on the retained physical pair.
                    let parent = legs[&root].flow.sender;
                    if let Some(comparison) = self.compared.get_mut(&(root, parent)) {
                        comparison.retry_after = now.checked_add(SCREEN_PREPARE_MS);
                    }
                }
                true
            }
            OperationKind::Prepare { flow } => {
                let expired = self.plan.preparing_edges().find(|(_, child)| {
                    self.leases.get(child).is_some_and(|lease| lease.id == flow)
                });
                if let Some(edge) = expired {
                    self.fail_delivery(edge.1);
                    self.plan.failed(edge.0, edge.1);
                    true
                } else {
                    false
                }
            }
        }
    }

    pub fn flows(&self) -> impl Iterator<Item = Flow> + '_ {
        self.leases
            .values()
            .map(|flow| {
                let mut flow = flow.clone();
                flow.proof = self.plan.readiness(flow.receiver).map(|proof| match proof {
                    Readiness::Forwardable => FlowState::Forwardable,
                    Readiness::Decoded => FlowState::Decoded,
                });
                flow
            })
            .chain(self.operation.iter().flat_map(|op| {
                match &op.kind {
                    OperationKind::Switch { legs, .. } => {
                        Some(legs.values())
                    }
                    OperationKind::Prepare { .. } => None,
                }
                .into_iter()
                .flatten()
                .map(|leg| {
                    let mut flow = leg.flow.clone();
                    flow.proof = leg.proof.map(|proof| match proof {
                        Readiness::Forwardable => FlowState::Forwardable,
                        Readiness::Decoded => FlowState::Decoded,
                    });
                    flow
                })
            }))
    }

    pub fn failed_pair(&mut self, first: Uuid, second: Uuid) {
        self.compared
            .retain(|&pair, _| pair != (first, second) && pair != (second, first));
        if self.operation.as_ref().is_some_and(|op| match &op.kind {
            OperationKind::Switch { legs, .. } => {
                legs.values().any(|leg| {
                    (leg.flow.sender == first && leg.flow.receiver == second)
                        || (leg.flow.sender == second && leg.flow.receiver == first)
                })
            }
            OperationKind::Prepare { .. } => false,
        }) {
            self.operation = None;
        }
        self.plan.failed_pair(first, second);
        self.compared.retain(|(child, _), comparison| {
            comparison.retry_after.is_none()
                || self.plan.parents.get(child) == Some(&comparison.incumbent)
        });
        if let Some(RouteOperation {
            kind: OperationKind::Switch { legs, .. },
            ..
        }) = &mut self.operation
        {
            if Self::branch_inputs_current(&self.plan, &self.leases, legs) {
                for (receiver, leg) in legs.iter_mut() {
                    if !self.plan.parents.contains_key(receiver) {
                        leg.replaces = None;
                    }
                }
                self.leases
                    .retain(|receiver, _| self.plan.parents.contains_key(receiver));
            } else {
                self.operation = None;
            }
        }
    }

    pub(crate) fn commit_ready_switch(&mut self, now: u64, down: &BTreeSet<(Uuid, Uuid)>) -> bool {
        let Some(RouteOperation {
            kind: OperationKind::Switch { legs, .. },
            ..
        }) = &self.operation
        else {
            return false;
        };
        if !self.current_switch(legs) {
            return false;
        }
        if !legs.iter().all(|(receiver, leg)| {
            let sender = leg.flow.sender;
            if down.contains(&(*receiver, sender)) || down.contains(&(sender, *receiver)) {
                return false;
            }
            let unavailable = leg.replaces.is_none() || self.plan.path_down(*receiver, down);
            leg.ready(self.plan.readiness(*receiver), unavailable, now)
        }) {
            return false;
        }
        let OperationKind::Switch { root, helper, legs, .. } = self.operation.take().unwrap().kind else {
            unreachable!()
        };
        // An optional move has compared the viewer's two parents: nearness does not call it back.
        if let (None, Some(&incumbent)) = (helper, self.plan.parents.get(&root)) {
            let comparison = Comparison {
                incumbent: legs[&root].flow.sender,
                capacity_refused_by: None,
                retry_after: None,
            };
            self.compared.insert((root, incumbent), comparison);
        }
        self.adopt(legs);
        true
    }
    pub(crate) fn flow_state(
        &mut self,
        id: Uuid,
        receiver: Uuid,
        sender: Uuid,
        state: FlowState,
        now: u64,
        down: &BTreeSet<(Uuid, Uuid)>,
    ) -> bool {
        if self.info.paused && !matches!(state, FlowState::Failed | FlowState::Clear) {
            return false;
        }
        let expired = self.expire(now);
        // The sender's report holds for the flow whether it is selected or still on trial.
        let limit_changed = match state {
            FlowState::Limited => self.limited.insert(id),
            FlowState::Clear => self.limited.remove(&id),
            _ => false,
        };
        if let Some(RouteOperation {
            kind: OperationKind::Switch { legs, .. },
            ..
        }) = &self.operation
        {
            if !self.current_switch(legs) {
                self.operation = None;
            }
        }
        if let Some(RouteOperation {
            kind: OperationKind::Switch { root, helper, legs, .. },
            ..
        }) = &mut self.operation
        {
            let nearer = legs[root].flow.sender;
            if let Some(leg) = legs.get_mut(&receiver).filter(|leg| leg.flow.id == id) {
                // An optional change does not move a viewer onto a copy that is limited itself.
                let limited = helper.is_none() && state == FlowState::Limited;
                if limited || matches!(state, FlowState::Failed | FlowState::CapacityUnavailable) {
                    if let Some(helper) = helper {
                        self.plan.reject_path(*root, *helper, (sender, receiver));
                    } else {
                        if let Some(comparison) = self.compared.get_mut(&(*root, nearer)) {
                            comparison.retry_after = None;
                            if state == FlowState::CapacityUnavailable {
                                comparison.capacity_refused_by = Some(sender);
                            }
                        }
                        if state == FlowState::CapacityUnavailable {
                            let relief = self.leases.get(root).map(|flow| (flow.id, nearer));
                            if let Some(refused) = relief.and_then(|key| self.relief_tried.get_mut(&key)) {
                                *refused = Some(sender);
                            }
                        }
                    }
                    self.operation = None;
                    return true;
                }
                if !leg.record_proof(state, now) {
                    return limit_changed;
                }
                return self.commit_ready_switch(now, down);
            }
        }
        if !self.leases.get(&receiver).is_some_and(|flow| flow.id == id) {
            return expired || limit_changed;
        }
        match state {
            FlowState::Forwardable => {
                self.capacity_waiters.remove(&receiver);
                self.plan
                    .mark_ready(receiver, sender, Readiness::Forwardable)
            }
            FlowState::Decoded => {
                self.capacity_waiters.remove(&receiver);
                let changed = self.plan.mark_ready(receiver, sender, Readiness::Decoded);
                let recovered = self.plan.readiness(receiver) == Some(Readiness::Decoded)
                    && self.failed_receivers.remove(&receiver);
                changed || recovered
            }
            FlowState::CapacityUnavailable if self.info.kind == Kind::Screen => {
                for viewer in self.plan.subtree(receiver) {
                    self.failed_receivers.remove(&viewer);
                    self.capacity_waiters.insert(viewer);
                }
                self.plan.failed(sender, receiver);
                true
            }
            FlowState::Failed => {
                self.fail_delivery(receiver);
                self.plan.failed(sender, receiver);
                true
            }
            FlowState::Limited | FlowState::Clear => limit_changed,
            FlowState::CapacityUnavailable | FlowState::SwitchReady | FlowState::Unknown => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn screen(source: Uuid, direct_limit: Option<u32>) -> Publication {
        Publication::new(PublicationInfo {
            screen: Some(crate::wire::ScreenInfo {
                predecessor: None,
                direct_limit,
                source: Default::default(),
                title: None,
            }),
            id: Uuid::from_u128(5),
            room_id: "capacity".into(),
            session_id: source,
            user_id: source,
            kind: Kind::Screen,
            paused: false,
            audience: Vec::new(),
            video_settings: None,
        })
    }

    #[test]
    fn switching_a_viewer_off_the_sources_page_keeps_the_page_input() {
        let [app, page, viewer] = [1, 2, 3].map(Uuid::from_u128);
        let all = [app, page, viewer].into();
        let requested = [page, viewer].into();
        let helpers = [(page, app)].into();
        let limits = RelayLimits::default().for_activity(&helpers, &requested);
        let mut neighbors = BTreeMap::from([
            (app, BTreeSet::from([page])),
            (page, BTreeSet::from([app, viewer])),
            (viewer, BTreeSet::from([page])),
        ]);
        let mut publication = screen(app, None);
        publication.watch_order = vec![page, viewer];
        let down = BTreeSet::new();
        for now in 0..3 {
            publication.reconcile(&down, &requested, &all, &all, &helpers, &limits, &neighbors, &neighbors, now);
            for flow in publication.flows().collect::<Vec<_>>() {
                publication.flow_state(flow.id, flow.receiver, flow.sender, FlowState::Decoded, now, &down);
            }
        }
        let original = publication.leases[&page].id;
        assert_eq!(publication.leases[&viewer].sender, page);
        neighbors.get_mut(&app).unwrap().insert(viewer);
        neighbors.get_mut(&viewer).unwrap().insert(app);
        for now in 3..5 {
            publication.reconcile(&down, &requested, &all, &all, &helpers, &limits, &neighbors, &neighbors, now);
            assert_eq!(publication.leases[&page].id, original);
        }
        let trial = publication.flows()
            .find(|flow| !flow.selected && flow.receiver == viewer && flow.sender == app)
            .unwrap();
        assert!(!publication.flow_state(trial.id, viewer, app, FlowState::Decoded, 5, &down));
        assert_eq!(publication.leases[&viewer].sender, page);
        assert!(publication.flow_state(trial.id, viewer, app, FlowState::SwitchReady, 6, &down));
        assert_eq!(publication.leases[&page].id, original);
        assert_eq!(publication.leases[&viewer].sender, app);
    }

    #[test]
    fn optional_shortcut_does_not_spend_auto_service_for_a_served_participant() {
        let [s,a,b,v,f,x] = [1,2,3,4,5,6].map(Uuid::from_u128);
        let all = [s,a,b,v,f,x].into();
        let requested = [a,b,v,x].into();
        let (down, helpers) = (BTreeSet::new(), BTreeMap::new());
        let limits = RelayLimits { fallback: Some(f), ..Default::default() };
        let mut neighbors = BTreeMap::<Uuid, BTreeSet<Uuid>>::new();
        let confirm = |g: &mut BTreeMap<Uuid,BTreeSet<Uuid>>, p, c| {
            g.entry(p).or_default().insert(c);
            g.entry(c).or_default().insert(p);
        };
        for (p,c) in [(s,a),(a,b),(b,v),(s,f),(f,x)] { confirm(&mut neighbors,p,c); }
        let mut publication = screen(s,None);
        for now in 0..5 {
            publication.reconcile(&down,&requested,&all,&all,&helpers,&limits,&neighbors,&neighbors,now);
            for flow in publication.flows().collect::<Vec<_>>() {
                publication.flow_state(flow.id,flow.receiver,flow.sender,
                    if flow.receiver == f { FlowState::Forwardable } else { FlowState::Decoded },now,&down);
            }
        }
        assert!(publication.flows().any(|q| q.selected && q.sender==b && q.receiver==v));
        assert!(publication.flows().any(|q| q.selected && q.sender==f && q.receiver==x));
        confirm(&mut neighbors,f,v);
        publication.reconcile(&down,&requested,&all,&all,&helpers,&limits,&neighbors,&neighbors,6);
        assert!(!publication.flows().any(|q| !q.selected && q.sender==f && q.receiver==v),
            "a playing participant branch cannot consume fallback capacity for hop count alone");
    }

    #[test]
    fn playing_viewer_is_compared_once_with_each_nearer_parent() {
        let [source, first, second, viewer] = [1, 2, 3, 4].map(Uuid::from_u128);
        let all = [source, first, second, viewer].into();
        let requested = [first, second, viewer].into();
        let (down, helpers, limits) = (BTreeSet::new(), BTreeMap::new(), RelayLimits::default());
        let mut neighbors = BTreeMap::<Uuid, BTreeSet<Uuid>>::new();
        let confirm = |neighbors: &mut BTreeMap<Uuid, BTreeSet<Uuid>>, a: Uuid, b: Uuid| {
            neighbors.entry(a).or_default().insert(b);
            neighbors.entry(b).or_default().insert(a);
        };
        for (a, b) in [(source, first), (first, second), (second, viewer)] {
            confirm(&mut neighbors, a, b);
        }
        let mut publication = screen(source, None);
        // The chain is installed one proven hop at a time.
        for now in 0..3 {
            publication.reconcile(&down, &requested, &all, &all, &helpers, &limits, &neighbors, &neighbors, now);
            for flow in publication.flows().collect::<Vec<_>>() {
                publication.flow_state(flow.id, flow.receiver, flow.sender, FlowState::Decoded, now, &down);
            }
        }
        let incoming = |publication: &Publication, selected: bool| {
            publication
                .flows()
                .find(|flow| flow.receiver == viewer && flow.selected == selected)
                .map(|flow| (flow.sender, flow.id))
        };
        assert_eq!(incoming(&publication, true).unwrap().0, second);

        confirm(&mut neighbors, first, viewer);
        publication.reconcile(&down, &requested, &all, &all, &helpers, &limits, &neighbors, &neighbors, 3);
        let (nearer, trial) = incoming(&publication, false).unwrap();
        assert_eq!(nearer, first);
        let mut no_capacity = publication.clone();
        assert!(no_capacity.flow_state(trial, viewer, first, FlowState::CapacityUnavailable, 4, &down));
        no_capacity.forwarding_available(second);
        no_capacity.reconcile(&down, &requested, &all, &all, &helpers, &limits, &neighbors, &neighbors, 4);
        assert!(incoming(&no_capacity, false).is_none());
        no_capacity.forwarding_available(first);
        no_capacity.reconcile(&down, &requested, &all, &all, &helpers, &limits, &neighbors, &neighbors, 5);
        let (sender, renewed) = incoming(&no_capacity, false).expect("sender capacity reopened");
        assert_eq!(sender, first);
        assert_ne!(renewed, trial);
        assert_eq!(incoming(&no_capacity, true).unwrap().0, second);

        assert!(publication.flow_state(trial, viewer, first, FlowState::Failed, 4, &down));
        publication.forwarding_available(first);
        publication.reconcile(&down, &requested, &all, &all, &helpers, &limits, &neighbors, &neighbors, 4);
        assert_eq!(incoming(&publication, false), None);
        assert_eq!(incoming(&publication, true).unwrap().0, second);

        confirm(&mut neighbors, source, viewer);
        publication.reconcile(&down, &requested, &all, &all, &helpers, &limits, &neighbors, &neighbors, 5);
        let (nearer, trial) = incoming(&publication, false).unwrap();
        assert_eq!(nearer, source);
        assert!(publication.flow_state(trial, viewer, source, FlowState::SwitchReady, 6, &down));
        assert_eq!(incoming(&publication, true), Some((source, trial)));
    }

    /// A source with two direct viewers, every pair confirmed, both pictures playing.
    struct Crowd {
        publication: Publication,
        source: Uuid,
        first: Uuid,
        second: Uuid,
        mesh: BTreeMap<Uuid, BTreeSet<Uuid>>,
    }

    impl Crowd {
        fn new() -> Self {
            let [source, first, second] = [1, 2, 3].map(Uuid::from_u128);
            let all = BTreeSet::from([source, first, second]);
            let mesh = all
                .iter()
                .map(|id| (*id, all.iter().copied().filter(|peer| peer != id).collect()))
                .collect();
            let mut publication = screen(source, Some(2));
            publication.watch_order = vec![first, second];
            let mut crowd = Self { publication, source, first, second, mesh };
            crowd.reconcile(0);
            for flow in crowd.publication.flows().collect::<Vec<_>>() {
                assert_eq!(flow.sender, source);
                assert!(crowd.report(flow.id, flow.receiver, source, FlowState::Decoded, 1));
            }
            crowd.reconcile(1);
            assert_eq!(crowd.publication.deadline(), None);
            crowd
        }

        fn reconcile(&mut self, now: u64) {
            let all: BTreeSet<_> = self.mesh.keys().copied().collect();
            let limits = RelayLimits {
                source_direct_limit: Some(2),
                default: Some(2),
                ..Default::default()
            };
            self.publication.reconcile(
                &BTreeSet::new(),
                &BTreeSet::from([self.first, self.second]),
                &all,
                &all,
                &BTreeMap::new(),
                &limits,
                &self.mesh,
                &self.mesh,
                now,
            );
        }

        fn report(&mut self, flow: Uuid, receiver: Uuid, sender: Uuid, state: FlowState, now: u64) -> bool {
            self.publication.flow_state(flow, receiver, sender, state, now, &BTreeSet::new())
        }

        fn limit(&mut self, receivers: &[Uuid], now: u64) {
            for receiver in receivers {
                let copy = self.selected(*receiver);
                assert!(self.report(copy.id, copy.receiver, copy.sender, FlowState::Limited, now));
            }
            self.reconcile(now);
        }

        fn trial(&self) -> Option<Flow> {
            self.publication.flows().find(|flow| !flow.selected)
        }

        fn selected(&self, receiver: Uuid) -> Flow {
            self.publication.flows().find(|flow| flow.selected && flow.receiver == receiver).unwrap()
        }
    }

    #[test]
    fn resumed_screen_waits_for_current_content_evidence() {
        let mut crowd = Crowd::new();
        let (first,second)=(crowd.first,crowd.second);
        crowd.limit(&[first,second],2);
        assert!(crowd.trial().is_some());
        crowd.publication.set_paused(true);
        crowd.reconcile(3);
        assert!(crowd.trial().is_none());
        crowd.publication.set_paused(false);
        crowd.reconcile(30000);
        assert!(crowd.trial().is_none(), "pre-pause observations reopened a quality experiment");
    }

    #[test]
    fn relief_counts_all_same_participant_copies_and_moves_to_another_owner() {
        let [source, first, second, app, spare, left, right, app_viewer] = [1, 2, 3, 4, 5, 6, 7, 8].map(Uuid::from_u128);
        let all: BTreeSet<_> = [source, first, second, app, spare, left, right, app_viewer].into();
        let viewers: BTreeSet<_> = [app_viewer, spare, left, right].into();
        let linked: BTreeMap<_, _> = [(first, app), (second, app)].into();
        let external = BTreeMap::new();
        let mut connections = BTreeMap::<Uuid, BTreeSet<Uuid>>::new();
        let mut connect = |a, b| {
            connections.entry(a).or_default().insert(b);
            connections.entry(b).or_default().insert(a);
        };
        for (a, b) in [(source, first), (source, second), (source, app), (source, spare),
            (first, left), (second, right), (app, right), (spare, right), (app, app_viewer)]
        {
            connect(a, b);
        }
        let mut publication = screen(source, None);
        publication.plan.parents = [
            (first, source), (second, source), (app, source), (spare, source),
            (left, first), (right, second), (app_viewer, app),
        ].into();
        publication.watch_order = vec![left, right];
        publication.reconcile_leases();
        for flow in publication.flows().collect::<Vec<_>>() {
            assert!(publication.flow_state(flow.id, flow.receiver, flow.sender, FlowState::Decoded, 1, &BTreeSet::new()));
        }
        let mut endpoints: BTreeMap<_, _> = [first, second, app].map(|session| (session, crate::identity::Endpoint {
            member: crate::identity::Member { user_id: app },
            connected: true, can_use_peer_transport: true,
            helper_session_id: linked.get(&session).copied(),
            linked_forwarding_limit: Some(crate::identity::LinkedForwardingLimit { owner: app, limit: None }),
        })).into();
        let run = |publication: &mut Publication, endpoints: &BTreeMap<Uuid, crate::identity::Endpoint>, now| {
            let limits = RelayLimits { endpoints: Some(endpoints), ..Default::default() }
                .for_activity(&linked, &viewers);
            publication.reconcile(
                &BTreeSet::new(), &viewers, &all, &all, &external,
                &limits, &connections, &connections, now);
        };
        let selected = |publication: &Publication, viewer| publication.flows()
            .find(|flow| flow.selected && flow.receiver == viewer).unwrap();
        let report = |publication: &mut Publication, viewer| {
            let flow = selected(publication, viewer);
            assert!(publication.flow_state(flow.id, flow.receiver, flow.sender, FlowState::Limited, 2, &BTreeSet::new()));
        };
        report(&mut publication, right);
        run(&mut publication, &endpoints, 2);
        assert!(publication.flows().all(|flow| flow.selected), "the first page is still clear");
        report(&mut publication, left);
        run(&mut publication, &endpoints, 3);
        assert!(publication.flows().all(|flow| flow.selected), "the App still sends a clear copy");
        report(&mut publication, app_viewer);
        run(&mut publication, &endpoints, 4);
        let trial = publication.flows().find(|flow| !flow.selected).expect("both pages' copies are now limited");
        assert_eq!((trial.sender, trial.receiver), (spare, right), "the App shares the incumbent's participant");
        assert_eq!(selected(&publication, right).sender, second, "the playing copy stays during the trial");

        // A canonical group change during comparison cannot turn its sibling into relief.
        endpoints.insert(spare, endpoints[&app].clone());
        run(&mut publication, &endpoints, 5);
        assert!(publication.flows().all(|flow| flow.selected));
    }

    #[test]
    fn a_sender_whose_every_copy_is_limited_hands_its_latest_viewer_to_another_upstream() {
        let mut crowd = Crowd::new();
        let (source, first, second) = (crowd.source, crowd.first, crowd.second);
        // Beside a clear copy, a limited one can be the viewer's own line: it opens nothing.
        crowd.limit(&[second], 2);
        assert!(crowd.trial().is_none());
        crowd.limit(&[first], 2);
        let trial = crowd.trial().unwrap();
        assert_eq!((trial.sender, trial.receiver), (first, second));
        // The limited copy keeps playing until the other upstream has proved the picture.
        assert_eq!(crowd.selected(second).sender, source);
        assert!(crowd.report(trial.id, second, first, FlowState::SwitchReady, 3));
        assert_eq!(crowd.selected(second).sender, first);

        // The move compared these two upstreams for this viewer: the source's free place does not call it back.
        crowd.reconcile(4);
        assert!(crowd.trial().is_none());
        assert_eq!(crowd.publication.deadline(), None);
        assert_eq!(crowd.selected(first).sender, source);
        assert_eq!(crowd.selected(second).sender, first);
    }

    #[test]
    fn a_relief_trial_ends_with_its_reason_and_a_full_upstream_is_tried_again_once_it_has_room() {
        let mut crowd = Crowd::new();
        let (source, first, second) = (crowd.source, crowd.first, crowd.second);
        crowd.limit(&[first, second], 2);
        assert!(crowd.trial().is_some());
        // The moving copy clears: its trial ends, and the copy left limited alone opens none.
        let copy = crowd.selected(second);
        assert!(crowd.report(copy.id, second, source, FlowState::Clear, 3));
        crowd.reconcile(3);
        assert!(crowd.trial().is_none());

        // A new period may try the same upstream again. An upstream without room is not tried again.
        crowd.limit(&[second], 4);
        let trial = crowd.trial().unwrap();
        assert_eq!((trial.sender, trial.receiver), (first, second));
        assert!(crowd.report(trial.id, second, first, FlowState::CapacityUnavailable, 5));
        crowd.reconcile(5);
        // The other viewer is tried next, and an upstream that reports its own copy limited takes nobody.
        let other = crowd.trial().unwrap();
        assert_eq!((other.sender, other.receiver), (second, first));
        assert!(crowd.report(other.id, first, second, FlowState::Limited, 6));
        crowd.reconcile(6);
        assert!(crowd.trial().is_none());
        assert_eq!(crowd.publication.deadline(), None);
        assert_eq!(crowd.selected(first).sender, source);
        assert_eq!(crowd.selected(second).sender, source);

        // Room at another sender changes nothing. Room at the one that refused reopens its attempt.
        crowd.publication.forwarding_available(second);
        crowd.reconcile(7);
        assert!(crowd.trial().is_none());
        crowd.publication.forwarding_available(first);
        crowd.reconcile(8);
        let again = crowd.trial().unwrap();
        assert_eq!((again.sender, again.receiver), (first, second));
    }

    #[test]
    fn a_crowded_page_does_not_hand_its_viewer_to_its_own_app() {
        let [page, app, first, second, third] = [1, 2, 3, 4, 5].map(Uuid::from_u128);
        let all: BTreeSet<_> = [page, app, first, second, third].into();
        let requested: BTreeSet<_> = [first, second, third].into();
        let (down, helpers) = (BTreeSet::new(), BTreeMap::from([(page, app)]));
        // The page and its App are one participant.
        let endpoints: BTreeMap<_, _> = [page, app].map(|session| (session, crate::identity::Endpoint {
            member: crate::identity::Member { user_id: app },
            connected: true, can_use_peer_transport: true,
            helper_session_id: helpers.get(&session).copied(),
            linked_forwarding_limit: Some(crate::identity::LinkedForwardingLimit { owner: app, limit: None }),
        })).into();
        let limits = RelayLimits { endpoints: Some(&endpoints), ..Default::default() }.for_activity(&helpers, &requested);
        let mut neighbors = BTreeMap::<Uuid, BTreeSet<Uuid>>::new();
        let confirm = |graph: &mut BTreeMap<Uuid, BTreeSet<Uuid>>, a, b| {
            graph.entry(a).or_default().insert(b);
            graph.entry(b).or_default().insert(a);
        };
        // The page sends to two viewers itself and its App carries the picture to a third.
        for (a, b) in [(page, app), (page, first), (page, second), (app, third), (app, second)] {
            confirm(&mut neighbors, a, b);
        }
        let mut publication = screen(page, None);
        publication.watch_order = vec![first, second, third];
        for now in 0..4 {
            publication.reconcile(&down, &requested, &all, &all, &helpers, &limits, &neighbors, &neighbors, now);
            for flow in publication.flows().collect::<Vec<_>>() {
                let state = if flow.receiver == app { FlowState::Forwardable } else { FlowState::Decoded };
                publication.flow_state(flow.id, flow.receiver, flow.sender, state, now, &down);
            }
        }
        for (viewer, sender) in [(first, page), (second, page), (third, app)] {
            let copy = publication.flows().find(|flow| flow.selected && flow.receiver == viewer).unwrap();
            assert_eq!(copy.sender, sender);
            assert!(publication.flow_state(copy.id, viewer, sender, FlowState::Limited, 5, &down));
        }
        // The App is the only other upstream within reach, and a copy from it leaves through the page's own uplink.
        publication.reconcile(&down, &requested, &all, &all, &helpers, &limits, &neighbors, &neighbors, 5);
        assert_eq!(publication.flows().filter(|flow| !flow.selected).map(|flow| (flow.sender, flow.receiver)).collect::<Vec<_>>(), []);
        confirm(&mut neighbors, first, second);
        publication.reconcile(&down, &requested, &all, &all, &helpers, &limits, &neighbors, &neighbors, 6);
        let trial = publication.flows().find(|flow| !flow.selected).unwrap();
        assert_eq!((trial.sender, trial.receiver), (first, second));
    }

    #[test]
    fn reduction_tries_a_confirmed_relay_when_the_source_pair_is_missing() {
        let [source, incumbent, relay, viewer] = [1, 2, 3, 4].map(Uuid::from_u128);
        let all = [source, incumbent, relay, viewer].into();
        let requested = [incumbent, relay, viewer].into();
        let down = BTreeSet::new();
        let helpers = BTreeMap::new();
        let mut limits = RelayLimits {
            source_direct_limit: Some(3),
            ..Default::default()
        };
        let mut publication = screen(source, Some(3));
        let mut neighbors = BTreeMap::from([
            (source, BTreeSet::from([incumbent, relay])),
            (incumbent, BTreeSet::from([source, viewer])),
            (relay, BTreeSet::from([source])),
            (viewer, BTreeSet::from([incumbent])),
        ]);
        publication.reconcile(&down, &requested, &all, &all, &helpers, &limits, &neighbors, &neighbors, 0);
        for flow in publication.flows().collect::<Vec<_>>() {
            assert!(publication.flow_state(
                flow.id,
                flow.receiver,
                flow.sender,
                FlowState::Decoded,
                1,
                &down,
            ));
        }
        neighbors.get_mut(&relay).unwrap().insert(viewer);
        neighbors.get_mut(&viewer).unwrap().insert(relay);
        limits.overrides.insert(incumbent, 0);

        let mut direct = publication.clone();
        publication.reconcile(&down, &requested, &all, &all, &helpers, &limits, &neighbors, &neighbors, 2);
        let replacement = publication.flows().find(|flow| flow.receiver == viewer).unwrap();
        assert_eq!(replacement.sender, relay);
        assert!(replacement.selected && replacement.proof.is_none());
        assert!(publication.flow_state(replacement.id, viewer, relay, FlowState::Decoded, 3, &down));
        assert_eq!(publication.deadline(), Some(2 + SCREEN_PREPARE_MS));
        publication.reconcile(&down, &requested, &all, &all, &helpers, &limits, &neighbors, &neighbors, 3);
        assert_eq!(publication.deadline(), None);

        neighbors.get_mut(&source).unwrap().insert(viewer);
        neighbors.get_mut(&viewer).unwrap().insert(source);
        direct.reconcile(&down, &requested, &all, &all, &helpers, &limits, &neighbors, &neighbors, 2);
        let replacement = direct.flows().find(|flow| flow.receiver == viewer).unwrap();
        assert_eq!(replacement.sender, source);
        assert!(replacement.selected && replacement.proof.is_none());
    }

    #[test]
    fn expired_direct_over_service_trial_reenters_after_quiet_interval_and_retires_cleanly() {
        let [source, service, viewer1, viewer2, relay] = [1, 2, 3, 4, 5].map(Uuid::from_u128);
        let all: BTreeSet<_> = [source, service, viewer1, viewer2, relay].into();
        let down = BTreeSet::new();
        let helpers = BTreeMap::new();
        let auto_limits = RelayLimits {
            fallback: Some(service),
            ..Default::default()
        };
        let mut neighbors = BTreeMap::<Uuid, BTreeSet<Uuid>>::new();
        let confirm = |graph: &mut BTreeMap<Uuid, BTreeSet<Uuid>>, a: Uuid, b: Uuid| {
            graph.entry(a).or_default().insert(b);
            graph.entry(b).or_default().insert(a);
        };
        for (a, b) in [(source, service), (service, viewer1)] {
            confirm(&mut neighbors, a, b);
        }

        let requested1: BTreeSet<_> = [viewer1].into();
        let mut publication = screen(source, None);
        publication.watch_order = vec![viewer1];
        for now in 0..2 {
            publication.reconcile(
                &down,
                &requested1,
                &all,
                &all,
                &helpers,
                &auto_limits,
                &neighbors,
                &neighbors,
                now,
            );
            for flow in publication.flows().collect::<Vec<_>>() {
                let state = if flow.receiver == service {
                    FlowState::Forwardable
                } else {
                    FlowState::Decoded
                };
                publication.flow_state(flow.id, flow.receiver, flow.sender, state, now, &down);
            }
        }
        let incumbent = publication
            .flows()
            .find(|flow| flow.selected && flow.receiver == viewer1)
            .unwrap();
        assert_eq!(incumbent.sender, service);

        // Confirm direct pair and open trial #1.
        confirm(&mut neighbors, source, viewer1);
        publication.reconcile(
            &down,
            &requested1,
            &all,
            &all,
            &helpers,
            &auto_limits,
            &neighbors,
            &neighbors,
            100,
        );
        let trial1 = publication
            .flows()
            .find(|flow| !flow.selected && flow.receiver == viewer1)
            .expect("direct-over-Server trial starts");
        assert_eq!(trial1.sender, source);
        let first_expire = 100 + SCREEN_PREPARE_MS;
        assert_eq!(publication.deadline(), Some(first_expire));

        // Explicit FlowState::Failed does not schedule quiet-interval re-entry.
        let mut explicit_fail = publication.clone();
        assert!(explicit_fail.flow_state(trial1.id, viewer1, source, FlowState::Failed, 200, &down));
        explicit_fail.reconcile(
            &down,
            &requested1,
            &all,
            &all,
            &helpers,
            &auto_limits,
            &neighbors,
            &neighbors,
            200,
        );
        assert_eq!(explicit_fail.deadline(), None);

        // Decoded without SwitchReady does not promote; expiration schedules SCREEN_PREPARE_MS quiet gap.
        assert!(!publication.flow_state(trial1.id, viewer1, source, FlowState::Decoded, 5_000, &down));
        publication.reconcile(
            &down,
            &requested1,
            &all,
            &all,
            &helpers,
            &auto_limits,
            &neighbors,
            &neighbors,
            first_expire,
        );
        assert!(publication.flows().all(|flow| flow.selected));
        assert!(publication
            .flows()
            .any(|flow| flow.id == incumbent.id && flow.selected));
        let quiet_until = first_expire + SCREEN_PREPARE_MS;
        assert_eq!(publication.deadline(), Some(quiet_until));

        // Demand retirement leaves no wake: pause, unsubscribe, required-Server, loss of eligibility, pair failure.
        {
            let mut paused = publication.clone();
            paused.set_paused(true);
            assert_eq!(paused.deadline(), None);
            paused.reconcile(
                &down,
                &requested1,
                &all,
                &all,
                &helpers,
                &auto_limits,
                &neighbors,
                &neighbors,
                quiet_until,
            );
            assert_eq!(paused.deadline(), None);
            assert!(paused.flows().all(|flow| flow.selected));
        }
        {
            let mut unsubscribed = publication.clone();
            unsubscribed.reconcile(
                &down,
                &BTreeSet::new(),
                &all,
                &all,
                &helpers,
                &auto_limits,
                &neighbors,
                &neighbors,
                first_expire + 1,
            );
            assert_eq!(unsubscribed.deadline(), None);
        }
        {
            let mut required = publication.clone();
            let required_limits = auto_limits.for_kind(crate::routes::TransitMode::Required);
            required.reconcile(
                &down,
                &requested1,
                &all,
                &all,
                &helpers,
                &required_limits,
                &neighbors,
                &neighbors,
                first_expire + 1,
            );
            assert_eq!(required.deadline(), None);
        }
        {
            let mut disconnected = publication.clone();
            let mut available = neighbors.clone();
            available.get_mut(&source).unwrap().remove(&viewer1);
            available.get_mut(&viewer1).unwrap().remove(&source);
            disconnected.reconcile(
                &down,
                &requested1,
                &all,
                &all,
                &helpers,
                &auto_limits,
                &neighbors,
                &available,
                first_expire + 1,
            );
            assert_eq!(disconnected.deadline(), None);
        }
        {
            let mut full = publication.clone();
            let mut limited = auto_limits.clone();
            limited.source_direct_limit = Some(1);
            full.reconcile(
                &down,
                &requested1,
                &all,
                &all,
                &helpers,
                &limited,
                &neighbors,
                &neighbors,
                first_expire + 1,
            );
            assert_eq!(full.deadline(), None);
        }
        {
            let mut failed_direct = publication.clone();
            failed_direct.failed_pair(source, viewer1);
            assert_eq!(failed_direct.deadline(), None);
        }

        // While another operation (viewer2's Prepare) owns preparation past viewer1's quiet interval,
        // deadline() exposes the active operation's deadline instead of spinning on viewer1's elapsed retry.
        {
            let mut busy = publication.clone();
            let mut busy_neighbors = neighbors.clone();
            confirm(&mut busy_neighbors, service, viewer2);
            let both: BTreeSet<_> = [viewer1, viewer2].into();
            busy.watch_order = vec![viewer1, viewer2];
            let prepare_at = quiet_until - 5_000;
            busy.reconcile(
                &down,
                &both,
                &all,
                &all,
                &helpers,
                &auto_limits,
                &busy_neighbors,
                &busy_neighbors,
                prepare_at,
            );
            let prepare_deadline = prepare_at + SCREEN_PREPARE_MS;
            assert_eq!(busy.deadline(), Some(prepare_deadline));
            let v2_flow = busy
                .flows()
                .find(|flow| flow.selected && flow.receiver == viewer2)
                .unwrap();

            // Even after viewer1's quiet interval elapses, viewer2's Prepare still owns preparation.
            busy.reconcile(
                &down,
                &both,
                &all,
                &all,
                &helpers,
                &auto_limits,
                &busy_neighbors,
                &busy_neighbors,
                quiet_until + 1,
            );
            assert_eq!(busy.deadline(), Some(prepare_deadline));
            assert!(busy.flows().all(|flow| flow.selected));

            // Finishing viewer2's Prepare immediately opens viewer1's fresh direct trial.
            assert!(busy.flow_state(
                v2_flow.id,
                viewer2,
                service,
                FlowState::Decoded,
                quiet_until + 2,
                &down
            ));
            busy.reconcile(
                &down,
                &both,
                &all,
                &all,
                &helpers,
                &auto_limits,
                &busy_neighbors,
                &busy_neighbors,
                quiet_until + 2,
            );
            let retried = busy
                .flows()
                .find(|flow| !flow.selected && flow.receiver == viewer1)
                .expect("elapsed direct retry opens immediately once preparation frees");
            assert_eq!(retried.sender, source);
            assert_ne!(retried.id, trial1.id);
            assert_eq!(busy.deadline(), Some(quiet_until + 2 + SCREEN_PREPARE_MS));
        }

        // Earliest actionable wake across two viewers' staggered quiet intervals:
        // viewer2 expires later than viewer1, so once viewer2's trial ends, deadline() returns viewer1's earlier wake.
        {
            let mut staggered = publication.clone();
            let mut staggered_neighbors = neighbors.clone();
            confirm(&mut staggered_neighbors, service, viewer2);
            let both: BTreeSet<_> = [viewer1, viewer2].into();
            staggered.watch_order = vec![viewer1, viewer2];
            let v2_join = first_expire + 1_000;
            staggered.reconcile(
                &down,
                &both,
                &all,
                &all,
                &helpers,
                &auto_limits,
                &staggered_neighbors,
                &staggered_neighbors,
                v2_join,
            );
            let v2_incumbent = staggered
                .flows()
                .find(|flow| flow.selected && flow.receiver == viewer2)
                .unwrap();
            assert_eq!(v2_incumbent.sender, service);
            assert!(staggered.flow_state(
                v2_incumbent.id,
                viewer2,
                service,
                FlowState::Decoded,
                v2_join + 100,
                &down
            ));
            // Confirm direct pair for viewer2 while viewer1 is still in its quiet interval.
            confirm(&mut staggered_neighbors, source, viewer2);
            let v2_trial_start = v2_join + 200;
            staggered.reconcile(
                &down,
                &both,
                &all,
                &all,
                &helpers,
                &auto_limits,
                &staggered_neighbors,
                &staggered_neighbors,
                v2_trial_start,
            );
            let v2_trial = staggered
                .flows()
                .find(|flow| !flow.selected && flow.receiver == viewer2)
                .expect("viewer2 starts its own direct-over-Server trial while viewer1 waits");
            // Active trial owns preparation: deadline is v2_trial's deadline, not viewer1's earlier quiet_until.
            let v2_expire = v2_trial_start + SCREEN_PREPARE_MS;
            assert!(v2_expire > quiet_until);
            assert_eq!(staggered.deadline(), Some(v2_expire));
            // If viewer2 promotes early (before quiet_until), viewer1's earlier wake immediately resurfaces.
            let mut early_promote = staggered.clone();
            assert!(early_promote.flow_state(
                v2_trial.id,
                viewer2,
                source,
                FlowState::SwitchReady,
                v2_trial_start + 500,
                &down
            ));
            early_promote.reconcile(
                &down,
                &both,
                &all,
                &all,
                &helpers,
                &auto_limits,
                &staggered_neighbors,
                &staggered_neighbors,
                v2_trial_start + 500,
            );
            assert_eq!(early_promote.deadline(), Some(quiet_until));

            // If instead viewer2 fails explicitly before quiet_until, viewer1's wake surfaces;
            // and if two retries coexist (viewer2 expires before viewer1's second retry), min() wins.
            staggered.reconcile(
                &down,
                &both,
                &all,
                &all,
                &helpers,
                &auto_limits,
                &staggered_neighbors,
                &staggered_neighbors,
                v2_expire,
            );
            // At v2_expire (> quiet_until): viewer2 expires (retry_after = v2_expire + SCREEN_PREPARE_MS)
            // and viewer1's elapsed retry opens immediately with deadline = v2_expire + SCREEN_PREPARE_MS.
            let v1_retried = staggered
                .flows()
                .find(|flow| !flow.selected && flow.receiver == viewer1)
                .expect("viewer1 opens immediately when viewer2 expires past viewer1's quiet interval");
            assert_ne!(v1_retried.id, trial1.id);
            assert_eq!(staggered.deadline(), Some(v2_expire + SCREEN_PREPARE_MS));
            // When viewer1 promotes early, viewer2's pending retry_after becomes the earliest actionable wake.
            assert!(staggered.flow_state(
                v1_retried.id,
                viewer1,
                source,
                FlowState::SwitchReady,
                v2_expire + 500,
                &down
            ));
            staggered.reconcile(
                &down,
                &both,
                &all,
                &all,
                &helpers,
                &auto_limits,
                &staggered_neighbors,
                &staggered_neighbors,
                v2_expire + 500,
            );
            assert_eq!(staggered.deadline(), Some(v2_expire + SCREEN_PREPARE_MS));
        }

        // Non-Server P2P shortcut expiration must not schedule quiet-interval re-entry.
        {
            let mut p2p = screen(source, None);
            let mut p2p_neighbors = BTreeMap::new();
            for (a, b) in [(source, relay), (relay, viewer1)] {
                confirm(&mut p2p_neighbors, a, b);
            }
            for now in 0..2 {
                p2p.reconcile(
                    &down,
                    &requested1,
                    &all,
                    &all,
                    &helpers,
                    &auto_limits,
                    &p2p_neighbors,
                    &p2p_neighbors,
                    now,
                );
                for flow in p2p.flows().collect::<Vec<_>>() {
                    let state = if flow.receiver == relay {
                        FlowState::Forwardable
                    } else {
                        FlowState::Decoded
                    };
                    p2p.flow_state(flow.id, flow.receiver, flow.sender, state, now, &down);
                }
            }
            confirm(&mut p2p_neighbors, source, viewer1);
            p2p.reconcile(
                &down,
                &requested1,
                &all,
                &all,
                &helpers,
                &auto_limits,
                &p2p_neighbors,
                &p2p_neighbors,
                100,
            );
            assert!(p2p.flows().any(|flow| !flow.selected && flow.sender == source));
            p2p.reconcile(
                &down,
                &requested1,
                &all,
                &all,
                &helpers,
                &auto_limits,
                &p2p_neighbors,
                &p2p_neighbors,
                100 + SCREEN_PREPARE_MS,
            );
            assert_eq!(
                p2p.deadline(),
                None,
                "expired non-Server P2P shortcut must not schedule quiet-interval re-entry"
            );
        }

        // Before quiet interval ends: no shadow flow; at quiet_until: fresh flow opens and promotes only on SwitchReady.
        publication.reconcile(
            &down,
            &requested1,
            &all,
            &all,
            &helpers,
            &auto_limits,
            &neighbors,
            &neighbors,
            quiet_until - 1,
        );
        assert!(publication.flows().all(|flow| flow.selected));
        assert_eq!(publication.deadline(), Some(quiet_until));

        publication.reconcile(
            &down,
            &requested1,
            &all,
            &all,
            &helpers,
            &auto_limits,
            &neighbors,
            &neighbors,
            quiet_until,
        );
        let trial2 = publication
            .flows()
            .find(|flow| !flow.selected && flow.receiver == viewer1)
            .expect("fresh direct-over-Server trial opens after quiet interval");
        assert_eq!(trial2.sender, source);
        assert_ne!(trial2.id, trial1.id);
        assert!(publication
            .flows()
            .any(|flow| flow.id == incumbent.id && flow.selected));
        assert_eq!(publication.deadline(), Some(quiet_until + SCREEN_PREPARE_MS));

        assert!(!publication.flow_state(trial2.id, viewer1, source, FlowState::Decoded, quiet_until + 50, &down));
        assert!(publication
            .flows()
            .any(|flow| flow.id == incumbent.id && flow.selected));
        assert!(publication.flow_state(trial2.id, viewer1, source, FlowState::SwitchReady, quiet_until + 100, &down));
        assert!(publication
            .flows()
            .any(|flow| flow.id == trial2.id && flow.selected));
        assert_eq!(publication.deadline(), None);
    }
}
