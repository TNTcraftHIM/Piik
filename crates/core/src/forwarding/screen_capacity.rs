use super::PendingScreenCopy;
use crate::wire::{Kind, PairInfo, Snapshot};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use uuid::Uuid;

/// Rates in bits per second from one sending runtime's current external transmissions.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PathRate {
    pub available_bps: Option<u64>,
    pub sent_bps: Option<u64>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SenderRates {
    /// External outgoing pairs. Each path pairs one estimate with its own physical send rate.
    pub paths: BTreeMap<Uuid, PathRate>,
    /// Only after this flow's actual output is included in its physical rate sample.
    /// Sum its tracks and transmitted layers, never the encoder-pool loopback.
    pub outputs: BTreeMap<Uuid, u64>,
    /// Current output generations with actual RTP sent, including idle outputs.
    pub sent_outputs: BTreeSet<Uuid>,
    /// An encoded input's measured cost, or the configured send cost before the first output.
    pub copy_costs: BTreeMap<Uuid, u64>,
}

impl SenderRates {
    /// Choose one live screen path before testing headroom. A shortfall on the
    /// chosen path must not cause a second attempt on a more generous estimate.
    pub fn screen_reference(
        &self,
        snapshot: &Snapshot,
        publication: Option<Uuid>,
        current: impl Fn(Uuid, Uuid) -> bool,
    ) -> Option<(Uuid, Uuid)> {
        let screens: BTreeSet<_> = snapshot.publications.iter()
            .filter(|p| p.kind == Kind::Screen && !p.paused)
            .map(|p| p.id).collect();
        let mut best = None;
        for pair in &snapshot.pairs {
            let Some(PathRate { available_bps: Some(_), sent_bps: Some(sent) }) = self.paths.get(&pair.id).copied()
            else { continue };
            for flow in &pair.outgoing {
                if !flow.selected || flow.presentation || !screens.contains(&flow.publication_id)
                    || snapshot.linked_outputs.local_media.contains(&flow.id)
                    || (sent == 0 && !self.sent_outputs.contains(&flow.id))
                    || !current(pair.id, flow.id)
                {
                    continue;
                }
                let output = self.outputs.get(&flow.id).copied().unwrap_or(0);
                let same = output > 0 && publication == Some(flow.publication_id);
                let rank = (same, output, sent, pair.id, flow.id);
                best = best.max(Some(rank));
            }
        }
        best.map(|(_, _, _, pair, flow)| (pair, flow))
    }

    /// Only an approved linked check can ask another sender to measure its own path.
    pub fn delegated_copy_cost(&self, snapshot: &Snapshot, pending: PendingScreenCopy) -> Option<u64> {
        pending.check_id?;
        self.checked_copy_cost(snapshot, pending, pending.pair_id)
    }

    /// Answer one additional copy against a measured current reference pair.
    pub fn screen_copy_fits(
        &self,
        snapshot: &Snapshot,
        pending: PendingScreenCopy,
        reference_pair: Uuid,
    ) -> Option<bool> {
        self.screen_copy_assessment(snapshot, pending, reference_pair).1
    }

    /// The admitted reference's checked copy cost and the decision made at that price.
    pub fn screen_copy_assessment(
        &self,
        snapshot: &Snapshot,
        pending: PendingScreenCopy,
        reference_pair: Uuid,
    ) -> (Option<u64>, Option<bool>) {
        let cost = self.checked_copy_cost(snapshot, pending, reference_pair);
        let fits = cost.and_then(|bps| self.screen_reference_fits(snapshot, reference_pair, bps));
        (cost, fits)
    }

    fn checked_copy_cost(&self, snapshot: &Snapshot, pending: PendingScreenCopy, reference_pair: Uuid) -> Option<u64> {
        if pending
            .previous_flow_id
            .is_some_and(|flow| !self.sent_outputs.contains(&flow))
        {
            return None;
        }
        if snapshot.linked_outputs.local_media.contains(&pending.flow_id) {
            return None;
        }
        self.screen_copy_cost(snapshot, pending.publication_id, reference_pair)
    }

    /// Compare an already priced copy with this runtime's active reference.
    pub fn screen_reference_fits(&self, snapshot: &Snapshot, reference_pair: Uuid, cost_bps: u64) -> Option<bool> {
        let path = self.paths.get(&reference_pair)?;
        let sent = path.sent_bps?;
        if sent == 0
            && !snapshot.pairs.iter().any(|pair| {
                pair.id == reference_pair
                    && pair
                        .outgoing
                        .iter()
                        .any(|flow| !flow.presentation
                            && !snapshot.linked_outputs.local_media.contains(&flow.id)
                            && self.sent_outputs.contains(&flow.id))
            })
        {
            return None;
        }
        let remaining = path.available_bps?.saturating_sub(sent);
        Some(remaining >= cost_bps)
    }

    /// Price the requested screen from evidence associated with that publication.
    pub fn screen_copy_cost(
        &self,
        snapshot: &Snapshot,
        publication_id: Uuid,
        reference_pair: Uuid,
    ) -> Option<u64> {
        let reference = snapshot
            .pairs
            .iter()
            .find(|pair| pair.id == reference_pair)?;
        snapshot.publications.iter().find(|publication| {
            publication.id == publication_id
                && publication.kind == Kind::Screen
                && !publication.paused
        })?;
        let measured = |pair: &PairInfo| {
            pair.outgoing
                .iter()
                .filter(|flow| flow.publication_id == publication_id && !flow.presentation
                    && !snapshot.linked_outputs.local_media.contains(&flow.id))
                .filter_map(|flow| self.outputs.get(&flow.id).copied())
                .filter(|bps| *bps > 0)
                .max()
        };
        measured(reference)
            .or_else(|| {
                self.copy_costs
                    .get(&publication_id)
                    .copied()
                    .filter(|bps| *bps > 0)
            })
            .or_else(|| {
                snapshot
                    .pairs
                    .iter()
                    .filter(|pair| self.paths.contains_key(&pair.id))
                    .filter_map(measured)
                    .max()
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wire::{FlowBinding, PublicationInfo};

    fn id(n: u128) -> Uuid {
        Uuid::from_u128(n)
    }

    fn fixture() -> (Snapshot, SenderRates) {
        let mut snapshot = crate::channel::Channel::new("owner".into(), vec![]).snapshot(id(1));
        for (number, room) in [(10, "first"), (20, "second")] {
            snapshot.publications.push(PublicationInfo {
                id: id(number),
                session_id: id(1),
                user_id: id(1),
                room_id: room.into(),
                kind: Kind::Screen,
                screen: None,
                paused: false,
                audience: vec![],
                video_settings: None,
            });
        }
        let flow = |number, publication| FlowBinding {
            id: id(number),
            publication_id: id(publication),
            input_flow_id: None,
            selected: true,
            presentation: false,
        };
        let pair = |number, outgoing| PairInfo {
            id: id(number),
            peer_id: id(number + 100),
            outgoing,
            incoming: vec![],
            rooms: vec![],
            udp_preparation: None,
            can_receive_large_h264: false,
            can_receive_video_layers: false,
        };
        snapshot.pairs = vec![pair(30, vec![flow(11, 10)]), pair(31, vec![flow(22, 20)])];
        let rates = SenderRates {
            paths: [
                (
                    id(30),
                    PathRate {
                        available_bps: Some(2_803_000),
                        sent_bps: Some(1_363_000),
                    },
                ),
                (
                    id(31),
                    PathRate {
                        available_bps: Some(2_700_000),
                        sent_bps: Some(1_357_000),
                    },
                ),
            ]
            .into(),
            outputs: [(id(11), 1_254_000)].into(),
            sent_outputs: [id(11)].into(),
            copy_costs: [(id(10), 300_000)].into(),
        };
        (snapshot, rates)
    }

    fn pending() -> PendingScreenCopy {
        PendingScreenCopy {
            pair_id: id(31),
            flow_id: id(22),
            publication_id: id(10),
            previous_flow_id: None,
            check_id: None,
        }
    }

    #[test]
    fn one_reference_before_headroom_even_when_pair_order_changes() {
        let (mut snapshot, mut rates) = fixture();
        rates.outputs.insert(id(22), 1_500_000);
        rates.sent_outputs.insert(id(22));
        for _ in 0..2 {
            assert_eq!(rates.screen_reference(&snapshot, None, |_, _| true), Some((id(31), id(22))));
            assert_eq!(rates.screen_reference(&snapshot, Some(id(10)), |_, _| true), Some((id(30), id(11))));
            assert_eq!(rates.screen_reference(&snapshot, None, |_, flow| flow != id(22)), Some((id(30), id(11))));
            snapshot.pairs.reverse();
        }
        snapshot.publications[1].kind = Kind::Voice;
        assert_eq!(rates.screen_reference(&snapshot, None, |_, _| true), Some((id(30), id(11))));
        snapshot.publications[1].kind = Kind::Screen;
        snapshot.publications[1].paused = true;
        assert_eq!(rates.screen_reference(&snapshot, None, |_, _| true), Some((id(30), id(11))));
        snapshot.publications[1].paused = false;
        snapshot.pairs[1].outgoing[0].selected = false;
        snapshot.linked_outputs.local_media.insert(id(11));
        assert_eq!(rates.screen_reference(&snapshot, None, |_, _| true), None);
    }

    #[test]
    fn delegation_requires_current_copy_proof() {
        let (mut snapshot, mut rates) = fixture();
        assert_eq!(rates.delegated_copy_cost(&snapshot, pending()), None);
        let copy = PendingScreenCopy { check_id: Some(id(51)), previous_flow_id: Some(id(41)), ..pending() };
        assert_eq!(rates.delegated_copy_cost(&snapshot, copy), None);
        rates.sent_outputs.insert(id(41));
        assert_eq!(rates.delegated_copy_cost(&snapshot, copy), Some(300_000));
        snapshot.linked_outputs.local_media.insert(copy.flow_id);
        assert_eq!(rates.delegated_copy_cost(&snapshot, copy), None);
    }

    #[test]
    fn only_the_reference_pair_sets_headroom() {
        let (snapshot, mut rates) = fixture();
        assert_eq!(
            rates.screen_copy_fits(&snapshot, pending(), id(30)),
            Some(true)
        );
        rates.paths.get_mut(&id(30)).unwrap().available_bps = Some(2_000_000);
        rates.paths.get_mut(&id(31)).unwrap().available_bps = Some(5_000_000);
        assert_eq!(
            rates.screen_copy_fits(&snapshot, pending(), id(30)),
            Some(false)
        );
        rates.paths.get_mut(&id(30)).unwrap().sent_bps = None;
        assert_eq!(rates.screen_copy_fits(&snapshot, pending(), id(30)), None);
    }

    #[test]
    fn measured_zero_reference_can_approve_a_copy() {
        let (snapshot, mut rates) = fixture();
        let path = rates.paths.get_mut(&id(30)).unwrap();
        path.sent_bps = Some(0);
        rates.outputs.insert(id(11), 0);
        assert_eq!(
            rates.screen_copy_fits(&snapshot, pending(), id(30)),
            Some(true)
        );
    }

    #[test]
    fn previous_copy_requires_sent_output_proof() {
        let (snapshot, mut rates) = fixture();
        let fourth = PendingScreenCopy {
            previous_flow_id: Some(id(22)),
            ..pending()
        };
        rates.outputs.insert(id(22), 0);
        assert_eq!(rates.screen_copy_fits(&snapshot, fourth, id(30)), None);
        rates.sent_outputs.insert(id(22));
        assert_eq!(
            rates.screen_copy_fits(&snapshot, fourth, id(30)),
            Some(true)
        );
    }

    #[test]
    fn unknown_or_paused_copy_cost_cannot_approve_a_copy() {
        let (mut snapshot, mut rates) = fixture();
        rates.outputs.remove(&id(11));
        rates.copy_costs.clear();
        assert_eq!(rates.screen_copy_fits(&snapshot, pending(), id(30)), None);
        rates.copy_costs.insert(id(10), 1_440_000);
        assert_eq!(
            rates.screen_copy_fits(&snapshot, pending(), id(30)),
            Some(true)
        );
        snapshot.publications[0].paused = true;
        assert_eq!(rates.screen_copy_fits(&snapshot, pending(), id(30)), None);
    }
}
