
use crate::{
    forwarding::{admit_recipient_slots, file_contribution, manual_screen_copy, media_is_contribution, watch_contribution, ForwardingKind, SenderSlot, Slot},
    transport::{pair, TransportBook},
    identity::{Identity, LinkedForwardingLimit},
    remote::RemoteRoom,
    wire::{LinkedForwarding, LinkedOutputs, ScreenCopyAnswer},
};
use std::collections::{BTreeMap, BTreeSet};
use uuid::Uuid;

use super::shared_screen::{CopyLease, Decision, Demand, Proposal, ScreenAdmission};

#[derive(Clone, Default, PartialEq, Eq)]
pub(super) struct Groups {
    owners: BTreeMap<Uuid, Uuid>,
    groups: BTreeMap<Uuid, Admission>,
    requested: BTreeMap<Uuid, BTreeSet<Slot>>,
}

#[derive(Clone, PartialEq, Eq)]
struct Admission {
    limit: Option<u32>,
    limit_seq: u64,
    slots: BTreeSet<Slot>,
    group_admitted: BTreeSet<SenderSlot>,
    group_selected: BTreeSet<Slot>,
    wake: BTreeMap<ForwardingKind, u64>,
    screen: ScreenAdmission,
}

impl Groups {
    fn membership(identity: &Identity) -> (BTreeMap<Uuid, Uuid>, BTreeMap<Uuid, (Option<u32>, u64)>) {
        let mut owners = BTreeMap::new();
        for page in identity.sessions.values() {
            let Some(app) = page.helper_session_id.and_then(|helper| identity.sessions.get(&helper)) else { continue; };
            if page.app_forwarding_limit.is_none() && app.app_forwarding_limit.is_some()
                && page.user_id == app.user_id && page.capabilities.can_use_peer_transport
                && app.capabilities.can_use_peer_transport
            {
                owners.insert(page.id, app.id);
                owners.insert(app.id, app.id);
            }
        }

        let limits = owners.values().map(|&app| {
            let session = &identity.sessions[&app];
            (app, (session.app_forwarding_limit.expect("group declares its limit"), session.app_forwarding_seq))
        }).collect();
        (owners, limits)
    }

    pub fn endpoint_limits(identity: &Identity) -> BTreeMap<Uuid, LinkedForwardingLimit> {
        let (owners, limits) = Self::membership(identity);
        owners.into_iter().map(|(session, owner)| {
            (session, LinkedForwardingLimit { owner, limit: limits[&owner].0 })
        }).collect()
    }

    pub fn reconcile<'a>(&mut self, identity: &Identity, rooms: impl Iterator<Item = &'a RemoteRoom>, transports: &TransportBook) -> Vec<CopyLease> {
        let (owners, limits) = Self::membership(identity);
        let mut groups: BTreeMap<_, _> = limits.into_iter().map(|(app, (limit, limit_seq))| (app, Admission {
            limit,
            limit_seq,
            slots: BTreeSet::new(),
            group_admitted: BTreeSet::new(),
            group_selected: BTreeSet::new(),
            wake: BTreeMap::new(),
            screen: ScreenAdmission::default(),
        })).collect();
        let mut screen = BTreeMap::<Uuid, BTreeMap<CopyLease, Proposal>>::new();
        let mut auto_screen_contributes = BTreeMap::<Uuid, BTreeMap<CopyLease, bool>>::new();
        let mut auto_slots = BTreeMap::<Uuid, BTreeSet<(Uuid, Slot)>>::new();
        let mut wanted = BTreeSet::new();
        let mut rejected = Vec::new();
        let mut requested = BTreeMap::<Uuid, BTreeSet<Slot>>::new();
        let mut selected = BTreeMap::<Uuid, BTreeSet<Slot>>::new();
        if !owners.is_empty() {
            let confirmed: BTreeSet<_> = transports.confirmed_pairs(identity).collect();
            for room in rooms {
                let Some((binding, projection)) = room.projected_binding() else { continue; };
                let publications: BTreeMap<_, _> = projection.publications.iter().map(|p| (p.id, p)).collect();
                for publication in projection.publications.iter()
                    .filter(|p| p.kind == crate::wire::Kind::Screen && !p.paused)
                {
                    wanted.extend(projection.views.iter().filter(|(_, view)| {
                        view.reads() && view.subscriptions.contains(&publication.id)
                    }).flat_map(|(&receiver, view)| {
                        std::iter::once(receiver).chain(view.screen_helper(publication.id, publication.kind))
                            .map(|receiver| Demand { binding: binding.id(), publication: publication.id, receiver })
                    }));
                    wanted.extend(projection.flows.iter().filter(|flow| flow.publication_id == publication.id)
                        .map(|flow| Demand { binding: binding.id(), publication: publication.id, receiver: flow.receiver }));
                }
                for (&endpoint, view) in projection.views.iter().filter(|(endpoint, view)| {
                    owners.contains_key(endpoint) && (view.reads() || view.transit_endpoint.is_some())
                }) {
                    let mut linked = LinkedOutputs::default();
                    projection.collect_linked_outputs(endpoint, &mut linked);
                    let owner = owners[&endpoint];
                    let limit = groups[&owner].limit;
                    let entries = requested.entry(endpoint).or_default();
                    for flow in projection.flows.iter().filter(|flow| flow.sender == endpoint) {
                        let Some(publication) = publications.get(&flow.publication_id) else { continue; };
                        let contributes = media_is_contribution(flow.input_flow_id, flow.presentation, flow.id, &linked);
                        if limit.is_none() && publication.kind == crate::wire::Kind::Screen
                            && !flow.presentation && !linked.local_media.contains(&flow.id)
                        {
                            if let Some(pair_id) = transports.pair_id(flow.sender, flow.receiver) {
                                let lease = CopyLease {
                                    sender: endpoint, pair: pair_id, flow: flow.id,
                                    demand: Demand { binding: binding.id(), publication: publication.id, receiver: flow.receiver },
                                };
                                let executable = confirmed.contains(&pair(flow.sender, flow.receiver))
                                    && binding.routes_current()
                                    && super::Channel::host_online(identity, room);
                                let manual = manual_screen_copy(publication, contributes, limit, projection.summary.relay_capacity);
                                screen.entry(owner).or_default().insert(lease, Proposal {
                                    lease, manual, paused: publication.paused, ready: flow.proof.is_some(), executable,
                                });
                                if contributes {
                                    auto_screen_contributes.entry(owner).or_default().insert(lease, flow.selected);
                                }
                            }
                        } else if contributes {
                            let slot = (ForwardingKind::media(publication.kind), flow.receiver);
                            if limit.is_some() {
                                entries.insert(slot);
                            } else {
                                auto_slots.entry(owner).or_default().insert((endpoint, slot));
                            }
                            if flow.selected {
                                selected.entry(owner).or_default().insert(slot);
                            }
                        }
                    }
                    for (room, target, downstream) in view.files.iter().filter_map(|plan| {
                        Some((&plan.room_id, file_contribution(plan)?, &plan.downstream))
                    }).chain(view.watch_bytes.iter().filter_map(|plan| {
                        Some((&plan.room_id, watch_contribution(plan)?, &plan.downstream))
                    })) {
                        let byte_slots = downstream.iter().filter_map(|&peer| {
                            (!linked.bytes.contains(&(room.clone(), target.clone(), peer))).then_some((ForwardingKind::File, peer))
                        });
                        if limit.is_some() {
                            entries.extend(byte_slots);
                        } else {
                            auto_slots.entry(owner).or_default().extend(byte_slots.map(|slot| (endpoint, slot)));
                        }
                    }
                }
            }
        }
        let mut demand = BTreeMap::<Uuid, BTreeSet<Slot>>::new();
        for (&endpoint, slots) in &requested {
            demand.entry(owners[&endpoint]).or_default().extend(slots);
        }
        // Room grants and runtime projections identify actual peers. Count only the
        // explicitly linked recipient once when allocating a manual group's slots.
        let recipient = |owners: &BTreeMap<Uuid, Uuid>, (kind, peer): Slot| {
            (kind, owners.get(&peer).copied().unwrap_or(peer))
        };
        let changed_recipients: BTreeSet<_> = owners.keys().chain(self.owners.keys()).copied()
            .filter(|peer| owners.get(peer).copied().unwrap_or(*peer)
                != self.owners.get(peer).copied().unwrap_or(*peer)).collect();
        let empty = BTreeSet::new();
        for (&app, group) in &mut groups {
            let previous = self.groups.get(&app);
            let previous_slots = previous.map_or(&empty, |last| &last.slots);
            if let Some(limit) = group.limit {
                let actual = demand.remove(&app).unwrap_or_default();
                let shrinking = previous.is_none_or(|last| last.limit.is_none_or(|old| limit < old));
                let shrink_selected = selected.get(&app).into_iter().flatten().filter_map(|&s| {
                    (shrinking || !changed_recipients.is_empty() && previous_slots.contains(&s))
                        .then_some(s)
                }).collect();
                group.slots = admit_recipient_slots(Some(limit), previous_slots, actual, &shrink_selected, &owners);
                let owners_ref = &owners;
                group.group_admitted = requested
                    .iter()
                    .filter(|(endpoint, _)| owners_ref.get(endpoint) == Some(&app))
                    .flat_map(|(&endpoint, slots)| {
                        slots.intersection(&group.slots).map(move |&slot| {
                            let (kind, peer) = recipient(owners_ref, slot);
                            (endpoint, kind, peer)
                        })
                    })
                    .collect();
                group.group_selected = selected.get(&app).into_iter().flatten()
                    .filter(|s| group.slots.contains(s))
                    .map(|&s| recipient(&owners, s))
                    .collect();
            }
            if let Some(last) = previous {
                group.wake = last.wake.clone();
                let increased = last.limit.is_some_and(|old| group.limit.is_none_or(|limit| limit > old));
                for kind in ForwardingKind::ALL {
                    let current = group.slots.iter().filter(|slot| slot.0 == kind);
                    let retired = last.slots.iter().filter(|slot| slot.0 == kind);
                    // A previously refused room may have relinquished its physical branch.
                    // Its recipient joining an admitted group makes it eligible again.
                    let joined_admitted = changed_recipients.iter().filter(|peer| owners.contains_key(peer)).any(|peer| {
                        group.slots.iter().any(|&s| s.0 == kind && recipient(&owners, s) == recipient(&owners, (kind, *peer)))
                    });
                    if increased || current.ne(retired) || joined_admitted {
                        *group.wake.entry(kind).or_default() += 1;
                    }
                }
            }
            if group.limit.is_none() {
                let continuing = previous.filter(|last| last.limit.is_none());
                if let Some(last) = continuing {
                    group.screen = last.screen.clone();
                }
                let (freed, refused) = group.screen.reconcile(
                    screen.remove(&app).unwrap_or_default(), &wanted, continuing.is_none());
                if freed {
                    *group.wake.entry(ForwardingKind::Screen).or_default() += 1;
                }
                rejected.extend(refused);
                let active_auto = auto_slots.remove(&app).unwrap_or_default();
                let active_auto_slots: BTreeSet<Slot> = active_auto.iter().map(|&(_, s)| s).collect();
                group.group_admitted = active_auto
                    .iter()
                    .map(|&(endpoint, s)| {
                        let (kind, peer) = recipient(&owners, s);
                        (endpoint, kind, peer)
                    })
                    .collect();
                group.group_selected = selected.get(&app).into_iter().flatten()
                    .filter(|s| active_auto_slots.contains(s))
                    .map(|&s| recipient(&owners, s))
                    .collect();
                for (lease, is_selected) in auto_screen_contributes.remove(&app).unwrap_or_default() {
                    if group.screen.is_granted(&lease) {
                        let slot = recipient(&owners, (ForwardingKind::Screen, lease.demand.receiver));
                        group.group_admitted.insert((lease.sender, slot.0, slot.1));
                        if is_selected {
                            group.group_selected.insert(slot);
                        }
                    }
                }
            }
        }
        self.owners = owners;
        self.groups = groups;
        self.requested = requested;
        rejected
    }

    pub fn retry_screen_room(&mut self, binding: Uuid) {
        for group in self.groups.values_mut().filter(|group| group.limit.is_none()) {
            group.screen.retry_room(binding);
        }
    }

    pub fn answer_screen(&mut self, reporter: Uuid, check_id: Uuid, answer: ScreenCopyAnswer) -> Option<Decision> {
        let app = self.owners.get(&reporter)?;
        let group = self.groups.get_mut(app)?;
        if group.limit.is_some() { return None; }
        group.screen.answer(reporter, check_id, answer)
    }

    pub(super) fn extend_scope<'a>(
        &self, before: &Self, sessions: &mut BTreeSet<Uuid>,
        rooms: impl Iterator<Item = &'a RemoteRoom>, transports: &TransportBook,
    ) {
        // Linked snapshots read their own requests and the admission of their old or new group.
        let mut remapped = BTreeSet::new();
        for (&member, &app) in before.owners.iter().chain(&self.owners) {
            let moved = before.owners.get(&member) != self.owners.get(&member);
            if moved || before.groups.get(&app) != self.groups.get(&app)
                || before.requested.get(&member) != self.requested.get(&member)
            {
                sessions.insert(member);
            }
            if moved && member != app { remapped.insert(member); }
        }
        if remapped.is_empty() { return; }

        // A refused branch can lose its pair while readers still see the recipient.
        // Every participant, viewer and byte-tree endpoint has a projected view.
        for room in rooms.filter_map(RemoteRoom::projection) {
            if remapped.iter().any(|page| room.views.contains_key(page)) {
                sessions.extend(room.views.keys().copied());
            }
        }
        // Outgoing media can also identify a peer outside these views.
        for page in remapped {
            for (a, b) in transports.pairs_for(page) { sessions.extend([a, b]); }
        }
    }

    pub fn recipient_owners(&self, peers: impl Iterator<Item = Uuid>) -> BTreeMap<Uuid, Uuid> {
        peers.filter_map(|peer| self.owners.get(&peer).copied()
            .filter(|owner| *owner != peer).map(|owner| (peer, owner))).collect()
    }

    pub fn snapshot(&self, session: Uuid) -> Option<LinkedForwarding> {
        let app = *self.owners.get(&session)?;
        let group = &self.groups[&app];
        let is_app = session == app;
        Some(LinkedForwarding {
            app_session_id: app,
            limit_seq: group.limit_seq,
            limit: group.limit,
            screen: group.limit.is_none().then(|| group.screen.snapshot(session)),
            admitted: self.requested.get(&session).map(|slots| {
                group.slots.intersection(slots).copied().collect()
            }).unwrap_or_default(),
            group_admitted: if is_app { group.group_admitted.clone() } else { BTreeSet::new() },
            group_selected: if is_app { group.group_selected.clone() } else { BTreeSet::new() },
            wake: group.wake.clone(),
        })
    }
}
