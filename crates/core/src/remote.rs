//! Domain directory and the current live room-host binding. No room policy lives here.
use crate::{
    host::*,
    identity::{Endpoint, Identity, Member},
    transport::{pair, TransportBook},
    wire::{Command, ConversationRoomInfo, OfflineReason, Permission, Room, RoomAccess, RoomCapabilities, RoomDelivery, WatchByteSource},
};
use std::collections::{BTreeMap, BTreeSet};
use uuid::Uuid;

// One unresponsive writer must not retain an unlimited backlog of caller contexts.
// Leave room for simultaneous flow reports when a multi-screen room reconnects.
pub(crate) const MAX_PENDING_ROOM_REQUESTS: usize = 256;

// Allow two slow socket legs (26 s each at the Domain) plus writer time.
// This only bounds the caller's wait. Storage and projections can still finish.
pub const ROOM_REQUEST_WAIT_MS: u64 = 60_000;

#[derive(Clone)]
pub(crate) struct Binding {
    id: Uuid,
    session: Uuid,
    connection: Uuid,
    revision: u64,
    // A failed link retires routes. A new binding or scope update also retires the previous participant set.
    projection_floor: u64,
    scope_floor: u64,
    retired_through: u64,
    // Conversation needs a covering read policy after registration or possible revocation.
    read_floor: u64,
    applied_revision: u64,
    // A covering Sync issued after the session lost its old connection.
    connection_updates: BTreeMap<Uuid, u64>,
    // Unlike personal directory history, a reader's helper follows only the current projection.
    reading_helpers: BTreeSet<Uuid>,
    replies: BTreeMap<u64, ReplyOwner>,
    // The writer may repeat a selection after the provider went offline
    // before admission. Only a fresh selection can revive that exact resource.
    pub(crate) unadmitted: BTreeMap<Uuid, (Uuid, WatchByteSource)>,
    failed_pairs: BTreeMap<(Uuid, Uuid), u64>,
}

impl Binding {
    pub(crate) fn delivery(&self) -> RoomDelivery {
        RoomDelivery {
            host_session_id: self.session,
            binding_id: self.id,
        }
    }

    pub(crate) fn invalidate_scope(&mut self) {
        self.invalidate_scope_at(self.revision);
    }

    fn invalidate_scope_at(&mut self, revision: u64) {
        self.projection_floor = revision;
        self.scope_floor = revision;
    }

    // What the applied output is current for. A reader asks by the name of what it needs, so the
    // floors are compared here and nowhere else.

    /// The applied output knows the present participants.
    pub(crate) fn scope_current(&self) -> bool {
        self.applied_revision >= self.scope_floor
    }

    /// Its routes stand: no failed link and no change of participants has retired them.
    pub(crate) fn routes_current(&self) -> bool {
        self.applied_revision >= self.projection_floor
    }

    /// It covers the read policy that a registration or a possible revocation asked for.
    pub(crate) fn read_policy_current(&self) -> bool {
        self.applied_revision >= self.read_floor
    }

    pub(crate) fn awaiting_pair_failure(&self) -> bool {
        self.scope_current() && !self.routes_current()
    }

    pub(crate) fn id(&self) -> Uuid {
        self.id
    }

    pub(crate) fn session(&self) -> Uuid {
        self.session
    }

    pub(crate) fn connection(&self) -> Uuid {
        self.connection
    }

    /// This is the binding with this id, held by this host session.
    pub(crate) fn identified_by(&self, id: Uuid, session: Uuid) -> bool {
        self.id == id && self.session == session
    }

    /// The binding has issued an input at this revision.
    pub(crate) fn issued(&self, revision: u64) -> bool {
        revision <= self.revision
    }

    pub(crate) fn reply(&self, revision: u64) -> Option<&ReplyOwner> {
        self.replies.get(&revision)
    }

    /// Keep the original context for late output validation. A covering Sync
    /// releases unanswered revisions even if their individual replies were lost.
    /// Only the original deletion can authorize a committed directory removal.
    pub(crate) fn expire_requests(&mut self, now: u64, room: &str, replies: &mut Vec<RetiredRoomReply>) -> bool {
        let mut sync = false;
        self.replies.retain(|&revision, owner| {
            let ReplyOwner::Request { context, expired, delete, .. } = owner else { return true };
            if *expired || now.saturating_sub(context.now) < ROOM_REQUEST_WAIT_MS { return true; }
            *expired = true;
            if context.request_id.is_some() {
                replies.push((room.to_owned(), RoomReply { context: context.clone(), result: RoomResult::Unknown }));
            }
            sync |= revision > self.applied_revision;
            *delete || revision > self.applied_revision
        });
        sync
    }

    pub(crate) fn accepts_request(&self) -> bool {
        self.replies.len() < MAX_PENDING_ROOM_REQUESTS
    }

    // A linked endpoint can change an actor's pending turn before the first grant.
    // This relation must not change the endpoints that a room writer may see.
    pub(crate) fn pending_member(&self, user: Uuid) -> bool {
        self.replies.values().any(|owner| matches!(owner,
            ReplyOwner::Request { member, .. } if member.user_id == user))
    }

    // A retry preserves the current source. A successful stop ends the old
    // activity even if a later projection covers both the stop and the restart.
    pub(crate) fn selected_source(
        &self, output: &HostOutput, owner: Uuid, activity: Uuid, source: &WatchByteSource,
    ) -> bool {
        let mut stopped = false;
        let mut selected = false;
        for (&revision, request) in self.replies.range(..=output.revision) {
            let ReplyOwner::Request { context, watch: Some(change), completion, .. } = request
                else { continue; };
            if context.session_id != owner { continue; }
            let result = if revision == output.revision {
                output.reply.as_ref().map(|reply| &reply.result)
            } else {
                completion.as_ref()
            };
            match (change, result) {
                (WatchChange::Stop(id), Some(RoomResult::Done)) if *id == activity => {
                    stopped = true;
                    selected = false;
                }
                (WatchChange::Select(id, value), Some(RoomResult::Done)) if *id == activity => {
                    selected = value == source;
                }
                (WatchChange::Select(id, value), Some(RoomResult::WatchReady { .. })) if *id == activity
                    && (stopped || !self.unadmitted.contains_key(id)) => {
                    selected = value == source;
                    stopped = false;
                }
                _ => {}
            }
        }
        selected
    }

    /// An output's reply answers what this revision is owed and nothing else: a
    /// request's own context, once; no reply for a route wake or an unowned
    /// revision; a deletion only with its data removed, for a request to delete.
    pub(crate) fn validate_reply(&self, revision: u64, reply: Option<&RoomReply>) -> Result<(), &'static str> {
        let valid = match (self.replies.get(&revision), reply) {
            (Some(ReplyOwner::Request { context, completion, delete, .. }), Some(reply)) => {
                context.same_request(&reply.context)
                    && completion.is_none()
                    && match &reply.result {
                        RoomResult::Deleted { data_removed } => *data_removed && *delete,
                        // A successful invitation can wait here for a covering projection.
                        // Apply the same bound as the stored room policy before retaining it.
                        RoomResult::Invite { key }
                        | RoomResult::InviteState { invitation: crate::wire::RoomInvitation::Available { key } } =>
                            crate::wire::valid_id(key),
                        _ => true,
                    }
            }
            (Some(ReplyOwner::Request { .. }), None) => false,
            (Some(ReplyOwner::RouteWake) | None, reply) => reply.is_none(),
        };
        valid.then_some(()).ok_or("invalid_room_reply")
    }

    pub(crate) fn route_wake_pending(&self) -> bool {
        self.replies
            .values()
            .any(|owner| matches!(owner, ReplyOwner::RouteWake))
    }

    pub(crate) fn cover_connection_loss(&mut self, peer: Uuid) {
        // The Sync was just issued. Only earlier turns still in flight can
        // name a new lease that relied on the previous connection.
        if self.revision > self.applied_revision + 1 {
            self.connection_updates.insert(peer, self.revision);
        }
    }

    pub(crate) fn lost_confirmation(
        &self, revision: u64, projection: &RoomProjection, transports: &TransportBook, identity: &Identity,
    ) -> bool {
        if self.connection_updates.is_empty() || revision <= self.applied_revision { return false; }
        let retired = |peer| self.connection_updates.get(&peer).is_some_and(|&update| revision < update);
        projection.route_pairs()
            // A late failure report can remove the old pair before the writer answers.
            .any(|edge| (retired(edge.0) || retired(edge.1)) && !transports.is_confirmed(edge, identity))
    }

    /// The input at this revision asked for a read policy that no output has covered yet.
    pub(crate) fn needs_read_policy(&self, revision: u64) -> bool {
        revision == self.read_floor && !self.read_policy_current()
    }

    pub(crate) fn retirement_needs_sync(&self) -> bool {
        !self.routes_current() || self.applied_revision != self.revision
    }

    /// A turn issued before a departure may have admitted that session for the first time.
    pub(crate) fn predates_departure(&self, revision: u64) -> bool {
        revision <= self.retired_through
    }

    /// An output at this revision carries routes that no failed link has retired.
    pub(crate) fn routes_covered_by(&self, revision: u64) -> bool {
        revision >= self.projection_floor
    }

    pub(crate) fn pair_failed(&self, pair: (Uuid, Uuid)) -> bool {
        self.failed_pairs.contains_key(&pair)
    }

    // Keep the invalidation until the writer acknowledges a covering input,
    // even when its signaling socket cannot currently receive that input.
    pub(crate) fn retire_pair(&mut self, edge: (Uuid, Uuid)) {
        let revision = self.retire_routes();
        self.failed_pairs.insert(edge, revision);
    }

    /// What a registration asks for: the previous participant set is retired, as in
    /// `invalidate_scope`, and conversation waits for a covering read policy.
    pub(crate) fn invalidate_scope_and_read_policy(&mut self) {
        self.invalidate_scope();
        self.read_floor = self.revision;
    }

    /// A failed link retires the routes: the next input asks for a covering projection.
    /// Returns the revision that asks for it.
    pub(crate) fn retire_routes(&mut self) -> u64 {
        self.revision += 1;
        self.projection_floor = self.revision;
        self.revision
    }

    pub(crate) fn take_reply(&mut self, revision: u64) -> Option<ReplyOwner> {
        self.replies.remove(&revision)
    }

    /// Record the host's answer at this revision and release every reply that is now ready.
    /// `current` says whether a waiting request's session and member still stand.
    pub(crate) fn settle_reply(
        &mut self,
        revision: u64,
        reply: Option<RoomReply>,
        current: impl Fn(&RequestContext, &Member) -> bool,
    ) -> Vec<RoomReply> {
        if let Some(ReplyOwner::Request { completion, .. }) =
            self.replies.get_mut(&revision)
        {
            *completion = Some(reply.unwrap().result);
        } else {
            self.replies.remove(&revision);
        }
        let ready: Vec<_> = self
            .replies
            .iter()
            .filter_map(|(revision, owner)| {
                let ReplyOwner::Request {
                    context,
                    member,
                    completion: Some(result),
                    ..
                } = owner
                else {
                    return None;
                };
                let current = current(context, member);
                (*revision <= self.applied_revision
                    || !current
                    || matches!(result, RoomResult::Unknown | RoomResult::Error { .. }))
                .then_some((*revision, current))
            })
            .collect();
        ready
            .into_iter()
            .filter_map(|(revision, current)| {
                let ReplyOwner::Request {
                    context,
                    completion,
                    expired,
                    watch,
                    ..
                } = self.replies.remove(&revision).unwrap()
                else {
                    unreachable!()
                };
                if expired { return None; }
                let unadmitted = matches!(completion, Some(RoomResult::WatchReady { .. } | RoomResult::Done))
                    && matches!(watch, Some(WatchChange::Select(id, source))
                        if self.unadmitted.get(&id).is_some_and(|(owner, value)|
                            *owner == context.session_id && *value == source));
                Some(RoomReply {
                    context,
                    result: if current && !unadmitted {
                        completion.unwrap()
                    } else {
                        RoomResult::Unknown
                    },
                })
            })
            .collect()
    }

    /// A covering projection acknowledges delivery. Keep that receipt only while
    /// `still_failing` says the physical failure still applies.
    pub(crate) fn forget_acknowledged_failures(&mut self, still_failing: impl Fn((Uuid, Uuid)) -> bool) {
        self.failed_pairs.retain(|&pair, revision| {
            *revision > self.applied_revision || still_failing(pair)
        });
    }

    #[cfg(test)]
    pub(crate) fn for_test(id: Uuid, session: Uuid, connection: Uuid, revision: u64, applied_revision: u64) -> Self {
        Self {
            id,
            session,
            connection,
            revision,
            projection_floor: applied_revision,
            scope_floor: applied_revision,
            retired_through: 0,
            read_floor: applied_revision,
            applied_revision,
            connection_updates: Default::default(),
            reading_helpers: Default::default(),
            replies: Default::default(),
            unadmitted: Default::default(),
            failed_pairs: Default::default(),
        }
    }
}

#[derive(Clone)]
pub(crate) enum WatchChange {
    Select(Uuid, WatchByteSource),
    Stop(Uuid),
}

#[derive(Clone)]
pub(crate) enum ReplyOwner {
    Request {
        context: RequestContext,
        member: Member,
        completion: Option<RoomResult>,
        watch: Option<WatchChange>,
        delete: bool,
        expired: bool,
    },
    RouteWake,
}

pub(crate) type RetiredRoomReply = (String, RoomReply);

#[derive(Clone)]
pub(crate) struct RemoteRoom {
    pub(crate) installation: Option<Uuid>,
    summary: RoomSummary,
    reservation: Option<Uuid>,
    offline_reason: OfflineReason,
    known_sessions: BTreeSet<Uuid>,
    binding: Option<Box<Binding>>,
    projection: Option<Box<RoomProjection>>,
}

enum DirectoryView<'a> {
    Projected(&'a RoomProjection, &'a RoomRecipient),
    Summary {
        summary: &'a RoomSummary,
        authorized: bool,
        can_manage: bool,
        available: bool,
    },
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum ByteActivity {
    File(u64, Uuid),
    Watch(Uuid),
}

struct ByteRoute<'a> {
    source: Option<Uuid>,
    upstream: &'a mut Option<Uuid>,
    downstream: &'a mut Vec<Uuid>,
    receiving: bool,
}

fn byte_routes(
    view: &mut RoomRecipient,
) -> impl Iterator<Item = (ByteActivity, ByteRoute<'_>)> {
    let files = view.files.iter_mut().map(|p| {
        (
            ByteActivity::File(p.message_seq, p.attachment.id),
            ByteRoute {
                source: p.source_id,
                upstream: &mut p.upstream,
                downstream: &mut p.downstream,
                receiving: p.receiving,
            },
        )
    });
    let watches = view.watch_bytes.iter_mut().map(|p| {
        (
            ByteActivity::Watch(p.activity_id),
            ByteRoute {
                source: Some(p.source.session_id),
                upstream: &mut p.upstream,
                downstream: &mut p.downstream,
                receiving: p.receiving,
            },
        )
    });
    files.chain(watches)
}

fn retire_byte_branches(
    projection: &mut RoomProjection,
    allowed: impl Fn(ByteActivity, Option<Uuid>, &BTreeSet<Uuid>, Uuid, Uuid) -> bool,
) -> bool {
    let mut trees: BTreeMap<_, BTreeMap<_, _>> = BTreeMap::new();
    for (&session, view) in &mut projection.views {
        for (id, branch) in byte_routes(view) {
            trees.entry(id).or_default().insert(session, branch);
        }
    }
    let mut changed = false;
    for (activity, mut tree) in trees {
        let source = tree.values().next().and_then(|branch| branch.source);
        let receivers = tree.iter().filter_map(|(&id, branch)| branch.receiving.then_some(id)).collect();
        let cuts: BTreeSet<_> = tree.iter().flat_map(|(&session, branch)| {
            branch.upstream.map(|parent| (parent, session)).into_iter()
                .chain(branch.downstream.iter().map(move |&child| (session, child)))
        }).filter(|&(parent, child)| !tree.contains_key(&parent) || !tree.contains_key(&child)
            || !allowed(activity, source, &receivers, parent, child)).collect();
        for (mut parent, mut child) in cuts {
            if !tree.get(&child).is_some_and(|branch| *branch.upstream == Some(parent))
                && !tree.get(&parent).is_some_and(|branch| branch.downstream.contains(&child)) {
                continue;
            }
            changed = true;
            let mut disconnected = vec![child];
            while let Some(session) = disconnected.pop() {
                if let Some(branch) = tree.get_mut(&session) {
                    *branch.upstream = None;
                    disconnected.append(branch.downstream);
                }
            }
            // An upstream relay may have served only the disconnected subtree.
            while let Some(branch) = tree.get_mut(&parent) {
                branch.downstream.retain(|peer| *peer != child);
                if branch.receiving || !branch.downstream.is_empty() { break; }
                let Some(grandparent) = branch.upstream.take() else { break; };
                child = parent;
                parent = grandparent;
            }
        }
    }
    for (&session, view) in &mut projection.views {
        view.files.retain(|p| p.receiving || p.source_id == Some(session)
            || p.upstream.is_some() || !p.downstream.is_empty());
        view.watch_bytes.retain(|p| p.receiving || p.source.session_id == session
            || p.upstream.is_some() || !p.downstream.is_empty());
    }
    changed
}

fn retire_media_flows(projection: &mut RoomProjection, mut pending: Vec<Uuid>) -> bool {
    if pending.is_empty() { return false; }
    let mut children: BTreeMap<_, Vec<_>> = BTreeMap::new();
    for flow in &projection.flows {
        if let Some(input) = flow.input_flow_id {
            children.entry(input).or_default().push(flow.id);
        }
    }
    let mut retired = BTreeSet::new();
    while let Some(id) = pending.pop() {
        if retired.insert(id) { pending.extend(children.remove(&id).unwrap_or_default()); }
    }
    projection.flows.retain(|flow| !retired.contains(&flow.id));
    true
}

pub(crate) fn local_helper_pair(viewer: Uuid, helper: Uuid, endpoints: &BTreeMap<Uuid, Endpoint>) -> bool {
    viewer != helper && endpoints.get(&viewer).zip(endpoints.get(&helper)).is_some_and(|(v, h)| {
        h.member == v.member && h.can_use_peer_transport && v.can_use_peer_transport
    })
}

impl RoomProjection {
    // The writer retains assigned parents across signaling interruptions. Tell
    // it to release a detached pair only if no other activity still uses it.
    pub(crate) fn retire_watch_edges(&mut self, stale: &BTreeSet<(Uuid, Uuid, Uuid)>) -> BTreeSet<(Uuid, Uuid)> {
        if stale.is_empty() { return BTreeSet::new(); }
        retire_byte_branches(self, |activity, _, _, parent, child| match activity {
            ByteActivity::Watch(id) => !stale.contains(&(id, parent, child)),
            ByteActivity::File(..) => true,
        });
        let mut detached: BTreeSet<_> = stale.iter().map(|&(_, a, b)| pair(a, b)).collect();
        for live in self.route_pairs() {
            detached.remove(&live);
        }
        detached
    }
}

impl RemoteRoom {
    pub(crate) fn prune_projection(
        &mut self,
        endpoints: &BTreeMap<Uuid, Endpoint>,
        service_endpoint: Option<ServiceEndpoint>,
        policy: TransitPolicy,
        has_pair: impl Fn((Uuid, Uuid)) -> bool,
    ) {
        let host = self.binding().map(Binding::session);
        let Some(projection) = self.projection.as_deref_mut() else { return; };
        projection
            .views
            .retain(|session, _| endpoints.contains_key(session));
        let mut routable_sessions = BTreeSet::new();
        for (session, view) in &mut projection.views {
            let was_transit = view.transit_endpoint.is_some();
            view.transit_endpoint = view.transit_endpoint.filter(|endpoint| {
                Some(*endpoint) == service_endpoint
                    && endpoint.session_id == *session
                    && (projection.flows.iter().any(|flow| {
                            flow.sender == *session || flow.receiver == *session
                        })
                        || view.transits_bytes())
            });
            let ordinary = !was_transit
                || host == Some(*session)
                || projection.participant_session_ids.contains(session)
                || view.receives_or_supplies_bytes(*session);
            if endpoints[session].can_use_peer_transport && (view.transit_endpoint.is_some() || (view.reads() && ordinary)) {
                routable_sessions.insert(*session);
            }
        }
        let service_current = projection.allow_service_relay && service_endpoint.is_some_and(|endpoint| {
            projection.views.get(&endpoint.session_id).is_some_and(|view| view.transit_endpoint == Some(endpoint))
        });
        projection.relay_session_ids.retain(|id| routable_sessions.contains(id));
        let readable_sessions: BTreeSet<_> = projection
            .views
            .iter()
            .filter_map(|(session, view)| view.reads().then_some(*session))
            .collect();
        for (session, view) in &mut projection.views {
            view.helper_session_id = view.helper_session_id.filter(|helper| {
                view.reads() && endpoints[session].helper_session_id == Some(*helper)
                    && readable_sessions.contains(helper) && local_helper_pair(*session, *helper, endpoints)
            });
        }
        let helpers = projection.local_helpers();
        if let Some(binding) = &mut self.binding {
            binding.reading_helpers = helpers.iter().filter_map(|(reader, helper)| {
                projection.views[reader].reading.then_some(*helper)
            }).collect();
        }
        let service = service_endpoint.filter(|_| service_current).map(|endpoint| endpoint.session_id);
        projection
            .publications
            .retain(|p| readable_sessions.contains(&p.session_id));
        projection
            .watch_activities
            .retain(|a| readable_sessions.contains(&a.session_id));
        for activity in &mut projection.watch_activities {
            activity.viewers.retain(|viewer| {
                let session = &viewer.session_id;
                readable_sessions.contains(session)
                    && projection.views[session]
                        .watch_subscriptions
                        .iter()
                        .any(|subscription| subscription.id == activity.id)
            });
            if activity
                .byte_source
                .as_ref()
                .is_some_and(|source| !readable_sessions.contains(&source.session_id))
            {
                activity.byte_source = None;
            }
        }
        for publication in &mut projection.publications {
            publication
                .audience
                .retain(|viewer| readable_sessions.contains(&viewer.session_id));
        }
        projection
            .voice
            .retain(|v| readable_sessions.contains(&v.session_id));
        projection
            .participant_session_ids
            .retain(|session| readable_sessions.contains(session));
        let publications: BTreeMap<_, _> = projection.publications.iter()
            .map(|p| (p.id, (p.session_id, p.kind))).collect();
        for (session, view) in &mut projection.views {
            view.watch_bytes.retain(|plan| {
                routable_sessions.contains(session)
                    && projection.watch_activities.iter().any(|activity| {
                        activity.id == plan.activity_id
                            && activity.byte_source.as_ref() == Some(&plan.source)
                    })
            });
            if !routable_sessions.contains(session) {
                view.files.clear();
            }
            for file in &mut view.files {
                if file
                    .source_id
                    .is_some_and(|source| !readable_sessions.contains(&source))
                {
                    file.source_id = None;
                    file.upstream = None;
                    file.downstream.clear();
                }
            }
            if !view.reads() {
                view.files
                    .retain(|file| file.upstream.is_some() && !file.downstream.is_empty());
                view.watch_bytes
                    .retain(|plan| plan.upstream.is_some() && !plan.downstream.is_empty());
            }
            let reads = view.reads();
            view.watch_subscriptions.retain(|subscription| {
                reads
                    && projection
                        .watch_activities
                        .iter()
                        .any(|a| a.id == subscription.id)
            });
            view.subscriptions.retain(|id| publications.contains_key(id));
        }
        retire_byte_branches(projection, |_, source, receivers, parent, child| {
            routable_sessions.contains(&parent) && routable_sessions.contains(&child)
                && has_pair(pair(parent, child))
                && source.is_some_and(|source| policy.files.path(service).permits(source, parent, child,
                    crate::routes::ActivityScope::new(&helpers, receivers)))
        });
        let receivers = projection.media_receivers(policy, &helpers);
        let empty = BTreeSet::new();
        let mut retired = Vec::new();
        for flow in &mut projection.flows {
            let id = flow.publication_id;
            let Some(&(source, kind)) = publications.get(&id) else {
                retired.push(flow.id);
                continue;
            };
            let scope = crate::routes::ActivityScope::new(&helpers, receivers.get(&id).unwrap_or(&empty));
            flow.presentation = projection.views.get(&flow.receiver)
                .and_then(|view| view.screen_helper(id, kind)) == Some(flow.sender);
            if !routable_sessions.contains(&flow.sender) || !routable_sessions.contains(&flow.receiver)
                || !policy.media(kind).path(service).permits(source, flow.sender, flow.receiver, scope) {
                retired.push(flow.id);
            }
        }
        // A permitted local output still needs its retained source/input lineage.
        retire_media_flows(projection, retired);
    }

    pub fn failed_pair(&mut self, first: Uuid, second: Uuid) -> bool {
        let (Some(binding), Some(projection)) = (&mut self.binding, &mut self.projection) else {
            return false;
        };
        let pending = projection.flows.iter()
            .filter(|flow| pair(flow.sender, flow.receiver) == pair(first, second))
            .map(|flow| flow.id).collect();
        let lost_flow = retire_media_flows(projection, pending);
        let lost_byte_edge = retire_byte_branches(projection, |_, _, _, parent, child|
            pair(parent, child) != pair(first, second));
        if !lost_byte_edge && !lost_flow {
            return false;
        }
        binding.retire_pair(pair(first, second));
        true
    }

    pub fn drain_replies(&mut self) -> Vec<RetiredRoomReply> {
        let Some(binding) = &mut self.binding else {
            return Vec::new();
        };
        std::mem::take(&mut binding.replies)
            .into_values()
            .filter_map(|owner| match owner {
                ReplyOwner::Request { context, expired: false, .. } => Some((
                    self.summary.id.clone(),
                    RoomReply {
                        context,
                        result: RoomResult::Unknown,
                    },
                )),
                _ => None,
            })
            .collect()
    }

    pub fn pause(&mut self, reason: OfflineReason) -> Vec<RetiredRoomReply> {
        self.offline_reason = reason;
        let replies = self.drain_replies();
        self.binding = None;
        if let Some(projection) = &mut self.projection {
            projection.picture = None;
            projection.next_route_deadline = None;
            projection.flows.clear();
            projection.publications.clear();
            projection.watch_activities.clear();
            projection.voice.clear();
            projection.participant_session_ids.clear();
            for view in projection.views.values_mut() {
                view.subscriptions.clear();
                view.watch_subscriptions.clear();
                view.watch_bytes.clear();
                view.files.clear();
                view.reading = false;
                view.transit_endpoint = None;
            }
        }
        replies
    }

    pub fn restored(summary: RoomSummary) -> Self {
        Self {
            installation: None,
            summary,
            reservation: None,
            offline_reason: OfflineReason::Unknown,
            known_sessions: BTreeSet::new(),
            binding: None,
            projection: None,
        }
    }

    #[cfg(test)]
    pub(crate) fn hosted_for_test(binding: Binding, projection: RoomProjection) -> Self {
        Self {
            installation: Some(projection.history_lineage),
            summary: projection.summary.clone(),
            projection: Some(Box::new(projection)),
            binding: Some(Box::new(binding)),
            reservation: None,
            offline_reason: OfflineReason::Unknown,
            known_sessions: Default::default(),
        }
    }

    #[cfg(test)]
    pub(crate) fn replace_projection(&mut self, projection: RoomProjection) {
        self.projection = Some(Box::new(projection));
    }

    pub(crate) fn known_installation_changed(&mut self, installation: Uuid) {
        self.known_sessions.clear();
        self.installation = Some(installation);
    }

    pub(crate) fn summary(&self) -> &RoomSummary {
        &self.summary
    }

    pub(crate) fn projection(&self) -> Option<&RoomProjection> {
        self.projection.as_deref()
    }

    pub(crate) fn advance_history(&mut self, seq: u64) -> bool {
        self.projection.as_mut().is_some_and(|projection| projection.advance_history(seq))
    }

    pub(crate) fn consume_route_deadline(&mut self) {
        self.projection.as_mut().unwrap().next_route_deadline = None;
    }

    pub(crate) fn binding(&self) -> Option<&Binding> {
        self.binding.as_deref()
    }

    pub(crate) fn binding_mut(&mut self) -> Option<&mut Binding> {
        self.binding.as_deref_mut()
    }

    pub(crate) fn is_bound(&self) -> bool {
        self.binding.is_some()
    }

    /// Without a writer, only a former reader with a retained view can
    /// have a directory row alongside the creator. See directory_view.
    pub(crate) fn creator_only(&self) -> bool {
        self.binding.is_none() && (self.projection.is_none() || self.known_sessions.is_empty())
    }

    /// A hidden room can affect a non-creator's snapshot through a retained
    /// directory row or a projected view, including a transit-only view.
    pub(crate) fn directory_sessions(&self) -> impl Iterator<Item = &Uuid> {
        self.known_sessions.iter().chain(self.projection.iter().flat_map(|p| p.views.keys()))
    }

    fn hosted_by(&self, session: Uuid) -> bool {
        self.binding
            .as_ref()
            .is_some_and(|binding| binding.session == session)
    }

    /// A creator's session holds the room until it registers as host.
    pub(crate) fn is_reserved(&self) -> bool {
        self.reservation.is_some()
    }

    pub(crate) fn reserved_by(&self, session: Uuid) -> bool {
        self.reservation == Some(session)
    }

    pub(crate) fn reserve_for(&mut self, session: Uuid) {
        self.reservation = Some(session);
    }

    /// A host session registers the room: the same binding continues on a new
    /// connection when it resumes, otherwise a new binding replaces any earlier one.
    /// Returns the binding id and the replies the earlier binding still owed.
    pub(crate) fn bind(
        &mut self,
        session: Uuid,
        connection: Uuid,
        summary: RoomSummary,
        resume: Option<Uuid>,
    ) -> (Uuid, Vec<RetiredRoomReply>) {
        let continuing = self
            .binding
            .as_ref()
            .is_some_and(|binding| binding.session == session && Some(binding.id) == resume);
        let replies = self.drain_replies();
        if continuing {
            self.binding.as_mut().unwrap().connection = connection;
            if self.summary != summary {
                self.projection = None;
            }
        } else {
            self.binding = Some(Box::new(Binding {
                id: Uuid::new_v4(),
                session,
                connection,
                revision: 0,
                projection_floor: 0,
                scope_floor: 0,
                retired_through: 0,
                read_floor: 0,
                applied_revision: 0,
                connection_updates: BTreeMap::new(),
                reading_helpers: BTreeSet::new(),
                replies: BTreeMap::new(),
                unadmitted: BTreeMap::new(),
                failed_pairs: BTreeMap::new(),
            }));
            self.projection = None;
        }
        self.summary = summary;
        self.reservation = None;
        self.offline_reason = OfflineReason::Unknown;
        (self.binding.as_ref().unwrap().id, replies)
    }

    /// A retired session is no longer known here, and the room pauses if it was the host.
    pub(crate) fn retire_session(&mut self, session: Uuid, unlinked_user: Option<Uuid>, reason: OfflineReason) -> Vec<RetiredRoomReply> {
        self.known_sessions.remove(&session);
        if self.hosted_by(session) {
            return self.pause(reason);
        }
        if let Some(binding) = &mut self.binding {
            binding.retired_through = binding.revision;
            binding.connection_updates.remove(&session);
            // A pending deletion still authorizes the directory change after the writer commits.
            binding.replies.retain(|_, owner| !matches!(owner,
                ReplyOwner::Request { context, delete, completion, .. }
                    if context.session_id == session && (!*delete || completion.is_some())
            ));
            // Leaving can also change the remaining partner's forwarding limit
            // before the writer has returned the member's first room grant.
            if self.projection.as_ref().is_some_and(|p|
                p.views.contains_key(&session) || p.relay_session_ids.contains(&session))
                || unlinked_user.is_some_and(|user| binding.pending_member(user))
            {
                binding.invalidate_scope_at(binding.revision + 1);
            }
        }
        Vec::new()
    }

    /// Pauses and, unlike `pause`, also drops the projection, so the directory shows the
    /// room by its summary alone. The creation policy uses it for a room it no longer permits.
    pub(crate) fn pause_and_drop_projection(&mut self, reason: OfflineReason) -> Vec<RetiredRoomReply> {
        self.projection = None;
        self.known_sessions.clear();
        self.pause(reason)
    }

    /// A relaxed policy permits a manual start without implying a lost connection.
    pub(crate) fn lift_policy_pause(&mut self) {
        if self.offline_reason == OfflineReason::Paused {
            self.offline_reason = OfflineReason::Stopped;
        }
    }

    /// Apply a validated output and return the previous view for comparison
    /// only if its read policy was current.
    pub(crate) fn apply_output(
        &mut self,
        revision: u64,
        mut next: RoomProjection,
        scoped_identity: Option<&crate::identity::Identity>,
    ) -> Option<RoomProjection> {
        for view in next.views.values_mut() {
            view.can.retain(|permission| !matches!(permission, Permission::Other(_)));
        }
        let binding = self.binding.as_mut().unwrap();
        let read_policy_current = binding.read_policy_current();
        binding.projection_floor = revision;
        binding.applied_revision = revision;
        binding.replies.retain(|&issued, owner| issued >= revision
            || !matches!(owner, ReplyOwner::Request { expired: true, delete: false, .. }));
        binding.connection_updates.retain(|_, update| *update > revision);
        self.summary = next.summary.clone();
        if let Some(previous) = &self.projection {
            next.advance_history(previous.last_message_seq);
        }
        // Public access alone applies to every visitor. Only a personal room
        // interaction, or the host's private grant, qualifies for offline status.
        // The first scoped projection can confirm a grant before it includes
        // the reader's session. Keep only its existing directory row until then.
        let grants = next.views.get(&binding.session).and_then(|view| view.members.as_ref());
        self.known_sessions.retain(|id| match next.views.get(id) {
            Some(view) => view.reads(),
            None => scoped_identity.and_then(|identity| identity.sessions.get(id))
                .is_some_and(|s| grants.is_some_and(|users| users.contains(&s.user_id))),
        });
        self.known_sessions
            .extend(next.views.iter().filter_map(|(id, view)| {
                (view.reads()
                    && (self.summary.access == RoomAccess::Private
                        || view.reading
                        || next.participant_session_ids.contains(id)
                        || !view.subscriptions.is_empty()
                        || !view.watch_subscriptions.is_empty()
                        || view
                            .files
                            .iter()
                            .any(|plan| plan.receiving || plan.source_id == Some(*id))))
                .then_some(*id)
            }));
        if let Some(current) = self.projection.as_deref_mut() {
            let previous = std::mem::replace(current, next);
            read_policy_current.then_some(previous)
        } else {
            self.projection = Some(Box::new(next));
            None
        }
    }

    pub(crate) fn planning_sessions(
        &self,
        service: Option<ServiceEndpoint>,
        actor: Option<Uuid>,
    ) -> BTreeSet<Uuid> {
        let Some((binding, projection)) = self.projected_binding() else {
            return BTreeSet::new();
        };
        if !binding.routes_current() {
            return BTreeSet::new();
        }
        Self::projected_sessions(binding, projection, service, actor)
    }

    pub(crate) fn projected_sessions(
        binding: &Binding,
        projection: &RoomProjection,
        service: Option<ServiceEndpoint>,
        actor: Option<Uuid>,
    ) -> BTreeSet<Uuid> {
        let mut sessions: BTreeSet<_> = projection
            .participant_session_ids
            .iter()
            .copied()
            .chain([binding.session])
            .chain(actor)
            .chain(
                projection
                    .views
                    .iter()
                    .filter(|(_, view)| view.reads())
                    .flat_map(|(session, view)| view.helper_session_id.map(|helper| [*session, helper]).into_iter().flatten()),
            )
            .chain(
                projection
                    .views
                    .iter()
                    .filter(|(_, view)| !view.files.is_empty() || !view.watch_bytes.is_empty())
                    .map(|(id, _)| *id),
            )
            .filter(|id| projection.views.get(id).is_some_and(|view| view.reads()))
            .collect();
        if let Some(service) = service.filter(|_| projection.allow_service_relay) {
            sessions.insert(service.session_id);
        }
        sessions
    }

    pub(crate) fn hidden_private(&self) -> bool {
        self.summary.hidden && self.summary.access == RoomAccess::Private
    }

    pub(crate) fn writer_grants(&self) -> Option<&[Uuid]> {
        self.projection.as_ref()?.views.get(&self.binding.as_ref()?.session)?.members.as_deref()
    }

    // The writer still decides access. Include actors whose inputs are queued so
    // a second turn cannot remove a session the preceding turn just admitted.
    pub(crate) fn writer_tracks(&self, session: Uuid, user: Uuid, service: Option<ServiceEndpoint>) -> bool {
        user == self.summary.creator_id
            || service.is_some_and(|s| s.session_id == session)
            || self.writer_grants().is_some_and(|users| users.contains(&user))
            || self.projection.as_ref().and_then(|p| p.views.get(&session)).is_some_and(|view| view.reads())
            || self.binding.as_ref().is_some_and(|binding| binding.replies.values().any(|owner| {
                matches!(owner, ReplyOwner::Request { context, .. } if context.session_id == session)
            }))
    }

    pub fn input(
        &mut self,
        hosting_mode: crate::wire::HostingMode,
        channel_owner_id: Uuid,
        endpoints: BTreeMap<Uuid, Endpoint>,
        service_endpoint: Option<ServiceEndpoint>,
        transit_policy: TransitPolicy,
        pairs: impl Iterator<Item = (Uuid, Uuid)>,
        observations: impl Iterator<Item = (Uuid, Uuid)>,
        action: HostAction,
        now: u64,
    ) -> Result<(Uuid, HostInput), &'static str> {
        let actor = match &action {
            HostAction::Command { context, .. } | HostAction::RedeemRoomCode { context, .. } => Some(context.session_id),
            _ => None,
        };
        let sessions = match self.projected_binding() {
            Some((binding, projection)) if binding.scope_current() => {
                Self::projected_sessions(binding, projection, service_endpoint, actor)
            }
            _ => BTreeSet::new(),
        };
        let confirmed_pairs = pairs
            .filter(|(a, b)| sessions.contains(a) && sessions.contains(b))
            .collect();
        let disconnected_pairs = observations
            .filter(|(a, b)| sessions.contains(a) && sessions.contains(b))
            .collect();
        let binding = self.binding.as_mut().ok_or("room_host_offline")?;
        // Only a request that can revoke access may suspend reads while the writer
        // commits it. Repeating an exit after losing access must not stall other readers.
        if let HostAction::Revoke { context, target } = &action {
            let actor = endpoints[&context.session_id].member.user_id;
            if actor != self.summary.creator_id
                && (actor != target.user_id || !self.projection.as_ref()
                    .and_then(|p| p.views.get(&context.session_id))
                    .is_some_and(|view| view.can.contains(&Permission::Leave)))
            {
                return Err("forbidden");
            }
        }
        binding.failed_pairs.retain(|(first, second), _| {
            endpoints.contains_key(first) && endpoints.contains_key(second)
        });
        let owner = if let Some(context) = action.request_context() {
            let delete = matches!(&action, HostAction::RemoveHostedRoom { .. }
                | HostAction::Command { command: Command::DeleteRoom { delete_data: true, .. }, .. });
            // A covering projection lets the caller retry an unanswered deletion
            // after expiry. Keep its original context to validate a late commit.
            if delete && binding.replies.iter().any(|(&revision, owner)| matches!(owner,
                ReplyOwner::Request { delete: true, expired, .. } if !*expired || revision > binding.applied_revision
            )) {
                return Err("room_busy");
            }
            Some(ReplyOwner::Request {
                context: context.clone(),
                member: endpoints[&context.session_id].member,
                completion: None,
                watch: match &action {
                    HostAction::Command { command: Command::StopWatch { id, .. }, .. } =>
                        Some(WatchChange::Stop(*id)),
                    HostAction::Command {
                        command: Command::StartWatch { id, byte_source: Some(source), .. }
                            | Command::SetWatchByteSource { id, byte_source: Some(source), .. }, ..
                    } if endpoints.get(&source.session_id).is_some_and(|provider|
                        provider.online_peer() && provider.member == endpoints[&context.session_id].member) =>
                        Some(WatchChange::Select(*id, source.clone())),
                    _ => None,
                },
                expired: false,
                delete,
            })
        } else if matches!(action, HostAction::RouteWake) {
            Some(ReplyOwner::RouteWake)
        } else {
            None
        };
        binding.revision += 1;
        match &action {
            HostAction::Revoke { .. } => binding.read_floor = binding.revision,
            HostAction::Command {
                context,
                command: crate::wire::Command::UpdateRoom { access: Some(RoomAccess::Private), .. },
            } if endpoints[&context.session_id].member.user_id == self.summary.creator_id => {
                binding.read_floor = binding.revision;
            }
            _ => {}
        }
        if matches!(action, HostAction::RouteWake) {
            binding.invalidate_scope();
        }
        if let Some(owner) = owner {
            binding.replies.insert(binding.revision, owner);
        }
        Ok((
            binding.session,
            HostInput {
                hosting_mode,
                channel_owner_id,
                now,
                binding_id: binding.id,
                host_session_id: binding.session,
                revision: binding.revision,
                confirmed_pairs,
                disconnected_pairs,
                failed_pairs: binding
                    .failed_pairs
                    .iter()
                    .filter(|(_, revision)| **revision > binding.applied_revision)
                    .map(|((first, second), revision)| PairFailure {
                        first: *first,
                        second: *second,
                        revision: *revision,
                    })
                    .collect(),
                endpoints,
                service_endpoint,
                transit_policy,
                action,
            },
        ))
    }

    fn directory_view(&self, member: Member, session: Uuid, available: bool) -> Option<DirectoryView<'_>> {
        // Existing participant work can survive a signaling-only disconnect
        // until the binding retires. Public directory visitors see no such row.
        let known = self.known_sessions.contains(&session);
        if available || self.binding.as_ref().is_some_and(|b| known || b.reading_helpers.contains(&session)) {
            if let Some(projection) = &self.projection {
                if let Some(view) = projection.views.get(&session) {
                    return Some(DirectoryView::Projected(projection, view));
                }
            }
        }
        let manager = member.user_id == self.summary.creator_id;
        let summary = self.listed_summary();
        let projected = self.projection.is_some();
        let discoverable = available && projected && !summary.hidden;
        // Keep the directory row through a writer rebind. Read authority comes
        // from the new projection, even for a previously public room.
        let known_visible = known && (projected || self.binding.is_some());
        if !manager && !discoverable && !known_visible {
            return None;
        }
        Some(DirectoryView::Summary {
            summary,
            authorized: manager || self.projection.as_ref().is_some_and(|p| {
                summary.access == RoomAccess::Public
                    || known && p.views.get(&session).is_some_and(|view| view.reads())
            }),
            can_manage: manager,
            available: discoverable,
        })
    }

    pub fn online_read_access(&self, member: Member, session: Uuid) -> Option<bool> {
        match self.directory_view(member, session, true)? {
            DirectoryView::Projected(projection, view) => {
                projection.visible_recipient(view).then_some(view.reads())
            }
            DirectoryView::Summary { authorized, .. } => Some(authorized),
        }
    }

    pub(crate) fn projected_binding(&self) -> Option<(&Binding, &RoomProjection)> {
        self.binding().zip(self.projection())
    }

    pub(crate) fn conversation_snapshot(
        &self,
        member: Member,
        session: Uuid,
        online: bool,
    ) -> Option<ConversationRoomInfo> {
        let (summary, can, available, reading) = match self.directory_view(member, session, online)? {
            DirectoryView::Projected(projection, view) => {
                if !projection.visible_recipient(view) {
                    return None;
                }
                (&projection.summary, view.can.clone(), online, view.reading)
            }
            DirectoryView::Summary { summary, authorized, can_manage, available } => {
                (summary, Self::directory_permissions(authorized, can_manage), available, false)
            }
        };
        let reads = can.contains(&Permission::Read);
        Some(ConversationRoomInfo {
            id: summary.id.clone(),
            can,
            available,
            reading,
            delivery: self.projected_binding()
                .filter(|_| reads)
                .map(|(binding, _)| binding.delivery()),
        })
    }

    pub fn snapshot(&self, member: Member, session: Uuid, online: bool) -> Option<RoomSnapshot> {
        let mut snapshot = match self.directory_view(member, session, online)? {
            DirectoryView::Projected(projection, view) => projection.recipient_snapshot(view, online)?,
            DirectoryView::Summary { summary, authorized, can_manage, available } => {
                Self::summary_snapshot(summary, authorized, can_manage, available)
            }
        };
        // An online writer awaiting its first projection can also have an unavailable row.
        if !online {
            snapshot.room.offline_reason = if self.is_bound() {
                OfflineReason::Disconnected
            } else {
                self.offline_reason
            };
        }
        Some(snapshot)
    }

    /// Without the writer's view the directory answers for it.
    fn directory_permissions(authorized: bool, can_manage: bool) -> Vec<Permission> {
        Permission::held([(Permission::Read, authorized), (Permission::Manage, can_manage)])
    }

    pub(crate) fn listed_summary(&self) -> &RoomSummary {
        self.projection.as_ref().map_or(&self.summary, |p| &p.summary)
    }

    fn summary_snapshot(summary: &RoomSummary, authorized: bool, can_manage: bool, available: bool) -> RoomSnapshot {
        RoomSnapshot {
            watch_activities: vec![],
            watch_subscriptions: vec![],
            watch_bytes: vec![],
            room: Room {
                delivery: None,
                id: summary.id.clone(),
                name: summary.name.clone(),
                icon: summary.icon.clone(),
                picture: None,
                creator_id: summary.creator_id,
                access: summary.access,
                hidden: summary.hidden,
                has_password: summary.has_password,
                voice_bitrate: summary.voice_bitrate,
                relay_capacity: summary.relay_capacity,
                relay_override: None,
                service_relay: None,
                can: Self::directory_permissions(authorized, can_manage),
                available,
                offline_reason: OfflineReason::Unknown,
                reading: false,
                participant_session_ids: Vec::new(),
                history_lineage: None,
                last_message_seq: 0,
                file_activity: Vec::new(),
                file_availability: None,
                capabilities: RoomCapabilities {
                    attachments: false,
                    invite_code: false,
                },
                members: None,
            },
            files: vec![],
            publications: vec![],
            voice: vec![],
            subscriptions: vec![],
        }
    }
}
