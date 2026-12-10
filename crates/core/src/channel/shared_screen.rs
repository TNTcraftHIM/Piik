
use crate::{
    forwarding::AUTO_SCREEN_STARTUP_COPIES,
    wire::{LinkedScreenAdmission, ScreenCopyAnswer, ScreenCopyCheck},
};
use std::collections::{BTreeMap, BTreeSet};
use uuid::Uuid;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct Demand {
    pub binding: Uuid,
    pub publication: Uuid,
    pub receiver: Uuid,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct CopyLease {
    pub sender: Uuid,
    pub pair: Uuid,
    pub flow: Uuid,
    pub demand: Demand,
}

#[derive(Clone, Copy)]
pub(super) struct Proposal {
    pub lease: CopyLease,
    pub manual: bool,
    pub paused: bool,
    pub ready: bool,
    pub executable: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Reference {
    lease: CopyLease,
    cost_bps: u64,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Extra {
    Checking {
        lease: CopyLease,
        id: Uuid,
        reference: Option<Reference>,
    },
    Starting(CopyLease),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Decision {
    Changed,
    Reject(CopyLease),
}

#[derive(Clone, Default, PartialEq, Eq)]
pub(super) struct ScreenAdmission {
    granted: BTreeSet<CopyLease>,
    refused: BTreeSet<CopyLease>,
    // Remember a measured group rejection while this room still requests that
    // delivery. The writer can reassign a different flow ID during the same demand.
    insufficient: BTreeSet<Demand>,
    extra: Option<Extra>,
    references: BTreeSet<CopyLease>,
}

impl ScreenAdmission {
    pub fn reconcile(
        &mut self,
        proposals: BTreeMap<CopyLease, Proposal>,
        wanted: &BTreeSet<Demand>,
        entering_auto: bool,
    ) -> (bool, Vec<CopyLease>) {
        let previous = self.granted.len();
        self.granted.retain(|lease| proposals.contains_key(lease));
        self.refused.retain(|lease| proposals.get(lease).is_some_and(|p| !p.paused && !p.manual));
        self.insufficient.retain(|demand| wanted.contains(demand));
        if let Some(Extra::Starting(lease)) = self.extra {
            if proposals.get(&lease).is_some_and(|p| !p.ready && (p.paused || !p.executable)) {
                self.granted.remove(&lease);
            }
        }
        let usable = |lease: &CopyLease| proposals.get(lease)
            .is_some_and(|p| !p.paused && !p.manual && p.executable);
        self.references = self.granted.iter().copied().filter(|lease| {
            proposals.get(lease).is_some_and(|p| p.ready && !p.paused && p.executable)
        }).collect();
        let mut rejected = Vec::new();
        if let Some(Extra::Checking { lease, reference: Some(reference), .. }) = self.extra {
            if usable(&lease) && !self.references.contains(&reference.lease) {
                self.refused.insert(lease);
                rejected.push(lease);
                self.extra = None;
            }
        }
        self.extra = self.extra.filter(|extra| match *extra {
            Extra::Checking { lease, .. } => usable(&lease),
            Extra::Starting(lease) => proposals.get(&lease)
                .is_some_and(|p| !p.paused && !p.manual && !p.ready && p.executable),
        });
        for proposal in proposals.values() {
            // Existing first packets backed by the room's receiver proofs can
            // continue when an already active participant links or switches to Auto.
            if proposal.manual || entering_auto && proposal.ready {
                self.granted.insert(proposal.lease);
            }
        }
        let freed = self.granted.len() < previous;
        if freed {
            self.insufficient.clear();
        }
        for proposal in proposals.values().filter(|p| !p.manual && !p.paused && p.executable) {
            if self.granted.len() >= AUTO_SCREEN_STARTUP_COPIES {
                break;
            }
            if !self.refused.contains(&proposal.lease)
                && !self.insufficient.contains(&proposal.lease.demand)
                && self.granted.insert(proposal.lease)
            {
                if matches!(self.extra, Some(Extra::Checking { lease, .. }) if lease == proposal.lease) {
                    self.extra = None;
                }
            }
        }
        for proposal in proposals.values().filter(|p| !p.manual && !p.paused && p.executable) {
            let lease = proposal.lease;
            if !self.granted.contains(&lease) && self.insufficient.contains(&lease.demand)
                && self.refused.insert(lease)
            {
                rejected.push(lease);
            }
        }
        if self.extra.is_none() {
            self.extra = proposals.values().find(|p| !p.manual && !p.paused && p.executable
                && !self.granted.contains(&p.lease) && !self.refused.contains(&p.lease))
                .map(|p| Extra::Checking { lease: p.lease, id: Uuid::new_v4(), reference: None });
        }
        (freed, rejected)
    }

    pub fn retry_room(&mut self, binding: Uuid) {
        self.insufficient.retain(|demand| demand.binding != binding);
    }

    pub fn answer(&mut self, reporter: Uuid, check_id: Uuid, answer: ScreenCopyAnswer) -> Option<Decision> {
        let Some(Extra::Checking { lease, id, reference }) = self.extra else { return None; };
        if check_id != id {
            return None;
        }
        let candidate = |pair, flow| reference.is_none() && reporter == lease.sender
            && pair == lease.pair && flow == lease.flow;
        let fits = match answer {
            ScreenCopyAnswer::Candidate { pair_id, flow_id, fits } if candidate(pair_id, flow_id) => Some(fits),
            ScreenCopyAnswer::Unavailable { pair_id, flow_id } if candidate(pair_id, flow_id) => None,
            ScreenCopyAnswer::NeedsReference { pair_id, flow_id, cost_bps } if candidate(pair_id, flow_id) && cost_bps > 0 => {
                if let Some(measured) = self.references.iter().find(|proof| proof.sender != lease.sender).copied() {
                    self.extra = Some(Extra::Checking {
                        lease, id, reference: Some(Reference { lease: measured, cost_bps }),
                    });
                    return Some(Decision::Changed);
                }
                None
            }
            ScreenCopyAnswer::Reference { fits } if reference.is_some_and(|r| r.lease.sender == reporter) => fits,
            _ => return None,
        };
        if fits == Some(true) {
            self.granted.insert(lease);
            self.extra = Some(Extra::Starting(lease));
            return Some(Decision::Changed);
        }
        if fits == Some(false) {
            self.insufficient.insert(lease.demand);
        }
        self.refused.insert(lease);
        self.extra = None;
        Some(Decision::Reject(lease))
    }

    pub fn is_granted(&self, lease: &CopyLease) -> bool {
        self.granted.contains(lease)
    }

    pub fn snapshot(&self, sender: Uuid) -> LinkedScreenAdmission {
        LinkedScreenAdmission {
            granted: self.granted.iter().filter_map(|lease| (lease.sender == sender).then_some(lease.flow)).collect(),
            checking: match self.extra {
                Some(Extra::Checking { lease, id, reference: None }) if lease.sender == sender => {
                    Some(ScreenCopyCheck::Candidate { flow_id: lease.flow, check_id: id })
                }
                Some(Extra::Checking { id, reference: Some(reference), .. }) if reference.lease.sender == sender => {
                    Some(ScreenCopyCheck::Reference { check_id: id, cost_bps: reference.cost_bps })
                }
                _ => None,
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn proposal(sender: u128, flow: u128) -> Proposal {
        Proposal {
            lease: CopyLease {
                sender: Uuid::from_u128(sender),
                pair: Uuid::from_u128(flow),
                flow: Uuid::from_u128(flow),
                demand: Demand {
                    binding: Uuid::from_u128(100), publication: Uuid::from_u128(101),
                    receiver: Uuid::from_u128(flow),
                },
            },
            manual: false, paused: false, ready: false, executable: true,
        }
    }

    fn reconcile(group: &mut ScreenAdmission, values: &[Proposal]) -> Vec<CopyLease> {
        let wanted = values.iter().map(|p| p.lease.demand).collect();
        group.reconcile(values.iter().map(|p| (p.lease, *p)).collect(), &wanted, false).1
    }

    fn candidate(group: &ScreenAdmission, lease: CopyLease) -> Uuid {
        let Some(ScreenCopyCheck::Candidate { flow_id, check_id }) = group.snapshot(lease.sender).checking else {
            panic!("expected candidate check");
        };
        assert_eq!(flow_id, lease.flow);
        check_id
    }

    fn answer(lease: CopyLease, fits: bool) -> ScreenCopyAnswer {
        ScreenCopyAnswer::Candidate { pair_id: lease.pair, flow_id: lease.flow, fits }
    }

    fn request_reference(lease: CopyLease) -> ScreenCopyAnswer {
        ScreenCopyAnswer::NeedsReference { pair_id: lease.pair, flow_id: lease.flow, cost_bps: 50 }
    }

    #[test]
    fn linked_senders_share_startup_copies_and_require_an_alternate_check() {
        let [a, b, c, d] = [proposal(1, 11), proposal(1, 12), proposal(2, 13), proposal(2, 14)];
        let mut group = ScreenAdmission::default();
        reconcile(&mut group, &[a, b]);
        assert_eq!(group.snapshot(a.lease.sender).granted, [a.lease.flow, b.lease.flow].into());
        assert!(group.snapshot(c.lease.sender).granted.is_empty());

        reconcile(&mut group, &[a, b, c, d]);
        let check = candidate(&group, c.lease);
        assert!(group.snapshot(c.lease.sender).granted.is_empty());
        assert_eq!(group.answer(c.lease.sender, check, answer(c.lease, false)), Some(Decision::Reject(c.lease)));

        let alternate = proposal(1, 15);
        reconcile(&mut group, &[a, b, alternate]);
        let next = candidate(&group, alternate.lease);
        assert_eq!(group.answer(alternate.lease.sender, check, answer(alternate.lease, true)), None);
        assert_eq!(group.answer(alternate.lease.sender, next, answer(alternate.lease, true)), Some(Decision::Changed));
        reconcile(&mut group, &[a, b, alternate, d]);
        assert!(group.snapshot(c.lease.sender).checking.is_none(), "wait for the exact extra output's proof");
        reconcile(&mut group, &[a, b, Proposal { ready: true, ..alternate }, d]);
        candidate(&group, d.lease);
    }

    #[test]
    fn linked_cold_sender_delegates_one_check_and_keeps_the_real_copy_owner() {
        let [a, b, c, d] = [proposal(1, 11), proposal(1, 12), proposal(2, 13), proposal(2, 14)];
        let mut group = ScreenAdmission::default();
        reconcile(&mut group, &[a, b, c, d]);
        let check = candidate(&group, c.lease);
        assert_eq!(group.snapshot(a.lease.sender).checking, None);
        assert!(group.snapshot(c.lease.sender).granted.is_empty());
        let a = Proposal { ready: true, ..a };
        reconcile(&mut group, &[a, b, c, d]);
        assert_eq!(group.answer(c.lease.sender, check, request_reference(c.lease)), Some(Decision::Changed));
        assert_eq!(group.snapshot(a.lease.sender).checking, Some(ScreenCopyCheck::Reference { check_id: check, cost_bps: 50 }));
        assert!(group.snapshot(c.lease.sender).checking.is_none());
        assert_eq!(group.answer(c.lease.sender, check, ScreenCopyAnswer::Reference { fits: Some(true) }), None);
        assert_eq!(group.answer(a.lease.sender, check, ScreenCopyAnswer::Reference { fits: Some(true) }), Some(Decision::Changed));
        assert_eq!(group.snapshot(c.lease.sender).granted, [c.lease.flow].into());
        reconcile(&mut group, &[a, b, c, d]);
        assert!(group.snapshot(d.lease.sender).checking.is_none(), "grant alone does not prove the actual send");
        reconcile(&mut group, &[a, b, Proposal { ready: true, ..c }, d]);
        candidate(&group, d.lease);
    }

    #[test]
    fn delegated_check_cannot_outlive_its_physical_reference() {
        let [a, b, c] = [proposal(1, 11), proposal(1, 12), proposal(2, 13)];
        for lost in [Proposal { paused: true, ..a }, Proposal { executable: false, ..a }] {
            let mut group = ScreenAdmission::default();
            reconcile(&mut group, &[a, b, c]);
            reconcile(&mut group, &[Proposal { ready: true, ..a }, b, c]);
            let id = candidate(&group, c.lease);
            assert_eq!(group.answer(c.lease.sender, id, request_reference(c.lease)), Some(Decision::Changed));
            assert_eq!(reconcile(&mut group, &[lost, b, c]), [c.lease]);
            assert!(group.snapshot(a.lease.sender).checking.is_none());
            assert_eq!(group.answer(a.lease.sender, id, ScreenCopyAnswer::Reference { fits: Some(true) }), None);
            assert!(group.snapshot(c.lease.sender).granted.is_empty());
        }
    }

    #[test]
    fn measured_negative_blocks_a_new_flow_to_the_same_current_receiver() {
        let [a, b, c] = [proposal(1, 11), proposal(1, 12), proposal(2, 13)];
        let a = Proposal { ready: true, ..a };
        for delegated in [false, true] {
            let mut group = ScreenAdmission::default();
            reconcile(&mut group, &[a, b, c]);
            reconcile(&mut group, &[a, b, c]);
            let check = candidate(&group, c.lease);
            if delegated {
                group.answer(c.lease.sender, check, request_reference(c.lease));
                assert_eq!(group.answer(a.lease.sender, check, ScreenCopyAnswer::Reference { fits: Some(false) }),
                    Some(Decision::Reject(c.lease)));
            } else {
                assert_eq!(group.answer(c.lease.sender, check, answer(c.lease, false)), Some(Decision::Reject(c.lease)));
            }
            assert_eq!(group.answer(a.lease.sender, check, ScreenCopyAnswer::Reference { fits: Some(true) }), None);
            let alternate = Proposal { lease: CopyLease { demand: c.lease.demand, ..proposal(1, 14).lease }, ..c };
            assert_eq!(reconcile(&mut group, &[a, b, alternate]), [alternate.lease]);
            assert_eq!(group.snapshot(alternate.lease.sender).checking, None);
            group.retry_room(c.lease.demand.binding);
            let renewed = Proposal { lease: CopyLease { flow: Uuid::from_u128(15), ..alternate.lease }, ..alternate };
            assert!(reconcile(&mut group, &[a, b, renewed]).is_empty());
            candidate(&group, renewed.lease);
        }
    }

    #[test]
    fn loss_or_pause_before_first_proof_retires_only_the_unproved_extra() {
        let [a, b, c, d] = [proposal(1, 11), proposal(1, 12), proposal(2, 13), proposal(2, 14)];
        for c_unavailable in [Proposal { paused: true, ..c }, Proposal { executable: false, ..c }] {
            let mut group = ScreenAdmission::default();
            reconcile(&mut group, &[a, b, c, d]);
            let old = candidate(&group, c.lease);
            assert_eq!(group.answer(c.lease.sender, old, answer(c.lease, true)), Some(Decision::Changed));

            reconcile(&mut group, &[a, b, c_unavailable, d]);
            let next = candidate(&group, d.lease);
            assert!(group.snapshot(c.lease.sender).granted.is_empty());
            assert_eq!(group.answer(d.lease.sender, next, answer(d.lease, true)), Some(Decision::Changed));

            reconcile(&mut group, &[a, b, c, Proposal { ready: true, ..d }]);
            let resumed = candidate(&group, c.lease);
            assert_ne!(resumed, old);
            assert_eq!(group.answer(c.lease.sender, old, answer(c.lease, true)), None);
            assert_eq!(group.snapshot(a.lease.sender).granted, [a.lease.flow, b.lease.flow].into());
        }
    }

    #[test]
    fn unlink_discards_old_checks_and_preserves_existing_manual_copies() {
        let [a, b, c] = [proposal(1, 11), proposal(1, 12), proposal(2, 13)];
        let mut group = ScreenAdmission::default();
        reconcile(&mut group, &[a, b, c]);
        let old = candidate(&group, c.lease);
        group = ScreenAdmission::default();
        reconcile(&mut group, &[a, b, c]);
        let new = candidate(&group, c.lease);
        assert_ne!(old, new);
        assert_eq!(group.answer(c.lease.sender, old, answer(c.lease, true)), None);
        reconcile(&mut group, &[Proposal { manual: true, ..a }, Proposal { manual: true, ..b },
            Proposal { manual: true, ..c }]);
        assert_eq!(group.snapshot(c.lease.sender).granted, [c.lease.flow].into());
        assert!(group.snapshot(c.lease.sender).checking.is_none());
    }
}
