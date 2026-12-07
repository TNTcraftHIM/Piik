
use crate::{
    forwarding::{admit_recipient_slots, file_contribution, media_is_contribution, watch_contribution, ForwardingKind, Slot},
    identity::Identity,
    remote::RemoteRoom,
    wire::{LinkedForwarding, LinkedOutputs},
};
use std::collections::{BTreeMap, BTreeSet};
use uuid::Uuid;

#[derive(Clone, Default, PartialEq, Eq)]
pub(super) struct Groups {
    owners: BTreeMap<Uuid, Uuid>,
    groups: BTreeMap<Uuid, Admission>,
    requested: BTreeMap<Uuid, BTreeSet<Slot>>,
}

#[derive(Clone, PartialEq, Eq)]
struct Admission {
    limit: Option<u32>,
    slots: BTreeSet<Slot>,
    wake: BTreeMap<ForwardingKind, u64>,
}

impl Groups {
    fn membership(identity: &Identity) -> (BTreeMap<Uuid, Uuid>, BTreeMap<Uuid, Option<u32>>) {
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
            (app, identity.sessions[&app].app_forwarding_limit.expect("group declares its limit"))
        }).collect();
        (owners, limits)
    }

    pub fn endpoint_limits(identity: &Identity) -> BTreeMap<Uuid, Option<u32>> {
        let (owners, limits) = Self::membership(identity);
        owners.into_iter().map(|(session, app)| (session, limits[&app])).collect()
    }

    pub fn reconcile<'a>(&mut self, identity: &Identity, rooms: impl Iterator<Item = &'a RemoteRoom>) {
        let (owners, limits) = Self::membership(identity);
        let mut groups: BTreeMap<_, _> = limits.into_iter().map(|(app, limit)| (app, Admission {
            limit,
            slots: BTreeSet::new(),
            wake: BTreeMap::new(),
        })).collect();
        let finite: BTreeSet<_> = owners.iter()
            .filter_map(|(&endpoint, app)| groups[app].limit.is_some().then_some(endpoint)).collect();
        let mut requested = BTreeMap::<Uuid, BTreeSet<Slot>>::new();
        let mut selected = BTreeMap::<Uuid, BTreeSet<Slot>>::new();
        if !finite.is_empty() {
            for room in rooms.filter(|room| room.is_bound()) {
                let Some(projection) = room.projection() else { continue; };
                let publications: BTreeMap<_, _> = projection.publications.iter()
                    .map(|p| (p.id, ForwardingKind::media(p.kind))).collect();
                for (&endpoint, view) in projection.views.iter().filter(|(endpoint, view)| {
                    finite.contains(endpoint) && (view.reads() || view.transit_endpoint.is_some())
                }) {
                    let mut linked = LinkedOutputs::default();
                    projection.collect_linked_outputs(endpoint, identity, &mut linked);
                    let entries = requested.entry(endpoint).or_default();
                    for flow in projection.flows.iter().filter(|flow| flow.sender == endpoint) {
                        let Some(kind) = publications.get(&flow.publication_id) else { continue; };
                        if media_is_contribution(flow.input_flow_id, flow.presentation, flow.id, &linked) {
                            let slot = (*kind, flow.receiver);
                            entries.insert(slot);
                            if flow.selected {
                                selected.entry(owners[&endpoint]).or_default().insert(slot);
                            }
                        }
                    }
                    let user = identity.sessions[&endpoint].user_id;
                    for (room, target, downstream) in view.files.iter().filter_map(|plan| {
                        Some((&plan.room_id, file_contribution(plan, user)?, &plan.downstream))
                    }).chain(view.watch_bytes.iter().filter_map(|plan| {
                        Some((&plan.room_id, watch_contribution(plan)?, &plan.downstream))
                    })) {
                        entries.extend(downstream.iter().filter_map(|&peer| {
                            (!linked.bytes.contains(&(room.clone(), target.clone(), peer))).then_some((ForwardingKind::File, peer))
                        }));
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
                let selected = selected.get(&app).into_iter().flatten().filter_map(|&s| {
                    (shrinking || !changed_recipients.is_empty() && previous_slots.contains(&s))
                        .then_some(s)
                }).collect();
                group.slots = admit_recipient_slots(Some(limit), previous_slots, actual, &selected, &owners);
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
        }
        self.owners = owners;
        self.groups = groups;
        self.requested = requested;
    }

    pub fn snapshot(&self, session: Uuid, downstream: impl Iterator<Item = Uuid>) -> Option<LinkedForwarding> {
        let app = *self.owners.get(&session)?;
        let group = &self.groups[&app];
        Some(LinkedForwarding {
            app_session_id: app,
            limit: group.limit,
            recipient_owners: downstream.filter_map(|peer| self.owners.get(&peer).copied()
                .filter(|owner| *owner != peer).map(|owner| (peer, owner))).collect(),
            admitted: self.requested.get(&session).map(|slots| {
                group.slots.intersection(slots).copied().collect()
            }).unwrap_or_default(),
            wake: group.wake.clone(),
        })
    }
}
