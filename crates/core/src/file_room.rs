//! Live uploader endpoints and recipient demand on confirmed room paths.
use crate::{
    attachment::AttachmentDescriptor,
    identity::Endpoint,
    routes::{ActivityScope, ByteTree, RelayLimits},
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use uuid::Uuid;

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileKey {
    pub room_id: String,
    pub message_seq: u64,
    pub attachment_id: Uuid,
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FilePlan {
    pub author_id: Uuid,
    pub room_id: String,
    pub message_seq: u64,
    pub attachment: AttachmentDescriptor,
    pub source_id: Option<Uuid>,
    pub upstream: Option<Uuid>,
    pub downstream: Vec<Uuid>,
    pub receiving: bool,
}
#[derive(Clone)]
struct File {
    author_id: Uuid,
    attachment: AttachmentDescriptor,
    holders: BTreeSet<Uuid>,
    receivers: BTreeSet<Uuid>,
    bytes: ByteTree,
}
impl File {
    fn needs_route(&self) -> bool {
        !self.holders.is_empty() && !self.receivers.is_empty()
    }
}
#[derive(Clone, Default)]
pub(crate) struct FileRoom {
    files: BTreeMap<(u64, Uuid), File>,
}
impl FileRoom {
    pub fn has_route_work(&self) -> bool {
        self.files.values().any(File::needs_route)
    }

    pub fn available(&self, key: &(u64, Uuid), receiver: Uuid, endpoints: &BTreeMap<Uuid, Endpoint>,
        limits: &RelayLimits, helpers: &BTreeMap<Uuid, Uuid>) -> bool {
        let receivers = [receiver].into();
        let scope = ActivityScope::new(helpers, &receivers);
        self.files.get(key).is_some_and(|file| file.holders.iter().copied().any(|source| {
            endpoints.get(&source).is_some_and(|endpoint| {
                let class = scope.output(source, source, receiver, None);
                endpoint.connected && (source == receiver || limits.output_limit(class, source) != Some(0))
            })
        }))
    }

    pub fn install(
        &mut self,
        session: Uuid,
        seq: u64,
        author_id: Uuid,
        attachment: AttachmentDescriptor,
        offer: bool,
    ) {
        let key = (seq, attachment.id);
        let file = self.files.entry(key).or_insert_with(|| File {
            author_id,
            attachment,
            holders: BTreeSet::new(),
            receivers: BTreeSet::new(),
            bytes: ByteTree::default(),
        });
        if offer {
            file.holders.insert(session);
        } else {
            file.receivers.insert(session);
        }
    }
    pub fn remove(&mut self, session: Uuid, seq: u64, id: Uuid, offer: bool) {
        if let Some(file) = self.files.get_mut(&(seq, id)) {
            if offer {
                file.holders.remove(&session);
            } else {
                file.receivers.remove(&session);
            }
        }
        self.prune();
    }
    pub fn remove_messages(&mut self, from: u64, through: u64) -> BTreeSet<Uuid> {
        let mut participants = BTreeSet::new();
        for (_, file) in self
            .files
            .extract_if(.., |(seq, _), _| (from..=through).contains(seq))
        {
            participants.extend(file.holders);
            participants.extend(file.receivers);
        }
        participants
    }
    fn prune(&mut self) {
        self.files
            .retain(|_, file| !file.holders.is_empty() || !file.receivers.is_empty());
    }
    pub fn reconcile(&mut self, admitted: &BTreeSet<Uuid>, service: Option<Uuid>) {
        let routable = |id: &Uuid| admitted.contains(id) || service == Some(*id);
        for file in self.files.values_mut() {
            file.holders.retain(|id| admitted.contains(id));
            file.receivers.retain(|id| admitted.contains(id));
            if file.receivers.is_empty() {
                // The last reader left. The idle tree will not run route() to retire its branches.
                file.bytes.clear_branches();
            } else {
                file.bytes.retain_refused(&file.receivers, routable);
            }
            if file
                .bytes
                .source()
                .is_none_or(|source| !file.holders.contains(&source))
            {
                file.bytes.commit(file.holders.first().copied(), BTreeMap::new());
            }
        }
        self.prune();
    }
    pub fn refuse_branch(
        &mut self,
        seq: u64,
        id: Uuid,
        source: Uuid,
        sender: Uuid,
        downstream: Uuid,
    ) -> Result<(), &'static str> {
        let file = self
            .files
            .get_mut(&(seq, id))
            .ok_or("unassigned_file_branch")?;
        if !file.bytes.refuse(source, sender, downstream) {
            return Err("unassigned_file_branch");
        }
        Ok(())
    }
    pub fn byte_trees_mut(&mut self) -> impl Iterator<Item = &mut ByteTree> {
        self.files.values_mut().map(|file| &mut file.bytes)
    }
    pub fn waiting(&self) -> bool {
        self.files.values().any(|file| file.bytes.waiting(&file.receivers))
    }
    pub fn demand(&self) -> BTreeSet<Uuid> {
        self.files
            .values()
            .filter(|file| file.needs_route())
            .flat_map(|file| file.bytes.source().into_iter().chain(file.receivers.iter().copied()))
            .collect()
    }
    pub fn requested_holders(&self) -> impl Iterator<Item = Uuid> + '_ {
        self.files.values().filter(|file| !file.receivers.is_empty())
            .flat_map(|file| file.holders.iter().copied())
    }
    pub fn route(
        &mut self,
        endpoints: &BTreeMap<Uuid, Endpoint>,
        neighbors: &BTreeMap<Uuid, BTreeSet<Uuid>>,
        relays: &BTreeSet<Uuid>,
        limits: &RelayLimits,
        helpers: &BTreeMap<Uuid, Uuid>,
    ) {
        for file in self.files.values_mut().filter(|file| file.needs_route()) {
            let mut selected = None;
            let mut best_coverage = 0;
            let current = file.bytes.source();
            for source in current.into_iter().chain(
                file.holders
                    .iter()
                    .copied()
                    .filter(|id| Some(*id) != current),
            ) {
                let Some(endpoint) = endpoints.get(&source) else {
                    continue;
                };
                let grants = limits.clone().for_activity(helpers, &file.receivers);
                let parents = file.bytes.branches(source, &file.receivers, neighbors, relays, &grants);
                if parents.is_empty() && !endpoint.connected {
                    continue;
                }
                let coverage = file.receivers.iter()
                    .filter(|&&receiver| receiver == source || parents.contains_key(&receiver))
                    .count();
                if selected.is_none() || coverage > best_coverage {
                    selected = Some((source, parents));
                    best_coverage = coverage;
                }
                if coverage == file.receivers.len() {
                    break;
                }
            }
            let (source, parents) = selected.unzip();
            file.bytes.commit(source, parents.unwrap_or_default());
        }
    }
    pub(crate) fn collect_frontiers(
        &self,
        neighbors: &BTreeMap<Uuid, BTreeSet<Uuid>>,
        relays: &BTreeSet<Uuid>,
        limits: &RelayLimits,
        helpers: &BTreeMap<Uuid, Uuid>,
        unavailable: &BTreeSet<(Uuid, Uuid)>,
        frontiers: &mut Vec<crate::routes::DeliveryFrontier>,
    ) {
        for file in self.files.values().filter(|file| file.needs_route()) {
            let limits = limits.clone().for_activity(helpers, &file.receivers);
            file.bytes.collect_frontiers(&file.receivers, unavailable, neighbors, relays, &limits, frontiers);
        }
    }
    pub fn plans(&self, room_id: &str, session: Uuid) -> Vec<FilePlan> {
        self.files
            .iter()
            .filter_map(|((seq, _), file)| {
                let (upstream, downstream, receiving) =
                    file.bytes.branch(file.bytes.source(), &file.receivers, session)?;
                Some(FilePlan {
                    author_id: file.author_id,
                    room_id: room_id.into(),
                    message_seq: *seq,
                    attachment: file.attachment.clone(),
                    source_id: file.bytes.source(),
                    upstream,
                    downstream,
                    receiving,
                })
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn route(files: &mut FileRoom, edges: &[(Uuid, Uuid)], limits: &RelayLimits) {
        let mut neighbors = BTreeMap::<Uuid, BTreeSet<Uuid>>::new();
        for &(a, b) in edges {
            neighbors.entry(a).or_default().insert(b);
            neighbors.entry(b).or_default().insert(a);
        }
        let endpoints = neighbors
            .keys()
            .map(|&id| {
                (
                    id,
                    Endpoint {
                        helper_session_id: None,
                        linked_forwarding_limit: None,
                        can_use_peer_transport: true,
                        can_forward_strict_video: false,
                        connected: true,
                        member: crate::identity::Member { user_id: id },
                    },
                )
            })
            .collect();
        files.route(
            &endpoints,
            &neighbors,
            &neighbors.keys().copied().collect(),
            limits,
            &BTreeMap::new(),
        );
    }
    #[test]
    fn live_offers_follow_withdrawal_membership_and_history() {
        let [author, copy, reader] = [1, 2, 3].map(Uuid::from_u128);
        let mut files = FileRoom::default();
        let attachment = AttachmentDescriptor {
            id: Uuid::from_u128(10),
            name: "file.bin".into(),
            size: 3,
            media_type: "application/octet-stream".into(),
            sha256: crate::attachment::sha256_hex(b"abc"),
        };
        for seq in 1..=1001 {
            files.install(author, seq, author, attachment.clone(), true);
        }
        files.install(copy, 1001, author, attachment.clone(), true);
        files.install(reader, 1001, author, attachment.clone(), false);

        files.remove(author, 1, attachment.id, true);
        files.remove(author, 1001, attachment.id, true);
        assert!(files.remove_messages(1, 1).is_empty());
        assert_eq!(files.remove_messages(2, 500), [author].into());

        files.reconcile(&[copy, reader].into(), None);
        assert!(files.remove_messages(501, 1000).is_empty());
        assert_eq!(files.remove_messages(1001, 1001), [copy, reader].into());
        assert!(files.remove_messages(1001, 1001).is_empty());
    }

    #[test]
    fn ending_a_transfer_wakes_the_other_rooms_displaced_file_branch_once() {
        use super::*;
        use crate::{
            forwarding::ForwardingBudget,
            wire::{Command, PairInfo},
        };
        let id = Uuid::from_u128;
        let relay = id(1);
        let author = id(99);
        let attachment = AttachmentDescriptor {
            id: id(10),
            name: "file.bin".into(),
            size: 3,
            media_type: "application/octet-stream".into(),
            sha256: crate::attachment::sha256_hex(b"abc"),
        };
        let room = |reader| {
            let mut files = FileRoom::default();
            files.install(author, 1, author, attachment.clone(), true);
            files.install(reader, 1, author, attachment.clone(), false);
            let online = BTreeSet::from([author, relay, reader]);
            files.reconcile(&online, None);
            route(&mut files, &[(author, relay), (relay, reader)], &Default::default());
            files
        };
        let mut first = room(id(2));
        let mut waiting = room(id(3));
        let mut budget = ForwardingBudget::default();
        let mut raw = crate::channel::Channel::new("owner".into(), vec![]).snapshot(relay);
        raw.pairs.push(PairInfo {
            id: id(9),
            peer_id: id(3),
            rooms: vec!["waiting".into()],
            outgoing: vec![],
            incoming: vec![],
            udp_preparation: None,
            can_receive_large_h264: false,
            can_receive_video_layers: false,
        });
        raw.files = first.plans("first", relay);
        assert!(budget.apply(Some(1), &mut raw).is_empty());
        raw.files.extend(waiting.plans("waiting", relay));
        let reports = budget.apply(Some(1), &mut raw);
        let [Command::ByteBranchRefused {
            target: crate::wire::ByteBranchTarget::File { source_id, .. },
            downstream_id,
            ..
        }] = reports.as_slice()
        else {
            panic!("expected a targeted refusal")
        };
        waiting
            .refuse_branch(1, attachment.id, *source_id, relay, *downstream_id)
            .unwrap();
        route(&mut waiting, &[(author, relay), (relay, id(3))], &Default::default());
        raw.files = first.plans("first", relay);
        raw.files.extend(waiting.plans("waiting", relay));
        assert!(raw
            .files
            .iter()
            .filter(|p| p.room_id == "waiting")
            .all(|p| p.downstream.is_empty()));
        assert!(budget.apply(Some(1), &mut raw).is_empty());
        first.remove(id(2), 1, attachment.id, false);
        route(&mut first, &[(author, relay), (relay, id(2))], &Default::default());
        raw.files = first.plans("first", relay);
        raw.files.extend(waiting.plans("waiting", relay));
        assert!(
            matches!(budget.apply(Some(1),&mut raw).as_slice(),[Command::ForwardingAvailable{room_id,kind:Some(crate::forwarding::ForwardingKind::File)}] if room_id=="waiting")
        );
        assert!(budget.apply(Some(1), &mut raw).is_empty());
        for tree in waiting.byte_trees_mut() {
            tree.forwarding_available(relay);
        }
        route(&mut waiting, &[(author, relay), (relay, id(3))], &Default::default());
        raw.files = waiting.plans("waiting", relay);
        assert!(budget.apply(Some(1), &mut raw).is_empty());
        assert_eq!(raw.files[0].downstream, vec![id(3)]);
        assert_eq!(raw.files[0].upstream, Some(author));
    }
    #[test]
    fn a_reader_that_asks_before_the_uploader_returns_is_served_by_its_offer() {
        let [author, reader] = [1, 2].map(Uuid::from_u128);
        let members = [author, reader].into();
        let mut files = FileRoom::default();
        let attachment = AttachmentDescriptor {
            id: Uuid::from_u128(10), name: "file.bin".into(), size: 3,
            media_type: "application/octet-stream".into(),
            sha256: crate::attachment::sha256_hex(b"abc"),
        };
        for seq in 1..=21 {
            files.install(reader, seq, author, attachment.clone(), false);
            files.install(reader, seq, author, attachment.clone(), false);
        }
        files.reconcile(&members, None);
        route(&mut files, &[(author, reader)], &Default::default());
        let plans = files.plans("room", reader);
        assert_eq!(plans.len(), 21);
        assert!(plans.iter().all(|p| p.receiving && p.source_id.is_none() && p.upstream.is_none()));
        assert!(!files.waiting());
        assert!(files.demand().is_empty(), "a file nobody supplies asks nothing of the room");
        for seq in 1..=21 {
            files.install(author, seq, author, attachment.clone(), true);
        }
        files.reconcile(&members, None);
        route(&mut files, &[(author, reader)], &Default::default());
        let plans = files.plans("room", reader);
        assert_eq!(plans.len(), 21);
        assert!(plans.iter().all(|p| p.source_id == Some(author) && p.upstream == Some(author)));
        assert_eq!(files.demand(), [author, reader].into());
        files.remove_messages(1, 21);
        assert!(files.files.is_empty());
    }
    #[test]
    fn refused_transit_moves_to_another_uploader_endpoint() {
        let [author, transit, copy, reader] = [1, 2, 3, 4].map(Uuid::from_u128);
        let edges = [(author, transit), (transit, reader), (copy, reader)];
        let members = [author, transit, copy, reader].into();
        let mut files = FileRoom::default();
        let attachment = AttachmentDescriptor {
            id: Uuid::new_v4(),
            name: "file.bin".into(),
            size: 3,
            media_type: "application/octet-stream".into(),
            sha256: crate::attachment::sha256_hex(b"abc"),
        };
        for holder in [author, copy] {
            files.install(holder, 1, author, attachment.clone(), true);
        }
        files.install(reader, 1, author, attachment.clone(), false);
        files.reconcile(&members, None);
        let mut limits = RelayLimits::default();
        limits.overrides.extend([(author, 0), (copy, 0)]);
        route(&mut files, &edges, &limits);
        assert_eq!(files.plans("room", reader)[0].upstream, Some(transit));
        files
            .refuse_branch(1, attachment.id, author, transit, reader)
            .unwrap();
        route(&mut files, &edges, &limits);
        assert_eq!(files.plans("room", reader)[0].upstream, Some(copy));
        for tree in files.byte_trees_mut() {
            tree.forwarding_available(transit);
        }
        route(&mut files, &edges, &limits);
        assert_eq!(files.plans("room", reader)[0].source_id, Some(copy));
        for holder in [author, copy] {
            files.remove(holder, 1, attachment.id, true);
        }
        files.reconcile(&members, None);
        route(&mut files, &edges, &limits);
        assert_eq!(files.plans("room", reader)[0].source_id, None);
    }
}
