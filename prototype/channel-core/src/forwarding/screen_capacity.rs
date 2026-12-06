use crate::wire::{Kind, PairInfo, Snapshot};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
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
    /// An encoded input's measured cost, or the configured send cost before the first output.
    pub copy_costs: BTreeMap<Uuid, u64>,
}

impl SenderRates {
    /// Answer one additional copy against a current, actively sending reference pair.
    pub fn screen_copy_fits(
        &self,
        snapshot: &Snapshot,
        publication_id: Uuid,
        reference_pair: Uuid,
    ) -> Option<bool> {
        let path = self.paths.get(&reference_pair)?;
        let sent = path.sent_bps.filter(|bps| *bps > 0)?;
        let remaining = path.available_bps?.saturating_sub(sent);
        let cost = self.screen_copy_cost(snapshot, publication_id, reference_pair)?;
        Some(remaining >= cost)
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
                .filter(|flow| flow.publication_id == publication_id && !flow.presentation)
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
            copy_costs: [(id(10), 300_000)].into(),
        };
        (snapshot, rates)
    }

    #[test]
    fn only_the_reference_pair_sets_headroom() {
        let (snapshot, mut rates) = fixture();
        assert_eq!(
            rates.screen_copy_fits(&snapshot, id(10), id(30)),
            Some(true)
        );
        rates.paths.get_mut(&id(30)).unwrap().available_bps = Some(2_000_000);
        rates.paths.get_mut(&id(31)).unwrap().available_bps = Some(5_000_000);
        assert_eq!(
            rates.screen_copy_fits(&snapshot, id(10), id(30)),
            Some(false)
        );
        rates.paths.get_mut(&id(30)).unwrap().sent_bps = None;
        assert_eq!(rates.screen_copy_fits(&snapshot, id(10), id(30)), None);
    }

    #[test]
    fn unknown_or_paused_copy_cost_cannot_approve_a_copy() {
        let (mut snapshot, mut rates) = fixture();
        rates.outputs.remove(&id(11));
        rates.copy_costs.clear();
        assert_eq!(rates.screen_copy_fits(&snapshot, id(10), id(30)), None);
        rates.copy_costs.insert(id(10), 1_440_000);
        assert_eq!(
            rates.screen_copy_fits(&snapshot, id(10), id(30)),
            Some(true)
        );
        snapshot.publications[0].paused = true;
        assert_eq!(rates.screen_copy_fits(&snapshot, id(10), id(30)), None);
    }
}
