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

pub(crate) type Slot = (ForwardingKind, Uuid);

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

pub(crate) fn file_contribution(plan: &crate::file_room::FilePlan, user: Uuid) -> Option<ByteBranchTarget> {
    let source_id = plan.source_id?;
    (plan.author_id != user || plan.upstream.is_some()).then_some(ByteBranchTarget::File {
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
        user_id: Uuid,
        snapshot: &mut Snapshot,
    ) -> Vec<Command> {
        self.apply_snapshot(limit, user_id, snapshot, true, None)
    }

    /// The App owns its saved setting. It may withdraw before the Domain
    /// confirms it, but may not expand a linked grant before that confirmation.
    pub fn apply_app(
        &mut self,
        limit: Option<u32>,
        session: Uuid,
        user_id: Uuid,
        snapshot: &mut Snapshot,
    ) -> Vec<Command> {
        self.apply_snapshot(limit, user_id, snapshot, true, Some(session))
    }

    /// While signaling is recovering, only withdraw from the existing grants.
    pub fn apply_retained(&mut self, limit: Option<u32>, user_id: Uuid, snapshot: &mut Snapshot) {
        self.apply_snapshot(limit, user_id, snapshot, false, None);
    }

    /// A locally lowered App limit can withdraw existing sends before its
    /// persisted setting can reach the Domain again.
    pub fn withdraw_to(&mut self, limit: Option<u32>, session: Uuid, user_id: Uuid, snapshot: &mut Snapshot) {
        self.apply_snapshot(limit, user_id, snapshot, false, Some(session));
    }

    fn apply_snapshot(
        &mut self,
        limit: Option<u32>,
        user_id: Uuid,
        snapshot: &mut Snapshot,
        current: bool,
        local_app: Option<Uuid>,
    ) -> Vec<Command> {
        self.limited_rooms.retain(|(room, _), _| {
            snapshot.channel.rooms.iter().any(|r| &r.id == room)
                || snapshot.pairs.iter().any(|p| p.rooms.contains(room))
                || snapshot.publications.iter().any(|p| &p.room_id == room)
                || snapshot.files.iter().any(|f| &f.room_id == room)
                || snapshot.watch_bytes.iter().any(|w| &w.room_id == room)
        });
        let shared = snapshot.linked_forwarding.as_ref();
        let local_withdrawal = shared.is_some_and(|decision| {
            local_app == Some(decision.app_session_id)
                && limit.is_some_and(|local| decision.limit.is_none_or(|remote| local < remote))
        });
        let limit = if local_withdrawal { limit } else { shared.map_or(limit, |decision| decision.limit) };
        let link = shared.map(|decision| (decision.app_session_id, decision.wake.clone()));
        let link_changed = self.previous_link.as_ref().map(|(app, _)| app) != link.as_ref().map(|(app, _)| app);
        let increased = self
            .previous_limit
            .is_some_and(|old| limit.is_none_or(|value| value > old));
        let lowering = limit.is_some_and(|new| self.previous_limit.is_none_or(|old| new < old));
        if current || lowering {
            self.previous_limit = limit;
        }
        let kinds: BTreeMap<_, _> = snapshot.publications.iter()
            .map(|p| (p.id, ForwardingKind::media(p.kind))).collect();
        let linked = &snapshot.linked_outputs;
        let media_contributes = |flow: &crate::wire::FlowBinding| {
            media_is_contribution(flow.input_flow_id, flow.presentation, flow.id, linked)
        };
        let mut requested = BTreeSet::new();
        let mut selected = BTreeSet::new();
        for pair in &snapshot.pairs {
            for flow in &pair.outgoing {
                if media_contributes(flow) {
                    if let Some(kind) = kinds.get(&flow.publication_id) {
                        let slot = (*kind, pair.peer_id);
                        requested.insert(slot);
                        if lowering && flow.selected {
                            selected.insert(slot);
                        }
                    }
                }
            }
        }
        for plan in &snapshot.files {
            if let Some(target) = file_contribution(plan, user_id) {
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
            if current && (increased || link_changed || shared_wake || merged || shared.is_none() && freed.contains(kind)) {
                wake.insert((room.clone(), if increased || link_changed { None } else { Some(*kind) }));
                false
            } else {
                true
            }
        });
        if current {
            self.previous_link = link;
        }

        if let Some(decision) = shared.filter(|decision| decision.limit.is_some()) {
            requested.retain(|slot| decision.admitted.contains(slot));
        }
        self.admitted = if local_withdrawal || shared.is_none() {
            admit_recipient_slots(limit, &self.admitted, requested, &selected, owners)
        } else {
            requested
        };
        let admitted = &self.admitted;
        let mut refused = BTreeSet::new();
        for pair in &mut snapshot.pairs {
            pair.outgoing.retain(|flow| {
                let allowed = !media_contributes(flow)
                    || kinds
                        .get(&flow.publication_id)
                        .is_some_and(|kind| admitted.contains(&(*kind, pair.peer_id)));
                if current && !allowed {
                    refused.insert((pair.id, flow.id));
                    if let Some(publication) = snapshot
                        .publications
                        .iter()
                        .find(|p| p.id == flow.publication_id)
                    {
                        self.limited_rooms
                            .entry((publication.room_id.clone(), kinds[&publication.id])).or_default().insert(pair.peer_id);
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
            if let Some(target) = file_contribution(plan, user_id) {
                plan.downstream.retain(|peer| allow(&plan.room_id, &target, *peer));
            }
        }
        let mut commands = self.screen_admission(limit, snapshot, current);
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
        proposed: &BTreeMap<(Uuid, Uuid), (Uuid, &str, bool, bool)>,
        current: bool,
    ) -> Vec<Command> {
        let allowed = |key: &(Uuid, Uuid)| {
            proposed.get(key).is_some_and(|request| request.2 || shared.granted.contains(&key.1))
        };
        self.screen_copies.retain(allowed);
        if current {
            self.screen_copies.extend(proposed.keys().filter(|key| allowed(key)).copied());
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
        let checking = shared.checking.filter(|_| current);
        self.screen_check = match checking {
            Some(ScreenCopyCheck::Candidate { flow_id: checking_flow, check_id }) => {
                proposed.iter().find_map(|(&(pair_id, flow_id), &(publication_id, _, manual, paused))| {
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
            None => None,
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
                    let (_, room, _, _) = proposed[&(pair_id, flow_id)];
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
                proposed.insert((pair.id, flow.id), (publication.id, publication.room_id.as_str(), manual, publication.paused));
            }
        }
        if let Some(shared) = snapshot.linked_forwarding.as_ref()
            .filter(|_| personal_limit.is_none()).and_then(|group| group.screen.as_ref())
        {
            let commands = self.apply_linked_screen(shared, &proposed, current);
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
        self.declined_screen.retain(|key| proposed.contains_key(key) && !paused(key));
        self.previous_standalone_extra = self.previous_standalone_extra.filter(|id| self.screen_copies.iter().any(|(_, flow)| flow == id));
        if current {
            self.screen_copies.extend(proposed.iter().filter_map(|(&key, (_, _, manual, _))| manual.then_some(key)));
        }
        let mut commands = Vec::new();
        if current && self.screen_copies.len() < previously_used {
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
            if !current || !proposed.contains_key(&key) || paused(&key) || self.screen_copies.contains(&key) {
                self.screen_check = None;
            } else if pending.previous_flow_id != self.previous_standalone_extra {
                let pending = PendingScreenCopy { previous_flow_id: self.previous_standalone_extra, ..pending };
                self.screen_check = Some(ScreenCheck::Candidate(pending, None));
            } else if let Some(CandidateResult::Measured(fits)) = result {
                self.screen_check = None;
                if fits || self.screen_copies.len() < AUTO_SCREEN_STARTUP_COPIES {
                    self.screen_copies.insert(key);
                    self.previous_standalone_extra = Some(key.1);
                } else {
                    self.declined_screen.insert(key);
                    let (_, room, _, _) = proposed[&key];
                    self.limited_rooms.entry((room.to_owned(), ForwardingKind::Screen)).or_default();
                    commands.push(Command::FlowState { pair_id: key.0, flow_id: key.1, state: FlowState::CapacityUnavailable });
                }
            }
        }
        if current {
            for (&key, &(publication_id, _, _, _)) in &proposed {
                if self.screen_copies.contains(&key) || self.declined_screen.contains(&key) {
                    continue;
                }
                if self.screen_copies.len() < AUTO_SCREEN_STARTUP_COPIES {
                    self.screen_copies.insert(key);
                    if matches!(self.screen_check, Some(ScreenCheck::Candidate(pending, _))
                        if (pending.pair_id, pending.flow_id) == key)
                    {
                        self.screen_check = None;
                    }
                } else if self.screen_check.is_none() && !paused(&key) {
                    let pending = PendingScreenCopy {
                        pair_id: key.0, flow_id: key.1, publication_id, previous_flow_id: self.previous_standalone_extra, check_id: None,
                    };
                    self.screen_check = Some(ScreenCheck::Candidate(pending, None));
                }
            }
        }
        self.retain_screen_copies(&mut snapshot.pairs, &proposed);
        commands
    }

    fn retain_screen_copies(&self, pairs: &mut [crate::wire::PairInfo], proposed: &BTreeMap<(Uuid, Uuid), (Uuid, &str, bool, bool)>) {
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
            ((id(1), id(2)), (id(3), "room", false, false)),
            ((id(4), id(5)), (id(3), "room", false, false)),
        ].into();
        let mut budget = ForwardingBudget::default();
        let first = ScreenCopyCheck::Candidate { check_id: id(6), flow_id: id(2) };
        let mut snapshot = LinkedScreenAdmission { checking: Some(first), ..Default::default() };
        assert!(budget.apply_linked_screen(&snapshot, &proposals, true).is_empty());
        let candidate = budget.pending_screen_copy().unwrap();
        assert!(budget.resolve_screen_copy_without_reference(candidate, Some(50)));
        assert!(!budget.resolve_screen_copy(candidate, true));
        assert!(matches!(budget.apply_linked_screen(&snapshot, &proposals, true).as_slice(), [
            Command::ScreenCopyChecked { answer: ScreenCopyAnswer::NeedsReference { cost_bps: 50, .. }, .. }
        ]));
        assert!(budget.apply_linked_screen(&snapshot, &proposals, true).is_empty());
        assert!(budget.pending_screen_copy().is_none());

        snapshot.checking = Some(ScreenCopyCheck::Reference { check_id: id(7), cost_bps: 60 });
        budget.apply_linked_screen(&snapshot, &proposals, true);
        let reference = budget.pending_screen_reference().unwrap();
        assert!(budget.resolve_screen_reference(reference, None));
        assert!(matches!(budget.apply_linked_screen(&snapshot, &proposals, true).as_slice(), [
            Command::ScreenCopyChecked { answer: ScreenCopyAnswer::Reference { fits: None }, .. }
        ]));
        assert!(budget.apply_linked_screen(&snapshot, &proposals, true).is_empty());
        assert!(!budget.resolve_screen_reference(reference, Some(true)));

        snapshot.granted.insert(candidate.flow_id);
        snapshot.checking = None;
        assert!(budget.apply_linked_screen(&snapshot, &proposals, false).is_empty());
        assert!(budget.pending_screen_copy().is_none());
        assert!(!budget.screen_copies.contains(&(candidate.pair_id, candidate.flow_id)));
        snapshot.checking = Some(ScreenCopyCheck::Candidate { check_id: id(8), flow_id: id(5) });
        budget.apply_linked_screen(&snapshot, &proposals, true);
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
            can_receive_video_layers: false, rooms: vec!["r".into()], incoming: vec![],
            outgoing: vec![FlowBinding {
                id: id(30 + offset), publication_id: id(2), input_flow_id: None,
                selected: true, presentation: false,
            }],
        }));
        state.linked_forwarding = Some(LinkedForwarding {
            app_session_id: id(3), limit: None, admitted: BTreeSet::new(), wake: BTreeMap::new(),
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

        assert!(budget.apply(None, id(1), &mut state.clone()).is_empty());
        let third = budget.pending_screen_copy().unwrap();
        assert_eq!(third.flow_id, id(32));
        assert!(budget.resolve_screen_copy(third, true));
        assert!(matches!(budget.apply(None, id(1), &mut state.clone()).as_slice(), [Command::ScreenCopyChecked { .. }]));
        let granted = state.linked_forwarding.as_mut().unwrap().screen.as_mut().unwrap();
        granted.granted.insert(third.flow_id);
        granted.checking = None;
        let mut sending = state.clone();
        assert!(budget.apply(None, id(1), &mut sending).is_empty());
        assert_eq!(sending.pairs.iter().map(|p| p.outgoing.len()).sum::<usize>(), 3);
        assert!(budget.pending_screen_copy().is_none());

        // The linked grant has reached this runtime but its first RTP has not.
        // On unlink the room still proposes the same copies.
        state.linked_forwarding = None;
        let mut standalone = state.clone();
        assert!(budget.apply(None, id(1), &mut standalone).is_empty());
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
        ForwardingBudget::default().apply(Some(0), id(1), &mut snapshot);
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
            can_receive_video_layers: false,
            rooms: vec!["r".into()],
            outgoing: vec![own, relay],
            incoming: vec![],
        });
        let mut budget = ForwardingBudget::default();
        let mut filtered = raw.clone();
        let reports = budget.apply(Some(0), id(1), &mut filtered);
        assert!(
            matches!(reports.as_slice(), [Command::FlowState {pair_id, flow_id, state:FlowState::Failed}] if *pair_id == id(8) && *flow_id == relay.id)
        );
        assert_eq!(filtered.pairs[0].outgoing, vec![own]);
        assert!(budget
            .apply(Some(0), id(1), &mut raw.clone())
            .is_empty());
        let mut absent = raw.clone();
        absent.pairs[0].outgoing = vec![own];
        assert!(budget.apply(Some(0), id(1), &mut absent).is_empty());
        assert!(
            matches!(budget.apply(Some(1),id(1),&mut absent).as_slice(),[Command::ForwardingAvailable{room_id,kind:None}] if room_id=="r")
        );
        assert_eq!(absent.pairs[0].outgoing, vec![own]);
        assert!(budget.apply(Some(1), id(1), &mut raw).is_empty());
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
            can_receive_video_layers: false,
        });
        let wakes = budget.apply(Some(1), id(1), &mut raw);
        assert!(
            matches!(wakes.as_slice(),[Command::ForwardingAvailable{room_id,kind:Some(ForwardingKind::Voice)}] if room_id=="active")
        );
        assert_eq!(
            budget.limited_rooms,
            BTreeMap::from([(("active".into(), ForwardingKind::File), BTreeSet::new())])
        );
        assert!(budget.apply(Some(1), id(1), &mut raw).is_empty());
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
                udp_preparation: None, can_receive_video_layers: false,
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
            assert!(budget.apply(Some(2), id(1), &mut snapshot).is_empty());
            let commands = budget.apply(Some(1), id(1), &mut snapshot);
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
            rooms: vec!["r".into()], udp_preparation: None, can_receive_video_layers: false });
        let page_relay = FlowBinding { id: id(22), ..relay };
        let other_relay = FlowBinding { id: id(23), ..relay };
        raw.pairs.extend([
            PairInfo { id: id(41), peer_id: page, outgoing: vec![page_relay], incoming: vec![],
                rooms: vec!["r".into()], udp_preparation: None, can_receive_video_layers: false },
            PairInfo { id: id(42), peer_id: other, outgoing: vec![other_relay], incoming: vec![],
                rooms: vec!["r".into()], udp_preparation: None, can_receive_video_layers: false },
        ]);
        raw.linked_forwarding = Some(LinkedForwarding { app_session_id: app, limit: Some(2), screen: None,
            admitted: [peer, page, other].map(|peer| (ForwardingKind::Voice, peer)).into(),
            wake: Default::default() });
        raw.recipient_owners = [(page, peer)].into();
        let mut budget = ForwardingBudget::default();
        budget.apply_app(Some(2), app, user, &mut raw.clone());
        let mut smaller = raw.clone();
        budget.withdraw_to(Some(1), app, user, &mut smaller);
        assert_eq!(smaller.pairs[0].outgoing, [own, relay]);
        assert_eq!(smaller.pairs[1].outgoing, [page_relay]);
        assert!(smaller.pairs[2].outgoing.is_empty());
        let mut replayed = raw.clone();
        budget.apply_app(Some(1), app, user, &mut replayed);
        assert_eq!(replayed.pairs[0].outgoing, [own, relay]);
        assert_eq!(replayed.pairs[1].outgoing, [page_relay]);
        assert!(replayed.pairs[2].outgoing.is_empty());
        let shared = raw.linked_forwarding.as_mut().unwrap();
        shared.limit = Some(1);
        shared.admitted.remove(&(ForwardingKind::Voice, other));
        let mut confirmed = raw.clone();
        budget.apply_app(Some(1), app, user, &mut confirmed);
        assert_eq!(confirmed.pairs[0].outgoing, [own, relay]);
        assert_eq!(confirmed.pairs[1].outgoing, [page_relay]);
        let mut withdrawn = raw.clone();
        budget.withdraw_to(Some(0), app, user, &mut withdrawn);
        assert_eq!(withdrawn.pairs[0].outgoing, [own]);
        let mut replayed = raw.clone();
        budget.apply_app(Some(0), app, user, &mut replayed);
        assert_eq!(replayed.pairs[0].outgoing, [own]);
        let shared = raw.linked_forwarding.as_mut().unwrap();
        shared.limit = Some(0);
        shared.admitted.clear();
        let mut raised = raw.clone();
        budget.apply_app(Some(1), app, user, &mut raised);
        assert_eq!(raised.pairs[0].outgoing, [own]);
        let shared = raw.linked_forwarding.as_mut().unwrap();
        shared.limit = Some(1);
        shared.admitted.extend([peer, page].map(|peer| (ForwardingKind::Voice, peer)));
        budget.apply_app(Some(1), app, user, &mut raw);
        assert_eq!(raw.pairs[0].outgoing, [own, relay]);
        assert_eq!(raw.pairs[1].outgoing, [page_relay]);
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
