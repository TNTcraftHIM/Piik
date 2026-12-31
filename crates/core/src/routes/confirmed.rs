//! Plan one publication on confirmed room links. Every candidate extends the same
//! incumbent. Nothing in this search changes a grant or starts a connection.
use super::{ActivityPath, OutputClass, Plan, RelayLimits, ScreenDemand};
use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use uuid::Uuid;

/// Scratch data for one append-only candidate. A prefix needs either a
/// complete chain of media proofs or a complete chain of confirmed links.
#[derive(Clone, Copy)]
struct Prefix {
    depth: usize,
    ready: bool,
    confirmed: bool,
    contributions: usize,
}

struct Prefixes {
    nodes: BTreeMap<Uuid, Prefix>,
    // The publisher and its linked App spend the same origin allowance.
    origin: usize,
}

impl Prefixes {
    fn new(plan: &Plan, screen: &ScreenDemand, limits: &RelayLimits) -> Self {
        let root = Prefix {
            depth: 0,
            ready: true,
            confirmed: true,
            contributions: 0,
        };
        let mut paths = Self {
            nodes: BTreeMap::from([(plan.source, root)]),
            origin: 0,
        };
        for child in Plan::ordered_receivers(plan.source, &plan.parents) {
            paths.add(plan, screen, limits, child, plan.parents[&child]);
        }
        paths
    }

    fn add(
        &mut self,
        plan: &Plan,
        screen: &ScreenDemand,
        limits: &RelayLimits,
        child: Uuid,
        parent: Uuid,
    ) {
        let prefix = self.nodes.get_mut(&parent).unwrap();
        match limits.output(
            plan.source,
            parent,
            child,
            plan.parents.get(&parent).copied(),
        ) {
            OutputClass::Origin => self.origin += 1,
            OutputClass::Contribution
                if !limits
                    .shared
                    .get(&parent)
                    .is_some_and(|s| s.contains(&child)) =>
            {
                prefix.contributions += 1
            }
            _ => {}
        }
        let excluded = limits.fallback == Some(child) && !screen.relays.contains(&child);
        let next = Prefix {
            depth: prefix.depth + 1,
            ready: !excluded && prefix.ready && plan.ready.contains_key(&child),
            confirmed: !excluded
                && prefix.confirmed
                && screen
                    .neighbors
                    .get(&child)
                    .is_some_and(|peers| peers.contains(&parent)),
            contributions: 0,
        };
        self.nodes.insert(child, next);
    }

    fn used(&self, parent: Uuid, class: OutputClass, limits: &RelayLimits) -> usize {
        match class {
            OutputClass::Origin => self.origin,
            OutputClass::Internal => 0,
            OutputClass::Contribution => {
                limits.shared.get(&parent).map_or(0, BTreeSet::len)
                    + self.nodes.get(&parent).map_or(0, |p| p.contributions)
            }
        }
    }

    fn accepts(
        &self,
        plan: &Plan,
        limits: &RelayLimits,
        parent: Uuid,
        child: Uuid,
        input: Option<Uuid>,
    ) -> bool {
        !plan.branch_refused(parent, child)
            && plan.admit_with_count(parent, child, input, limits, |class| {
                self.used(parent, class, limits)
            })
    }

    fn sender(
        &self,
        plan: &Plan,
        parent: Uuid,
        screen: &ScreenDemand,
        helpers: &BTreeMap<Uuid, Uuid>,
        limits: &RelayLimits,
    ) -> Option<(usize, usize)> {
        let prefix = self.nodes.get(&parent)?;
        if !(prefix.ready || prefix.confirmed)
            || parent != plan.source
                && (!screen.relays.contains(&parent) || plan.is_display(parent, helpers, limits))
        {
            return None;
        }
        let class = limits.external_class(plan.source, parent, plan.parents.get(&parent).copied());
        Some((prefix.depth, self.used(parent, class, limits)))
    }

    /// All installed senders precede any newly discovered relay. Look at the
    /// target's confirmed neighbors first, using the same BFS order for ties.
    fn neighbor(
        &self,
        plan: &Plan,
        target: Uuid,
        screen: &ScreenDemand,
        helpers: &BTreeMap<Uuid, Uuid>,
        limits: &RelayLimits,
    ) -> Option<Uuid> {
        screen
            .neighbors
            .get(&target)?
            .iter()
            .filter_map(|&parent| {
                let rank = self.sender(plan, parent, screen, helpers, limits)?;
                self.accepts(
                    plan,
                    limits,
                    parent,
                    target,
                    plan.parents.get(&parent).copied(),
                )
                .then_some((rank, parent))
            })
            .min_by(|(left, a), (right, b)| {
                left.cmp(right).then_with(|| {
                    // Equal-depth siblings are visited by UUID under their common ancestor.
                    let (mut a, mut b) = (*a, *b);
                    while plan.parents.get(&a) != plan.parents.get(&b) {
                        a = plan.parents[&a];
                        b = plan.parents[&b];
                    }
                    a.cmp(&b)
                })
            })
            .map(|(_, parent)| parent)
    }
}

impl Plan {
    fn depths(&self) -> BTreeMap<Uuid, usize> {
        let mut depth = BTreeMap::from([(self.source, 0)]);
        for child in Self::ordered_receivers(self.source, &self.parents) {
            depth.insert(child, depth[&self.parents[&child]] + 1);
        }
        depth
    }

    /// Stop only when coverage, request order, edge count and depth are optimal.
    /// Otherwise compare the remaining candidates.
    fn optimal_extension(
        &self,
        first: &Plan,
        waiting: &[Uuid],
        screen: &ScreenDemand,
        limits: &RelayLimits,
    ) -> bool {
        let reached = waiting
            .iter()
            .filter(|id| first.parents.contains_key(id))
            .count();
        // A new transit-only node could be saved by a different tree.
        if first.parents.len() != self.parents.len() + reached {
            return false;
        }
        let depths = first.depths();
        let cap = limits.uniform_capacity();
        let mut fixed = BTreeMap::<Uuid, usize>::new();
        for &parent in self.parents.values() {
            *fixed.entry(parent).or_default() += 1;
        }
        // Filling a K-ary tree breadth first minimizes the total depth. All
        // candidates have exactly the same contribution from the fixed tree.
        let capacity_bound = cap.is_some_and(|k| {
            if fixed.values().any(|&count| count > k) {
                return false;
            }
            let mut left = first.parents.len();
            let (mut level, mut width, mut minimum) = (0, 1usize, 0);
            while left != 0 {
                level += 1;
                width = width.saturating_mul(k).min(left);
                left -= width;
                minimum += level * width;
            }
            depths.values().sum::<usize>() == minimum
        });
        let full = reached == waiting.len();
        if full && capacity_bound {
            return true;
        }

        // Every admissible new edge must stay inside this tree for its
        // coverage to be final. If depth can increase by at most one on each
        // such edge, no other path can get to any receiver in fewer hops.
        for (&parent, &depth) in &depths {
            if cap.is_some_and(|k| fixed.get(&parent).copied().unwrap_or(0) >= k) {
                continue;
            }
            for child in screen.neighbors.get(&parent).into_iter().flatten() {
                if *child == self.source || self.parents.contains_key(child) {
                    continue;
                }
                match depths.get(child) {
                    None if !full => return false,
                    Some(&d) if !capacity_bound && d > depth + 1 => return false,
                    _ => {}
                }
            }
        }
        true
    }

    /// Append branches on confirmed room pairs. The incumbent and its media
    /// proofs are read-only inputs to all candidates.
    pub(super) fn extend_confirmed(
        &mut self,
        screen: &ScreenDemand<'_>,
        helpers: &BTreeMap<Uuid, Uuid>,
        limits: &RelayLimits,
    ) {
        let waiting: Vec<_> = screen
            .order
            .iter()
            .copied()
            .filter(|peer| {
                !self.parents.contains_key(peer)
                    && screen.neighbors.contains_key(peer)
                    && *peer != self.source
            })
            .collect();
        if waiting.is_empty() {
            return;
        }
        // A batch of silent first hops can leave no way out of the source.
        // Avoid cloning the same refusals for every unreachable relay.
        if self.parents.is_empty()
            && !screen.neighbors.get(&self.source).is_some_and(|peers| {
                peers
                    .iter()
                    .any(|&peer| self.allowed_branch(self.source, peer, limits))
            })
        {
            return;
        }
        let fill = |plan: &mut Plan, order: &[Uuid]| {
            let mut viewers = order.iter().copied();
            let mut prefixes = None;
            let mut branch = Vec::new();
            while let Some(target) = viewers.next() {
                if plan.parents.contains_key(&target) {
                    continue;
                }
                // Direct links can skip building the prefix index.
                if prefixes.is_none()
                    && screen
                        .neighbors
                        .get(&plan.source)
                        .is_some_and(|p| p.contains(&target))
                    && plan.allowed_branch(plan.source, target, limits)
                {
                    plan.parents.insert(target, plan.source);
                    continue;
                }
                let paths = prefixes.get_or_insert_with(|| Prefixes::new(plan, screen, limits));
                if let Some(parent) = paths.neighbor(plan, target, screen, helpers, limits) {
                    branch.push((target, parent));
                } else {
                    let previous = plan.search(target, screen, helpers, limits, paths);
                    // A miss searched the entire reachable tree. Reuse it until the next placement.
                    let Some(mut next) = std::iter::once(target)
                        .chain(&mut viewers)
                        .find(|viewer| previous.contains_key(viewer))
                    else {
                        break;
                    };
                    while let Some(&upstream) = previous.get(&next) {
                        branch.push((next, upstream));
                        next = upstream;
                    }
                }
                for (child, parent) in branch.drain(..).rev() {
                    plan.parents.insert(child, parent);
                    paths.add(plan, screen, limits, child, parent);
                }
            }
        };
        let rank = |plan: &Plan| {
            let served: Vec<_> = waiting
                .iter()
                .map(|v| plan.parents.contains_key(v))
                .collect();
            let depths = plan.depths();
            let hops: usize = waiting.iter().filter_map(|v| depths.get(v)).sum();
            (
                served.iter().filter(|covered| **covered).count(),
                served,
                Reverse(plan.parents.len()),
                Reverse(hops),
            )
        };
        let mut best = self.clone();
        fill(&mut best, &waiting);
        // No waiting viewer is reachable from this tree, even through a relay.
        if best.parents.len() == self.parents.len() {
            return;
        }
        // Direct inputs attain full coverage with one new edge and one hop per viewer.
        if waiting
            .iter()
            .all(|viewer| best.parents.get(viewer) == Some(&self.source))
        {
            self.parents = best.parents;
            return;
        }
        if self.optimal_extension(&best, &waiting, screen, limits) {
            self.parents = best.parents;
            return;
        }
        // A component with no unused edge has just one path to each
        // reachable receiver. Reordering cannot improve any part of its rank.
        if std::iter::once(&self.source)
            .chain(best.parents.keys())
            .all(|peer| {
                screen
                    .neighbors
                    .get(peer)
                    .into_iter()
                    .flatten()
                    .all(|other| {
                        best.parents.get(peer) == Some(other)
                            || best.parents.get(other) == Some(peer)
                    })
            })
        {
            self.parents = best.parents;
            return;
        }
        // Each shared relay candidate gets first use of a
        // scarce slot. Compare complete trees after filling other demand.
        let mut best_score = rank(&best);
        for relay in screen.relays {
            if *relay == self.source
                || self.parents.contains_key(relay)
                || self.is_display(*relay, helpers, limits)
            {
                continue;
            }
            let Some(peers) = screen.neighbors.get(relay) else {
                continue;
            };
            let mut candidate = self.clone();
            fill(&mut candidate, std::slice::from_ref(relay));
            if !candidate.parents.contains_key(relay)
                || candidate.is_display(*relay, helpers, limits)
            {
                continue;
            }
            let mut served = usize::from(waiting.contains(relay));
            for &viewer in &waiting {
                if peers.contains(&viewer)
                    && !candidate.parents.contains_key(&viewer)
                    && candidate.allowed_branch(*relay, viewer, limits)
                {
                    candidate.parents.insert(viewer, *relay);
                    served += 1;
                }
            }
            if served < 2 {
                continue;
            }
            fill(&mut candidate, &waiting);
            let score = rank(&candidate);
            if score > best_score {
                best_score = score;
                best = candidate;
            }
        }
        // A leaf can end a capacity-limited path. Try narrower interior vertices first.
        // A source edge counts for entry but cannot extend a path back through its root.
        let mut previous = Vec::new();
        for exclude_source in [false, true] {
            if best_score.0 == waiting.len() {
                break;
            }
            if exclude_source
                && !waiting.iter().any(|viewer| {
                    !best.parents.contains_key(viewer)
                        && screen.relays.contains(viewer)
                        && limits.relay_limit(*viewer) != Some(0)
                })
            {
                break;
            }
            let mut order = waiting.clone();
            let priority = |viewer: &Uuid| {
                let peers = &screen.neighbors[viewer];
                let degree =
                    peers.len() - usize::from(exclude_source && peers.contains(&self.source));
                (degree <= 1, degree)
            };
            order.sort_by_key(priority);
            // On a cold start, break ties in a repeated order by trying
            // direct neighbors first. This can save a bridge for a later viewer.
            if exclude_source && self.parents.is_empty() && (order == waiting || order == previous)
            {
                order.sort_by_key(|viewer| {
                    (
                        priority(viewer),
                        !screen.neighbors[viewer].contains(&self.source),
                    )
                });
            }
            if order == waiting || order == previous {
                continue;
            }
            let mut candidate = self.clone();
            fill(&mut candidate, &order);
            let score = rank(&candidate);
            if score > best_score {
                best_score = score;
                best = candidate;
            }
            previous = order;
        }
        if best_score.0 < waiting.len()
            && self.parents.is_empty()
            && self.ready.is_empty()
            && limits.uniform_capacity() == Some(1)
            && helpers.is_empty()
            && waiting.iter().all(|peer| screen.relays.contains(peer))
        {
            best.try_chain(&waiting, screen, limits);
        }
        self.parents = best.parents;
    }

    /// A leaf uses the last available output. Try the narrowest remaining
    /// interior neighbor first. Keep the old audience even if a longer chain
    /// could be obtained by abandoning someone already served.
    fn try_chain(&mut self, waiting: &[Uuid], screen: &ScreenDemand, limits: &RelayLimits) {
        let mut remaining: BTreeMap<_, _> = waiting
            .iter()
            .enumerate()
            .map(|(order, &peer)| (peer, (order, 0usize)))
            .collect();
        for &peer in waiting {
            let degree = screen.neighbors[&peer]
                .iter()
                .filter(|id| remaining.contains_key(*id))
                .count();
            remaining.get_mut(&peer).unwrap().1 = degree;
        }

        let mut path = BTreeMap::new();
        let mut tail = self.source;
        while let Some(next) = screen.neighbors[&tail]
            .iter()
            .filter_map(|&v| {
                let &(order, degree) = remaining.get(&v)?;
                Some((degree == 0, degree, order, v))
            })
            .min()
            .map(|(_, _, _, v)| v)
        {
            // Every sender is used once, with no shared slots or local links.
            if self.branch_refused(tail, next) || !limits.permits(self.source, tail, next) {
                return;
            }
            path.insert(next, tail);
            remaining.remove(&next);
            // Physical room pairs are symmetric. Refusals apply separately to a direction.
            for peer in &screen.neighbors[&next] {
                if let Some((_, degree)) = remaining.get_mut(peer) {
                    *degree -= 1;
                }
            }
            tail = next;
        }
        let served = waiting
            .iter()
            .filter(|peer| self.parents.contains_key(peer))
            .count();
        if path.len() > served && remaining.keys().all(|id| !self.parents.contains_key(id)) {
            self.parents = path;
        }
    }

    #[cfg(test)]
    pub(super) fn search_paths(
        &self,
        target: Uuid,
        screen: &ScreenDemand,
        helpers: &BTreeMap<Uuid, Uuid>,
        limits: &RelayLimits,
    ) -> BTreeMap<Uuid, Uuid> {
        self.search(
            target,
            screen,
            helpers,
            limits,
            &Prefixes::new(self, screen, limits),
        )
    }

    fn search(
        &self,
        target: Uuid,
        screen: &ScreenDemand,
        helpers: &BTreeMap<Uuid, Uuid>,
        limits: &RelayLimits,
        prefixes: &Prefixes,
    ) -> BTreeMap<Uuid, Uuid> {
        let mut queue: VecDeque<_> = self
            .children()
            .subtree(self.source)
            .into_iter()
            .filter_map(|peer| {
                prefixes
                    .sender(self, peer, screen, helpers, limits)
                    .map(|rank| (rank, peer))
            })
            .collect();
        queue.make_contiguous().sort_by_key(|&(rank, _)| rank);
        let mut visited = BTreeSet::from([self.source]);
        let mut previous = BTreeMap::new();
        while let Some((_, parent)) = queue.pop_front() {
            let input = previous
                .get(&parent)
                .or_else(|| self.parents.get(&parent))
                .copied();
            for &child in screen.neighbors.get(&parent).into_iter().flatten() {
                if self.parents.contains_key(&child)
                    || visited.contains(&child)
                    || !prefixes.accepts(self, limits, parent, child, input)
                {
                    continue;
                }
                // A presentation leaf can be reached again on a longer path that may forward.
                if child != target && self.presentation_leaf(parent, child, helpers, limits) {
                    previous.entry(child).or_insert(parent);
                    continue;
                }
                visited.insert(child);
                previous.insert(child, parent);
                if child == target {
                    return previous;
                }
                if screen.relays.contains(&child) {
                    queue.push_back(((0, 0), child));
                }
            }
        }
        previous
    }
}

impl RelayLimits<'_> {
    // Only ordinary, independently charged outputs have this uniform bound.
    fn uniform_capacity(&self) -> Option<usize> {
        self.default.filter(|&k| {
            k > 0
                && self.source_direct_limit.unwrap_or(k) == k
                && self.activity_path == ActivityPath::PeerFirst
                && self.fallback.is_none()
                && self.shared.is_empty()
                && self.overrides.is_empty()
                && self.activity_scope.helpers.is_none_or(BTreeMap::is_empty)
        })
    }
}
