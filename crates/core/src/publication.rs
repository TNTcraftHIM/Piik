use crate::{
    routes::{CapacityRefusal, OutputClass, Plan, Readiness, RelayLimits},
    transport::Flow,
    wire::{FlowState, Kind, PublicationInfo},
};
use std::collections::{BTreeMap, BTreeSet};
use uuid::Uuid;

pub const SCREEN_PREPARE_MS: u64 = 20_000;
// Give the uplink time to drain a startup key frame before another admission check.
pub(crate) const FIRST_COPY_RETRY_MS: u64 = 1_000;
/// Age at which a viewer's comparison can no longer authorize a switch.
pub const QUALITY_EVIDENCE_MS: u64 = 5_000;

/// One committed tree and at most one prepared change. Flow identity includes
/// its input: promoting a prepared branch never rebinds a live sender.
#[derive(Clone)]
pub(crate) struct Publication {
    pub info: PublicationInfo,
    pub reactions: crate::history::MessageReactions,
    plan: Plan,
    leases: BTreeMap<Uuid, Lease>,
    operation: Option<RouteOperation>,
    // Wake scheduled by the last reconciliation. Only the leases decide expiry.
    prepare_wake: Option<u64>,
    pub(crate) watch_order: Vec<Uuid>,
    // (Viewer, nearer parent) -> the incumbent parent it was compared with.
    compared: BTreeMap<(Uuid, Uuid), Comparison>,
    // Flows their sender reports limited, and each (flow, parent) already tried to relieve one,
    // with the sender whose capacity refused the attempt.
    limited: BTreeSet<Uuid>,
    relief_tried: BTreeMap<(Uuid, Uuid), Option<CapacityRefusal>>,
    // A route retry does not erase the watching page's last delivery result.
    failed_receivers: BTreeSet<Uuid>,
    // Each waiting viewer remembers the senders that declined its own output.
    capacity_waiters: BTreeMap<Uuid, BTreeMap<Uuid, CapacityRefusal>>,
    first_copy_retry: Option<CopyRetry>,
    // Only the reported lease owns a failure. Its consumers follow their current inputs.
    video_failures: BTreeMap<Uuid, &'static str>,
}

#[derive(Clone, Copy)]
struct CopyRetry {
    viewer: Uuid,
    at: u64,
    // Once the early try starts, only the original repair deadline remains.
    early: bool,
}

// The wait belongs to the selected input generation, never to a receiver or a wire flow.
#[derive(Clone)]
struct Lease {
    flow: Flow,
    prepare_deadline: Option<u64>,
}

impl std::ops::Deref for Lease {
    type Target = Flow;

    fn deref(&self) -> &Flow {
        &self.flow
    }
}

#[derive(Clone)]
struct Comparison {
    incumbent: Uuid,
    capacity_refused_by: Option<CapacityRefusal>,
    retry_after: Option<u64>,
}

#[derive(Clone)]
struct RouteOperation {
    deadline: u64,
    root: Uuid,
    helper: Option<Uuid>,
    legs: BTreeMap<Uuid, Shadow>,
    retry_on_expire: bool,
}

#[derive(Clone)]
struct Shadow {
    flow: Flow,
    replaces: Option<Uuid>,
    requested: bool,
    proof: Option<Readiness>,
    presented_at: Option<u64>,
}

impl Shadow {
    fn viewing(&self, kind: Kind) -> bool {
        kind == Kind::Screen && self.requested
    }

    fn disconnected(&self, down: &BTreeSet<(Uuid, Uuid)>) -> bool {
        let (receiver, sender) = (self.flow.receiver, self.flow.sender);
        down.contains(&(receiver, sender)) || down.contains(&(sender, receiver))
    }

    fn record_proof(&mut self, kind: Kind, state: FlowState, now: u64, down: &BTreeSet<(Uuid, Uuid)>) -> bool {
        match state {
            FlowState::Forwardable => {
                self.proof = self.proof.max(Some(Readiness::Forwardable));
            }
            FlowState::Decoded => {
                self.proof = Some(Readiness::Decoded);
                self.presented_at = None;
            }
            FlowState::SwitchReady if self.viewing(kind) => {
                self.proof = Some(Readiness::Decoded);
                // The viewer's report may have been in flight when the sender lost the link.
                self.presented_at = (!self.disconnected(down)).then_some(now);
            }
            _ => return false,
        }
        true
    }

    fn ready(&self, kind: Kind, incumbent: Option<Readiness>, unavailable: bool, now: u64) -> bool {
        if !self.viewing(kind) {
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
            prepare_wake: None,
            watch_order: Vec::new(),
            compared: BTreeMap::new(),
            limited: BTreeSet::new(),
            relief_tried: BTreeMap::new(),
            failed_receivers: BTreeSet::new(),
            capacity_waiters: BTreeMap::new(),
            first_copy_retry: None,
            video_failures: BTreeMap::new(),
        }
    }

    pub fn retain_sessions(&mut self, authorized: &BTreeSet<Uuid>) {
        self.compared.retain(|(child, nearer), incumbent| {
            [child, nearer, &incumbent.incumbent].into_iter().all(|id| authorized.contains(id))
        });
    }

    pub fn reset_routes(&mut self) {
        self.plan = Plan::new(self.info.session_id);
        self.operation = None;
        self.prepare_wake = None;
        self.leases.clear();
        self.video_failures.clear();
        self.compared.clear();
        self.limited.clear();
        self.relief_tried.clear();
        self.failed_receivers.clear();
        self.capacity_waiters.clear();
        self.first_copy_retry = None;
    }

    pub fn retire_transport(&mut self, session: Uuid) {
        if session == self.plan.source || self.first_copy_retry.is_some_and(|retry| retry.viewer == session) {
            self.first_copy_retry = None;
        }
        if self
            .flows()
            .any(|flow| !flow.selected && (flow.sender == session || flow.receiver == session))
        {
            self.operation = None;
        }
        self.plan.detach(session);
        self.leases.retain(|receiver, _| self.plan.parents.contains_key(receiver));
        self.compared.retain(|&(child, nearer), comparison| {
            comparison.retry_after.is_none()
                || (child != session
                    && nearer != session
                    && self.plan.parents.get(&child) == Some(&comparison.incumbent))
        });
    }

    pub fn set_paused(&mut self, paused: bool) {
        if self.info.paused && !paused {
            // A refused sender can retain sound alone until its flow is replaced.
            self.retry_video();
        }
        self.info.paused = paused;
        if paused {
            self.first_copy_retry = None;
            self.prepare_wake = None;
            for lease in self.leases.values_mut() {
                lease.prepare_deadline = None;
            }
            self.limited.clear();
            self.relief_tried.clear();
            self.compared.retain(|_, comparison| comparison.retry_after.is_none());
            // A deliberate pause withdraws an unproved change, not the live tree.
            if let Some(RouteOperation { root, helper: None, legs, .. }) = self.operation.take() {
                let parent = legs[&root].flow.sender;
                self.compared.remove(&(root, parent));
                if let Some(flow) = self.leases.get(&root) {
                    self.relief_tried.remove(&(flow.id, parent));
                }
            }
        }
    }

    pub fn needs_repair(&self, requested: &BTreeSet<Uuid>, connected: &BTreeSet<Uuid>) -> bool {
        self.plan.needs_repair(requested, connected)
            || connected.contains(&self.info.session_id) && self.capacity_waiters.iter().any(|(viewer, refused)| {
                !refused.is_empty() && !self.plan.parents.contains_key(viewer)
            })
    }

    pub fn retry_required(&mut self, requested: &BTreeSet<Uuid>, connected: &BTreeSet<Uuid>) {
        self.first_copy_retry = None;
        self.plan.retry_required(requested, connected);
        for (viewer, refused) in &mut self.capacity_waiters {
            if !self.plan.parents.contains_key(viewer) {
                refused.clear();
            }
        }
    }

    pub fn stop_watching(&mut self, viewer: Uuid) {
        self.watch_order.retain(|id| *id != viewer);
        if self.first_copy_retry.is_some_and(|retry| retry.viewer == viewer) {
            self.first_copy_retry = None;
        }
    }

    /// A lone viewer awaiting the source can retry once before normal room repair.
    /// A new lease still needs the sender's full capacity check.
    pub fn retry_first_copy(
        &mut self, now: u64, repair: Option<u64>, requested: &BTreeSet<Uuid>,
        direct_only: impl FnOnce(Uuid, Uuid) -> bool,
    ) {
        let Some(retry) = self.first_copy_retry.take() else { return };
        let viewer = retry.viewer;
        let source = self.plan.source;
        let Some(refused) = self.capacity_waiters.get_mut(&viewer) else { return };
        let waiting = refused.contains_key(&source) && !self.plan.parents.contains_key(&viewer);
        if !requested.contains(&viewer) { return; }
        if retry.early && (!waiting || !direct_only(source, viewer)
            || requested.iter().any(|&id| id != viewer && self.plan.readiness(id) != Some(Readiness::Decoded)))
        { return; }
        if now < retry.at {
            self.first_copy_retry = Some(retry);
            return;
        }
        if !waiting {
            return;
        }
        if retry.early {
            // Preserve this edge's original opportunity without moving the room clock.
            self.first_copy_retry = repair.map(|at| CopyRetry { viewer, at, early: false });
        }
        refused.remove(&source);
        self.plan.retry_edge(viewer, source);
    }

    // A relay that could not encode the previous format may be able to send this one.
    pub fn codec_changed(&mut self) {
        self.retry_video();
        self.retry_capacity(None);
    }

    fn retry_capacity(&mut self, limits: Option<&RelayLimits>) {
        let source = self.info.session_id;
        let retry = |r: &mut CapacityRefusal| limits.is_none_or(|limits| r.retry(source, limits));
        self.plan.retry_capacity(retry);
        for (&viewer, refused) in &mut self.capacity_waiters {
            refused.retain(|&sender, refusal| {
                if !retry(refusal) { return true; }
                self.plan.retry_edge(viewer, sender);
                false
            });
        }
        self.compared.retain(|_, comparison| !comparison.capacity_refused_by.as_mut().is_some_and(retry));
        self.relief_tried.retain(|_, refused| !refused.as_mut().is_some_and(retry));
    }

    pub fn forwarding_available(&mut self, sender: Uuid) {
        self.plan.retry_parent(sender);
        for refused in self.capacity_waiters.values_mut() {
            refused.remove(&sender);
        }
        self.compared.retain(|_, comparison| comparison.capacity_refused_by.is_none_or(|r| r.sender != sender));
        self.relief_tried.retain(|_, refused| refused.is_none_or(|r| r.sender != sender));
    }

    pub fn video_failure(&self, viewer: Uuid) -> Option<&'static str> {
        if self.video_failures.is_empty() {
            return None;
        }
        let mut receiver = viewer;
        while let Some(flow) = self.leases.get(&receiver) {
            if let Some(&reason) = self.video_failures.get(&flow.id) {
                // A refusal identifies the receiver of that leg only. Downstream viewers lose the picture.
                return Some(if receiver == viewer { reason } else { FlowState::VIDEO_UNAVAILABLE });
            }
            receiver = flow.sender;
        }
        None
    }

    // Let a changed format try again with fresh leases only where a picture failed.
    pub fn retry_video(&mut self) {
        if !self.video_failures.is_empty() {
            self.leases.retain(|_, flow| !self.video_failures.contains_key(&flow.id));
            self.video_failures.clear();
        }
    }

    pub fn waiting_for_capacity(&self, receiver: Uuid) -> bool {
        self.capacity_waiters.contains_key(&receiver)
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
        self.retry_video();
        self.first_copy_retry = None;
        self.operation = None;
        self.prepare_wake = None;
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
        let flows: BTreeMap<_, _> = self.leases.values().map(|lease| &lease.flow).chain(legs.values().map(|leg| &leg.flow))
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
        // Retiring a cold bridge does not free sender capacity. Avoid requesting it
        // again while waiting. A newly confirmed transport can still carry media.
        for (&viewer, refused) in &self.capacity_waiters {
            for &sender in refused.keys() {
                if !neighbors.get(&sender).is_some_and(|peers| peers.contains(&viewer)) {
                    plan.to_mut().reject_parent(viewer, sender);
                }
            }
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
        // Cold-bridge refusals last at most one required repair round, and
        // only while both endpoints remain connected and authorized.
        self.capacity_waiters.retain(|viewer, refused| {
            refused.retain(|sender, _| connected.contains(sender) && connected.contains(viewer));
            requested.contains(viewer)
        });
        if self.info.kind == Kind::Screen {
            self.retry_capacity(Some(limits));
        }
        self.watch_order.retain(|viewer| requested.contains(viewer));
        if !down.is_empty() {
            // A reconnect must not replace a healthy branch on pre-gap permission.
            // Retain each lease and its decode proof for recovery if the old path fails.
            if let Some(op) = &mut self.operation {
                for leg in op.legs.values_mut() {
                    if leg.disconnected(down) {
                        leg.presented_at = None;
                    }
                }
            }
            // A retained relay can lose its input before a physical pair is retired.
            // Do not let a downstream wait expire on that same turn.
            for (sender, child) in self.plan.preparing_edges() {
                if self.sender_blocked(sender, down) {
                    if let Some(lease) = self.leases.get_mut(&child) {
                        lease.prepare_deadline = None;
                    }
                }
            }
        }
        self.expire(now);
        self.plan.retain_refusals(neighbors);
        self.failed_receivers
            .retain(|receiver| requested.contains(receiver));
        let confirmed = |parent, child| {
            neighbors
                .get(&parent)
                .is_some_and(|peers| peers.contains(&child))
        };
        let voice = self.info.kind == Kind::Voice;
        let alternate = |plan: &Plan, child: Uuid, required: Option<Uuid>, trial: Option<&RouteOperation>| {
            let old = *plan.parents.get(&child)?;
            let direct = down.contains(&(child, old));
            let below_cut = !direct && !down.contains(&(old, child))
                && plan.readiness(child).is_some_and(|proof| voice || proof == Readiness::Decoded)
                && plan.path_down(old, down);
            if helpers.get(&child).is_some_and(|helper| voice || *helper == old) || !(direct || below_cut) {
                return None;
            }
            plan.candidate_parent_where(child, connected, helpers, limits, |p| {
                !plan.path_has(p, |a, b| down.contains(&(a, b)) || down.contains(&(b, a)))
                    && required.is_none_or(|wanted| wanted == p)
                    && p != old
                    // Keep an in-flight proof valid: never reverse the same trial edge to repair its input.
                    && !trial.and_then(|op| op.legs.get(&p)).is_some_and(|leg| leg.flow.sender == child)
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
        if let Some(RouteOperation { root, legs, .. }) = &self.operation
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
                            && requested.contains(r) == l.requested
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
            if self.video_failure(*viewer).is_some() || !placement_demand.contains(viewer)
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
        // An unchanged lease can become local when a page links its App.
        // Its previous uplink evidence must not survive that change of role.
        if !self.limited.is_empty() && limits.activity_scope.has_links() {
            let trials = self.operation.iter().flat_map(|op| op.legs.values().map(|leg| &leg.flow));
            for flow in self.leases.values().map(|lease| &lease.flow).chain(trials) {
                if limits.output(self.plan.source, flow.sender, flow.receiver, None) == OutputClass::Internal {
                    self.limited.remove(&flow.id);
                }
            }
        }
        // A direct pair can finish connecting before an exclusive relay gets
        // its first frame. Keep the original preparation deadline on that move.
        let mut deadlines = Vec::new();
        if self.info.kind == Kind::Screen && !self.info.paused
            && limits.activity_path == crate::routes::ActivityPath::PeerFirst
            && self.prepare_wake.is_some() && self.operation.is_none()
        {
            for &viewer in &self.watch_order {
                let Some(old) = self.leases.get(&viewer) else { continue };
                let relay = old.sender;
                if relay == self.plan.source || requested.contains(&relay) || helpers.contains_key(&viewer)
                    || !available.get(&viewer).is_some_and(|peers| peers.contains(&self.plan.source))
                { continue; }
                let Some(input) = self.leases.get(&relay) else { continue };
                let Some(deadline) = input.prepare_deadline else { continue };
                if input.sender == self.plan.source && old.input_flow_id == Some(input.id)
                    && !self.limited.contains(&input.id) && !self.limited.contains(&old.id)
                    && self.video_failure(viewer).is_none()
                    && self.plan.replace_cold_relay(relay, viewer, limits)
                {
                    deadlines.push((viewer, deadline));
                }
            }
        }
        self.reconcile_leases();
        for (viewer, deadline) in deadlines {
            self.leases.get_mut(&viewer).unwrap().prepare_deadline = Some(deadline);
        }
        let live: BTreeSet<_> = self.flows().map(|flow| flow.id).collect();
        self.video_failures.retain(|flow, _| live.contains(flow));
        self.limited.retain(|flow| live.contains(flow));
        self.relief_tried.retain(|(flow, _), _| self.limited.contains(flow));
        if self.compared.values().any(|comparison| comparison.retry_after.is_some()) {
            let retire: Vec<_> = self
                .compared
                .iter()
                .filter_map(|(&(child, nearer), comparison)| {
                    let retry_after = comparison.retry_after?;
                    // A temporary observation does not create a new pair. Preserve
                    // its quiet interval, but never wake repeatedly on a lost link.
                    let cooling = retry_after > now && (down.contains(&(child, nearer)) || down.contains(&(nearer, child)));
                    (!self.direct_over_service_eligible(
                        child,
                        nearer,
                        comparison.incumbent,
                        requested,
                        connected,
                        helpers,
                        limits,
                        if cooling { neighbors } else { available },
                    ))
                    .then_some((child, nearer))
                })
                .collect();
            for key in retire {
                self.compared.remove(&key);
            }
        }
        if self.info.paused {
            return;
        }
        // A first picture waits on its selected lease, even during another branch's repair.
        self.prepare_wake = if !voice && connected.contains(&self.plan.source) {
            self.prepare_delivery(now, down)
        } else {
            None
        };
        if recovery_placement.is_some() && self.operation.as_ref().is_some_and(|op| {
            self.current_switch(&op.legs) && self.switch_fits(&op.legs, limits)
        }) {
            return;
        }
        if let Some(op @ RouteOperation { root, helper, legs, retry_on_expire, .. }) = &self.operation {
            // An unproved shortcut cannot restore a lost input while the
            // same receiver reports both paths down. Keep the selected lease.
            let interrupted = helper.is_none() && legs[root].proof.is_none()
                && down.contains(&(*root, legs[root].flow.sender))
                && self.plan.path_down(*root, down);
            let current = !interrupted && self.current_switch(legs)
                && self.switch_fits(legs, limits)
                && match helper {
                    Some(parent) if helpers.get(root) != Some(parent) => {
                        alternate(&self.plan, *root, Some(*parent), None).is_some()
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
                        (nearer == self.plan.source || relays.contains(&nearer))
                            && (self.plan.branches()
                                .nearer_parent(*root, connected, helpers, limits, |parent| parent == nearer)
                                .is_some()
                                || self.crowded(*root, limits).is_some_and(|copy| {
                                    limits.participant(copy.sender) != limits.participant(nearer)
                                }))
                    }
                }
                && connected.contains(&self.plan.source)
                && legs.iter().all(|(receiver, leg)| {
                    confirmed(leg.flow.sender, *receiver)
                        && requested.contains(receiver) == leg.requested
                });
            if current {
                // A decoded candidate can have a SwitchReady report in flight
                // while its upstream reconnects. Keep its lease for that report.
                if (self.prepare_wake.is_none() && (down.is_empty() || legs[root].proof.is_some()))
                    || self.restores_delivery(legs, down)
                    || (self.prepare_wake.is_some()
                        && self.independent_of_first_pictures(op, requested, helpers, limits, down))
                {
                    return;
                }
                if self.prepare_wake.is_some() && *retry_on_expire {
                    self.defer_direct_retry(*root, legs[root].flow.sender, now);
                }
            } else if helper.is_none() {
                if !self.switch_fits(legs, limits) {
                    self.compared.remove(&(*root, legs[root].flow.sender));
                } else if interrupted && *retry_on_expire {
                    self.defer_direct_retry(*root, legs[root].flow.sender, now);
                }
            }
            // Keep a healthy trial until an admissible repair actually displaces it.
            if !current || self.prepare_wake.is_some() {
                self.operation = None;
            }
        }
        if !connected.contains(&self.plan.source) {
            return;
        }
        if !down.is_empty() {
            let direct = |id: &Uuid| self.plan.parents.get(id).is_some_and(|p| down.contains(&(*id, *p)));
            // Voice follows room membership, so listeners have no screen watch order.
            let listeners = voice.then_some(requested).into_iter().flatten();
            let receivers = self.watch_order.iter().chain(listeners).copied();
            // A confirmed spare may reach only the App or relay upstream of the viewer.
            let transit = down.iter().filter_map(|(child, parent)| {
                (!voice && !requested.contains(child) && self.plan.parents.get(child) == Some(parent)
                    && self.plan.readiness(*child).is_some()).then_some(*child)
            });
            for root in receivers.clone().filter(direct).chain(transit).chain(receivers.filter(|id| !direct(id))) {
                let Some(parent) = alternate(&self.plan, root, None, self.operation.as_ref()) else {
                    continue;
                };
                let mut parents = self.plan.parents.clone();
                parents.insert(root, parent);
                let legs = self.branch(&parents, requested);
                if self.switch_fits(&legs, limits)
                    && legs.values().all(|leg| confirmed(leg.flow.sender, leg.flow.receiver))
                {
                    if let Some(op) = self.operation.as_ref().filter(|op| op.retry_on_expire) {
                        self.defer_direct_retry(op.root, op.legs[&op.root].flow.sender, now);
                    }
                    self.operation = Some(RouteOperation {
                        deadline: now.saturating_add(SCREEN_PREPARE_MS),
                        root,
                        helper: Some(parent),
                        legs,
                        retry_on_expire: false,
                    });
                    return;
                }
            }
        }
        // Only screens compare healthy routes or prepare a different display leg.
        if voice || self.operation.is_some() {
            return;
        }
        let assisted = helpers.iter().find_map(|(viewer, helper)| {
            if self.video_failure(*viewer).is_some() { return None; }
            let parents = self
                .plan
                .through_relay(*viewer, *helper, connected, helpers, limits)?;
            let legs = self.branch(&parents, requested);
            (!legs.is_empty()
                && (self.prepare_wake.is_none() || self.restores_delivery(&legs, down))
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
                root,
                helper,
                legs,
                retry_on_expire: false,
            });
            return;
        }
        if self.prepare_wake.is_some() {
            return;
        }
        // Each playing branch is compared once with each nearer parent it can reach,
        // prioritizing untried candidates before due direct-over-Server retries.
        let branches = self.plan.branches();
        let order = branches.branches_first();
        let candidate_legs = |root: Uuid, parent: Uuid| {
            let mut parents = self.plan.parents.clone();
            parents.insert(root, parent);
            let legs = self.branch(&parents, requested);
            (!legs.is_empty() && self.switch_fits(&legs, limits)).then_some(legs)
        };
        let untried = order.iter().copied().find_map(|root| {
            // When the current parent is one hop from the source, only the source is nearer.
            let incumbent = self.plan.parents.get(&root)?;
            let source_only = self.plan.parents.get(incumbent) == Some(&self.plan.source);
            if !self.has_alternative(root, available, |peer| {
                (!source_only || peer == self.plan.source) && !self.compared.contains_key(&(root, peer))
            }) {
                return None;
            }
            let parent = branches.nearer_parent(root, connected, helpers, limits, |parent| {
                (parent == self.plan.source || relays.contains(&parent))
                    && available.get(&parent).is_some_and(|peers| peers.contains(&root))
                    && !self.compared.contains_key(&(root, parent))
            })?;
            let playing = branches.subtree(root).iter().all(|receiver| {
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
            root,
            helper: None,
            legs,
            retry_on_expire,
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
        let branches = self.plan.branches();
        if branches.nearer_parent(root, connected, helpers, limits, |candidate| {
                candidate == parent
                    && available.get(&parent).is_some_and(|peers| peers.contains(&root))
            })
            != Some(parent)
        {
            return false;
        }
        if !branches.subtree(root).iter().all(|receiver| {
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

    // Confirmed room links are bidirectional. Neither the incumbent nor a
    // direct child can supply an alternative parent. Keep the actual choice
    // in the plan so branch order, admission and tie-breaking stay unchanged.
    fn has_alternative(
        &self, root: Uuid, available: &BTreeMap<Uuid, BTreeSet<Uuid>>, untried: impl Fn(Uuid) -> bool,
    ) -> bool {
        let incumbent = self.plan.parents.get(&root);
        available.get(&root).is_some_and(|peers| peers.iter().any(|peer| {
            Some(peer) != incumbent && self.plan.parents.get(peer) != Some(&root) && untried(*peer)
        }))
    }

    /// The viewer's copy, when at least two copies of this publication leave one logical
    /// participant and every one of them is limited: enough to try one viewer on another
    /// upstream. It does not say where the limit is, and it counts this publication's copies
    /// only, not what the participant sends for its other publications and rooms. The trial
    /// decides. Beside a clear copy, a limited one opens nothing.
    fn crowded(&self, receiver: Uuid, limits: &RelayLimits) -> Option<&Flow> {
        let copy = self.leases.get(&receiver)?;
        if !self.limited.contains(&copy.id) {
            return None;
        }
        let source = self.plan.source;
        let owner = limits.participant(copy.sender);
        let leaves = |flow: &Flow| {
            // The input distinguishes origin from contribution, never internal delivery.
            limits.output(source, flow.sender, flow.receiver, None) != OutputClass::Internal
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
        if self.limited.len() < 2 {
            return;
        }
        let mut crowded: Vec<_> = self
            .leases
            .iter()
            .filter(|&(&receiver, flow)| self.has_alternative(receiver, available, |parent| {
                !self.relief_tried.contains_key(&(flow.id, parent))
            }))
            .filter_map(|(&receiver, _)| self.crowded(receiver, limits).map(|flow| (receiver, flow.id, flow.sender)))
            .collect();
        crowded.sort_by_cached_key(|(receiver, ..)| {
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
                root,
                helper: None,
                legs,
                retry_on_expire: false,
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
            .filter_map(|(receiver, lease)| {
                let mut flow = lease.flow;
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
                        requested: requested.contains(&receiver),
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
            self.leases.insert(receiver, Lease { flow: leg.flow, prepare_deadline: None });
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

    fn planned_flows(&self, parents: &BTreeMap<Uuid, Uuid>) -> BTreeMap<Uuid, Lease> {
        let mut next = BTreeMap::<Uuid, Lease>::new();
        for receiver in Plan::ordered_receivers(self.plan.source, parents) {
            let sender = parents[&receiver];
            let input_flow_id = next.get(&sender).map(|flow| flow.id);
            let lease = self
                .leases
                .get(&receiver)
                .filter(|flow| flow.sender == sender && flow.input_flow_id == input_flow_id)
                .cloned()
                .unwrap_or_else(|| Lease {
                    flow: Flow {
                        id: Uuid::new_v4(),
                        publication_id: self.info.id,
                        input_flow_id,
                        sender,
                        receiver,
                        selected: true,
                        proof: None,
                        presentation: false,
                    },
                    prepare_deadline: None,
                });
            next.insert(receiver, lease);
        }
        next
    }

    fn sender_blocked(&self, sender: Uuid, down: &BTreeSet<(Uuid, Uuid)>) -> bool {
        !down.is_empty() && self.plan.path_has(sender, |a, b| down.contains(&(a, b)) || down.contains(&(b, a)))
    }

    fn prepare_delivery(&mut self, now: u64, down: &BTreeSet<(Uuid, Uuid)>) -> Option<u64> {
        let mut wake: Option<u64> = None;
        for (sender, child) in self.plan.preparing_edges() {
            if self.video_failure(child).is_none() && !self.sender_blocked(sender, down) {
                if let Some(lease) = self.leases.get_mut(&child) {
                    let at = *lease.prepare_deadline.get_or_insert_with(|| now.saturating_add(SCREEN_PREPARE_MS));
                    wake = Some(wake.map_or(at, |old| old.min(at)));
                }
            }
        }
        wake
    }

    fn preparing_flows(&self) -> impl Iterator<Item = &Lease> + '_ {
        self.plan
            .preparing_edges()
            .filter(|&(_, child)| self.video_failure(child).is_none())
            .filter_map(|(_, child)| self.leases.get(&child))
    }

    fn branch_inputs_current(
        plan: &Plan,
        leases: &BTreeMap<Uuid, Lease>,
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

    // A decoded shortcut may finish on its existing deadline if every new viewer
    // already has a timed input of their own on a different participant's uplink.
    // A viewer behind a cold relay may still need the switch slot for first delivery.
    fn independent_of_first_pictures(
        &self,
        op: &RouteOperation,
        requested: &BTreeSet<Uuid>,
        helpers: &BTreeMap<Uuid, Uuid>,
        limits: &RelayLimits,
        down: &BTreeSet<(Uuid, Uuid)>,
    ) -> bool {
        let leg = &op.legs[&op.root];
        let sender = leg.flow.sender;
        if op.helper.is_some() || op.legs.len() != 1 || leg.proof != Some(Readiness::Decoded)
            || !self.compared.contains_key(&(op.root, sender))
        {
            return false;
        }
        let disconnected = |child, parent| down.contains(&(child, parent)) || down.contains(&(parent, child));
        if !down.is_empty() && (disconnected(op.root, sender)
            || self.plan.parents.iter().any(|(&child, &parent)| disconnected(child, parent)))
        {
            return false;
        }
        let owner = limits.participant(sender);
        requested.iter().all(|&viewer| {
            self.has_decoded_lease(viewer)
                || !helpers.contains_key(&viewer) && self.leases.get(&viewer).is_some_and(|lease| {
                    lease.prepare_deadline.is_some() && limits.participant(lease.sender) != owner
                })
        })
    }

    // A helper can restore a downstream viewer even if the page paired
    // with that helper already has a healthy picture.
    fn restores_delivery(&self, legs: &BTreeMap<Uuid, Shadow>, down: &BTreeSet<(Uuid, Uuid)>) -> bool {
        legs.iter().any(|(&receiver, leg)| self.plan.path_down(receiver, down)
            || (leg.viewing(self.info.kind) && !self.has_decoded_lease(receiver)))
    }

    fn current_switch(&self, legs: &BTreeMap<Uuid, Shadow>) -> bool {
        if !Self::branch_inputs_current(&self.plan, &self.leases, legs) {
            return false;
        }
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
        let route = self.operation.iter().map(|op| op.deadline).chain(self.prepare_wake).min().or_else(|| {
            (!self.info.paused)
                .then(|| {
                    self.compared
                        .values()
                        .filter_map(|comparison| comparison.retry_after)
                        .min()
                })
                .flatten()
        });
        route.into_iter().chain(self.first_copy_retry.map(|retry| retry.at)).min()
    }

    // An interrupted or expired direct trial can retry over the retained Server route.
    fn defer_direct_retry(&mut self, root: Uuid, parent: Uuid, now: u64) {
        if let Some(comparison) = self.compared.get_mut(&(root, parent)) {
            comparison.retry_after = now.checked_add(SCREEN_PREPARE_MS);
        }
    }

    pub fn expire(&mut self, now: u64) -> bool {
        let due = self.operation.as_ref().is_some_and(|op| op.deadline <= now);
        if due {
            let RouteOperation { root, helper, legs, retry_on_expire, .. } = self.operation.take().unwrap();
            if let Some(helper) = helper {
                self.plan.reject_parent(root, helper);
            } else if retry_on_expire && legs[&root].replaces.is_some() {
                self.defer_direct_retry(root, legs[&root].flow.sender, now);
            }
        }
        if self.prepare_wake.is_none_or(|at| at > now) {
            return due;
        }
        // Retire all due inputs in one room turn, leaving later generations alone.
        let expired: Vec<_> = self.preparing_flows()
            .filter(|lease| lease.prepare_deadline.is_some_and(|at| at <= now))
            .map(|lease| lease.receiver)
            .collect();
        let changed = !expired.is_empty();
        if changed {
            for viewer in self.plan.fail_preparations(expired) {
                self.capacity_waiters.remove(&viewer);
                self.failed_receivers.insert(viewer);
            }
        }
        self.prepare_wake = self.preparing_flows().filter_map(|lease| lease.prepare_deadline).min();
        due || changed
    }

    pub fn flows(&self) -> impl Iterator<Item = Flow> + '_ {
        self.leases
            .values()
            .map(|lease| {
                let mut flow = lease.flow.clone();
                flow.proof = self.plan.readiness(flow.receiver).map(|proof| match proof {
                    Readiness::Forwardable => FlowState::Forwardable,
                    Readiness::Decoded => FlowState::Decoded,
                });
                flow
            })
            .chain(self.operation.iter().flat_map(|op| op.legs.values()).map(|leg| {
                let mut flow = leg.flow.clone();
                flow.proof = leg.proof.map(|proof| match proof {
                    Readiness::Forwardable => FlowState::Forwardable,
                    Readiness::Decoded => FlowState::Decoded,
                });
                flow
            }))
    }

    pub fn failed_pair(&mut self, first: Uuid, second: Uuid) {
        self.compared
            .retain(|&pair, _| pair != (first, second) && pair != (second, first));
        if self.operation.as_ref().is_some_and(|op| op.legs.values().any(|leg| {
            (leg.flow.sender == first && leg.flow.receiver == second)
                || (leg.flow.sender == second && leg.flow.receiver == first)
        })) {
            self.operation = None;
        }
        let before = self.plan.parents.len();
        self.plan.failed_pair(first, second);
        // The same host input may already confirm a new physical pair with the same endpoints.
        if self.plan.parents.len() != before {
            self.leases.retain(|receiver, _| self.plan.parents.contains_key(receiver));
        }
        self.compared.retain(|(child, _), comparison| {
            comparison.retry_after.is_none()
                || self.plan.parents.get(child) == Some(&comparison.incumbent)
        });
        if let Some(RouteOperation { legs, .. }) = &mut self.operation
        {
            if Self::branch_inputs_current(&self.plan, &self.leases, legs) {
                for (receiver, leg) in legs.iter_mut() {
                    if !self.plan.parents.contains_key(receiver) {
                        leg.replaces = None;
                    }
                }
            } else {
                self.operation = None;
            }
        }
    }

    pub(crate) fn commit_ready_switch(&mut self, now: u64, down: &BTreeSet<(Uuid, Uuid)>) -> bool {
        let Some(RouteOperation { legs, .. }) = &self.operation
        else {
            return false;
        };
        if !self.current_switch(legs) {
            return false;
        }
        if !legs.iter().all(|(receiver, leg)| {
            let sender = leg.flow.sender;
            // A relay outside the shadow branch still depends on its selected upstream.
            if leg.disconnected(down)
                || (!legs.contains_key(&sender) && self.sender_blocked(sender, down))
            {
                return false;
            }
            let unavailable = leg.replaces.is_none() || self.plan.path_down(*receiver, down);
            leg.ready(self.info.kind, self.plan.readiness(*receiver), unavailable, now)
        }) {
            return false;
        }
        let RouteOperation { root, helper, legs, .. } = self.operation.take().unwrap();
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
        // A video refusal can arrive after pause. Remember it for the next resume.
        if let Some((reason, refused)) = state.video_failure() {
            if self.info.kind != Kind::Screen || !self.leases.get(&receiver)
                .is_some_and(|flow| flow.id == id && flow.sender == sender)
            {
                return false;
            }
            // A codec change can reuse the lease while the previous refusal is in flight.
            let locked = self.info.video_settings.and_then(|settings| settings.strict_codec);
            if refused.zip(locked).is_some_and(|(old, current)| old != current) {
                return false;
            }
            if self.video_failures.insert(id, reason) == Some(reason) {
                return false;
            }
            // Do not turn this result into a network failure when preparation expires.
            for child in self.plan.subtree(receiver) {
                self.plan.forget_ready(child);
                if let Some(lease) = self.leases.get_mut(&child) {
                    lease.prepare_deadline = None;
                    self.limited.remove(&lease.id);
                    if self.operation.as_ref().is_some_and(|op| op.legs.contains_key(&child)) {
                        self.operation = None;
                    }
                }
            }
            return true;
        }
        if self.info.paused && !matches!(state, FlowState::Failed | FlowState::Clear) {
            return false;
        }
        if self.leases.get(&receiver).is_some_and(|f| f.id == id && f.sender == sender)
            && self.video_failure(receiver).is_some()
        {
            // A forwarding receipt is sufficient only on a transit leg.
            if state == FlowState::Decoded || state == FlowState::Forwardable && !self.watch_order.contains(&receiver) {
                self.video_failures.remove(&id);
            }
            if self.video_failure(receiver).is_some() {
                return false;
            }
        }
        let expired = self.expire(now);
        // The sender's report holds for the flow whether it is selected or still on trial.
        let limit_changed = match state {
            FlowState::Limited => self.limited.insert(id),
            FlowState::Clear => self.limited.remove(&id),
            _ => false,
        };
        if let Some(RouteOperation { legs, .. }) = &self.operation
        {
            if !self.current_switch(legs) {
                self.operation = None;
            }
        }
        if let Some(RouteOperation { root, helper, legs, .. }) = &mut self.operation
        {
            let nearer = legs[root].flow.sender;
            if let Some(leg) = legs.get_mut(&receiver).filter(|leg| leg.flow.id == id) {
                // An optional change does not move a viewer onto a copy that is limited itself.
                let limited = helper.is_none() && state == FlowState::Limited;
                if limited || matches!(state, FlowState::Failed | FlowState::CapacityUnavailable) {
                    let refused = if state == FlowState::CapacityUnavailable {
                        let input = leg.flow.input_flow_id.and_then(|id| {
                            legs.get(&sender).map(|leg| &leg.flow).filter(|f| f.id == id)
                                .or_else(|| self.leases.get(&sender).map(|lease| &lease.flow).filter(|f| f.id == id))
                        });
                        Some(CapacityRefusal::new(sender, receiver, input.map(|f| f.sender)))
                    } else {
                        None
                    };
                    if let Some(helper) = helper {
                        self.plan.reject_path(*root, *helper, (sender, receiver), refused);
                    } else {
                        if let Some(comparison) = self.compared.get_mut(&(*root, nearer)) {
                            comparison.retry_after = None;
                            comparison.capacity_refused_by = refused;
                        }
                        if let Some(capacity) = refused {
                            let relief = self.leases.get(root).map(|flow| (flow.id, nearer));
                            if let Some(refused) = relief.and_then(|key| self.relief_tried.get_mut(&key)) {
                                *refused = Some(capacity);
                            }
                        }
                    }
                    self.operation = None;
                    return true;
                }
                if !leg.record_proof(self.info.kind, state, now, down) {
                    return limit_changed;
                }
                return self.commit_ready_switch(now, down);
            }
        }
        let Some(lease) = self.leases.get_mut(&receiver).filter(|flow| flow.id == id) else {
            return expired || limit_changed;
        };
        if matches!(state, FlowState::Forwardable | FlowState::Decoded) {
            lease.prepare_deadline = None;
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
                if sender == self.plan.source && self.plan.readiness(receiver).is_none()
                    && !self.capacity_waiters.contains_key(&receiver) && !self.failed_receivers.contains(&receiver)
                {
                    self.first_copy_retry.get_or_insert(CopyRetry {
                        viewer: receiver, at: now.saturating_add(FIRST_COPY_RETRY_MS), early: true,
                    });
                }
                for viewer in self.plan.subtree(receiver) {
                    self.failed_receivers.remove(&viewer);
                    self.capacity_waiters.entry(viewer).or_default();
                }
                let input = self.leases.get(&sender).map(|flow| flow.sender);
                self.capacity_waiters.entry(receiver).or_default().insert(sender, CapacityRefusal::new(sender, receiver, input));
                self.plan.failed(sender, receiver);
                true
            }
            FlowState::Failed => {
                self.fail_delivery(receiver);
                self.plan.failed(sender, receiver);
                true
            }
            FlowState::Limited | FlowState::Clear => limit_changed,
            _ => false,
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
    fn a_healthy_helper_move_during_first_delivery_cannot_delay_a_later_cut() {
        let [source, page, app, spare, viewer, newcomer] = [10, 11, 12, 13, 14, 15].map(Uuid::from_u128);
        let all = BTreeSet::from([source, page, app, spare, viewer, newcomer]);
        let live = BTreeSet::from([page, spare, viewer]);
        let watching = BTreeSet::from([page, spare, viewer, newcomer]);
        let graph = BTreeMap::from([
            (source, BTreeSet::from([page, app, spare, viewer, newcomer])),
            (page, BTreeSet::from([source, app])),
            (app, BTreeSet::from([source, page])),
            (spare, BTreeSet::from([source, viewer])),
            (viewer, BTreeSet::from([source, spare])),
            (newcomer, BTreeSet::from([source])),
        ]);
        let none = BTreeSet::new();
        let plain = RelayLimits::default();
        let mut p = screen(source, None);
        p.watch_order = vec![page, spare, viewer];
        p.reconcile(&none, &live, &all, &all, &BTreeMap::new(), &plain, &graph, &graph, 0);
        for child in [page, spare, viewer] {
            assert!(p.flow_state(p.leases[&child].id, child, source, FlowState::Decoded, 1, &none));
        }
        let original = p.leases[&viewer].id;
        p.watch_order.push(newcomer);
        p.reconcile(&none, &watching, &all, &all, &BTreeMap::new(), &plain, &graph, &graph, 2);
        let waiting = p.leases[&newcomer].id;
        let helpers = BTreeMap::from([(page, app)]);
        let limits = RelayLimits::default().for_activity(&helpers, &watching);
        p.reconcile(&none, &watching, &all, &all, &helpers, &limits, &graph, &graph, 3);

        let down = BTreeSet::from([(viewer, source)]);
        let mut available = graph.clone();
        available.get_mut(&viewer).unwrap().remove(&source);
        available.get_mut(&source).unwrap().remove(&viewer);

        // In the other order, first delivery finishes just before the outage.
        let mut delivered = p.clone();
        assert!(delivered.flow_state(waiting, newcomer, source, FlowState::Decoded, 4, &none));
        delivered.reconcile(&none, &watching, &all, &all, &helpers, &limits, &graph, &graph, 4);
        let migration = delivered.flows().find(|f| !f.selected && f.receiver == page && f.sender == app).unwrap();
        let mut unrelated = delivered.clone();
        let mut partial = graph.clone();
        partial.get_mut(&spare).unwrap().remove(&viewer);
        partial.get_mut(&viewer).unwrap().remove(&spare);
        unrelated.reconcile(&[(spare, viewer)].into(), &watching, &all, &all, &helpers, &limits, &graph, &partial, 5);
        assert!(unrelated.flows().any(|f| f.id == migration.id));
        delivered.reconcile(&down, &watching, &all, &all, &helpers, &limits, &graph, &available, 5);
        assert_eq!(delivered.leases[&viewer].id, original);
        assert!(delivered.flows().any(|f| !f.selected && f.receiver == viewer && f.sender == spare));
        assert!(!delivered.flows().any(|f| f.id == migration.id));

        p.reconcile(&down, &watching, &all, &all, &helpers, &limits, &graph, &available, 4);
        assert!(p.flow_state(waiting, newcomer, source, FlowState::Decoded, 5, &down));
        p.reconcile(&down, &watching, &all, &all, &helpers, &limits, &graph, &available, 5);
        assert_eq!(p.leases[&viewer].id, original);
        assert!(p.flows().any(|f| !f.selected && f.receiver == viewer && f.sender == spare),
            "the healthy page's App must not occupy the only repair opportunity");
    }

    #[test]
    fn replaced_pair_in_one_turn_renews_only_its_branch_and_waits_for_input() {
        let [source, relay, child, sibling] = [1, 2, 3, 4].map(Uuid::from_u128);
        let watching = BTreeSet::from([relay, child, sibling]);
        let all = BTreeSet::from([source, relay, child, sibling]);
        let graph = BTreeMap::from([
            (source, BTreeSet::from([relay, sibling])),
            (relay, BTreeSet::from([source, child])),
            (child, BTreeSet::from([relay])),
            (sibling, BTreeSet::from([source])),
        ]);
        let reconcile = |p: &mut Publication, now| {
            p.reconcile(&BTreeSet::new(), &watching, &all, &all, &BTreeMap::new(),
                &RelayLimits::default(), &graph, &graph, now);
        };
        let mut p = screen(source, None);
        reconcile(&mut p, 0);
        let upstream = p.leases[&relay].id;
        let downstream = p.leases[&child].id;
        let other = p.leases[&sibling].id;
        let t = SCREEN_PREPARE_MS - 1;
        let mut silent = p.clone();
        silent.failed_pair(source, relay);
        reconcile(&mut silent, t);
        assert_ne!(silent.leases[&relay].id, upstream);
        assert!(silent.expire(SCREEN_PREPARE_MS));
        assert!(!silent.delivery_failed(relay));
        assert!(silent.delivery_failed(sibling));
        assert_eq!(silent.deadline(), Some(t + SCREEN_PREPARE_MS));

        assert!(p.flow_state(upstream, relay, source, FlowState::Decoded, 1, &BTreeSet::new()));
        assert!(p.flow_state(other, sibling, source, FlowState::Decoded, 1, &BTreeSet::new()));
        reconcile(&mut p, 1);
        p.failed_pair(relay, source);
        reconcile(&mut p, t);
        assert_ne!(p.leases[&relay].id, upstream);
        assert_ne!(p.leases[&child].id, downstream);
        assert_eq!(p.leases[&child].input_flow_id, Some(p.leases[&relay].id));
        assert_eq!(p.leases[&sibling].id, other);
        assert!(p.has_decoded_lease(sibling));
        assert!(!p.flow_state(upstream, relay, source, FlowState::Decoded, t, &BTreeSet::new()));
        let current = p.leases[&relay].id;
        assert!(p.flow_state(current, relay, source, FlowState::Decoded, t + 1, &BTreeSet::new()));
        reconcile(&mut p, t + 1);
        assert_eq!(p.deadline(), Some(t + 1 + SCREEN_PREPARE_MS));
        assert!(!p.expire(t + SCREEN_PREPARE_MS));
    }

    #[test]
    fn voice_repair_keeps_its_proof_after_the_selected_pair_fails() {
        let [source, spare, root, relay, listener] = [1, 2, 3, 4, 5].map(Uuid::from_u128);
        let all = BTreeSet::from([source, spare, root, relay, listener]);
        let requested = BTreeSet::from([spare, root, listener]);
        let helpers = BTreeMap::new();
        let mut p = Publication::new(PublicationInfo {
            kind: Kind::Voice, screen: None, ..screen(source, None).info
        });
        p.plan.adopt_branch([(root, source), (spare, source), (relay, root), (listener, relay)]
            .into_iter().map(|(child, parent)| (child, parent, Readiness::Forwardable)));
        p.leases = p.planned_flows(&p.plan.parents);
        let available = BTreeMap::from([
            (source, BTreeSet::from([spare])),
            (spare, BTreeSet::from([source, root])),
            (root, BTreeSet::from([spare, relay])),
            (relay, BTreeSet::from([root, listener])),
            (listener, BTreeSet::from([relay])),
        ]);
        let mut confirmed = available.clone();
        confirmed.get_mut(&source).unwrap().insert(root);
        confirmed.get_mut(&root).unwrap().insert(source);
        let down = BTreeSet::from([(root, source)]);
        let limits = RelayLimits::default().for_activity(&helpers, &requested);
        p.reconcile(&down, &requested, &all, &all, &helpers, &limits, &confirmed, &available, 1);
        let trial = |child| p.flows().find(|f| !f.selected && f.receiver == child).unwrap().id;
        let (input, middle, output) = (trial(root), trial(relay), trial(listener));
        let deadline = p.deadline();
        assert!(!p.flow_state(input, root, spare, FlowState::Forwardable, 2, &down));
        p.failed_pair(source, root);
        let none = BTreeSet::new();
        let update = |p: &mut Publication, demand: &BTreeSet<Uuid>| {
            let limits = RelayLimits::default().for_activity(&helpers, demand);
            p.reconcile(&none, demand, &all, &all, &helpers, &limits, &available, &available, 3);
        };
        // A listener can leave voice while remaining online, or a pure relay can join.
        for changed in [BTreeSet::from([spare, listener]), BTreeSet::from([spare, root, relay, listener])] {
            let mut changed_role = p.clone();
            update(&mut changed_role, &changed);
            assert!(changed_role.flows().all(|f| f.id != input && f.id != middle && f.id != output));
        }
        update(&mut p, &requested);
        assert!(p.flows().any(|f| f.id == input && !f.selected && f.proof == Some(FlowState::Forwardable)));
        assert_eq!(p.deadline(), deadline);
        assert!(!p.flow_state(middle, relay, root, FlowState::Forwardable, 4, &none));
        assert!(p.flow_state(output, listener, relay, FlowState::Forwardable, 5, &none));
        assert_eq!((p.leases[&root].id, p.leases[&relay].id, p.leases[&listener].id), (input, middle, output));
    }

    #[test]
    fn interrupted_app_transit_keeps_the_local_display_leg() {
        check_interrupted_transit(true);
    }

    #[test]
    fn interrupted_non_viewing_relay_can_use_a_confirmed_spare() {
        check_interrupted_transit(false);
    }

    fn check_interrupted_transit(linked: bool) {
        let [source, transit, page, spare] = [1, 2, 3, 4].map(Uuid::from_u128);
        let all = BTreeSet::from([source, transit, page, spare]);
        let requested = BTreeSet::from([page, spare]);

        let helpers = if linked { BTreeMap::from([(page, transit)]) } else { BTreeMap::new() };
        let endpoints: BTreeMap<_, _> = all.iter().map(|&id| {
            let local = linked && (id == page || id == transit);
            (id, crate::identity::Endpoint {
                member: crate::identity::Member { user_id: if local { page } else { id } },
                connected: true, can_use_peer_transport: true, can_forward_strict_video: false,
                helper_session_id: helpers.get(&id).copied(),
                linked_forwarding_limit: local.then_some(crate::identity::LinkedForwardingLimit { owner: transit, limit: Some(0) }),
            })
        }).collect();
        let limits = RelayLimits::room(&endpoints, None, None, std::iter::empty()).for_activity(&helpers, &requested);
        let mut graph = BTreeMap::from([
            (source, BTreeSet::from([transit, spare])),
            (transit, BTreeSet::from([source, page])),
            (page, BTreeSet::from([transit])),
            (spare, BTreeSet::from([source])),
        ]);
        let none = BTreeSet::new();
        let mut p = screen(source, None);
        p.watch_order = vec![page, spare];
        for now in 0..3 {
            p.reconcile(&none, &requested, &all, &all, &helpers, &limits, &graph, &graph, now);
            for f in p.flows().collect::<Vec<_>>() {
                let proof = if linked && f.receiver == transit { FlowState::Forwardable } else { FlowState::Decoded };
                p.flow_state(f.id, f.receiver, f.sender, proof, now, &none);
            }
        }
        let old = p.leases[&transit].id;
        let display = p.leases[&page].id;
        assert_eq!(p.leases[&page].sender, transit);
        let down = BTreeSet::from([(transit, source)]);
        let update = |p: &mut Publication, graph: &BTreeMap<Uuid, BTreeSet<Uuid>>, relays: &BTreeSet<Uuid>, now| {
            let mut available = graph.clone();
            available.get_mut(&source).unwrap().remove(&transit);
            available.get_mut(&transit).unwrap().remove(&source);
            p.reconcile(&down, &requested, &all, relays, &helpers, &limits, graph, &available, now);
        };
        update(&mut p, &graph, &all, 3);
        assert!(p.flows().all(|f| f.selected), "a descendant cannot feed its own ancestor");
        graph.get_mut(&transit).unwrap().insert(spare);
        graph.get_mut(&spare).unwrap().insert(transit);
        update(&mut p, &graph, &BTreeSet::from([transit]), 4);
        assert!(p.flows().all(|f| f.selected), "an unauthorized spare cannot relay");
        let mut blocked = limits.clone();
        blocked.overrides.insert(spare, 0);
        let mut available = graph.clone();
        available.get_mut(&source).unwrap().remove(&transit);
        available.get_mut(&transit).unwrap().remove(&source);
        p.reconcile(&down, &requested, &all, &all, &helpers, &blocked, &graph, &available, 4);
        assert!(p.flows().all(|f| f.selected), "the spare has no spare output");
        update(&mut p, &graph, &all, 5);
        let input = p.flows().find(|f| !f.selected && f.receiver == transit)
            .expect("a non-viewing transit node can use its confirmed spare");
        let child = p.flows().find(|f| !f.selected && f.receiver == page).unwrap();
        assert_eq!((input.sender, child.sender, child.input_flow_id), (spare, transit, Some(input.id)));
        let mut reversed = p.clone();
        assert!(!reversed.flow_state(child.id, page, transit, FlowState::Decoded, 6, &down));
        assert_eq!(reversed.leases[&page].id, display);
        assert!(reversed.flow_state(input.id, transit, spare, FlowState::Forwardable, 7, &down));
        assert_eq!(reversed.leases[&page].id, child.id);
        assert!(!p.flow_state(input.id, transit, spare, FlowState::Forwardable, 6, &down));
        assert_eq!((p.leases[&transit].id, p.leases[&page].id), (old, display));
        update(&mut p, &graph, &all, 6);
        let mut recovered = p.clone();
        recovered.reconcile(&none, &requested, &all, &all, &helpers, &limits, &graph, &graph, 7);
        assert!(recovered.flows().all(|f| f.selected));
        assert_eq!(recovered.leases[&page].id, display);
        assert!(!recovered.flow_state(child.id, page, transit, FlowState::Decoded, 8, &none));
        assert!(p.flow_state(child.id, page, transit, FlowState::Decoded, 8, &down));
        assert_eq!((p.leases[&transit].id, p.leases[&page].id), (input.id, child.id));
    }

    #[test]
    fn a_bound_helper_off_the_playing_path_does_not_block_page_repair() {
        let [source, app, page, spare] = [1, 2, 3, 4].map(Uuid::from_u128);
        let all = BTreeSet::from([source, app, page, spare]);
        let requested = BTreeSet::from([page, spare]);
        let helpers = BTreeMap::from([(page, app)]);
        let limits = RelayLimits::default().for_activity(&helpers, &requested);
        let mut graph = BTreeMap::from([
            (source, BTreeSet::from([page, spare])),
            (page, BTreeSet::from([source, spare])),
            (spare, BTreeSet::from([source, page])),
        ]);
        let mut p = screen(source, None);
        p.watch_order = vec![page, spare];
        let none = BTreeSet::new();
        p.reconcile(&none, &requested, &all, &all, &helpers, &limits, &graph, &graph, 0);
        for f in p.flows().collect::<Vec<_>>() {
            p.flow_state(f.id, f.receiver, f.sender, FlowState::Decoded, 1, &none);
        }
        let old = p.leases[&page].id;
        let confirmed = graph.clone();
        graph.get_mut(&page).unwrap().remove(&source);
        graph.get_mut(&source).unwrap().remove(&page);
        p.reconcile(&[(page, source)].into(), &requested, &all, &all, &helpers, &limits, &confirmed, &graph, 2);
        assert_eq!(p.leases[&page].id, old);
        assert!(p.flows().any(|f| !f.selected && f.receiver == page && f.sender == spare));
    }
    #[test]
    fn pending_first_picture_does_not_block_a_playing_viewers_repair() {
        let [source, viewer, spare, newcomer] = [1, 2, 3, 4].map(Uuid::from_u128);
        let all = BTreeSet::from([source, viewer, spare, newcomer]);
        let live = BTreeSet::from([viewer, spare]);
        let watching = BTreeSet::from([viewer, spare, newcomer]);
        let limits = RelayLimits { source_direct_limit: Some(3), default: Some(1), ..Default::default() };
        let confirmed = BTreeMap::from([
            (source, watching.clone()),
            (viewer, BTreeSet::from([source, spare])),
            (spare, BTreeSet::from([source, viewer])),
            (newcomer, BTreeSet::from([source])),
        ]);
        let mut available = confirmed.clone();
        available.get_mut(&source).unwrap().remove(&viewer);
        available.get_mut(&viewer).unwrap().remove(&source);
        let down = BTreeSet::from([(viewer, source)]);
        let none = BTreeSet::new();
        let mut p = screen(source, Some(3));
        p.watch_order = vec![viewer, spare];
        p.reconcile(&none, &live, &all, &all, &BTreeMap::new(), &limits, &confirmed, &confirmed, 0);
        for child in [viewer, spare] {
            assert!(p.flow_state(p.leases[&child].id, child, source, FlowState::Decoded, 1, &none));
        }
        let original = p.leases[&viewer].id;
        let healthy = p.leases[&spare].id;
        p.watch_order.push(newcomer);
        p.reconcile(&none, &watching, &all, &all, &BTreeMap::new(), &limits, &confirmed, &confirmed, 2);
        let waiting = p.leases[&newcomer].id;
        assert_eq!(p.deadline(), Some(2 + SCREEN_PREPARE_MS));
        assert!(p.flows().all(|f| f.selected));

        let repair = |p: &mut Publication, now| {
            p.reconcile(&down, &watching, &all, &all, &BTreeMap::new(), &limits, &confirmed, &available, now);
        };
        repair(&mut p, 3);
        let trial = p.flows().find(|f| !f.selected).expect("immediate repair alongside first delivery");
        assert_eq!((trial.receiver, trial.sender), (viewer, spare));
        repair(&mut p, 4);
        assert_eq!(p.flows().filter(|f| !f.selected).map(|f| f.id).collect::<Vec<_>>(), [trial.id]);
        assert_eq!(p.leases[&viewer].id, original);
        assert_eq!(p.leases[&spare].id, healthy);
        assert_eq!(p.leases[&newcomer].id, waiting);
        assert_eq!(p.deadline(), Some(2 + SCREEN_PREPARE_MS));

        let mut timeout = p.clone();
        assert!(timeout.expire(2 + SCREEN_PREPARE_MS));
        assert!(timeout.delivery_failed(newcomer));
        assert_eq!(timeout.deadline(), Some(3 + SCREEN_PREPARE_MS));
        assert!(timeout.expire(3 + SCREEN_PREPARE_MS));
        assert!(timeout.flows().all(|f| f.selected));

        assert!(p.flow_state(trial.id, viewer, spare, FlowState::Decoded, 5, &down));
        assert_eq!(p.leases[&viewer].id, trial.id);
        assert_eq!(p.leases[&spare].id, healthy);
        assert_eq!(p.deadline(), Some(2 + SCREEN_PREPARE_MS));
        assert!(p.flow_state(waiting, newcomer, source, FlowState::Decoded, 6, &down));
        assert_eq!(p.deadline(), Some(2 + SCREEN_PREPARE_MS));
        let mut late = p.clone();
        assert!(!late.expire(2 + SCREEN_PREPARE_MS));
        assert!(!late.delivery_failed(newcomer));
        assert_eq!(late.deadline(), None);
        repair(&mut p, 6);
        assert_eq!(p.deadline(), None);
    }

    #[test]
    fn a_disconnected_ancestor_does_not_charge_an_unproved_downstream_copy() {
        let [source, relay, sender, child, sibling] = [1, 2, 3, 4, 5].map(Uuid::from_u128);
        let watching = BTreeSet::from([child, sibling]);
        let all = BTreeSet::from([source, relay, sender, child, sibling]);
        let mut graph = BTreeMap::<Uuid, BTreeSet<Uuid>>::new();
        for (a, b) in [(source, relay), (relay, sender), (sender, child), (source, sibling)] {
            graph.entry(a).or_default().insert(b);
            graph.entry(b).or_default().insert(a);
        }
        let reconcile = |p: &mut Publication, down: &BTreeSet<(Uuid, Uuid)>, now| {
            let mut available = graph.clone();
            for (a, b) in down {
                available.get_mut(a).unwrap().remove(b);
                available.get_mut(b).unwrap().remove(a);
            }
            p.reconcile(down, &watching, &all, &all, &BTreeMap::new(),
                &RelayLimits::default(), &graph, &available, now);
        };
        let none = BTreeSet::new();
        let mut p = screen(source, None);
        reconcile(&mut p, &none, 0);
        for v in [relay, sender] {
            let f = &p.leases[&v];
            assert!(p.flow_state(f.id, v, f.sender, FlowState::Forwardable, 1, &none));
        }
        reconcile(&mut p, &none, 1);
        let original = p.leases[&child].id;
        for edge in [(relay, source), (source, relay)] {
            let mut trial = p.clone();
            let down = BTreeSet::from([edge]);
            reconcile(&mut trial, &down, SCREEN_PREPARE_MS - 1);
            reconcile(&mut trial, &down, SCREEN_PREPARE_MS);
            assert!(trial.delivery_failed(sibling));
            assert_eq!(trial.deadline(), None);
            reconcile(&mut trial, &down, SCREEN_PREPARE_MS + 1);
            assert!(!trial.delivery_failed(child));
            assert_eq!(trial.leases[&child].id, original);
            let restored = 2 * SCREEN_PREPARE_MS;
            reconcile(&mut trial, &none, restored);
            assert_eq!(trial.deadline(), Some(restored + SCREEN_PREPARE_MS));
            assert!(!trial.expire(restored + SCREEN_PREPARE_MS - 1));
            assert!(trial.expire(restored + SCREEN_PREPARE_MS));
            assert!(trial.delivery_failed(child));
        }
    }
    #[test]
    fn simultaneous_inputs_keep_their_original_wait_and_skip_a_late_decoded_sibling() {
        let [source, first, second] = [1, 2, 3].map(Uuid::from_u128);
        let watching = BTreeSet::from([first, second]);
        let all = BTreeSet::from([source, first, second]);
        let graph = all.iter().map(|v| (*v, all.iter().copied().filter(|w| w != v).collect())).collect();
        let limits = RelayLimits { source_direct_limit: Some(2), default: Some(1), ..Default::default() };
        let mut p = screen(source, Some(2));
        p.watch_order = vec![second, first];
        let reconcile = |p: &mut Publication, now| {
            p.reconcile(&BTreeSet::new(), &watching, &all, &all, &BTreeMap::new(), &limits, &graph, &graph, now);
        };
        reconcile(&mut p, 0);
        let live = p.leases[&first].id;
        let old = p.leases[&second].id;
        let almost = SCREEN_PREPARE_MS - 1;
        assert!(p.flow_state(live, first, source, FlowState::Decoded, almost, &BTreeSet::new()));
        reconcile(&mut p, almost);
        assert_eq!(p.deadline(), Some(SCREEN_PREPARE_MS));
        reconcile(&mut p, SCREEN_PREPARE_MS);
        assert_eq!(p.leases[&first].id, live);
        assert!(p.has_decoded_lease(first));
        assert_ne!(p.leases[&second].id, old);
        assert_eq!(p.leases[&second].sender, first);
        assert_eq!(p.deadline(), Some(2 * SCREEN_PREPARE_MS));
        assert!(!p.flow_state(old, second, source, FlowState::Decoded, SCREEN_PREPARE_MS + 1, &BTreeSet::new()));
        assert!(!p.has_decoded_lease(second));
    }

    #[test]
    fn a_replaced_input_starts_its_own_wait_without_resetting_siblings() {
        let [source, first, second] = [1, 2, 3].map(Uuid::from_u128);
        let watching = BTreeSet::from([first, second]);
        let all = BTreeSet::from([source, first, second]);
        let graph = [(source, watching.clone()), (first, [source].into()), (second, [source].into())].into();
        let mut p = screen(source, Some(2));
        p.watch_order = vec![first, second];
        let reconcile = |p: &mut Publication, now| {
            p.reconcile(&BTreeSet::new(), &watching, &all, &all, &BTreeMap::new(),
                &RelayLimits::default(), &graph, &graph, now);
        };
        reconcile(&mut p, 0);
        let mut paused = p.clone();
        paused.set_paused(true);
        assert_eq!(paused.deadline(), None);
        paused.set_paused(false);
        reconcile(&mut paused, SCREEN_PREPARE_MS);
        assert_eq!(paused.deadline(), Some(2 * SCREEN_PREPARE_MS));
        let old = p.leases[&first].id;
        assert!(p.flow_state(old, first, source, FlowState::VideoUnavailable, 5, &BTreeSet::new()));
        reconcile(&mut p, 5);
        assert_eq!(p.deadline(), Some(SCREEN_PREPARE_MS));
        p.retry_video();
        reconcile(&mut p, 7);
        assert_ne!(p.leases[&first].id, old);
        assert!(p.expire(SCREEN_PREPARE_MS));
        assert!(p.delivery_failed(second));
        assert!(!p.delivery_failed(first));
        assert_eq!(p.deadline(), Some(SCREEN_PREPARE_MS + 7));
        assert!(p.expire(SCREEN_PREPARE_MS + 7));
        assert!(p.delivery_failed(first));
        assert_eq!(p.deadline(), None);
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
        assert!(!publication.flow_state(trial.id, viewer, app, FlowState::VideoUnavailable, 4, &down));
        assert_eq!(publication.video_failure(viewer), None);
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
    fn a_decoded_app_shortcut_yields_to_its_linked_pages_first_picture() {
        let [page, app, relay, viewer, newcomer] = [1, 2, 3, 4, 6].map(Uuid::from_u128);
        let all = [page, app, relay, viewer, newcomer].into();
        let linked = BTreeMap::from([(page, app)]);
        let endpoints = [page, app].map(|id| (id, crate::identity::Endpoint {
            member: crate::identity::Member { user_id: page },
            connected: true, can_use_peer_transport: true, can_forward_strict_video: false,
            helper_session_id: linked.get(&id).copied(),
            linked_forwarding_limit: Some(crate::identity::LinkedForwardingLimit { owner: app, limit: None }),
        })).into();
        let mut graph = BTreeMap::<Uuid, BTreeSet<Uuid>>::new();
        let connect = |graph: &mut BTreeMap<Uuid, BTreeSet<Uuid>>, a, b| {
            graph.entry(a).or_default().insert(b);
            graph.entry(b).or_default().insert(a);
        };
        for (a, b) in [(page, app), (app, relay), (relay, viewer), (page, newcomer)] {
            connect(&mut graph, a, b);
        }
        let mut p = screen(page, None);
        let (down, helpers) = (BTreeSet::new(), BTreeMap::new());
        let watching = BTreeSet::from([relay, viewer]);
        let limits = RelayLimits { endpoints: Some(&endpoints), ..Default::default() }.for_activity(&linked, &watching);
        for now in 0..3 {
            p.reconcile(&down, &watching, &all, &all, &helpers, &limits, &graph, &graph, now);
            for f in p.flows().collect::<Vec<_>>() {
                let proof = if f.receiver == app { FlowState::Forwardable } else { FlowState::Decoded };
                p.flow_state(f.id, f.receiver, f.sender, proof, now, &down);
            }
        }
        let old = p.leases[&viewer].id;
        assert_eq!(p.leases[&viewer].sender, relay);
        connect(&mut graph, app, viewer);
        p.reconcile(&down, &watching, &all, &all, &helpers, &limits, &graph, &graph, 3);
        let trial = p.flows().find(|f| !f.selected && f.sender == app && f.receiver == viewer).unwrap().id;
        p.flow_state(trial, viewer, app, FlowState::Decoded, 4, &down);
        let watching = BTreeSet::from([relay, viewer, newcomer]);
        let limits = RelayLimits { endpoints: Some(&endpoints), ..Default::default() }.for_activity(&linked, &watching);
        p.reconcile(&down, &watching, &all, &all, &helpers, &limits, &graph, &graph, 5);
        assert_eq!(p.leases[&newcomer].sender, page);
        assert_eq!(p.leases[&newcomer].prepare_deadline, Some(5 + SCREEN_PREPARE_MS));
        assert!(p.flows().all(|f| f.id != trial));
        assert!(!p.flow_state(trial, viewer, app, FlowState::SwitchReady, 6, &down));
        assert_eq!(p.leases[&viewer].id, old);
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
        // Two direct newcomers do not need the existing relay's confirmed shortcut.
        let mut joining = publication.clone();
        joining.flow_state(trial, viewer, first, FlowState::Decoded, 4, &down);
        let mut graph = neighbors.clone();
        let mut members = all.clone();
        let mut watching = requested.clone();
        let newcomers = [6, 7].map(Uuid::from_u128);
        for newcomer in newcomers {
            confirm(&mut graph, source, newcomer);
            members.insert(newcomer);
            watching.insert(newcomer);
        }
        let mut unproved = publication.clone();
        unproved.reconcile(&down, &watching, &members, &members, &helpers, &limits, &graph, &graph, 5);
        assert_eq!(incoming(&unproved, false), None);

        let mut shared = joining.clone();
        let mut busy = graph.clone();
        let child = newcomers[0];
        busy.get_mut(&source).unwrap().remove(&child);
        busy.get_mut(&child).unwrap().remove(&source);
        confirm(&mut busy, first, child);
        shared.reconcile(&down, &watching, &members, &members, &helpers, &limits, &busy, &busy, 5);
        assert_eq!(shared.leases[&child].sender, first);
        assert_eq!(incoming(&shared, false), None);

        // A different relay already has its own input. The trial does not spend its output.
        let mut separate = joining.clone();
        let mut remote = graph.clone();
        remote.get_mut(&source).unwrap().remove(&child);
        remote.get_mut(&child).unwrap().remove(&source);
        confirm(&mut remote, second, child);
        separate.reconcile(&down, &watching, &members, &members, &helpers, &limits, &remote, &remote, 5);
        assert_eq!(separate.leases[&child].sender, second);
        assert_eq!(incoming(&separate, false), Some((first, trial)));

        let mut downstream = joining.clone();
        let mut dependent = graph.clone();
        dependent.get_mut(&source).unwrap().remove(&child);
        dependent.get_mut(&child).unwrap().remove(&source);
        confirm(&mut dependent, viewer, child);
        downstream.reconcile(&down, &watching, &members, &members, &helpers, &limits, &dependent, &dependent, 5);
        assert_eq!(downstream.leases[&child].input_flow_id, Some(downstream.leases[&viewer].id));
        assert_eq!(incoming(&downstream, false), None);

        // A cold relay has its own clock, but its viewer still needs the slot
        // to take a direct path before that clock expires.
        let mut cold = joining.clone();
        assert!(cold.operation.as_ref().unwrap().legs[&viewer].proof == Some(Readiness::Decoded));
        let relay = Uuid::from_u128(8);
        let mut connected = members.clone();
        connected.insert(relay);
        let mut links = graph.clone();
        links.get_mut(&source).unwrap().remove(&child);
        links.get_mut(&child).unwrap().remove(&source);
        confirm(&mut links, source, relay);
        confirm(&mut links, relay, child);
        cold.watch_order.push(child);
        cold.reconcile(&down, &watching, &connected, &connected, &helpers, &limits, &links, &links, 5);
        let due = 5 + SCREEN_PREPARE_MS;
        assert_eq!(cold.leases[&relay].prepare_deadline, Some(due));
        assert_eq!(cold.leases[&child].input_flow_id, Some(cold.leases[&relay].id));
        assert_eq!(cold.leases[&child].prepare_deadline, None);
        assert_eq!(incoming(&cold, false), None);

        confirm(&mut links, source, child);
        cold.reconcile(&down, &watching, &connected, &connected, &helpers, &limits, &links, &links, 370);
        assert!(!cold.leases.contains_key(&relay));
        assert_eq!(cold.leases[&child].sender, source);
        assert_eq!(cold.leases[&child].prepare_deadline, Some(due));
        assert_eq!(incoming(&cold, true), incoming(&publication, true));

        // The newcomers' mutual pair is unrelated to either direct copy or the trial.
        let mut independent = joining.clone();
        let mut paired = graph.clone();
        confirm(&mut paired, newcomers[0], newcomers[1]);
        let unrelated = [(newcomers[0], newcomers[1])].into();
        independent.reconcile(&unrelated, &watching, &members, &members, &helpers, &limits, &paired, &graph, 5);
        for id in newcomers {
            assert_eq!(independent.leases[&id].sender, source);
        }
        assert!(independent.flow_state(trial, viewer, first, FlowState::SwitchReady, 6, &unrelated));
        assert_eq!(incoming(&independent, true), Some((first, trial)));

        joining.reconcile(&down, &watching, &members, &members, &helpers, &limits, &graph, &graph, 5);
        assert_eq!(incoming(&joining, true), incoming(&publication, true));
        let pending = newcomers.map(|id| (id, joining.leases[&id].id));
        let mut expired = joining.clone();
        assert_eq!(expired.deadline(), Some(3 + SCREEN_PREPARE_MS));
        assert!(expired.expire(3 + SCREEN_PREPARE_MS));
        assert!(!expired.flow_state(trial, viewer, first, FlowState::SwitchReady, 4 + SCREEN_PREPARE_MS, &down));
        assert_eq!(expired.deadline(), Some(5 + SCREEN_PREPARE_MS));
        assert_eq!(incoming(&expired, true), incoming(&publication, true));

        assert!(joining.flow_state(trial, viewer, first, FlowState::SwitchReady, 6, &down));
        assert_eq!(incoming(&joining, true), Some((first, trial)));
        for (child, id) in pending {
            assert_eq!(joining.leases[&child].id, id);
            assert_eq!(joining.leases[&child].prepare_deadline, Some(5 + SCREEN_PREPARE_MS));
        }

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
        // Keep the incumbent and its comparison history when both links flap.
        let mut interrupted = publication.clone();
        interrupted.watch_order = vec![viewer];
        let mut graph = neighbors.clone();
        graph.get_mut(&viewer).unwrap().remove(&first);
        graph.get_mut(&first).unwrap().remove(&viewer);
        let mut step = |at, missing: &[Uuid]| {
            let mut available = graph.clone();
            for parent in missing {
                available.get_mut(parent).unwrap().remove(&viewer);
                available.get_mut(&viewer).unwrap().remove(parent);
            }
            let observations = missing.iter().map(|&parent| (viewer, parent)).collect();
            interrupted.reconcile(&observations, &requested, &all, &all, &helpers, &limits, &graph, &available, at);
            assert_eq!(incoming(&interrupted, true), incoming(&publication, true));
            incoming(&interrupted, false)
        };
        assert_eq!(step(6, &[source]), Some((source, trial)));
        for at in [7, 17, 27] {
            assert!(step(at, &[source, second]).is_none());
            assert!(step(at + 1, &[source]).is_none());
            assert!(step(at + 2, &[]).is_none(), "same nearer parent already attempted");
            assert!(step(at + 3, &[source]).is_none());
        }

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
    fn a_video_refusal_first_reported_during_pause_retries_only_on_resume() {
        let mut crowd = Crowd::new();
        let (viewer, source) = (crowd.first, crowd.source);
        crowd.publication = screen(source, Some(2));
        crowd.publication.watch_order = vec![viewer, crowd.second];
        crowd.reconcile(0);
        let sibling = crowd.selected(crowd.second).id;
        assert!(crowd.report(sibling, crowd.second, source, FlowState::Decoded, 1));
        assert!(!crowd.publication.has_decoded_lease(viewer));
        let first = crowd.selected(viewer).id;
        let failure = FlowState::CodecUnsupportedAv1;
        crowd.publication.set_paused(true);
        crowd.reconcile(2);
        assert!(crowd.report(first, viewer, source, failure, 3));
        assert!(!crowd.report(first, viewer, source, failure, 4));
        assert!(!crowd.report(first, viewer, source, FlowState::Decoded, 5));
        crowd.reconcile(6);
        assert_eq!(crowd.selected(viewer).id, first);
        assert_eq!(crowd.publication.deadline(), None);

        crowd.publication.set_paused(false);
        crowd.reconcile(7);
        let resumed = crowd.selected(viewer).id;
        assert_ne!(resumed, first);
        assert!(!crowd.report(first, viewer, source, failure, 8));
        assert!(crowd.report(resumed, viewer, source, failure, 9));
        crowd.publication.set_paused(false);
        crowd.reconcile(10);
        assert_eq!(crowd.selected(viewer).id, resumed);
        assert_eq!(crowd.publication.video_failure(viewer), Some("codec_unsupported_av1"));
        assert_eq!(crowd.publication.deadline(), None);
        assert_eq!(crowd.selected(crowd.second).id, sibling);
        assert!(crowd.publication.has_decoded_lease(crowd.second));
    }

    #[test]
    fn video_refusal_never_borrows_a_siblings_slot_or_survives_source_replacement() {
        let mut crowd = Crowd::new();
        let receiver = crowd.first;
        let source = crowd.source;
        let copy = crowd.publication.leases[&receiver].id;
        let sibling = crowd.publication.leases[&crowd.second].id;
        assert!(crowd.report(copy, receiver, source, FlowState::CodecUnsupportedAv1, 2));
        crowd.reconcile(3);
        assert!(crowd.trial().is_none());
        assert!(!crowd.report(copy, receiver, source, FlowState::Clear, 4));
        assert_eq!(crowd.publication.video_failure(receiver), Some("codec_unsupported_av1"));
        crowd.publication.transfer_source(source);
        crowd.reconcile(5);
        assert_ne!(crowd.publication.leases[&receiver].id, copy);
        assert_eq!(crowd.publication.leases[&crowd.second].id, sibling);
        assert!(!crowd.report(copy, receiver, source, FlowState::CodecUnsupportedVp8, 6));
        let fresh = crowd.publication.leases[&receiver].id;
        assert!(crowd.report(fresh, receiver, source, FlowState::CodecUnsupportedH264, 7));
        crowd.publication.set_paused(true);
        crowd.reconcile(8);
        assert_eq!(crowd.selected(receiver).id, fresh);
        assert_eq!(crowd.publication.deadline(), None);
        crowd.publication.set_paused(false);
        crowd.reconcile(9);
        let resumed = crowd.selected(receiver).id;
        assert_ne!(resumed, fresh, "a sender with a rejected video keeps only audio on the old flow");
        assert_eq!(crowd.selected(crowd.second).id, sibling);
        assert!(!crowd.report(fresh, receiver, source, FlowState::CodecUnsupportedH264, 10));
        assert!(crowd.report(resumed, receiver, source, FlowState::Decoded, 11));
        assert_eq!(crowd.publication.video_failure(receiver), None);
        assert!(crowd.publication.has_decoded_lease(crowd.second));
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
            connected: true, can_use_peer_transport: true, can_forward_strict_video: false,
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
    fn a_shadow_fork_requires_its_whole_new_path_but_not_the_old_input() {
        let [source, a, b, relay, root, left, right] = [1, 2, 3, 4, 5, 6, 7].map(Uuid::from_u128);
        let mut p = screen(source, Some(2));
        p.plan.adopt_branch([(a, source), (b, a), (relay, b), (root, source), (left, root), (right, root)]
            .into_iter().map(|(child, parent)| (child, parent, Readiness::Decoded)));
        p.leases = p.planned_flows(&p.plan.parents);
        let mut proposed = p.plan.parents.clone();
        proposed.insert(root, relay);
        let mut legs = p.branch(&proposed, &BTreeSet::from([left, right]));
        assert_eq!(legs.len(), 3);
        for leg in legs.values_mut() {
            let state = if leg.viewing(p.info.kind) { FlowState::SwitchReady } else { FlowState::Forwardable };
            assert!(leg.record_proof(p.info.kind, state, 2, &BTreeSet::new()));
        }
        p.operation = Some(RouteOperation {
            deadline: SCREEN_PREPARE_MS,
            root, helper: None, legs, retry_on_expire: false,
        });
        for (child, parent) in proposed {
            assert!(!p.clone().commit_ready_switch(3, &BTreeSet::from([(child, parent)])));
        }
        assert!(p.commit_ready_switch(3, &BTreeSet::from([(root, source)])));
        for viewer in [left, right] {
            assert_eq!(p.leases[&viewer].input_flow_id, Some(p.leases[&root].id));
        }
    }

    #[test]
    fn relief_loses_its_upstream_when_the_relay_stops_watching() {
        let [source, first, second, viewer] = [1, 2, 3, 4].map(Uuid::from_u128);
        let all = BTreeSet::from([source, first, second, viewer]);
        let mesh = all.iter().map(|id| (*id, all.iter().copied().filter(|peer| peer != id).collect())).collect();
        let limits = RelayLimits { source_direct_limit: Some(3), default: Some(3), ..Default::default() };
        let mut publication = screen(source, Some(3));
        let mut watching = BTreeSet::from([first, second, viewer]);
        publication.watch_order = vec![first, second, viewer];
        let reconcile = |p: &mut Publication, requested: &BTreeSet<_>, now| {
            p.reconcile(&BTreeSet::new(), requested, &all, &all, &BTreeMap::new(), &limits, &mesh, &mesh, now);
        };
        reconcile(&mut publication, &watching, 0);
        for lease in publication.flows().collect::<Vec<_>>() {
            assert_eq!(lease.sender, source);
            for state in [FlowState::Decoded, FlowState::Limited] {
                publication.flow_state(lease.id, lease.receiver, source, state, 1, &BTreeSet::new());
            }
        }
        reconcile(&mut publication, &watching, 2);
        let trial = publication.flows().find(|flow| !flow.selected).unwrap();
        assert_eq!(trial.receiver, viewer);
        let original = publication.leases[&viewer].id;
        // Retiring the endpoint must also retire the uncommitted assignment.
        let mut withdrawn = publication.clone();
        withdrawn.retire_transport(trial.sender);
        assert!(!withdrawn.commit_ready_switch(4, &BTreeSet::new()));
        assert_eq!(withdrawn.leases[&viewer].id, original);

        // Staying in the room keeps the last hop confirmed but releases the relay's own input.
        watching.remove(&trial.sender);
        reconcile(&mut publication, &watching, 3);
        assert!(!publication.leases.contains_key(&trial.sender));
        publication.flow_state(trial.id, viewer, trial.sender, FlowState::SwitchReady, 4, &BTreeSet::new());
        assert_eq!(publication.leases[&viewer].id, original);
        assert!(!publication.flows().any(|flow| flow.id == trial.id));
    }

    #[test]
    fn relief_rechecks_transit_eligibility_even_when_the_senders_input_survives() {
        let mut crowd = Crowd::new();
        let (relay, viewer) = (crowd.first, crowd.second);
        crowd.limit(&[relay, viewer], 2);
        let trial = crowd.trial().unwrap();
        assert_eq!((trial.sender, trial.receiver), (relay, viewer));
        let original = crowd.selected(viewer).id;
        let input = crowd.selected(relay).id;

        // The receiving and forwarding sets can change independently at the planner boundary.
        let all = crowd.mesh.keys().copied().collect();
        let limits = RelayLimits { source_direct_limit: Some(2), default: Some(2), ..Default::default() };
        crowd.publication.reconcile(
            &BTreeSet::new(), &BTreeSet::from([relay, viewer]), &all, &BTreeSet::new(),
            &BTreeMap::new(), &limits, &crowd.mesh, &crowd.mesh, 3,
        );
        assert_eq!(crowd.selected(relay).id, input);
        assert!(crowd.trial().is_none());
        assert!(!crowd.report(trial.id, viewer, relay, FlowState::SwitchReady, 4));
        assert_eq!(crowd.selected(viewer).id, original);
    }

    #[test]
    fn relief_keeps_the_decoded_copy_while_the_new_relays_input_is_down() {
        let mut crowd = Crowd::new();
        let (source, relay, viewer) = (crowd.source, crowd.first, crowd.second);
        crowd.limit(&[relay, viewer], 2);
        let original = crowd.selected(viewer).id;
        let trial = crowd.trial().unwrap();
        assert_eq!((trial.sender, trial.receiver), (relay, viewer));

        // A late comparison can arrive over a live last hop after the relay lost its input.
        let down = BTreeSet::from([(relay, source)]);
        assert!(!crowd.publication.flow_state(trial.id, viewer, relay, FlowState::SwitchReady, 3, &down));
        assert_eq!(crowd.selected(viewer).id, original);
        assert!(crowd.publication.has_decoded_lease(viewer));
        assert!(!crowd.publication.commit_ready_switch(4, &down));

        let mut expired = crowd.publication.clone();
        assert!(expired.expire(2 + SCREEN_PREPARE_MS));
        assert!(!expired.commit_ready_switch(3 + SCREEN_PREPARE_MS, &BTreeSet::new()));
        assert_eq!(expired.leases[&viewer].id, original);

        assert!(crowd.publication.commit_ready_switch(5, &BTreeSet::new()));
        assert_eq!(crowd.selected(viewer).id, trial.id);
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

        // A different codec can make a previously refused comparison possible.
        let mut changed = crowd.publication.clone();
        changed.codec_changed();
        let mut switched = Crowd { publication: changed, source, first, second, mesh: crowd.mesh.clone() };
        switched.reconcile(7);
        let candidate = switched.trial().unwrap();
        assert_eq!((candidate.sender, candidate.receiver), (first, second));
        assert_eq!(switched.selected(second).id, crowd.selected(second).id);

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
            connected: true, can_use_peer_transport: true, can_forward_strict_video: false,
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

        // The receiver loses both legs of an unproved comparison. The same
        // physical pairs recover, incumbent first. No new lease or capacity.
        {
            let mut interrupted = publication.clone();
            let update = |p: &mut Publication, now: u64, missing: &[Uuid]| {
                let mut available = neighbors.clone();
                for parent in missing {
                    available.get_mut(parent).unwrap().remove(&viewer1);
                    available.get_mut(&viewer1).unwrap().remove(parent);
                }
                let observed = missing.iter().map(|&parent| (viewer1, parent)).collect();
                p.reconcile(&observed, &requested1, &all, &all, &helpers, &auto_limits, &neighbors, &available, now);
            };
            update(&mut interrupted, 200, &[source]);
            assert!(interrupted.flows().any(|f| f.id == trial1.id));
            update(&mut interrupted, 201, &[source, service]);
            assert!(interrupted.flows().all(|f| f.selected));
            for now in [202, 302, 402] {
                update(&mut interrupted, now, &[source]);
                update(&mut interrupted, now + 1, &[]);
                assert!(interrupted.flows().any(|f| f.id == incumbent.id && f.selected));
                assert!(interrupted.flows().all(|f| f.selected), "reopened before the quiet interval");
                update(&mut interrupted, now + 2, &[source]);
                update(&mut interrupted, now + 3, &[source, service]);
            }
            update(&mut interrupted, 406, &[]);
            let due = interrupted.deadline().expect("direct over service remains eligible");
            assert!(due >= 201 + SCREEN_PREPARE_MS);
            update(&mut interrupted, due - 1, &[]);
            assert!(interrupted.flows().all(|f| f.selected));
            update(&mut interrupted, due, &[]);
            let next = interrupted.flows().find(|f| !f.selected && f.receiver == viewer1).unwrap();
            assert_eq!(next.sender, source);
            assert_ne!(next.id, trial1.id);
        }

        // A new first delivery interrupts the direct trial without rejecting its path.
        {
            let mut interrupted = publication.clone();
            let mut graph = neighbors.clone();
            confirm(&mut graph, service, viewer2);
            let both = BTreeSet::from([viewer1, viewer2]);
            interrupted.watch_order.push(viewer2);
            let update = |p: &mut Publication, now| {
                p.reconcile(&down, &both, &all, &all, &helpers, &auto_limits, &graph, &graph, now);
            };
            let joined = 200;
            update(&mut interrupted, joined);
            assert!(interrupted.flows().all(|flow| flow.selected));
            let new = interrupted.flows().find(|flow| flow.receiver == viewer2).unwrap();
            assert_eq!(new.sender, service);
            assert!(interrupted.flow_state(new.id, viewer2, service, FlowState::Decoded, joined + 1, &down));
            update(&mut interrupted, joined + 1);
            let retry = joined + SCREEN_PREPARE_MS;
            assert_eq!(interrupted.deadline(), Some(retry));
            update(&mut interrupted, retry - 1);
            assert!(interrupted.flows().all(|flow| flow.selected));
            update(&mut interrupted, retry);
            let fresh = interrupted.flows().find(|flow| !flow.selected && flow.receiver == viewer1).unwrap();
            assert_eq!(fresh.sender, source);
            assert_ne!(fresh.id, trial1.id);
            for lease in [incumbent.id, new.id] {
                assert!(interrupted.flows().any(|flow| flow.selected && flow.id == lease));
            }
        }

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

        // A first delivery takes priority over an elapsed optional retry without spinning.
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

            // An elapsed quiet interval cannot interrupt first delivery.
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

            // Finishing first delivery opens the fresh direct trial.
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

    #[test]
    fn direct_confirmation_can_replace_only_a_private_unproved_screen_branch() {
        use crate::routes::TransitMode;
        let [source, relay, viewer, other] = [1, 2, 3, 4].map(Uuid::from_u128);
        let all = [source, relay, viewer, other].into();
        let mut links = BTreeMap::from([
            (source, BTreeSet::from([relay])),
            (relay, [source, viewer, other].into()),
            (viewer, [relay].into()),
            (other, [relay].into()),
        ]);
        let mut limits = RelayLimits { source_direct_limit: Some(1), ..Default::default() };
        let requested = [viewer].into();
        let none = BTreeSet::new();
        let reconcile = |p: &mut Publication, demand: &BTreeSet<Uuid>, limits: &RelayLimits, graph: &BTreeMap<Uuid, BTreeSet<Uuid>>, now| {
            p.reconcile(&none, demand, &all, &all, &BTreeMap::new(), limits, graph, graph, now);
        };
        let mut cold = screen(source, Some(1));
        cold.watch_order.push(viewer);
        reconcile(&mut cold, &requested, &limits, &links, 0);
        let old = cold.leases[&viewer].id;
        let upstream = cold.leases[&relay].id;
        let mut shared = cold.clone();
        let both = [viewer, other].into();
        reconcile(&mut shared, &both, &limits, &links, 1);
        assert_eq!(shared.leases[&other].sender, relay);
        let mut relay_watching = cold.clone();
        let readers = [viewer, relay].into();
        reconcile(&mut relay_watching, &readers, &limits, &links, 1);
        let mut ready = cold.clone();
        assert!(ready.flow_state(upstream, relay, source, FlowState::Forwardable, 1, &none));
        let mut required = cold.clone();
        links.get_mut(&source).unwrap().insert(viewer);
        links.get_mut(&viewer).unwrap().insert(source);
        reconcile(&mut required, &requested, &limits.for_kind(TransitMode::Required), &links, 2);
        assert_ne!(required.plan.parents.get(&viewer), Some(&source));
        reconcile(&mut shared, &both, &limits, &links, 2);
        reconcile(&mut relay_watching, &readers, &limits, &links, 2);
        reconcile(&mut ready, &requested, &limits, &links, 2);
        for kept in [&shared, &relay_watching, &ready] {
            assert_eq!(kept.leases[&viewer].id, old);
            assert_eq!(kept.leases[&relay].id, upstream);
        }
        let mut revoked = cold.clone();
        let empty = BTreeSet::new();
        reconcile(&mut revoked, &empty, &limits, &links, 2);
        assert!(revoked.leases.is_empty());
        let mut blocked = cold.clone();
        limits.source_direct_limit = Some(0);
        reconcile(&mut blocked, &requested, &limits, &links, 2);
        assert_ne!(blocked.plan.parents.get(&viewer), Some(&source));
        limits.source_direct_limit = Some(1);
        reconcile(&mut cold, &requested, &limits, &links, 370);
        assert_eq!(cold.leases[&viewer].sender, source);
        assert_eq!(cold.leases.len(), 1);
        assert_eq!(cold.deadline(), Some(SCREEN_PREPARE_MS));
        assert!(!cold.flow_state(upstream, relay, source, FlowState::Decoded, 371, &none));
        let direct = cold.leases[&viewer].id;
        assert!(cold.flow_state(direct, viewer, source, FlowState::CapacityUnavailable, 372, &none));
        reconcile(&mut cold, &requested, &limits, &links, 373);
        assert_eq!(cold.leases[&viewer].sender, relay);
        assert_ne!(cold.leases[&viewer].id, old);
        assert_ne!(cold.leases[&relay].id, upstream);
    }

}
