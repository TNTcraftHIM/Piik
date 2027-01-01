use crate::wire::{ByteBranchTarget, Command, FlowState, Kind, Request, ScreenCopyAnswer, ScreenCopyCheck, Snapshot};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use uuid::Uuid;

mod limited_copies;
mod screen_capacity;
pub use limited_copies::{LimitedCopies, Window};
pub use screen_capacity::{PathRate, SenderRates};

// Auto's accepted startup allowance before a sender has capacity evidence.
pub(crate) const AUTO_SCREEN_STARTUP_COPIES: usize = 2;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
pub enum ForwardingKind {
    File,
    Voice,
    Screen,
}

pub type Slot = (ForwardingKind, Uuid);
pub type SenderSlot = (Uuid, ForwardingKind, Uuid);

/// Canonical shrink-only forwarding decision owned by the live App session and
/// broadcast to its reachable approved Browser pages.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalAppForwarding {
    pub app_session_id: Uuid,
    pub limit: Option<u32>,
    pub seq: u64,
    pub min_valid_seq: u64,
    #[serde(default)]
    pub retained: Option<BTreeSet<SenderSlot>>,
}

/// Compute the App's canonical shrink-only retained set for a local limit change.
/// Never expands past a pending withdrawal or Domain's current group admission.
pub fn shrink_retained(
    limit: Option<u32>,
    previous_retained: Option<&BTreeSet<SenderSlot>>,
    decision: Option<&crate::wire::LinkedForwarding>,
) -> Option<BTreeSet<SenderSlot>> {
    let base = match previous_retained {
        Some(previous) => Some(previous.clone()),
        None => decision.map(|d| d.group_admitted.clone()),
    };
    match (limit, base) {
        (Some(0), _) => Some(BTreeSet::new()),
        (Some(n), Some(candidates)) => {
            let empty = BTreeSet::new();
            let selected = decision.map_or(&empty, |d| &d.group_selected);
            let logical: BTreeSet<Slot> = candidates
                .iter()
                .map(|&(_, kind, peer)| (kind, peer))
                .collect();
            let allowed = admit_slots(Some(n), &logical, logical.clone(), selected);
            Some(
                candidates
                    .into_iter()
                    .filter(|&(_, kind, peer)| allowed.contains(&(kind, peer)))
                    .collect(),
            )
        }
        // Without an authoritative group projection yet, conservatively withdraw
        // across all linked endpoints so pages cannot independently exceed `n`.
        (Some(_), None) => Some(BTreeSet::new()),
        (None, Some(_)) if previous_retained.is_some() => previous_retained.cloned(),
        (None, _) => None,
    }
}

impl ForwardingKind {
    pub(crate) const ALL: [Self; 3] = [Self::File, Self::Voice, Self::Screen];

    pub(crate) fn media(kind: Kind) -> Self {
        match kind {
            Kind::Voice => Self::Voice,
            Kind::Screen => Self::Screen,
        }
    }
}

/// Physical grants remain distinct; only the manual admission count folds linked recipients.
pub(crate) fn admit_recipient_slots(
    limit: Option<u32>,
    previous: &BTreeSet<Slot>,
    requested: BTreeSet<Slot>,
    selected: &BTreeSet<Slot>,
    owners: &BTreeMap<Uuid, Uuid>,
) -> BTreeSet<Slot> {
    let canonical = |&(kind, peer): &Slot| (kind, owners.get(&peer).copied().unwrap_or(peer));
    let logical = admit_slots(limit, &previous.iter().map(canonical).collect(),
        requested.iter().map(canonical).collect(), &selected.iter().map(canonical).collect());
    requested.into_iter().filter(|slot| logical.contains(&canonical(slot))).collect()
}

pub(crate) fn admit_slots(
    limit: Option<u32>,
    previous: &BTreeSet<Slot>,
    requested: BTreeSet<Slot>,
    selected_on_shrink: &BTreeSet<Slot>,
) -> BTreeSet<Slot> {
    let Some(limit) = limit else { return requested; };
    let mut next = BTreeSet::new();
    let mut counts = BTreeMap::new();
    for slot in selected_on_shrink.intersection(&requested)
        .chain(requested.intersection(previous))
        .chain(requested.difference(previous))
    {
        let count = counts.entry(slot.0).or_insert(0usize);
        if *count < limit as usize && next.insert(*slot) {
            *count += 1;
        }
    }
    next
}

pub(crate) fn manual_screen_copy(
    publication: &crate::wire::PublicationInfo,
    contributes: bool,
    personal_limit: Option<u32>,
    room_limit: Option<u32>,
) -> bool {
    let limit = if contributes {
        personal_limit
    } else {
        publication.screen.as_ref().and_then(|screen| screen.direct_limit)
    };
    limit.or(room_limit).is_some()
}

pub(crate) fn media_is_contribution(input: Option<Uuid>, presentation: bool, flow: Uuid, linked: &crate::wire::LinkedOutputs) -> bool {
    input.is_some() && !presentation && !linked.local_media.contains(&flow) && !linked.source_media.contains(&flow)
}


#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingScreenCopy {
    pub pair_id: Uuid,
    pub flow_id: Uuid,
    pub publication_id: Uuid,
    pub previous_flow_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check_id: Option<Uuid>,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingScreenReference {
    pub check_id: Uuid,
    pub cost_bps: u64,
}

pub(crate) fn file_contribution(plan: &crate::file_room::FilePlan) -> Option<ByteBranchTarget> {
    let source_id = plan.source_id?;
    plan.upstream.is_some().then_some(ByteBranchTarget::File {
        message_seq: plan.message_seq, attachment_id: plan.attachment.id, source_id,
    })
}

pub(crate) fn watch_contribution(plan: &crate::wire::WatchBytePlan) -> Option<ByteBranchTarget> {
    plan.upstream.map(|_| ByteBranchTarget::Watch {
        activity_id: plan.activity_id, source: plan.source.clone(),
    })
}

#[derive(Clone, Copy)]
enum CandidateResult {
    Measured(bool),
    NeedsReference(u64),
    Unavailable,
}

#[derive(Clone, Copy)]
enum ScreenCheck {
    Candidate(PendingScreenCopy, Option<CandidateResult>),
    Reference(PendingScreenReference),
    ReferenceReady(PendingScreenReference, Option<bool>),
    ReferenceReported(Uuid),
}

/// One owner per sending runtime. Callers supply every current or preparing
/// third-party assignment across rooms, coalesced by kind and downstream peer.
#[derive(Default)]
pub struct ForwardingBudget {
    service: bool,
    admitted: BTreeSet<(ForwardingKind, Uuid)>,
    refused: BTreeSet<(Uuid, Uuid)>,
    refused_bytes: BTreeSet<(String, ByteBranchTarget, Uuid)>,
    limited_rooms: BTreeMap<(String, ForwardingKind), BTreeSet<Uuid>>,
    previous_limit: Option<u32>,
    previous_link: Option<(Uuid, BTreeMap<ForwardingKind, u64>)>,
    screen_copies: BTreeSet<(Uuid, Uuid)>,
    screen_check: Option<ScreenCheck>,
    previous_standalone_extra: Option<Uuid>,
    reported_candidate: Option<PendingScreenCopy>,
    declined_screen: BTreeSet<(Uuid, Uuid)>,
    pending_capacity: BTreeMap<Uuid, (Uuid, Option<u32>)>,
}

impl ForwardingBudget {
    pub fn new(service: bool) -> Self {
        Self { service, ..Self::default() }
    }

    /// A requested screen can share a busy voice path before it has a send grant.
    pub fn granted_screen_reference(
        &self,
        snapshot: &Snapshot,
        rates: &SenderRates,
        publication: Option<Uuid>,
    ) -> Option<Uuid> {
        rates.screen_reference(snapshot, publication, |pair, flow| self.screen_copies.contains(&(pair, flow)))
            .map(|(pair, _)| pair)
    }

    pub fn pending_screen_copy(&self) -> Option<PendingScreenCopy> {
        match self.screen_check {
            Some(ScreenCheck::Candidate(pending, None)) => Some(pending),
            _ => None,
        }
    }

    pub fn resolve_screen_copy(&mut self, pending: PendingScreenCopy, fits: bool) -> bool {
        self.resolve_candidate(pending, CandidateResult::Measured(fits))
    }

    pub fn resolve_screen_copy_without_reference(&mut self, pending: PendingScreenCopy, cost_bps: Option<u64>) -> bool {
        if pending.check_id.is_none() {
            return false;
        }
        let result = cost_bps.filter(|cost| *cost > 0)
            .map_or(CandidateResult::Unavailable, CandidateResult::NeedsReference);
        self.resolve_candidate(pending, result)
    }

    fn resolve_candidate(&mut self, pending: PendingScreenCopy, result: CandidateResult) -> bool {
        if self.pending_screen_copy() != Some(pending) {
            return false;
        }
        self.screen_check = Some(ScreenCheck::Candidate(pending, Some(result)));
        true
    }

    pub fn pending_screen_reference(&self) -> Option<PendingScreenReference> {
        match self.screen_check {
            Some(ScreenCheck::Reference(pending)) => Some(pending),
            _ => None,
        }
    }

    pub fn resolve_screen_reference(&mut self, pending: PendingScreenReference, fits: Option<bool>) -> bool {
        if self.pending_screen_reference() != Some(pending) {
            return false;
        }
        self.screen_check = Some(ScreenCheck::ReferenceReady(pending, fits));
        true
    }

    pub fn reconnected(&mut self) {
        self.reported_candidate = None;
        self.screen_check = None;
        self.declined_screen.clear();
        self.pending_capacity.clear();
        self.refused.clear();
        self.refused_bytes.clear();
    }

    pub fn capacity_reply(&mut self, request_id: &str) {
        if let Ok(id) = Uuid::parse_str(request_id) {
            self.pending_capacity.retain(|_, (pending, _)| *pending != id);
        }
    }

    pub fn capacity_updates(&mut self, session: Uuid, limit: Option<u32>, snapshot: &Snapshot) -> Vec<Request> {
        let mut updates = Vec::new();
        let mut pending = BTreeMap::new();
        for room in snapshot
            .channel
            .rooms
            .iter()
            .filter(|room| room.available && room.reads())
        {
            let Some(binding) = &room.delivery else {
                continue;
            };
            if room.relay_override.is_none()
                && binding.host_session_id != session
                && !room.reading
                && !room.participant_session_ids.contains(&session)
                && !snapshot.files.iter().any(|file| file.room_id == room.id)
            {
                continue;
            }
            let binding_id = binding.binding_id;
            let in_flight = self.pending_capacity.get(&binding_id).copied();
            if let Some((id, target)) = in_flight {
                if target == limit {
                    pending.insert(binding_id, (id, target));
                    continue;
                }
            } else if room.relay_override == limit {
                continue;
            }
            let request_id = Uuid::new_v4();
            updates.push(Request {
                request_id: Some(request_id.to_string()),
                command: Command::RelayCapacity { room_id: room.id.clone(), capacity: limit },
            });
            pending.insert(binding_id, (request_id, limit));
        }
        self.pending_capacity = pending;
        updates
    }

    /// Apply all room grants together, before handing plans to the transports.
    pub fn apply(
        &mut self,
        limit: Option<u32>,
        snapshot: &mut Snapshot,
    ) -> Vec<Command> {
        self.apply_snapshot(limit, None, snapshot, true)
    }

    /// Apply all room grants together with an optional local App forwarding
    /// decision, enforcing shrink-only withdrawal until Domain confirms `seq`.
    pub fn apply_linked(
        &mut self,
        session: Uuid,
        limit: Option<u32>,
        local_app: Option<&LocalAppForwarding>,
        snapshot: &mut Snapshot,
    ) -> Vec<Command> {
        self.apply_snapshot(limit, local_app.map(|local| (session, local)), snapshot, true)
    }

    /// While signaling is recovering, only withdraw from the existing grants.
    pub fn apply_retained(
        &mut self,
        limit: Option<u32>,
        snapshot: &mut Snapshot,
    ) {
        self.apply_snapshot(limit, None, snapshot, false);
    }

    /// Withdraw existing grants under a local App decision while signaling is
    /// unavailable or before Domain confirms the latest setting sequence.
    pub fn apply_linked_retained(
        &mut self,
        session: Uuid,
        limit: Option<u32>,
        local_app: Option<&LocalAppForwarding>,
        snapshot: &mut Snapshot,
    ) {
        self.apply_snapshot(limit, local_app.map(|local| (session, local)), snapshot, false);
    }

    fn apply_snapshot(
        &mut self,
        limit: Option<u32>,
        local_app: Option<(Uuid, &LocalAppForwarding)>,
        snapshot: &mut Snapshot,
        current: bool,
    ) -> Vec<Command> {
        self.limited_rooms.retain(|(room, _), _| {
            snapshot.channel.rooms.iter().any(|r| &r.id == room)
                || snapshot.pairs.iter().any(|p| p.rooms.contains(room))
                || snapshot.publications.iter().any(|p| &p.room_id == room)
                || snapshot.files.iter().any(|f| &f.room_id == room)
                || snapshot.watch_bytes.iter().any(|w| &w.room_id == room)
        });
        let shared = snapshot.linked_forwarding.as_ref();
        let pending = shared.and_then(|decision| {
            local_app.filter(|(_, local)| local.app_session_id == decision.app_session_id && decision.limit_seq < local.seq)
        });
        let local_pending = pending.is_some();
        let limit = if let Some((_, local)) = pending {
            match (self.previous_limit, local.limit) {
                (Some(old), Some(new)) => Some(old.min(new)),
                (Some(old), None) => Some(old),
                (None, Some(new)) => Some(new),
                (None, None) => None,
            }
        } else {
            shared.map_or(limit, |decision| decision.limit)
        };
        let link = shared.map(|decision| (decision.app_session_id, decision.wake.clone()));
        let same_app = shared.is_some_and(|decision| {
            self.previous_link
                .as_ref()
                .is_some_and(|(app, _)| *app == decision.app_session_id)
        });
        let link_changed = self.previous_link.as_ref().map(|(app, _)| app) != link.as_ref().map(|(app, _)| app);
        let increased = !local_pending
            && self
                .previous_limit
                .is_some_and(|old| limit.is_none_or(|value| value > old));
        let lowering = limit.is_some_and(|new| self.previous_limit.is_none_or(|old| new < old));
        if (current && !local_pending) || lowering {
            self.previous_limit = limit;
        }
        let publications: BTreeMap<_, _> = snapshot.publications.iter().map(|p| (p.id, p)).collect();
        let linked = &snapshot.linked_outputs;
        let media_contributes = |flow: &crate::wire::FlowBinding| {
            media_is_contribution(flow.input_flow_id, flow.presentation, flow.id, linked)
        };
        let mut requested = BTreeSet::new();
        let mut selected = BTreeSet::new();
        // The writer may still be processing a standalone refusal. Keep the lease
        // out of both slot accounting and the send plan. A linked group owns its
        // own checks and grants, even if the physical flow did not change.
        let declined = std::mem::take(&mut self.declined_screen);
        for pair in &mut snapshot.pairs {
            pair.outgoing.retain(|flow| {
                let Some(publication) = publications.get(&flow.publication_id) else { return true };
                let key = (pair.id, flow.id);
                if shared.is_none() && declined.contains(&key) && !publication.paused && !flow.presentation
                    && !linked.local_media.contains(&flow.id)
                {
                    self.declined_screen.insert(key);
                    return false;
                }
                if media_contributes(flow) {
                    let slot = (ForwardingKind::media(publication.kind), pair.peer_id);
                    requested.insert(slot);
                    if lowering && flow.selected {
                        selected.insert(slot);
                    }
                }
                true
            });
        }
        for plan in &snapshot.files {
            if let Some(target) = file_contribution(plan) {
                requested.extend(plan.downstream.iter().filter_map(|&peer| {
                    (!linked.bytes.contains(&(plan.room_id.clone(), target.clone(), peer)))
                        .then_some((ForwardingKind::File, peer))
                }));
            }
        }
        for plan in &snapshot.watch_bytes {
            if let Some(target) = watch_contribution(plan) {
                requested.extend(plan.downstream.iter().filter_map(|&peer| {
                    (!linked.bytes.contains(&(plan.room_id.clone(), target.clone(), peer)))
                        .then_some((ForwardingKind::File, peer))
                }));
            }
        }
        if !current {
            requested.retain(|slot| self.admitted.contains(slot));
        }
        let owners = &snapshot.recipient_owners;
        let recipient = |peer: Uuid| owners.get(&peer).copied().unwrap_or(peer);
        let mut available = BTreeSet::new();
        let mut freed = BTreeSet::new();
        if let Some(limit) = limit {
            for kind in ForwardingKind::ALL {
                let used = self.admitted.iter().filter(|slot| slot.0 == kind).map(|s| recipient(s.1)).collect::<BTreeSet<_>>().len();
                let needed = requested.iter().filter(|slot| slot.0 == kind).map(|s| recipient(s.1)).collect::<BTreeSet<_>>().len();
                if needed < limit as usize { available.insert(kind); }
                if needed < used && needed < limit as usize {
                    freed.insert(kind);
                }
            }
        }
        let mut wake = BTreeSet::new();
        self.limited_rooms.retain(|(room, kind), refused_peers| {
            let merged = shared.is_none() && limit.is_some_and(|n| n > 0) && !refused_peers.is_empty()
                && (available.contains(kind) || refused_peers.iter().any(|&peer|
                    self.admitted.iter().any(|&(k, admitted)| k == *kind && peer != admitted
                        && recipient(peer) == recipient(admitted))));
            let shared_wake = link.as_ref().and_then(|(_, wake)| wake.get(kind))
                != self.previous_link.as_ref().and_then(|(_, wake)| wake.get(kind));
            if current && !local_pending
                && (increased || link_changed || shared_wake || merged || shared.is_none() && freed.contains(kind))
            {
                wake.insert((room.clone(), if increased || link_changed { None } else { Some(*kind) }));
                false
            } else {
                true
            }
        });
        if (current && !local_pending) || (local_pending && !same_app) {
            self.previous_link = link;
        }

        if let Some(decision) = shared {
            if decision.limit.is_some() {
                requested.retain(|slot| decision.admitted.contains(slot));
            }
            if let Some((sender, local)) = pending {
                if decision.limit_seq < local.min_valid_seq {
                    // This endpoint missed a withdrawal that invalidated older
                    // physical assignments; retire contributing sends until its
                    // own fresh Domain grant arrives.
                    requested.clear();
                } else {
                    if same_app {
                        requested.retain(|slot| self.admitted.contains(slot));
                    }
                    if let Some(retained) = &local.retained {
                        requested.retain(|&(kind, peer)| {
                            retained.contains(&(sender, kind, recipient(peer)))
                        });
                    } else if same_app {
                        if local.limit.is_some() {
                            requested.clear();
                        }
                    } else {
                        requested = admit_recipient_slots(limit, &self.admitted, requested, &selected, owners);
                    }
                }
            }
            self.admitted = requested;
        } else {
            self.admitted = admit_recipient_slots(limit, &self.admitted, requested, &selected, owners);
        }
        let admitted = &self.admitted;
        let mut refused = BTreeSet::new();
        for pair in &mut snapshot.pairs {
            pair.outgoing.retain(|flow| {
                let publication = publications.get(&flow.publication_id);
                let allowed = !media_contributes(flow) || publication
                    .is_some_and(|p| admitted.contains(&(ForwardingKind::media(p.kind), pair.peer_id)));
                if current && !allowed {
                    refused.insert((pair.id, flow.id));
                    if let Some(p) = publication {
                        self.limited_rooms.entry((p.room_id.clone(), ForwardingKind::media(p.kind)))
                            .or_default().insert(pair.peer_id);
                    }
                }
                allowed
            });
        }
        let mut refused_bytes = BTreeSet::new();
        let mut allow = |room: &str, target: &ByteBranchTarget, peer: Uuid| {
            if admitted.contains(&(ForwardingKind::File, peer))
                || linked.bytes.contains(&(room.to_owned(), target.clone(), peer))
            {
                return true;
            }
            if current {
                self.limited_rooms.entry((room.to_owned(), ForwardingKind::File)).or_default().insert(peer);
                refused_bytes.insert((room.to_owned(), target.clone(), peer));
            }
            false
        };
        for plan in &mut snapshot.watch_bytes {
            if let Some(target) = watch_contribution(plan) {
                plan.downstream.retain(|peer| allow(&plan.room_id, &target, *peer));
            }
        }
        for plan in &mut snapshot.files {
            if let Some(target) = file_contribution(plan) {
                plan.downstream.retain(|peer| allow(&plan.room_id, &target, *peer));
            }
        }
        let screen_limit = shared.map_or(limit, |decision| decision.limit);
        let mut commands = self.screen_admission(screen_limit, snapshot, current, local_pending);
        if !current {
            return Vec::new();
        }
        commands.extend(
            refused
                .difference(&self.refused)
                .map(|&(pair_id, flow_id)| Command::FlowState {
                    pair_id,
                    flow_id,
                    state: FlowState::Failed,
                }),
        );
        self.refused = refused;
        commands.extend(refused_bytes.difference(&self.refused_bytes).map(
            |(room_id, target, peer)| Command::ByteBranchRefused {
                room_id: room_id.clone(), target: target.clone(), downstream_id: *peer,
            },
        ));
        self.refused_bytes = refused_bytes;
        commands.extend(
            wake.into_iter()
                .map(|(room_id, kind)| Command::ForwardingAvailable { room_id, kind }),
        );
        commands
    }

    fn apply_linked_screen(
        &mut self,
        shared: &crate::wire::LinkedScreenAdmission,
        proposed: &BTreeMap<(Uuid, Uuid), (Uuid, &str, bool, bool, bool)>,
        current: bool,
        local_pending: bool,
    ) -> Vec<Command> {
        let allowed = |key: &(Uuid, Uuid)| {
            proposed.get(key).is_some_and(|request| request.2 || shared.granted.contains(&key.1))
        };
        self.screen_copies.retain(allowed);
        if current {
            self.screen_copies.extend(proposed.iter().filter_map(|(&key, request)| {
                let admit = (request.2 || shared.granted.contains(&key.1))
                    && (!local_pending || !request.4);
                admit.then_some(key)
            }));
        }
        if let Some(completed) = self.reported_candidate {
            if self.screen_copies.contains(&(completed.pair_id, completed.flow_id)) {
                self.previous_standalone_extra = Some(completed.flow_id);
            }
            // The admitted copy may still be awaiting proof when this runtime unlinks.
            if !proposed.contains_key(&(completed.pair_id, completed.flow_id))
                || self.screen_copies.contains(&(completed.pair_id, completed.flow_id))
                || shared.checking.is_some_and(|check| matches!(check,
                    ScreenCopyCheck::Candidate { check_id, .. } if Some(check_id) != completed.check_id))
            {
                self.reported_candidate = None;
            }
        }
        self.previous_standalone_extra = self.previous_standalone_extra.filter(|id| self.screen_copies.iter().any(|(_, flow)| flow == id));
        let checking = shared.checking.filter(|_| current && !local_pending);
        self.screen_check = match checking {
            Some(ScreenCopyCheck::Candidate { flow_id: checking_flow, check_id }) => {
                proposed.iter().find_map(|(&(pair_id, flow_id), &(publication_id, _, manual, paused, _))| {
                    let current = flow_id == checking_flow && !manual && !paused
                        && self.reported_candidate.is_none_or(|done| done.check_id != Some(check_id));
                    current.then(|| {
                        let pending = PendingScreenCopy {
                            pair_id, flow_id, publication_id, previous_flow_id: None,
                            check_id: Some(check_id),
                        };
                        match self.screen_check {
                            Some(check @ ScreenCheck::Candidate(old, _)) if old == pending => check,
                            _ => ScreenCheck::Candidate(pending, None),
                        }
                    })
                })
            }
            Some(ScreenCopyCheck::Reference { check_id, cost_bps }) => {
                let pending = PendingScreenReference { check_id, cost_bps };
                Some(match self.screen_check {
                    Some(check @ ScreenCheck::ReferenceReady(old, _)) if old == pending => check,
                    Some(check @ ScreenCheck::ReferenceReported(old)) if old == check_id => check,
                    _ => ScreenCheck::Reference(pending),
                })
            }
            Some(ScreenCopyCheck::Unknown) | None => None,
        };
        let (check_id, answer) = match self.screen_check {
            Some(ScreenCheck::Candidate(pending, Some(result))) => {
                self.screen_check = None;
                self.reported_candidate = Some(pending);
                let pair_id = pending.pair_id;
                let flow_id = pending.flow_id;
                let answer = match result {
                    CandidateResult::Measured(fits) => ScreenCopyAnswer::Candidate { pair_id, flow_id, fits },
                    CandidateResult::NeedsReference(cost_bps) => ScreenCopyAnswer::NeedsReference { pair_id, flow_id, cost_bps },
                    CandidateResult::Unavailable => ScreenCopyAnswer::Unavailable { pair_id, flow_id },
                };
                if !matches!(result, CandidateResult::Measured(true)) {
                    let (_, room, _, _, _) = proposed[&(pair_id, flow_id)];
                    self.limited_rooms.entry((room.to_owned(), ForwardingKind::Screen)).or_default();
                }
                (pending.check_id.unwrap(), answer)
            }
            Some(ScreenCheck::ReferenceReady(pending, fits)) => {
                let check_id = pending.check_id;
                self.screen_check = Some(ScreenCheck::ReferenceReported(check_id));
                (check_id, ScreenCopyAnswer::Reference { fits })
            }
            _ => return Vec::new(),
        };
        vec![Command::ScreenCopyChecked { check_id, answer }]
    }

    fn screen_admission(
        &mut self,
        personal_limit: Option<u32>,
        snapshot: &mut Snapshot,
        current: bool,
        local_pending: bool,
    ) -> Vec<Command> {
        let mut proposed = BTreeMap::new();
        for pair in &snapshot.pairs {
            for flow in pair.outgoing.iter().filter(|flow| {
                !flow.presentation && !snapshot.linked_outputs.local_media.contains(&flow.id)
            }) {
                let Some(publication) = snapshot.publications.iter()
                    .find(|p| p.id == flow.publication_id && p.kind == Kind::Screen) else { continue };
                let contributes = media_is_contribution(
                    flow.input_flow_id, flow.presentation, flow.id, &snapshot.linked_outputs);
                let manual = if self.service && contributes {
                    // The service may carry a private publication without a readable room.
                    personal_limit.is_some()
                } else {
                    let Some(room) = snapshot.channel.rooms.iter().find(|r| r.id == publication.room_id)
                        else { continue };
                    manual_screen_copy(publication, contributes, personal_limit, room.relay_capacity)
                };
                proposed.insert((pair.id, flow.id), (publication.id, publication.room_id.as_str(), manual, publication.paused, contributes));
            }
        }
        if let Some(shared) = snapshot.linked_forwarding.as_ref()
            .filter(|_| personal_limit.is_none()).and_then(|group| group.screen.as_ref())
        {
            let commands = self.apply_linked_screen(shared, &proposed, current, local_pending);
            self.retain_screen_copies(&mut snapshot.pairs, &proposed);
            return commands;
        }
        self.reported_candidate = None;
        self.screen_check = self.screen_check.filter(|check| {
            matches!(check, ScreenCheck::Candidate(pending, _) if pending.check_id.is_none())
        });
        let previously_used = self.screen_copies.len();
        self.screen_copies.retain(|key| proposed.contains_key(key));
        // A paused screen sends nothing to measure and its room takes no capacity report:
        // it holds neither a check nor a refusal until it resumes.
        let paused = |key: &(Uuid, Uuid)| proposed.get(key).is_some_and(|request| request.3);
        self.previous_standalone_extra = self.previous_standalone_extra.filter(|id| self.screen_copies.iter().any(|(_, flow)| flow == id));
        // Keep the grant across pause, but require RTP proof only while that copy can send.
        let previous = |budget: &Self| budget.previous_standalone_extra.filter(|id| {
            budget.screen_copies.iter().any(|key| key.1 == *id && !paused(key))
        });
        if current {
            self.screen_copies.extend(proposed.iter().filter_map(|(&key, (_, _, manual, _, contributes))| {
                (*manual && (!local_pending || !*contributes)).then_some(key)
            }));
        }
        let mut commands = Vec::new();
        if current && !local_pending && self.screen_copies.len() < previously_used {
            self.limited_rooms.retain(|(room, kind), _| {
                if *kind == ForwardingKind::Screen {
                    commands.push(Command::ForwardingAvailable { room_id: room.clone(), kind: Some(*kind) });
                    return false;
                }
                true
            });
        }
        if let Some(ScreenCheck::Candidate(pending, result)) = self.screen_check {
            let key = (pending.pair_id, pending.flow_id);
            if !current || local_pending || !proposed.contains_key(&key) || paused(&key) || self.screen_copies.contains(&key) {
                self.screen_check = None;
            } else if pending.previous_flow_id != previous(self) {
                let pending = PendingScreenCopy { previous_flow_id: previous(self), ..pending };
                self.screen_check = Some(ScreenCheck::Candidate(pending, None));
            } else if let Some(CandidateResult::Measured(fits)) = result {
                self.screen_check = None;
                if fits || self.screen_copies.len() < AUTO_SCREEN_STARTUP_COPIES {
                    self.screen_copies.insert(key);
                    self.previous_standalone_extra = Some(key.1);
                } else {
                    self.declined_screen.insert(key);
                    let (_, room, _, _, _) = proposed[&key];
                    self.limited_rooms.entry((room.to_owned(), ForwardingKind::Screen)).or_default();
                    commands.push(Command::FlowState { pair_id: key.0, flow_id: key.1, state: FlowState::CapacityUnavailable });
                }
            }
        }
        if current && !local_pending {
            // Resuming an existing copy keeps its grant. A new paused copy
            // has no traffic and must not take a live screen's startup slot.
            for (&key, &(publication_id, _, _, paused, _)) in &proposed {
                if paused || self.screen_copies.contains(&key) || self.declined_screen.contains(&key) {
                    continue;
                }
                if self.screen_copies.len() < AUTO_SCREEN_STARTUP_COPIES {
                    self.screen_copies.insert(key);
                    if matches!(self.screen_check, Some(ScreenCheck::Candidate(pending, _))
                        if (pending.pair_id, pending.flow_id) == key)
                    {
                        self.screen_check = None;
                    }
                } else if self.screen_check.is_none() {
                    let pending = PendingScreenCopy {
                        pair_id: key.0, flow_id: key.1, publication_id, previous_flow_id: previous(self), check_id: None,
                    };
                    self.screen_check = Some(ScreenCheck::Candidate(pending, None));
                }
            }
        }
        self.retain_screen_copies(&mut snapshot.pairs, &proposed);
        commands
    }

    fn retain_screen_copies(&self, pairs: &mut [crate::wire::PairInfo], proposed: &BTreeMap<(Uuid, Uuid), (Uuid, &str, bool, bool, bool)>) {
        for pair in pairs {
            pair.outgoing.retain(|flow| {
                let key = (pair.id, flow.id);
                !proposed.contains_key(&key) || self.screen_copies.contains(&key)
            });
        }
    }


}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn linked_screen_check_state_rejects_stale_replies_and_keeps_delegated_candidate_receipt() {
        use crate::wire::LinkedScreenAdmission;
        let id = Uuid::from_u128;
        let proposals = [
            ((id(1), id(2)), (id(3), "room", false, false, true)),
            ((id(4), id(5)), (id(3), "room", false, false, true)),
        ].into();
        let mut budget = ForwardingBudget::default();
        let first = ScreenCopyCheck::Candidate { check_id: id(6), flow_id: id(2) };
        let mut snapshot = LinkedScreenAdmission { checking: Some(first), ..Default::default() };
        assert!(budget.apply_linked_screen(&snapshot, &proposals, true, false).is_empty());
        let candidate = budget.pending_screen_copy().unwrap();
        assert!(budget.resolve_screen_copy_without_reference(candidate, Some(50)));
        assert!(!budget.resolve_screen_copy(candidate, true));
        assert!(matches!(budget.apply_linked_screen(&snapshot, &proposals, true, false).as_slice(), [
            Command::ScreenCopyChecked { answer: ScreenCopyAnswer::NeedsReference { cost_bps: 50, .. }, .. }
        ]));
        assert!(budget.apply_linked_screen(&snapshot, &proposals, true, false).is_empty());
        assert!(budget.pending_screen_copy().is_none());

        snapshot.checking = Some(ScreenCopyCheck::Reference { check_id: id(7), cost_bps: 60 });
        budget.apply_linked_screen(&snapshot, &proposals, true, false);
        let reference = budget.pending_screen_reference().unwrap();
        assert!(budget.resolve_screen_reference(reference, None));
        assert!(matches!(budget.apply_linked_screen(&snapshot, &proposals, true, false).as_slice(), [
            Command::ScreenCopyChecked { answer: ScreenCopyAnswer::Reference { fits: None }, .. }
        ]));
        assert!(budget.apply_linked_screen(&snapshot, &proposals, true, false).is_empty());
        assert!(!budget.resolve_screen_reference(reference, Some(true)));

        snapshot.granted.insert(candidate.flow_id);
        snapshot.checking = None;
        assert!(budget.apply_linked_screen(&snapshot, &proposals, false, true).is_empty());
        assert!(budget.pending_screen_copy().is_none());
        assert!(!budget.screen_copies.contains(&(candidate.pair_id, candidate.flow_id)));
        snapshot.checking = Some(ScreenCopyCheck::Candidate { check_id: id(8), flow_id: id(5) });
        budget.apply_linked_screen(&snapshot, &proposals, true, false);
        let next = budget.pending_screen_copy().unwrap();
        assert_eq!(next.previous_flow_id, None, "the Domain sequences linked copies");
        assert_eq!(budget.previous_standalone_extra, Some(candidate.flow_id),
            "a linked grant still supplies the local proof requirement on unlink");
        assert!(!budget.resolve_screen_copy(candidate, true));
        assert!(budget.resolve_screen_copy(next, true));
        budget.reconnected();
        assert!(budget.pending_screen_copy().is_none());
        assert!(budget.pending_screen_reference().is_none());
        assert!(budget.reported_candidate.is_none());
    }

    fn four_copies() -> crate::wire::Snapshot {
        use crate::wire::{FlowBinding, PairInfo, PublicationInfo};
        let id = Uuid::from_u128;
        let mut state = crate::channel::Channel::new("owner".into(), vec![]).snapshot(id(1));
        state.publications.push(PublicationInfo {
            screen: None, id: id(2), room_id: "r".into(), session_id: id(1), user_id: id(1),
            kind: Kind::Screen, paused: false, audience: vec![], video_settings: None,
        });
        state.pairs.extend((0..4).map(|offset| PairInfo {
            id: id(10 + offset), peer_id: id(20 + offset), udp_preparation: None,
            can_receive_large_h264: false,
            can_receive_video_layers: false, rooms: vec!["r".into()], incoming: vec![],
            outgoing: vec![FlowBinding {
                id: id(30 + offset), publication_id: id(2), input_flow_id: None,
                selected: true, presentation: false,
            }],
        }));
        let host = crate::room::RoomRuntime::new(crate::RoomState::new(
            "r".into(), "Room".into(), Default::default(), id(1),
            crate::wire::RoomAccess::Public, false, None,
        ).unwrap());
        state.channel.rooms.push(host.snapshot(crate::identity::Member { user_id: id(1) }, id(1)).unwrap().room);
        state
    }

    fn four_screens() -> crate::wire::Snapshot {
        let mut state = four_copies();
        for i in 1..4 {
            let mut other = state.publications[0].clone();
            other.id = Uuid::from_u128(2 + i as u128);
            state.pairs[i].outgoing[0].publication_id = other.id;
            state.publications.push(other);
        }
        state
    }

    #[test]
    fn paused_requests_do_not_take_auto_startup_slots_before_their_first_grant() {
        let mut state = four_screens();
        let mut budget = ForwardingBudget::default();
        state.publications[0].paused = true;
        state.publications[1].paused = true;
        for size in 1..=4 {
            let mut next = state.clone();
            next.pairs.truncate(size);
            assert!(budget.apply(None, &mut next).is_empty());
            let sent: Vec<_> = next.pairs.iter().flat_map(|p| &p.outgoing).map(|f| f.id).collect();
            let expected: Vec<_> = state.pairs.iter().take(size).skip(2).map(|p| p.outgoing[0].id).collect();
            assert_eq!(sent, expected);
            assert!(budget.pending_screen_copy().is_none());
        }
        state.publications[0].paused = false;
        state.publications[1].paused = false;
        let mut resumed = state.clone();
        assert!(budget.apply(None, &mut resumed).is_empty());
        assert_eq!(resumed.pairs.iter().flat_map(|p| &p.outgoing).count(), 2);
        let first = budget.pending_screen_copy().unwrap();
        assert_eq!(first.flow_id, Uuid::from_u128(30));
        assert!(budget.resolve_screen_copy(first, false));
        assert_eq!(budget.apply(None, &mut state.clone()).len(), 1);
        assert_eq!(budget.pending_screen_copy().unwrap().flow_id, Uuid::from_u128(31));
    }

    #[test]
    fn granted_paused_copies_still_reserve_their_slots_on_resume() {
        let mut state = four_screens();
        let mut budget = ForwardingBudget::default();
        let mut first = state.clone();
        first.pairs.truncate(2);
        assert!(budget.apply(None, &mut first).is_empty());
        state.publications[0].paused = true;
        state.publications[1].paused = true;
        assert!(budget.apply(None, &mut state.clone()).is_empty());
        let check = budget.pending_screen_copy().unwrap();
        assert_eq!(check.flow_id, Uuid::from_u128(32));
        assert!(budget.resolve_screen_copy(check, false));
        assert_eq!(budget.apply(None, &mut state.clone()).len(), 1);
        assert_eq!(budget.pending_screen_copy().unwrap().flow_id, Uuid::from_u128(33));
        state.publications[0].paused = false;
        state.publications[1].paused = false;
        budget.apply(None, &mut state);
        let sent: Vec<_> = state.pairs.iter().flat_map(|p| &p.outgoing).map(|f| f.id).collect();
        assert_eq!(sent, [Uuid::from_u128(30), Uuid::from_u128(31)]);
    }

    #[test]
    fn a_paused_extra_is_not_a_send_proof_for_another_live_screen() {
        let id = Uuid::from_u128;
        let mut state = four_copies();
        let mut budget = ForwardingBudget::default();
        let mut other = state.publications[0].clone();
        other.id = id(3);
        state.publications.push(other);
        state.pairs[2].outgoing[0].publication_id = id(3);
        assert!(budget.apply(None, &mut state.clone()).is_empty());
        let third = budget.pending_screen_copy().unwrap();
        assert!(budget.resolve_screen_copy(third, true));
        assert!(budget.apply(None, &mut state.clone()).is_empty());
        let active = budget.pending_screen_copy().unwrap();
        assert_eq!(active.previous_flow_id, Some(third.flow_id));
        let rates = SenderRates {
            paths: [(id(10), PathRate { available_bps: Some(300), sent_bps: Some(100) })].into(),
            outputs: [(id(30), 100)].into(),
            sent_outputs: [id(30), id(31)].into(),
            ..Default::default()
        };
        assert_eq!(rates.screen_copy_fits(&state, active, id(10)), None);
        state.publications[1].paused = true;
        assert!(budget.apply(None, &mut state.clone()).is_empty());
        let paused = budget.pending_screen_copy().unwrap();
        assert_eq!(rates.screen_copy_fits(&state, paused, id(10)), Some(true));
        assert!(!budget.resolve_screen_copy(active, false));
        state.publications[1].paused = false;
        assert!(budget.apply(None, &mut state.clone()).is_empty());
        assert!(!budget.resolve_screen_copy(paused, true));
        assert_eq!(budget.pending_screen_copy(), Some(active));
    }

    #[test]
    fn a_linked_screen_check_supersedes_a_standalone_refusal() {
        use crate::wire::{LinkedForwarding, LinkedScreenAdmission};
        let id = Uuid::from_u128;
        let mut state = four_copies();
        state.pairs.truncate(3);
        let mut budget = ForwardingBudget::default();
        budget.apply(None, &mut state.clone());
        let old = budget.pending_screen_copy().unwrap();
        assert!(budget.resolve_screen_copy(old, false));
        assert!(matches!(budget.apply(None, &mut state.clone()).as_slice(),
            [Command::FlowState { state: FlowState::CapacityUnavailable, .. }]));

        // An App now owns admission, including the check on the unchanged third output.
        let check_id = id(91);
        state.linked_forwarding = Some(LinkedForwarding {
            app_session_id: id(4), limit_seq: 0, limit: None, admitted: BTreeSet::new(),
            group_admitted: BTreeSet::new(), group_selected: BTreeSet::new(), wake: BTreeMap::new(),
            screen: Some(LinkedScreenAdmission {
                granted: [id(30), id(31)].into(),
                checking: Some(ScreenCopyCheck::Candidate { flow_id: old.flow_id, check_id }),
            }),
        });
        let mut checking = state.clone();
        budget.apply(None, &mut checking);
        assert!(checking.pairs[2].outgoing.is_empty());
        let next = budget.pending_screen_copy().expect("the group still needs its own check");
        assert_eq!(next.check_id, Some(check_id));
        assert!(!budget.resolve_screen_copy(old, true));
        assert!(budget.resolve_screen_copy(next, true));
        assert!(matches!(budget.apply(None, &mut state.clone()).as_slice(),
            [Command::ScreenCopyChecked { check_id: check, .. }] if *check == check_id));
        let group = state.linked_forwarding.as_mut().unwrap().screen.as_mut().unwrap();
        group.checking = None;
        group.granted.insert(next.flow_id);
        budget.apply(None, &mut state);
        assert_eq!(state.pairs[2].outgoing[0].id, old.flow_id);
    }

    #[test]
    fn unlink_before_linked_extra_media_preserves_standalone_send_proof() {
        use crate::wire::{FlowBinding, LinkedForwarding, LinkedScreenAdmission, PairInfo, PublicationInfo};
        let id = Uuid::from_u128;
        let mut state = crate::channel::Channel::new("owner".into(), vec![]).snapshot(id(1));
        state.publications.push(PublicationInfo {
            screen: None, id: id(2), room_id: "r".into(), session_id: id(1), user_id: id(1),
            kind: Kind::Screen, paused: false, audience: vec![], video_settings: None,
        });
        state.pairs.extend((0..4).map(|offset| PairInfo {
            id: id(10 + offset), peer_id: id(20 + offset), udp_preparation: None,
            can_receive_large_h264: false,
            can_receive_video_layers: false, rooms: vec!["r".into()], incoming: vec![],
            outgoing: vec![FlowBinding {
                id: id(30 + offset), publication_id: id(2), input_flow_id: None,
                selected: true, presentation: false,
            }],
        }));
        state.linked_forwarding = Some(LinkedForwarding {
            app_session_id: id(3), limit_seq: 0, limit: None, admitted: BTreeSet::new(),
            group_admitted: BTreeSet::new(), group_selected: BTreeSet::new(), wake: BTreeMap::new(),
            screen: Some(LinkedScreenAdmission {
                granted: [id(30), id(31)].into(),
                checking: Some(ScreenCopyCheck::Candidate { flow_id: id(32), check_id: id(4) }),
            }),
        });
        let mut budget = ForwardingBudget::default();
        let host = crate::room::RoomRuntime::new(crate::RoomState::new(
            "r".into(), "Room".into(), Default::default(), id(1),
            crate::wire::RoomAccess::Public, false, None,
        ).unwrap());
        state.channel.rooms.push(host.snapshot(crate::identity::Member { user_id: id(1) }, id(1)).unwrap().room);

        assert!(budget.apply(None, &mut state.clone()).is_empty());
        let third = budget.pending_screen_copy().unwrap();
        assert_eq!(third.flow_id, id(32));
        assert!(budget.resolve_screen_copy(third, true));
        assert!(matches!(budget.apply(None, &mut state.clone()).as_slice(), [Command::ScreenCopyChecked { .. }]));
        let granted = state.linked_forwarding.as_mut().unwrap().screen.as_mut().unwrap();
        granted.granted.insert(third.flow_id);
        granted.checking = None;
        let mut sending = state.clone();
        assert!(budget.apply(None, &mut sending).is_empty());
        assert_eq!(sending.pairs.iter().map(|p| p.outgoing.len()).sum::<usize>(), 3);
        assert!(budget.pending_screen_copy().is_none());

        // The linked grant has reached this runtime but its first RTP has not.
        // On unlink the room still proposes the same copies.
        state.linked_forwarding = None;
        let mut standalone = state.clone();
        assert!(budget.apply(None, &mut standalone).is_empty());
        let fourth = budget.pending_screen_copy().unwrap();
        assert_eq!(fourth.flow_id, id(33));
        assert_eq!(fourth.previous_flow_id, Some(third.flow_id));
        let mut rates = SenderRates {
            paths: [(id(10), PathRate { available_bps: Some(300), sent_bps: Some(100) })].into(),
            outputs: [(id(30), 100)].into(),
            sent_outputs: [id(30)].into(),
            ..Default::default()
        };
        assert_eq!(rates.screen_copy_fits(&state, fourth, id(10)), None);
        rates.sent_outputs.insert(third.flow_id);
        assert_eq!(rates.screen_copy_fits(&state, fourth, id(10)), Some(true));
    }

    #[test]
    fn own_watch_source_and_local_receipt_survive_off() {
        use crate::{
            wire::WatchBytePlan,
            wire::{WatchByteSource, WatchFormat},
        };
        let id = Uuid::from_u128;
        let mut snapshot = crate::channel::Channel::new("owner".into(), vec![]).snapshot(id(1));
        let mut plan = WatchBytePlan {
            room_id: "r".into(),
            activity_id: id(3),
            source: WatchByteSource {
                session_id: id(1),
                resource_id: id(4),
                format: WatchFormat::File,
            },
            upstream: None,
            downstream: vec![id(5)],
            receiving: false,
        };
        snapshot.watch_bytes.push(plan.clone());
        plan.upstream = Some(id(6));
        plan.receiving = true;
        snapshot.watch_bytes.push(plan);
        ForwardingBudget::default().apply(Some(0), &mut snapshot);
        assert_eq!(snapshot.watch_bytes[0].downstream, vec![id(5)]);
        assert!(snapshot.watch_bytes[1].downstream.is_empty());
        assert!(snapshot.watch_bytes[1].receiving);
    }
    #[test]
    fn off_refuses_only_the_relayed_flow_and_keeps_its_shared_pair() {
        use crate::wire::{FlowBinding, PairInfo, PublicationInfo};
        let id = Uuid::from_u128;
        let mut raw = crate::channel::Channel::new("owner".into(), vec![]).snapshot(id(1));
        raw.publications.push(PublicationInfo {
            screen: None,
            id: id(3),
            room_id: "r".into(),
            session_id: id(2),
            user_id: id(2),
            kind: Kind::Voice,
            paused: false,
            audience: vec![],
            video_settings: None,
        });
        let own = FlowBinding {
            id: id(5),
            publication_id: id(4),
            input_flow_id: None,
            presentation: false,
            selected: true,
        };
        let relay = FlowBinding {
            id: id(6),
            publication_id: id(3),
            input_flow_id: Some(id(7)),
            presentation: false,
            selected: false,
        };
        raw.pairs.push(PairInfo {
            id: id(8),
            udp_preparation: None,
            peer_id: id(9),
            can_receive_large_h264: false,
            can_receive_video_layers: false,
            rooms: vec!["r".into()],
            outgoing: vec![own, relay],
            incoming: vec![],
        });
        let mut budget = ForwardingBudget::default();
        let mut filtered = raw.clone();
        let reports = budget.apply(Some(0), &mut filtered);
        assert!(
            matches!(reports.as_slice(), [Command::FlowState {pair_id, flow_id, state:FlowState::Failed}] if *pair_id == id(8) && *flow_id == relay.id)
        );
        assert_eq!(filtered.pairs[0].outgoing, vec![own]);
        assert!(budget
            .apply(Some(0), &mut raw.clone())
            .is_empty());
        let mut absent = raw.clone();
        absent.pairs[0].outgoing = vec![own];
        assert!(budget.apply(Some(0), &mut absent).is_empty());
        assert!(
            matches!(budget.apply(Some(1),&mut absent).as_slice(),[Command::ForwardingAvailable{room_id,kind:None}] if room_id=="r")
        );
        assert_eq!(absent.pairs[0].outgoing, vec![own]);
        assert!(budget.apply(Some(1), &mut raw).is_empty());
        assert_eq!(raw.pairs[0].outgoing, vec![own, relay]);
    }
    #[test]
    fn a_freed_voice_slot_only_wakes_visible_rooms_waiting_for_voice() {
        let id = Uuid::from_u128;
        let mut budget = ForwardingBudget::default();
        budget.previous_limit = Some(1);
        budget.admitted.insert((ForwardingKind::Voice, id(2)));
        budget.limited_rooms.extend([
            (("active".into(), ForwardingKind::File), BTreeSet::new()),
            (("active".into(), ForwardingKind::Voice), BTreeSet::new()),
            (("purged".into(), ForwardingKind::Voice), BTreeSet::new()),
        ]);
        let mut raw = crate::channel::Channel::new("owner".into(), vec![]).snapshot(id(1));
        raw.pairs.push(crate::wire::PairInfo {
            id: id(4),
            peer_id: id(2),
            rooms: vec!["active".into()],
            outgoing: vec![],
            incoming: vec![],
            udp_preparation: None,
            can_receive_large_h264: false,
            can_receive_video_layers: false,
        });
        let wakes = budget.apply(Some(1), &mut raw);
        assert!(
            matches!(wakes.as_slice(),[Command::ForwardingAvailable{room_id,kind:Some(ForwardingKind::Voice)}] if room_id=="active")
        );
        assert_eq!(
            budget.limited_rooms,
            BTreeMap::from([(("active".into(), ForwardingKind::File), BTreeSet::new())])
        );
        assert!(budget.apply(Some(1), &mut raw).is_empty());
    }
    #[test]
    fn lowering_limit_keeps_selected_screen_forwarding_on_a_shared_pair() {
        use crate::wire::{FlowBinding, PairInfo, PublicationInfo};
        let id = Uuid::from_u128;
        for (selected_peer, preparing_peer) in [(id(9), id(8)), (id(8), id(9))] {
            let mut snapshot = crate::channel::Channel::new("owner".into(), vec![]).snapshot(id(1));
            let publication = |n, kind| PublicationInfo {
                id: id(n), session_id: id(2), user_id: id(2), room_id: "r".into(),
                kind, screen: None, paused: false, audience: vec![], video_settings: None,
            };
            snapshot.publications = vec![
                publication(10, Kind::Screen), publication(11, Kind::Screen),
                publication(12, Kind::Voice),
            ];
            let flow = |n, publication, selected| FlowBinding {
                id: id(n), publication_id: id(publication), input_flow_id: Some(id(publication + 100)),
                selected, presentation: false,
            };
            let selected = flow(20, 10, true);
            let shared_preparation = flow(21, 11, false);
            let competing = flow(22, 10, false);
            let voice = flow(23, 12, true);
            let pair = |n, peer_id, outgoing| PairInfo {
                id: id(n), peer_id, outgoing, rooms: vec!["r".into()], incoming: vec![],
                udp_preparation: None, can_receive_large_h264: false, can_receive_video_layers: false,
            };
            snapshot.pairs = vec![
                pair(30, selected_peer, vec![selected, shared_preparation]),
                pair(31, preparing_peer, vec![competing, voice]),
            ];
            snapshot.files.push(crate::file_room::FilePlan {
                author_id: id(2), room_id: "r".into(), message_seq: 1, source_id: Some(id(2)),
                upstream: Some(id(2)), downstream: vec![preparing_peer], receiving: false,
                attachment: crate::attachment::AttachmentDescriptor {
                    id: id(40), name: "fixture".into(), size: 1,
                    media_type: "application/octet-stream".into(), sha256: "0".repeat(64),
                },
            });

            let mut budget = ForwardingBudget::default();
            assert!(budget.apply(Some(2), &mut snapshot).is_empty());
            let commands = budget.apply(Some(1), &mut snapshot);
            assert_eq!(snapshot.pairs[0].outgoing, [selected, shared_preparation]);
            assert_eq!(snapshot.pairs[1].outgoing, [voice]);
            assert_eq!(snapshot.files[0].downstream, [preparing_peer]);
            assert!(matches!(commands.as_slice(),
                [Command::FlowState {pair_id, flow_id, state: FlowState::Failed}]
                if *pair_id == id(31) && *flow_id == competing.id));
        }
    }
    #[test]
    fn first_finite_limit_keeps_selected_delivery_before_preparation() {
        let selected = (ForwardingKind::Screen, Uuid::from_u128(2));
        let preparing = (ForwardingKind::Screen, Uuid::from_u128(1));
        assert_eq!(
            admit_slots(Some(1), &BTreeSet::new(), [preparing, selected].into(), &[selected].into()),
            [selected].into(),
        );
    }

    #[test]
    fn app_saved_limit_withdraws_old_grants_but_growth_waits_for_the_domain() {
        use crate::wire::{FlowBinding, LinkedForwarding, PairInfo, PublicationInfo};
        let id = Uuid::from_u128;
        let (app, user, peer, page, other) = (id(1), id(2), id(3), id(4), id(5));
        let mut raw = crate::channel::Channel::new("owner".into(), vec![]).snapshot(app);
        let publication = |n| PublicationInfo {
            id: id(n), session_id: if n == 10 { app } else { peer }, user_id: if n == 10 { user } else { peer },
            room_id: "r".into(), kind: Kind::Voice,
            screen: None, paused: false, audience: vec![], video_settings: None,
        };
        raw.publications = vec![publication(10), publication(11)];
        let own = FlowBinding { id: id(20), publication_id: id(10), input_flow_id: None, presentation: false, selected: true };
        let relay = FlowBinding { id: id(21), publication_id: id(11), input_flow_id: Some(id(30)), presentation: false, selected: true };
        raw.pairs.push(PairInfo { id: id(40), peer_id: peer, outgoing: vec![own, relay], incoming: vec![],
            rooms: vec!["r".into()], udp_preparation: None, can_receive_large_h264: false, can_receive_video_layers: false });
        let page_relay = FlowBinding { id: id(22), ..relay };
        let other_relay = FlowBinding { id: id(23), ..relay };
        raw.pairs.extend([
            PairInfo { id: id(41), peer_id: page, outgoing: vec![page_relay], incoming: vec![],
                rooms: vec!["r".into()], udp_preparation: None, can_receive_large_h264: false, can_receive_video_layers: false },
            PairInfo { id: id(42), peer_id: other, outgoing: vec![other_relay], incoming: vec![],
                rooms: vec!["r".into()], udp_preparation: None, can_receive_large_h264: false, can_receive_video_layers: false },
        ]);
        raw.linked_forwarding = Some(LinkedForwarding {
            app_session_id: app, limit_seq: 0, limit: Some(2), screen: None,
            admitted: [peer, page, other].map(|peer| (ForwardingKind::Voice, peer)).into(),
            group_admitted: [peer, other].map(|peer| (app, ForwardingKind::Voice, peer)).into(),
            group_selected: [peer, other].map(|peer| (ForwardingKind::Voice, peer)).into(),
            wake: Default::default(),
        });
        raw.recipient_owners = [(page, peer)].into();
        let mut budget = ForwardingBudget::default();
        let initial = LocalAppForwarding { app_session_id: app, limit: Some(2), seq: 0, min_valid_seq: 0, retained: None };
        budget.apply_linked(app, Some(2), Some(&initial), &mut raw.clone());
        let drop_to_one = LocalAppForwarding {
            app_session_id: app, limit: Some(1), seq: 1, min_valid_seq: 0,
            retained: shrink_retained(Some(1), None, raw.linked_forwarding.as_ref()),
        };
        let mut smaller = raw.clone();
        budget.apply_linked_retained(app, Some(1), Some(&drop_to_one), &mut smaller);
        assert_eq!(smaller.pairs[0].outgoing, [own, relay]);
        assert_eq!(smaller.pairs[1].outgoing, [page_relay]);
        assert!(smaller.pairs[2].outgoing.is_empty());
        let mut replayed = raw.clone();
        budget.apply_linked(app, Some(1), Some(&drop_to_one), &mut replayed);
        assert_eq!(replayed.pairs[0].outgoing, [own, relay]);
        assert_eq!(replayed.pairs[1].outgoing, [page_relay]);
        assert!(replayed.pairs[2].outgoing.is_empty());
        let shared = raw.linked_forwarding.as_mut().unwrap();
        shared.limit = Some(1);
        shared.limit_seq = 1;
        shared.admitted.remove(&(ForwardingKind::Voice, other));
        shared.group_admitted.remove(&(app, ForwardingKind::Voice, other));
        shared.group_selected.remove(&(ForwardingKind::Voice, other));
        let mut confirmed = raw.clone();
        budget.apply_linked(app, Some(1), Some(&drop_to_one), &mut confirmed);
        assert_eq!(confirmed.pairs[0].outgoing, [own, relay]);
        assert_eq!(confirmed.pairs[1].outgoing, [page_relay]);
        let off = LocalAppForwarding {
            app_session_id: app, limit: Some(0), seq: 2, min_valid_seq: 2,
            retained: shrink_retained(Some(0), None, raw.linked_forwarding.as_ref()),
        };
        let mut withdrawn = raw.clone();
        budget.apply_linked_retained(app, Some(0), Some(&off), &mut withdrawn);
        assert_eq!(withdrawn.pairs[0].outgoing, [own]);
        let mut replayed = raw.clone();
        budget.apply_linked(app, Some(0), Some(&off), &mut replayed);
        assert_eq!(replayed.pairs[0].outgoing, [own]);
        let shared = raw.linked_forwarding.as_mut().unwrap();
        shared.limit = Some(0);
        shared.limit_seq = 2;
        shared.admitted.clear();
        shared.group_admitted.clear();
        shared.group_selected.clear();
        let raise = LocalAppForwarding {
            app_session_id: app, limit: Some(1), seq: 3, min_valid_seq: 2,
            retained: shrink_retained(Some(1), None, raw.linked_forwarding.as_ref()),
        };
        let mut raised = raw.clone();
        assert!(budget.apply_linked(app, Some(1), Some(&raise), &mut raised).is_empty());
        assert_eq!(raised.pairs[0].outgoing, [own]);
        let shared = raw.linked_forwarding.as_mut().unwrap();
        shared.limit = Some(1);
        shared.limit_seq = 3;
        shared.admitted.extend([peer, page].map(|peer| (ForwardingKind::Voice, peer)));
        shared.group_admitted.insert((app, ForwardingKind::Voice, peer));
        let wake = budget.apply_linked(app, Some(1), Some(&raise), &mut raw);
        assert!(matches!(wake.as_slice(), [Command::ForwardingAvailable { room_id, kind: None }] if room_id == "r"));
        assert_eq!(raw.pairs[0].outgoing, [own, relay]);
        assert_eq!(raw.pairs[1].outgoing, [page_relay]);
    }

    #[test]
    fn stale_increase_after_off_does_not_revive_grants_or_wake_before_domain_confirms() {
        use crate::wire::{FlowBinding, LinkedForwarding, PairInfo, PublicationInfo};
        let id = Uuid::from_u128;
        let (app, user, p1, p2) = (id(1), id(2), id(3), id(4));
        let mut raw = crate::channel::Channel::new("owner".into(), vec![]).snapshot(app);
        raw.publications = vec![
            PublicationInfo {
                id: id(10), session_id: app, user_id: user, room_id: "r".into(), kind: Kind::Voice,
                screen: None, paused: false, audience: vec![], video_settings: None,
            },
            PublicationInfo {
                id: id(11), session_id: p1, user_id: p1, room_id: "r".into(), kind: Kind::Voice,
                screen: None, paused: false, audience: vec![], video_settings: None,
            },
        ];
        let own = FlowBinding { id: id(20), publication_id: id(10), input_flow_id: None, presentation: false, selected: true };
        let r1 = FlowBinding { id: id(21), publication_id: id(11), input_flow_id: Some(id(30)), presentation: false, selected: true };
        let r2 = FlowBinding { id: id(22), ..r1 };
        raw.pairs = vec![
            PairInfo { id: id(40), peer_id: p1, outgoing: vec![own, r1], incoming: vec![], rooms: vec!["r".into()], udp_preparation: None, can_receive_large_h264: false, can_receive_video_layers: false },
            PairInfo { id: id(41), peer_id: p2, outgoing: vec![r2], incoming: vec![], rooms: vec!["r".into()], udp_preparation: None, can_receive_large_h264: false, can_receive_video_layers: false },
        ];
        raw.linked_forwarding = Some(LinkedForwarding {
            app_session_id: app, limit_seq: 0, limit: Some(2), screen: None,
            admitted: [(ForwardingKind::Voice, p1), (ForwardingKind::Voice, p2)].into(),
            group_admitted: [(app, ForwardingKind::Voice, p1), (app, ForwardingKind::Voice, p2)].into(),
            group_selected: [(ForwardingKind::Voice, p1)].into(),
            wake: Default::default(),
        });

        for target in [Some(1), Some(2), None] {
            let mut budget = ForwardingBudget::default();
            assert!(budget.apply_linked(app, Some(2), None, &mut raw.clone()).is_empty());
            // Save Off (seq 1) while raw Domain snapshot still says limit 2 (seq 0).
            let off_retained = shrink_retained(Some(0), None, raw.linked_forwarding.as_ref());
            let off = LocalAppForwarding { app_session_id: app, limit: Some(0), seq: 1, min_valid_seq: 1, retained: off_retained.clone() };
            let mut at_off = raw.clone();
            let refused = budget.apply_linked(app, Some(0), Some(&off), &mut at_off);
            assert_eq!(at_off.pairs[0].outgoing, [own]);
            assert!(at_off.pairs[1].outgoing.is_empty());
            assert_eq!(refused.iter().filter(|c| matches!(c, Command::FlowState { state: FlowState::Failed, .. })).count(), 2);

            // Save target (1, 2, or Auto) at seq 2 BEFORE Domain confirms Off:
            // shrink-only retained stays empty, stale Domain 2 must NOT revive flows,
            // and NO premature ForwardingAvailable wake may fire.
            let raised_retained = shrink_retained(target, off_retained.as_ref(), raw.linked_forwarding.as_ref());
            assert_eq!(raised_retained, Some(BTreeSet::new()));
            let raised = LocalAppForwarding { app_session_id: app, limit: target, seq: 2, min_valid_seq: 1, retained: raised_retained };
            let mut stale = raw.clone();
            let stale_cmds = budget.apply_linked(app, target, Some(&raised), &mut stale);
            assert_eq!(stale.pairs[0].outgoing, [own], "stale snapshot revived flow for target {target:?}");
            assert!(stale.pairs[1].outgoing.is_empty(), "stale snapshot revived peer 2 for target {target:?}");
            assert!(!stale_cmds.iter().any(|c| matches!(c, Command::ForwardingAvailable { .. })),
                "premature wake fired before Domain confirmed seq 2 for target {target:?}");

            // Even intermediate Domain confirmation of Off (seq 1) with a wake bump must stay suppressed.
            let mut intermediate = raw.clone();
            let lf = intermediate.linked_forwarding.as_mut().unwrap();
            lf.limit = Some(0);
            lf.limit_seq = 1;
            lf.admitted.clear();
            lf.wake.insert(ForwardingKind::Voice, 1);
            let mid_cmds = budget.apply_linked(app, target, Some(&raised), &mut intermediate);
            assert!(!mid_cmds.iter().any(|c| matches!(c, Command::ForwardingAvailable { .. })),
                "intermediate Off ack prematurely woke rooms for target {target:?}");

            // Lagged sibling that only sees App-confirmed raised state against its old site
            // snapshot (limit_seq 0) STILL cannot reopen stale flows!
            let confirmed_app_view = LocalAppForwarding {
                app_session_id: app, limit: target, seq: 2, min_valid_seq: 1,
                retained: Some([(app, ForwardingKind::Voice, p1)].into()),
            };
            let mut lagged_sibling = raw.clone();
            let lag_cmds = budget.apply_linked(app, target, Some(&confirmed_app_view), &mut lagged_sibling);
            assert_eq!(lagged_sibling.pairs[0].outgoing, [own], "App-side ack alone reopened stale flow on lagged sibling");
            assert!(lagged_sibling.pairs[1].outgoing.is_empty());
            assert!(!lag_cmds.iter().any(|c| matches!(c, Command::ForwardingAvailable { .. })));

            // Authoritative Domain confirmation at seq 2 wakes rooms and admits Domain's grant.
            let mut confirmed = raw.clone();
            let lf = confirmed.linked_forwarding.as_mut().unwrap();
            lf.limit = target;
            lf.limit_seq = 2;
            if target == Some(1) {
                lf.admitted.remove(&(ForwardingKind::Voice, p2));
            }
            let wake = budget.apply_linked(app, target, Some(&confirmed_app_view), &mut confirmed);
            assert!(wake.iter().any(|c| matches!(c, Command::ForwardingAvailable { room_id, .. } if room_id == "r")),
                "confirmed seq 2 must wake refused room for target {target:?}");
            assert_eq!(confirmed.pairs[0].outgoing, [own, r1]);
            assert_eq!(confirmed.pairs[1].outgoing.len(), usize::from(target != Some(1)));
        }
    }

    #[test]
    fn coalesced_watch_missing_off_does_not_transfer_sender_authority() {
        use crate::wire::{FlowBinding, LinkedForwarding, PairInfo, PublicationInfo};
        let id = Uuid::from_u128;
        let (app, page, user, p1, p2) = (id(1), id(2), id(3), id(4), id(5));
        let mut page_raw = crate::channel::Channel::new("owner".into(), vec![]).snapshot(page);
        page_raw.publications = vec![
            PublicationInfo {
                id: id(10), session_id: page, user_id: user, room_id: "r".into(), kind: Kind::Voice,
                screen: None, paused: false, audience: vec![], video_settings: None,
            },
            PublicationInfo {
                id: id(11), session_id: p1, user_id: p1, room_id: "r".into(), kind: Kind::Voice,
                screen: None, paused: false, audience: vec![], video_settings: None,
            },
        ];
        let own = FlowBinding { id: id(20), publication_id: id(10), input_flow_id: None, presentation: false, selected: true };
        let r1 = FlowBinding { id: id(21), publication_id: id(11), input_flow_id: Some(id(30)), presentation: false, selected: true };
        let r2 = FlowBinding { id: id(22), ..r1 };
        page_raw.pairs = vec![
            PairInfo { id: id(40), peer_id: p1, outgoing: vec![own, r1], incoming: vec![], rooms: vec!["r".into()], udp_preparation: None, can_receive_large_h264: false, can_receive_video_layers: false },
            PairInfo { id: id(41), peer_id: p2, outgoing: vec![r2], incoming: vec![], rooms: vec!["r".into()], udp_preparation: None, can_receive_large_h264: false, can_receive_video_layers: false },
        ];
        page_raw.linked_forwarding = Some(LinkedForwarding {
            app_session_id: app, limit_seq: 0, limit: Some(2), screen: None,
            admitted: [(ForwardingKind::Voice, p1), (ForwardingKind::Voice, p2)].into(),
            group_admitted: BTreeSet::new(),
            group_selected: BTreeSet::new(),
            wake: Default::default(),
        });

        // Slow page P starts at seq 0 authorizing P -> {p1, p2}, never sees seq 1 (Off),
        // then sees coalesced seq 2 (both finite 2 and Auto) where Domain handed {p1, p2} to App.
        for target in [Some(2), None] {
            let mut slow_page = ForwardingBudget::default();
            assert!(slow_page.apply_linked(page, None, None, &mut page_raw.clone()).is_empty());
            let app_handoff = LocalAppForwarding {
                app_session_id: app,
                limit: target,
                seq: 2,
                min_valid_seq: 1,
                retained: Some([(app, ForwardingKind::Voice, p1), (app, ForwardingKind::Voice, p2)].into()),
            };
            let mut stale = page_raw.clone();
            slow_page.apply_linked_retained(page, None, Some(&app_handoff), &mut stale);
            assert_eq!(stale.pairs[0].outgoing, [own], "slow page P kept withdrawn send after handoff to App for {target:?}");
            assert!(stale.pairs[1].outgoing.is_empty(), "slow page P kept withdrawn send to p2 after handoff to App for {target:?}");
        }

        // Partial same-recipient handoff: page P forwards two distinct voice publications X and Y
        // to the SAME receiver p1 (one logical voice slot), misses Off (seq 1) via coalesced update,
        // and receives seq 2 (limit 1, min_valid_seq 1) keeping X on P and moving Y to App.
        // Because (page, Voice, p1) is still present for X, P MUST still retire stale pre-Off sends
        // (both X and Y) while keeping own-source and approved internal carriage exempt until P
        // receives its own fresh seq 2 Domain projection.
        let pub_y = PublicationInfo {
            id: id(12), session_id: p2, user_id: p2, room_id: "r".into(), kind: Kind::Voice,
            screen: None, paused: false, audience: vec![], video_settings: None,
        };
        let flow_y = FlowBinding { id: id(23), publication_id: id(12), input_flow_id: Some(id(31)), presentation: false, selected: true };
        let internal = FlowBinding { id: id(24), publication_id: id(11), input_flow_id: Some(id(30)), presentation: false, selected: true };
        let mut two_pub_raw = page_raw.clone();
        two_pub_raw.publications.push(pub_y);
        two_pub_raw.linked_outputs.local_media.insert(internal.id);
        two_pub_raw.pairs[0].outgoing = vec![own, internal, r1, flow_y];

        let mut slow_partial = ForwardingBudget::default();
        assert!(slow_partial.apply_linked(page, None, None, &mut two_pub_raw.clone()).is_empty());

        // Ordinary positive reduction 2 -> 1 (seq 1, min_valid_seq 0) preserves both publications for
        // surviving recipient p1 and withdraws only p2.
        let ordinary_shrink = LocalAppForwarding {
            app_session_id: app,
            limit: Some(1),
            seq: 1,
            min_valid_seq: 0,
            retained: Some([(page, ForwardingKind::Voice, p1)].into()),
        };
        let mut ordinary = two_pub_raw.clone();
        slow_partial.apply_linked_retained(page, None, Some(&ordinary_shrink), &mut ordinary);
        assert_eq!(ordinary.pairs[0].outgoing, [own, internal, r1, flow_y]);
        assert!(ordinary.pairs[1].outgoing.is_empty());

        // Now test a fresh slow page that missed Off (seq 1) and receives coalesced seq 2
        // where Domain keeps X on P and moves Y to App: both stale third-party sends retire,
        // while own-source and internal carriage stay intact.
        let mut missed_off = ForwardingBudget::default();
        assert!(missed_off.apply_linked(page, None, None, &mut two_pub_raw.clone()).is_empty());
        let partial_handoff = LocalAppForwarding {
            app_session_id: app,
            limit: Some(1),
            seq: 2,
            min_valid_seq: 1,
            retained: Some([(page, ForwardingKind::Voice, p1), (app, ForwardingKind::Voice, p1)].into()),
        };
        let mut after_missed = two_pub_raw.clone();
        missed_off.apply_linked_retained(page, None, Some(&partial_handoff), &mut after_missed);
        assert_eq!(
            after_missed.pairs[0].outgoing,
            [own, internal],
            "slow page P must retire stale pre-Off publication Y even when (P, voice, p1) remains for X"
        );
        assert!(after_missed.pairs[1].outgoing.is_empty());

        // Once P receives its own fresh Domain snapshot at seq 2 (only X on P), P cleanly resumes X only.
        let mut fresh_seq2 = two_pub_raw.clone();
        fresh_seq2.pairs[0].outgoing = vec![own, internal, r1];
        fresh_seq2.pairs[1].outgoing.clear();
        let lf = fresh_seq2.linked_forwarding.as_mut().unwrap();
        lf.limit = Some(1);
        lf.limit_seq = 2;
        lf.admitted = [(ForwardingKind::Voice, p1)].into();
        missed_off.apply_linked(page, None, Some(&partial_handoff), &mut fresh_seq2);
        assert_eq!(fresh_seq2.pairs[0].outgoing, [own, internal, r1]);
    }

    #[test]
    fn initial_app_projection_lag_conservatively_bounds_linked_pages() {
        use crate::wire::{FlowBinding, LinkedForwarding, PairInfo, PublicationInfo};
        let id = Uuid::from_u128;
        let (app, page, user, p1, p2) = (id(1), id(2), id(3), id(4), id(5));
        let mut page_raw = crate::channel::Channel::new("owner".into(), vec![]).snapshot(page);
        page_raw.publications = vec![
            PublicationInfo {
                id: id(10), session_id: page, user_id: user, room_id: "r".into(), kind: Kind::Voice,
                screen: None, paused: false, audience: vec![], video_settings: None,
            },
            PublicationInfo {
                id: id(11), session_id: p1, user_id: p1, room_id: "r".into(), kind: Kind::Voice,
                screen: None, paused: false, audience: vec![], video_settings: None,
            },
        ];
        let own = FlowBinding { id: id(20), publication_id: id(10), input_flow_id: None, presentation: false, selected: true };
        let r1 = FlowBinding { id: id(21), publication_id: id(11), input_flow_id: Some(id(30)), presentation: false, selected: true };
        let r2 = FlowBinding { id: id(22), ..r1 };
        page_raw.pairs = vec![
            PairInfo { id: id(40), peer_id: p1, outgoing: vec![own, r1], incoming: vec![], rooms: vec!["r".into()], udp_preparation: None, can_receive_large_h264: false, can_receive_video_layers: false },
            PairInfo { id: id(41), peer_id: p2, outgoing: vec![r2], incoming: vec![], rooms: vec!["r".into()], udp_preparation: None, can_receive_large_h264: false, can_receive_video_layers: false },
        ];
        page_raw.linked_forwarding = Some(LinkedForwarding {
            app_session_id: app, limit_seq: 0, limit: Some(2), screen: None,
            admitted: [(ForwardingKind::Voice, p1), (ForwardingKind::Voice, p2)].into(),
            group_admitted: BTreeSet::new(),
            group_selected: BTreeSet::new(),
            wake: Default::default(),
        });

        let mut page_budget = ForwardingBudget::default();
        assert!(page_budget.apply_linked(page, None, None, &mut page_raw.clone()).is_empty());

        // App has no matching LinkedForwarding yet when saving limit 1.
        let retained = shrink_retained(Some(1), None, None);
        assert_eq!(retained, Some(BTreeSet::new()));
        let local = LocalAppForwarding { app_session_id: app, limit: Some(1), seq: 1, min_valid_seq: 0, retained };
        let mut bounded = page_raw.clone();
        page_budget.apply_linked(page, None, Some(&local), &mut bounded);
        assert_eq!(bounded.pairs[0].outgoing, [own], "page must not keep both third-party flows when App lacks group inventory");
        assert!(bounded.pairs[1].outgoing.is_empty());
    }

    #[test]
    fn auto_to_finite_preserves_physical_screen_grants_and_exemptions() {
        use crate::wire::{FlowBinding, LinkedForwarding, LinkedScreenAdmission, PairInfo, PublicationInfo};
        let id = Uuid::from_u128;
        let (app, user, source, r1, r2) = (id(1), id(2), id(3), id(4), id(5));
        let mut raw = crate::channel::Channel::new("owner".into(), vec![]).snapshot(app);
        let host = crate::room::RoomRuntime::new(crate::RoomState::new(
            "r".into(), "Room".into(), Default::default(), user,
            crate::wire::RoomAccess::Public, false, None,
        ).unwrap());
        raw.channel.rooms.push(host.snapshot(crate::identity::Member { user_id: user }, app).unwrap().room);
        let pub_own = PublicationInfo {
            id: id(10), session_id: app, user_id: user, room_id: "r".into(), kind: Kind::Screen,
            screen: None, paused: false, audience: vec![], video_settings: None,
        };
        let pub_a = PublicationInfo {
            id: id(11), session_id: source, user_id: source, room_id: "r".into(), kind: Kind::Screen,
            screen: None, paused: false, audience: vec![], video_settings: None,
        };
        let pub_b = PublicationInfo { id: id(12), ..pub_a.clone() };
        raw.publications = vec![pub_own, pub_a, pub_b];

        let own_flow = FlowBinding { id: id(20), publication_id: id(10), input_flow_id: None, presentation: false, selected: true };
        let internal_flow = FlowBinding { id: id(21), publication_id: id(11), input_flow_id: Some(id(90)), presentation: false, selected: true };
        let granted_r1 = FlowBinding { id: id(22), publication_id: id(11), input_flow_id: Some(id(90)), presentation: false, selected: true };
        // Second ungranted Auto screen copy to the SAME already-admitted logical recipient r1!
        let ungranted_r1 = FlowBinding { id: id(23), publication_id: id(12), input_flow_id: Some(id(91)), presentation: false, selected: false };
        let granted_r2 = FlowBinding { id: id(24), publication_id: id(11), input_flow_id: Some(id(90)), presentation: false, selected: false };

        raw.linked_outputs.local_media.insert(internal_flow.id);
        raw.pairs = vec![
            PairInfo { id: id(40), peer_id: r1, outgoing: vec![own_flow, internal_flow, granted_r1, ungranted_r1], incoming: vec![], rooms: vec!["r".into()], udp_preparation: None, can_receive_large_h264: false, can_receive_video_layers: false },
            PairInfo { id: id(41), peer_id: r2, outgoing: vec![granted_r2], incoming: vec![], rooms: vec!["r".into()], udp_preparation: None, can_receive_large_h264: false, can_receive_video_layers: false },
        ];
        raw.linked_forwarding = Some(LinkedForwarding {
            app_session_id: app, limit_seq: 0, limit: None,
            screen: Some(LinkedScreenAdmission {
                granted: [own_flow.id, granted_r1.id, granted_r2.id].into(),
                checking: Some(ScreenCopyCheck::Candidate { flow_id: ungranted_r1.id, check_id: id(99) }),
            }),
            admitted: BTreeSet::new(),
            group_admitted: [(app, ForwardingKind::Screen, r1), (app, ForwardingKind::Screen, r2)].into(),
            group_selected: [(ForwardingKind::Screen, r1)].into(),
            wake: Default::default(),
        });

        let mut budget = ForwardingBudget::default();
        let mut auto_state = raw.clone();
        assert!(budget.apply_linked(app, None, None, &mut auto_state).is_empty());
        assert_eq!(auto_state.pairs[0].outgoing, [own_flow, internal_flow, granted_r1]);
        assert_eq!(auto_state.pairs[1].outgoing, [granted_r2]);
        assert_eq!(budget.pending_screen_copy().map(|p| p.flow_id), Some(ungranted_r1.id));

        // Lower Auto -> 1 while Domain snapshot is still Auto (seq 0):
        // - r1 (selected) survives, r2 is withdrawn
        // - ungranted_r1 to r1 is NEVER promoted despite (Screen, r1) being retained
        // - own_flow (source original) and internal_flow (linked.local_media) survive
        // - pending Auto screen check is cleared while withdrawing
        let to_one = LocalAppForwarding {
            app_session_id: app, limit: Some(1), seq: 1, min_valid_seq: 0,
            retained: shrink_retained(Some(1), None, raw.linked_forwarding.as_ref()),
        };
        assert_eq!(to_one.retained, Some([(app, ForwardingKind::Screen, r1)].into()));
        let mut finite_pending = raw.clone();
        budget.apply_linked(app, Some(1), Some(&to_one), &mut finite_pending);
        assert_eq!(finite_pending.pairs[0].outgoing, [own_flow, internal_flow, granted_r1]);
        assert!(finite_pending.pairs[1].outgoing.is_empty());
        assert!(budget.pending_screen_copy().is_none());

        // Delayed old-setting Auto snapshot (limit_seq 0) promoting ungranted_r1 to granted
        // MUST NOT admit that second physical screen copy while Auto -> 1 is still pending,
        // while existing granted_r1, own_flow, and internal_flow stay intact.
        let mut delayed_grant = raw.clone();
        let screen = delayed_grant.linked_forwarding.as_mut().unwrap().screen.as_mut().unwrap();
        screen.granted.insert(ungranted_r1.id);
        screen.checking = None;
        budget.apply_linked(app, Some(1), Some(&to_one), &mut delayed_grant);
        assert_eq!(delayed_grant.pairs[0].outgoing, [own_flow, internal_flow, granted_r1],
            "delayed old-setting Auto grant must not admit a second physical screen copy during pending Auto -> 1");
        assert!(delayed_grant.pairs[1].outgoing.is_empty());

        // Lower further to Off (0): own_flow & internal_flow still survive, contributing copies stop.
        let to_off = LocalAppForwarding {
            app_session_id: app, limit: Some(0), seq: 2, min_valid_seq: 2,
            retained: shrink_retained(Some(0), to_one.retained.as_ref(), raw.linked_forwarding.as_ref()),
        };
        let mut off_pending = raw.clone();
        budget.apply_linked_retained(app, Some(0), Some(&to_off), &mut off_pending);
        assert_eq!(off_pending.pairs[0].outgoing, [own_flow, internal_flow]);
        assert!(off_pending.pairs[1].outgoing.is_empty());
    }

    #[test]
    fn competing_rooms_keep_one_slot_per_peer_and_kind() {
        use ForwardingKind::*;
        let x = Uuid::from_u128(2);
        let y = Uuid::from_u128(1);
        let mut budget = ForwardingBudget::default();
        let mut rooms = vec![(Screen, x), (Screen, x), (Voice, y), (File, y)];
        let initial = rooms.iter().copied().collect();
        let selected = BTreeSet::new();
        budget.admitted = admit_slots(Some(1), &budget.admitted, initial, &selected);
        assert_eq!(budget.admitted, [(Screen, x), (Voice, y), (File, y)].into());
        rooms.push((Screen, y));
        rooms.remove(0);
        budget.admitted = admit_slots(Some(1), &budget.admitted, rooms.iter().copied().collect(), &selected);
        assert!(!budget.admitted.contains(&(Screen, y)));
        rooms.remove(0);
        budget.admitted = admit_slots(Some(1), &budget.admitted, rooms.iter().copied().collect(), &selected);
        assert!(budget.admitted.contains(&(Screen, y)));
        budget.admitted = admit_slots(Some(0), &budget.admitted, rooms.iter().copied().collect(), &selected);
        assert!(budget.admitted.is_empty());
        budget.admitted = admit_slots(None, &budget.admitted, rooms.iter().copied().collect(), &selected);
        assert_eq!(budget.admitted, rooms.into_iter().collect());
    }
}
