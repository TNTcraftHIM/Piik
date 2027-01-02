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
    retired_through: u64,
    // Ordinary inputs may be unsupported and return no projection.
    latest_sync: u64,
    // Conversation needs a covering read policy after registration or possible revocation.
    read_floor: u64,
    // A private grant is per user, including every socket of that user.
    pending_revocations: BTreeSet<Uuid>,
    // Encoded once so rollback snapshots share the same bounded backlog.
    held_conversation: Vec<(Uuid, std::sync::Arc<[u8]>)>,
    applied_revision: u64,
    // A covering Sync issued after the session lost its old connection.
    connection_updates: BTreeMap<Uuid, u64>,
    // Unlike personal directory history, a reader's helper follows only the current projection.
    reading_helpers: BTreeSet<Uuid>,
    replies: BTreeMap<u64, ReplyOwner>,
    // A writer can retain shares across registration even when their replies are lost.
    recovering_publications: BTreeSet<Uuid>,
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
        self.projection_floor = self.revision;
    }

    // What the applied output is current for. A reader asks by the name of what it needs, so the
    // floors are compared here and nowhere else.

    /// Its routes stand: no failed link and no change of participants has retired them.
    pub(crate) fn routes_current(&self) -> bool {
        self.applied_revision >= self.projection_floor
    }

    /// It covers the read policy that a registration or a possible revocation asked for.
    pub(crate) fn read_policy_current(&self) -> bool {
        self.applied_revision >= self.read_floor
    }

    pub(crate) fn revoking(&self, user: Uuid) -> bool {
        !self.read_policy_current() && self.pending_revocations.contains(&user)
    }

    /// An unrelated revocation preserves conversation and handoff access. A room-wide
    /// policy change suspends all readers until the writer confirms it.
    pub(crate) fn keeps_reader(&self, user: Uuid) -> bool {
        self.read_policy_current()
            || (!self.pending_revocations.is_empty() && !self.pending_revocations.contains(&user))
    }

    /// A covering projection releases writer output, never a reader's command.
    /// Leave space for one maximum-sized reply after a burst of reader notices.
    pub(crate) fn hold_conversation(
        &mut self, connection: Uuid, packet: &crate::conversation::ConversationPacket,
        role: crate::conversation::ConversationRole, connected: impl Fn(Uuid) -> bool,
    ) -> bool {
        use crate::conversation::{ConversationRole, CONVERSATION_FRAME_BYTES};
        let reserve = usize::from(role == ConversationRole::Notice);
        let Ok(bytes) = serde_json::to_vec(packet) else { return false };
        let fits = |held: &[(Uuid, std::sync::Arc<[u8]>)]| {
            held.len() < MAX_PENDING_ROOM_REQUESTS - reserve
                && held.iter().map(|(_, data)| data.len()).sum::<usize>() + bytes.len()
                    <= (4 - reserve) * CONVERSATION_FRAME_BYTES
        };
        if !fits(&self.held_conversation) {
            // Old sockets will be skipped at release. Reclaim their slots before refusing a current reader.
            self.held_conversation.retain(|(socket, _)| connected(*socket));
            if !fits(&self.held_conversation) { return false; }
        }
        self.held_conversation.push((connection, bytes.into()));
        true
    }

    pub(crate) fn take_conversation(&mut self) -> Vec<(Uuid, std::sync::Arc<[u8]>)> {
        if self.read_policy_current() { std::mem::take(&mut self.held_conversation) } else { Vec::new() }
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

    // Once an output covers this input, its projection owns the id even if
    // the request's individual reply was lost.
    pub(crate) fn pending_publication(&self, id: Uuid) -> bool {
        self.recovering_publications.contains(&id)
            || self.replies.iter().rev().take_while(|(rev, _)| **rev > self.applied_revision)
            .any(|(_, owner)| matches!(owner,
                ReplyOwner::Request { publication: Some(p), .. } if *p == id))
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

    /// A turn issued before a departure may have admitted that session for the first time.
    pub(crate) fn predates_departure(&self, revision: u64) -> bool {
        revision <= self.retired_through
    }

    pub(crate) fn needs_departure_repair(&self, revision: u64) -> bool {
        self.applied_revision < revision && self.latest_sync <= revision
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
        self.pending_revocations.clear();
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
                // A successful turn can still authorize the actor or carry its
                // helper's forwarding limit after the requesting socket is lost.
                // Keep its context until a projection covers it. Delivery still
                // belongs exclusively to the original connection.
                (*revision <= self.applied_revision
                    || matches!(result, RoomResult::Unknown | RoomResult::Error { .. }))
                .then(|| (*revision, current(context, member)))
            })
            .collect();
        ready
            .into_iter()
            .filter_map(|(revision, current)| {
                let ReplyOwner::Request {
                    context,
                    completion,
                    expired,
                    video_notice,
                    watch,
                    ..
                } = self.replies.remove(&revision).unwrap()
                else {
                    unreachable!()
                };
                // An earlier room writer cannot consume a newer unsolicited video result.
                if expired || video_notice && matches!(&completion, Some(RoomResult::Error { code }) if code == "unsupported") {
                    return None;
                }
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
            retired_through: 0,
            latest_sync: 0,
            read_floor: applied_revision,
            pending_revocations: BTreeSet::new(),
            held_conversation: Vec::new(),
            applied_revision,
            connection_updates: Default::default(),
            reading_helpers: Default::default(),
            replies: Default::default(),
            recovering_publications: Default::default(),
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
        publication: Option<Uuid>,
        watch: Option<WatchChange>,
        delete: bool,
        video_notice: bool,
        expired: bool,
    },
    RouteWake,
}

pub(crate) type RetiredRoomReply = (String, RoomReply);

// A session can remain known across a rebind without a confirmed offline row.
#[derive(Clone, Copy, PartialEq, Eq)]
enum OfflineAccess {
    Unconfirmed,
    Listed,
    Read,
}

#[derive(Clone)]
pub(crate) struct RemoteRoom {
    pub(crate) installation: Option<Uuid>,
    summary: RoomSummary,
    reservation: Option<Uuid>,
    offline_reason: OfflineReason,
    known_sessions: BTreeMap<Uuid, OfflineAccess>,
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
    // A directory-only view with current grants has no routes to rebuild.
    pub(crate) fn needs_pruning(&self, endpoints: &BTreeMap<Uuid, Endpoint>) -> bool {
        let Some(p) = self.projection() else { return false };
        !p.publications.is_empty() || !p.watch_activities.is_empty() || !p.flows.is_empty()
            || !p.voice.is_empty() || !p.participant_session_ids.is_empty()
            || self.binding().is_some_and(|binding| !binding.reading_helpers.is_empty() || !binding.pending_revocations.is_empty())
            || p.views.iter().any(|(id, view)| !endpoints.contains_key(id)
                || view.helper_session_id.is_some() || view.transit_endpoint.is_some()
                || !view.files.is_empty() || !view.watch_bytes.is_empty()
                || !view.subscriptions.is_empty() || !view.watch_subscriptions.is_empty())
            || p.relay_session_ids.iter().any(|id| !p.has_reader(*id)
                || !endpoints.get(id).is_some_and(|e| e.can_use_peer_transport))
    }

    pub(crate) fn prune_projection(
        &mut self,
        endpoints: &BTreeMap<Uuid, Endpoint>,
        service_endpoint: Option<ServiceEndpoint>,
        policy: TransitPolicy,
        has_pair: impl Fn((Uuid, Uuid)) -> bool,
    ) {
        let revoked = self.binding.as_ref().map(|b| &b.pending_revocations);
        let Some(projection) = self.projection.as_deref_mut() else { return; };
        projection
            .views
            .retain(|session, _| endpoints.get(session).is_some_and(|endpoint|
                !revoked.is_some_and(|users| users.contains(&endpoint.member.user_id))));
        let mut routable_sessions = BTreeSet::new();
        let mut prior_service = None;
        for (session, view) in &mut projection.views {
            let was_transit = view.transit_endpoint.is_some();
            if was_transit { prior_service = Some(*session); }
            view.transit_endpoint = view.transit_endpoint.filter(|endpoint| {
                Some(*endpoint) == service_endpoint
                    && endpoint.session_id == *session
                    && (projection.flows.iter().any(|flow| flow.through(*session, &view.subscriptions))
                        || view.transits_bytes())
            });
            let ordinary = !was_transit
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
            .map(|p| (p.id, (p.session_id, p.kind, p.video_settings))).collect();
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
        // The same service socket may lose one kind while the writer still
        // plans the others. Withdraw those leases before publishing the sync.
        // A sender can supply its own file or screen while relaying another.
        // Retiring a service removes only its intermediate hops.
        let withdrawn = |mode| prior_service.filter(|id| Some(*id) != service || mode == TransitMode::Off);
        let withdrawn_bytes = withdrawn(policy.files);
        retire_byte_branches(projection, |_, source, receivers, parent, child| {
            routable_sessions.contains(&parent) && routable_sessions.contains(&child)
                && withdrawn_bytes.is_none_or(|id| (parent != id || source == Some(id))
                    && (child != id || receivers.contains(&id)))
                && has_pair(pair(parent, child))
                && source.is_some_and(|source| policy.files.path(service).permits(source, parent, child,
                    crate::routes::ActivityScope::new(&helpers, receivers)))
        });
        let receivers = projection.media_receivers(policy, &helpers);
        let empty = BTreeSet::new();
        let mut retired = Vec::new();
        for flow in &mut projection.flows {
            let id = flow.publication_id;
            let Some(&(source, kind, settings)) = publications.get(&id) else {
                retired.push(flow.id);
                continue;
            };
            let scope = crate::routes::ActivityScope::new(&helpers, receivers.get(&id).unwrap_or(&empty))
                .with_video(settings, endpoints);
            flow.presentation = projection.views.get(&flow.receiver)
                .and_then(|view| view.screen_helper(id, kind)) == Some(flow.sender);
            if !routable_sessions.contains(&flow.sender) || !routable_sessions.contains(&flow.receiver)
                || withdrawn(policy.media(kind)).is_some_and(|id| flow.through(id, &projection.views[&id].subscriptions))
                || !policy.media(kind).path(service).permits(source, flow.sender, flow.receiver, scope) {
                retired.push(flow.id);
            }
        }
        // A permitted local output still needs its retained source/input lineage.
        retire_media_flows(projection, retired);
        if let Some(id) = service {
            let view = projection.views.get_mut(&id).unwrap();
            if !view.transits_bytes() && !projection.flows.iter().any(|flow| flow.through(id, &view.subscriptions)) {
                view.transit_endpoint = None;
            }
        }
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
        let replies = std::mem::take(&mut binding.replies);
        for (&revision, owner) in &replies {
            if revision > binding.applied_revision {
                if let ReplyOwner::Request { publication: Some(id), .. } = owner {
                    binding.recovering_publications.insert(*id);
                }
            }
        }
        replies.into_values()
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
        if self.binding.take().is_some() {
            // Only the directory outlives a writer. A scoped grant can retain
            // a private row before this device gets its own readable view.
            let last = self.projection.take();
            for (id, access) in &mut self.known_sessions {
                *access = match last.as_deref() {
                    // A second reload can stop a writer before its first projection. Only keep
                    // a directory entry that was already confirmed offline, never its read grant.
                    None if *access != OfflineAccess::Unconfirmed => OfflineAccess::Listed,
                    None => OfflineAccess::Unconfirmed,
                    Some(p) if p.summary.access == RoomAccess::Public
                        || p.views.get(id).is_some_and(|view| view.reads()) => OfflineAccess::Read,
                    Some(_) => OfflineAccess::Listed,
                };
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
            known_sessions: BTreeMap::new(),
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

    /// Only confirmed offline rows need to reach anyone besides the creator.
    pub(crate) fn creator_only(&self) -> bool {
        self.binding.is_none() && self.known_sessions.values().all(|a| *a == OfflineAccess::Unconfirmed)
    }

    /// A hidden room can affect a non-creator's snapshot through a retained
    /// directory row or a projected view, including a transit-only view.
    pub(crate) fn directory_sessions(&self) -> impl Iterator<Item = &Uuid> {
        self.known_sessions.keys().chain(self.projection.iter().flat_map(|p| p.views.keys()))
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
        if self.summary != summary {
            // The old confirmation does not cover new directory details.
            self.known_sessions.values_mut().for_each(|access| *access = OfflineAccess::Unconfirmed);
        }
        if !continuing || self.summary != summary {
            if let (Some(binding), Some(previous)) = (&mut self.binding, self.projection.take()) {
                binding.recovering_publications.extend(previous.publications.iter().map(|p| p.id));
            }
        }
        if continuing {
            self.binding.as_mut().unwrap().connection = connection;
        } else {
            let recovering_publications = self.binding.take()
                .map(|binding| binding.recovering_publications).unwrap_or_default();
            self.binding = Some(Box::new(Binding {
                id: Uuid::new_v4(),
                session,
                connection,
                revision: 0,
                projection_floor: 0,
                retired_through: 0,
                latest_sync: 0,
                read_floor: 0,
                pending_revocations: BTreeSet::new(),
                held_conversation: Vec::new(),
                applied_revision: 0,
                connection_updates: BTreeMap::new(),
                reading_helpers: BTreeSet::new(),
                replies: BTreeMap::new(),
                recovering_publications,
                unadmitted: BTreeMap::new(),
                failed_pairs: BTreeMap::new(),
            }));
        }
        self.summary = summary;
        self.reservation = None;
        self.offline_reason = OfflineReason::Unknown;
        (self.binding.as_ref().unwrap().id, replies)
    }

    /// A retired session is no longer known here, and the room pauses if it was the host.
    /// Return whether this departure requires a fresh input for the remaining writer.
    pub(crate) fn retire_session(
        &mut self, session: Uuid, user: Uuid, unlinked: bool, reason: OfflineReason,
        replies: &mut Vec<RetiredRoomReply>,
    ) -> bool {
        self.known_sessions.remove(&session);
        if self.hosted_by(session) {
            replies.extend(self.pause(reason));
            return false;
        }
        let Some(binding) = self.binding() else { return false };
        let projected = self.projection().is_some_and(|p|
            p.views.contains_key(&session) || p.relay_session_ids.contains(&session));
        // Inspect requests before removing them. An in-flight turn can grant access
        // to a new reader or bring another device of the same user into the room.
        let pending = binding.applied_revision != binding.revision
            && (self.writer_tracks(session, user, None) || binding.pending_member(user));
        let binding = self.binding_mut().unwrap();
        binding.retired_through = binding.revision;
        binding.connection_updates.remove(&session);
        // A pending deletion still authorizes the directory change after the writer commits.
        binding.replies.retain(|_, owner| !matches!(owner,
            ReplyOwner::Request { context, delete, completion, .. }
                if context.session_id == session && (!*delete || completion.is_some())
        ));
        // Unlinking can change the surviving endpoint's budget before its first grant.
        let invalidate = projected || unlinked && binding.pending_member(user);
        if invalidate {
            binding.projection_floor = binding.revision + 1;
        }
        invalidate || pending
    }

    /// A replacement or policy change also retires previous directory access.
    pub(crate) fn pause_and_forget_readers(&mut self, reason: OfflineReason) -> Vec<RetiredRoomReply> {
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
        binding.recovering_publications.clear();
        if binding.read_policy_current() {
            binding.pending_revocations.clear();
        }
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
        self.known_sessions.retain(|id, _| match next.views.get(id) {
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
                .then_some((*id, OfflineAccess::Unconfirmed))
            }));
        if let Some(current) = self.projection.as_deref_mut() {
            let previous = std::mem::replace(current, next);
            read_policy_current.then_some(previous)
        } else {
            self.projection = Some(Box::new(next));
            None
        }
    }

    pub(crate) fn planning_sessions(&self, service: Option<ServiceEndpoint>) -> BTreeSet<Uuid> {
        if !self.binding().is_some_and(Binding::routes_current) {
            return BTreeSet::new();
        }
        self.pair_sessions(service, None)
    }

    // A pending room turn suspends new discovery. Existing pair observations
    // still belong to the surviving participants of this binding.
    pub(crate) fn pair_sessions(&self, service: Option<ServiceEndpoint>, actor: Option<Uuid>) -> BTreeSet<Uuid> {
        // A departure can preserve observations, but cannot renew the previous read scope.
        self.projected_binding().filter(|(binding, _)| binding.read_policy_current())
            .map_or_else(BTreeSet::new, |(binding, projection)| {
                Self::projected_sessions(binding, projection, service, actor)
            })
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
        let mut sessions = self.pair_sessions(service_endpoint, actor);
        sessions.retain(|id| endpoints.contains_key(id));
        // Keep evidence only for surviving selected legs. No new room edges,
        // reader grants or discovery rights follow from a pending read policy.
        let mut retained = BTreeSet::new();
        if let Some((binding, projection)) = self.projected_binding()
            .filter(|(b, _)| !b.pending_revocations.is_empty())
        {
            let eligible = |id: Uuid| endpoints.get(&id).is_some_and(|endpoint|
                !binding.pending_revocations.contains(&endpoint.member.user_id))
                && projection.views.get(&id).is_some_and(|view| view.reads());
            for flow in &projection.flows {
                if flow.selected && eligible(flow.sender) && eligible(flow.receiver)
                    && projection.publications.iter().any(|p| p.id == flow.publication_id && eligible(p.session_id))
                {
                    retained.insert(pair(flow.sender, flow.receiver));
                }
            }
        }
        let visible = |&(a, b): &(Uuid, Uuid)| sessions.contains(&a) && sessions.contains(&b)
            || retained.contains(&pair(a, b));
        let confirmed_pairs = pairs.filter(visible).collect();
        let disconnected_pairs = observations.filter(visible).collect();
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
            // Repeated registration before the first Sync must not grow the backlog.
            if let HostAction::Command { command: Command::Publish { publication }, .. } = &action {
                if binding.recovering_publications.len() >= MAX_PENDING_ROOM_REQUESTS
                    && !binding.recovering_publications.contains(&publication.id)
                {
                    return Err("room_busy");
                }
            }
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
                video_notice: context.request_id.is_none() && matches!(&action,
                    HostAction::FlowState { state, .. } if state.video_failure().is_some()),
                publication: match &action {
                    HostAction::Command { command: Command::Publish { publication }, .. } => Some(publication.id),
                    _ => None,
                },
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
            HostAction::Sync => binding.latest_sync = binding.revision,
            HostAction::Revoke { target, .. } => {
                // A narrow revocation must never relax an earlier room-wide barrier.
                if self.summary.access == RoomAccess::Private && target.user_id != self.summary.creator_id
                    && (binding.read_policy_current() || !binding.pending_revocations.is_empty())
                {
                    binding.pending_revocations.insert(target.user_id);
                }
                binding.read_floor = binding.revision;
            }
            HostAction::Command {
                context,
                command: crate::wire::Command::UpdateRoom { access: Some(RoomAccess::Private), .. },
            } if endpoints[&context.session_id].member.user_id == self.summary.creator_id => {
                binding.pending_revocations.clear();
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
        let manager = member.user_id == self.summary.creator_id;
        let known = self.known_sessions.get(&session);
        let Some(binding) = &self.binding else {
            let access = known.copied().unwrap_or(OfflineAccess::Unconfirmed);
            return (manager || access != OfflineAccess::Unconfirmed).then_some(DirectoryView::Summary {
                summary: &self.summary,
                authorized: manager || access == OfflineAccess::Read,
                can_manage: manager,
                available: false,
            });
        };
        // Existing participant work can survive a signaling-only disconnect
        // until the binding retires. Public directory visitors see no such row.
        if available || known.is_some() || binding.reading_helpers.contains(&session) {
            if let Some(projection) = &self.projection {
                if let Some(view) = projection.views.get(&session) {
                    return Some(DirectoryView::Projected(projection, view));
                }
            }
        }
        let summary = self.listed_summary();
        let projected = self.projection.is_some();
        let discoverable = available && projected && !summary.hidden;
        // Keep the directory row through a writer rebind. Read authority comes
        // from the new projection, even for a previously public room.
        if !manager && !discoverable && known.is_none() {
            return None;
        }
        Some(DirectoryView::Summary {
            summary,
            authorized: manager || projected && summary.access == RoomAccess::Public,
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

    /// Management pages only need to exclude rooms already shown in the ordinary list.
    pub(crate) fn has_directory_row(&self, member: Member, session: Uuid, online: bool) -> bool {
        match self.directory_view(member, session, online) {
            Some(DirectoryView::Projected(projection, view)) => projection.visible_recipient(view),
            Some(DirectoryView::Summary { .. }) => true,
            None => false,
        }
    }

    fn delivery_for(&self, session: Uuid, online: bool, reads: bool) -> Option<RoomDelivery> {
        // A writer can lose its socket before its first projection. Only its
        // resumed session needs the old binding to stop a missing local copy.
        self.binding().filter(|b| reads && (self.projection().is_some() || (!online && b.session() == session)))
            .map(Binding::delivery)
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
            delivery: self.delivery_for(session, online, reads),
        })
    }

    pub fn snapshot(&self, member: Member, session: Uuid, online: bool) -> Option<RoomSnapshot> {
        let mut snapshot = match self.directory_view(member, session, online)? {
            DirectoryView::Projected(projection, view) => projection.recipient_snapshot(view, online)?,
            DirectoryView::Summary { summary, authorized, can_manage, available } => {
                Self::summary_snapshot(summary, authorized, can_manage, available)
            }
        };
        snapshot.room.delivery = self.delivery_for(session, online, snapshot.room.reads());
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
                unanswered: available,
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

#[test]
fn pending_read_policy_bounds_held_records_and_releases_them_once() {
    use crate::conversation::{ConversationPacket, ConversationRole, CONVERSATION_FRAME_BYTES};
    let writer = Uuid::new_v4();
    let reader = Uuid::new_v4();
    let socket = Uuid::new_v4();
    let mut binding = Binding::for_test(Uuid::new_v4(), writer, Uuid::new_v4(), 2, 1);
    binding.read_floor = 2;
    let binding_id = binding.id();
    let packet = |length, field: &str| serde_json::from_value::<ConversationPacket>(serde_json::json!({
        "roomId": "room", "sender": writer, "recipient": reader, "bindingId": binding_id,
        "requestId": "reply", (field): { "type": "future", "payload": "x".repeat(length) }
    })).unwrap();
    let small = packet(1, "notice");
    for _ in 1..MAX_PENDING_ROOM_REQUESTS {
        assert!(binding.hold_conversation(socket, &small, ConversationRole::Notice, |_| true));
    }
    assert!(!binding.hold_conversation(socket, &small, ConversationRole::Notice, |_| true));
    let reply = packet(1, "record");
    assert!(binding.hold_conversation(socket, &reply, ConversationRole::Record, |_| true));
    assert!(!binding.hold_conversation(socket, &reply, ConversationRole::Record, |_| true));
    assert!(binding.take_conversation().is_empty());
    binding.applied_revision = 2;
    assert_eq!(binding.take_conversation().len(), MAX_PENDING_ROOM_REQUESTS);
    assert!(binding.take_conversation().is_empty());
    binding.read_floor = 3;
    let large = packet(CONVERSATION_FRAME_BYTES / 2, "notice");
    for _ in 0..5 {
        assert!(binding.hold_conversation(socket, &large, ConversationRole::Notice, |_| true));
    }
    assert!(!binding.hold_conversation(socket, &large, ConversationRole::Notice, |_| true));
    let ack = packet(CONVERSATION_FRAME_BYTES - 1024, "record");
    assert!(binding.hold_conversation(socket, &ack, ConversationRole::Record, |_| true));
    let next = Uuid::new_v4();
    assert!(binding.hold_conversation(next, &ack, ConversationRole::Record, |id| id == next));
    binding.applied_revision = 3;
    let released = binding.take_conversation();
    assert_eq!(released.len(), 1);
    assert_eq!(released[0].0, next);
}

#[test]
fn directory_fast_path_skips_only_unchanged_views_and_helper_bindings() {
    let writer = Uuid::new_v4();
    let owner = Uuid::new_v4();
    let endpoints = BTreeMap::from([(writer, Endpoint {
        member: Member { user_id: owner }, connected: true, can_use_peer_transport: false,
        can_forward_strict_video: false, helper_session_id: None, linked_forwarding_limit: None,
    })]);
    let policy = crate::RoomState::new("idle".into(), "Idle".into(), Default::default(),
        owner, RoomAccess::Private, true, None).unwrap();
    let projection = crate::RoomRuntime::new(policy).projection(&endpoints, owner);
    assert!(projection.views.contains_key(&writer) && projection.relay_session_ids.is_empty());
    let binding = Binding::for_test(Uuid::new_v4(), writer, Uuid::new_v4(), 1, 1);
    let mut room = RemoteRoom::hosted_for_test(binding, projection);

    let check = |room: &mut RemoteRoom, endpoints: &BTreeMap<Uuid, Endpoint>, expected| {
        let before = room.clone();
        assert_eq!(room.needs_pruning(endpoints), expected);
        room.prune_projection(endpoints, None, TransitPolicy::default(), |_| false);
        assert_eq!(room.projection() != before.projection()
            || room.binding().unwrap().reading_helpers != before.binding().unwrap().reading_helpers, expected);
    };
    check(&mut room, &endpoints, false);
    room.binding_mut().unwrap().reading_helpers.insert(Uuid::new_v4());
    check(&mut room, &endpoints, true);
    check(&mut room, &BTreeMap::new(), true);
}
