use crate::{
    access::{RoomPermission, RoomState},
    host::{RoomRecipient, RoomResult, SourceHandoff},
    history::{HistoryRequest, MessageDraft, MAX_HISTORY_SEQ},
    identity::{Endpoint, Member},
    publication::Publication,
    routes::{ActivityScope, ByteTree, OutputClass, RelayLimits},
    transport::{pair, Flow},
    wire::{
        validate_video_settings, AudienceState, Command, FlowState, Kind,
        PublicationAudience, PublicationInfo, RoomAccess, ScreenDescription, ScreenSource,
        VideoSettings, ViewSource, VoiceInfo,
    },
};
use std::collections::{BTreeMap, BTreeSet};
use uuid::Uuid;

#[cfg(test)]
use crate::{host::RoomSnapshot, publication::SCREEN_PREPARE_MS};

const REQUIRED_REPAIR_MS: u64 = 5_000;

fn without_pairs<'a>(
    neighbors: &'a BTreeMap<Uuid, BTreeSet<Uuid>>,
    excluded: &BTreeSet<(Uuid, Uuid)>,
) -> std::borrow::Cow<'a, BTreeMap<Uuid, BTreeSet<Uuid>>> {
    let mut available = std::borrow::Cow::Borrowed(neighbors);
    for &(a, b) in excluded {
        for (from, to) in [(a, b), (b, a)] {
            if let Some(peers) = available.to_mut().get_mut(&from) {
                peers.remove(&to);
            }
        }
    }
    available
}

#[derive(Clone, Default)]
struct Activity {
    handoffs: Vec<SourceHandoff>,
    reading: bool,
    file_observation: Option<FileObservation>,
    watch_subscriptions: BTreeMap<Uuid, (crate::wire::WatchMode, crate::wire::WatchViewingState)>,
    watching: BTreeSet<Uuid>,
    voice: Option<VoiceInfo>,
    relay_capacity: Option<u32>,
    next_interaction_at: u64,
}

#[derive(Clone)]
struct FileObservation {
    id: Uuid,
    keys: Vec<(u64, Uuid)>,
}

#[derive(Clone)]
struct Watch {
    previous_id: Option<Uuid>,
    replace_id: Option<Uuid>,
    bytes: ByteTree,
    user_id: Uuid,
    session_id: Uuid,
    source: crate::wire::WatchSource,
    playback: crate::wire::WatchPlayback,
    // The requested provider; `bytes` holds the root its branches grew from.
    // Changing this clears those branches or routes again in the same reconcile.
    byte_source: Option<crate::wire::WatchByteSource>,
    reactions: crate::history::MessageReactions,
}

/// One room owns its policy, activities and logical flows. It neither owns
/// domain identities nor creates physical peer connections.
#[derive(Clone)]
pub struct RoomRuntime {
    history_lineage: Uuid,
    last_message_seq: u64,
    policy: RoomState,
    activity: BTreeMap<Uuid, Activity>,
    // Derived from the current Domain endpoint bindings and this room's actual activity.
    helpers: BTreeMap<Uuid, Uuid>,
    publications: BTreeMap<Uuid, Publication>,
    watch_activities: BTreeMap<Uuid, Watch>,
    writer: Option<(Uuid, crate::wire::HostingMode)>,
    transit: Option<crate::host::ServiceEndpoint>,
    transit_policy: crate::host::TransitPolicy,
    disconnected_pairs: BTreeSet<(Uuid, Uuid)>,
    delivery_frontiers: Vec<crate::routes::DeliveryFrontier>,
    repair_at: Option<u64>,
    failed_data_pairs: BTreeSet<(Uuid, Uuid)>,
    files: crate::file_room::FileRoom,
}

impl RoomRuntime {
    pub(crate) fn history_lineage(&self) -> Uuid {
        self.history_lineage
    }

    pub(crate) fn last_message_seq(&self) -> u64 {
        self.last_message_seq
    }

    pub(crate) fn seed_history(&mut self, history_lineage: Uuid, last_seq: u64) -> Result<(), &'static str> {
        if history_lineage.is_nil() || last_seq > MAX_HISTORY_SEQ {
            return Err("invalid_history_seed");
        }
        self.history_lineage = history_lineage;
        self.last_message_seq = last_seq;
        Ok(())
    }

    pub(crate) fn advance_history(&mut self, seq: u64) {
        self.last_message_seq = self.last_message_seq.max(seq);
    }

    pub(crate) fn set_network_policy(
        &mut self,
        disconnected_pairs: &BTreeSet<(Uuid, Uuid)>,
        transit_policy: crate::host::TransitPolicy,
    ) {
        self.disconnected_pairs.clone_from(disconnected_pairs);
        self.transit_policy = transit_policy;
    }
}

pub(crate) struct RoomOperation {
    pub result: RoomResult,
    pub history: Option<HistoryRequest>,
    pub policy_changed: bool,
}

impl RoomRuntime {
    /// Only domain-authenticated context reaches this shared room dispatch.
    pub(crate) fn command(
        &mut self,
        member: Member,
        session: Uuid,
        command: Command,
        endpoints: &BTreeMap<Uuid, Endpoint>,
    ) -> Result<RoomOperation, &'static str> {
        let mut op = RoomOperation {
            result: RoomResult::Done,
            history: None,
            policy_changed: false,
        };
        let needs_peer = matches!(&command,
            Command::Publish { .. } | Command::ReconcileScreen { .. } | Command::Subscribe { enabled: true, .. }
            | Command::Voice { joined: true, .. } | Command::FileOffer { available: true, .. }
            | Command::FileReceive { enabled: true, .. }
            | Command::JoinWatch { mode: Some(crate::wire::WatchMode::Peer), .. });
        if needs_peer && !endpoints.get(&session).is_some_and(Endpoint::online_peer) {
            return Err("peer_transport_unavailable");
        }
        match command {
            Command::Browse { active, .. } => self.browse(member, session, active)?,
            Command::ObserveFiles {
                observation_id,
                keys,
                ..
            } => self.observe_files(member, session, observation_id, keys)?,
            Command::FileOffer {
                message_seq,
                attachment_id,
                available,
                ..
            } => {
                op.history =
                    self.file_command(member, session, message_seq, attachment_id, true, available)?
            }
            Command::ByteBranchRefused { target, downstream_id, .. } =>
                self.refuse_byte_branch(member, session, target, downstream_id)?,
            Command::ForwardingAvailable { kind, .. } => self.forwarding_available(session, kind),
            Command::FileReceive {
                message_seq,
                attachment_id,
                enabled,
                ..
            } => {
                op.history =
                    self.file_command(member, session, message_seq, attachment_id, false, enabled)?
            }
            Command::UpdateRoom {
                name,
                icon,
                picture,
                access,
                hidden,
                password,
                voice_bitrate,
                relay_capacity,
                allow_service_relay,
                ..
            } => {
                if relay_capacity == Some(Some(0)) {
                    return Err("invalid_relay_capacity");
                }
                let appearance = crate::RoomAppearance {
                    icon: icon.unwrap_or_else(|| self.policy().appearance.icon.clone()),
                    picture: picture.unwrap_or_else(|| self.policy().appearance.picture.clone()),
                };
                self.update(
                    member,
                    name.unwrap_or_else(|| self.policy().name.clone()),
                    appearance,
                    access.unwrap_or(self.policy().access),
                    hidden.unwrap_or(self.policy().hidden),
                    password,
                    voice_bitrate,
                )?;
                if let Some(capacity) = relay_capacity {
                    self.set_default_relay_capacity(capacity);
                }
                if let Some(allowed) = allow_service_relay {
                    self.set_service_relay_preference(allowed);
                }
                op.policy_changed = true;
            }
            Command::RelayCapacity { capacity, .. } => {
                self.set_relay_capacity(member, session, capacity)?
            }
            Command::RoomInvite { .. } => {
                op.result = RoomResult::Invite {
                    key: self.invite(member)?,
                };
                op.policy_changed = true;
            }
            Command::GetRoomInvite { .. } => {
                op.result = RoomResult::InviteState {
                    invitation: self.invitation(member)?,
                };
            }
            Command::StartWatch {
                previous_id,
                id,
                replace_id,
                source,
                playback,
                byte_source,
                ..
            } => self.start_watch(
                member,
                session,
                id,
                replace_id,
                source,
                playback,
                byte_source,
                endpoints,
                previous_id,
            )?,
            Command::UpdateWatch { id, playback, .. } => {
                self.update_watch(member, session, id, playback)?
            }
            Command::SetWatchByteSource {
                id, byte_source, ..
            } => self.set_watch_byte_source(member, session, id, byte_source, endpoints)?,
            Command::ReportWatchViewing { id, mode, state, .. } => self.report_watch_viewing(member, session, id, mode, state)?,
            Command::JoinWatch { id, mode, .. } => self.join_watch(member, session, id, mode)?,
            Command::StopWatch { id, successor_screen_id, .. } => {
                if let Some(next) = successor_screen_id {
                    if !self.publication(next).is_some_and(|p| p.kind == crate::wire::Kind::Screen && p.user_id == member.user_id) {
                        return Err("publication_unavailable");
                    }
                    if self.watch_owner(id) == Some(session) {
                        self.handoff(crate::wire::ViewSource::Watch(id), crate::wire::ViewSource::Screen(next));
                    }
                }
                self.stop_watch(member, session, id)?;
            }
            Command::Publish { publication } => self.publish(
                member,
                session,
                publication.id,
                publication.kind,
                publication.video_settings,
                publication.source,
                publication.previous_id,
            )?,
            Command::Unpublish { publication_id, successor_watch_id } => {
                if let Some(next) = successor_watch_id {
                    self.authorize(member, crate::RoomPermission::Read)?;
                    if self.watch_user(next) != Some(member.user_id) || !self.publication(publication_id).is_some_and(|p| p.kind == crate::wire::Kind::Screen) {
                        return Err("watch_identity_conflict");
                    }
                    if self.publication(publication_id).is_some_and(|p| p.session_id == session) {
                        self.handoff(crate::wire::ViewSource::Screen(publication_id), crate::wire::ViewSource::Watch(next));
                    }
                }
                self.unpublish(session, publication_id)?;
            }
            Command::ReconcileScreen { publication_id, expected, restore, .. } => {
                self.reconcile_screen(member, session, publication_id, expected, restore)?;
            }
            Command::SetScreenDirectLimit {
                publication_id,
                limit,
            } => self.set_screen_direct_limit(session, publication_id, limit)?,
            Command::SetTitle {
                publication_id,
                title,
            } => self.set_title(session, publication_id, title)?,
            Command::SetPaused {
                publication_id,
                paused,
            } => {
                self.set_paused(session, publication_id, paused)?;
            }
            Command::TransferSource {
                publication_id,
                to_session_id,
            } => self.transfer_source(member, session, publication_id, to_session_id, endpoints)?,
            Command::Subscribe {
                publication_id,
                enabled,
            } => {
                self.subscribe(member, session, publication_id, enabled)?;
            }
            Command::Voice {
                joined,
                muted,
                deafened,
                ..
            } => self.set_voice(member, session, joined, muted, deafened)?,
            _ => return Err("invalid_room_command"),
        }
        Ok(op)
    }
}


impl RoomRuntime {
    pub fn new(policy: RoomState) -> Self {
        Self {
            history_lineage: Uuid::new_v4(),
            last_message_seq: 0,
            policy,
            activity: BTreeMap::new(),
            helpers: BTreeMap::new(),
            publications: BTreeMap::new(),
            watch_activities: BTreeMap::new(),
            writer: None,
            transit: None,
            transit_policy: Default::default(),
            disconnected_pairs: Default::default(),
            delivery_frontiers: Vec::new(),
            repair_at: None,
            failed_data_pairs: BTreeSet::new(),
            files: Default::default(),
        }
    }

    pub fn policy(&self) -> &RoomState {
        &self.policy
    }

    pub(crate) fn set_service_relay_preference(&mut self, allowed: bool) {
        self.policy.allow_service_relay = allowed;
    }

    fn byte_trees_mut(&mut self) -> impl Iterator<Item = &mut ByteTree> {
        self.files.byte_trees_mut()
            .chain(self.watch_activities.values_mut().map(|watch| &mut watch.bytes))
    }

    pub(crate) fn reset_routes(&mut self) {
        self.delivery_frontiers.clear();
        self.transit = None;
        self.repair_at = None;
        self.failed_data_pairs.clear();
        for tree in self.byte_trees_mut() {
            tree.clear_branches();
        }
        for publication in self.publications.values_mut() {
            publication.reset_routes();
        }
    }

    pub(crate) fn service_endpoint(
        &mut self,
        service: Option<crate::host::ServiceEndpoint>,
        endpoints: &BTreeMap<Uuid, Endpoint>,
        now: u64,
        confirmed_pairs: &BTreeSet<(Uuid, Uuid)>,
    ) {
        if self.transit != service {
            if let Some(previous) = self.selected_service() {
                // Withdraw proof from the old service socket before deriving new work.
                let session = previous.session_id;
                for tree in self.byte_trees_mut() {
                    tree.retire_endpoint(session);
                }
                for publication in self.publications.values_mut() {
                    publication.retire_transport(session);
                }
                let mut retired = endpoints.clone();
                if let Some(endpoint) = retired.get_mut(&previous.session_id) {
                    endpoint.connected = false;
                }
                self.reconcile_with_pairs(&retired, now, confirmed_pairs);
            }
            self.transit = service;
        }
    }

    fn selected_service(&self) -> Option<crate::host::ServiceEndpoint> {
        self.transit
            .filter(|_| self.policy.allow_service_relay)
    }

    pub fn authorize(
        &self,
        member: Member,
        permission: RoomPermission,
    ) -> Result<(), &'static str> {
        if !self.policy.reads(member.user_id) {
            return Err(if self.policy.hidden {
                "room_unavailable"
            } else {
                "room_access_required"
            });
        }
        match permission {
            RoomPermission::Read => Ok(()),
            RoomPermission::Manage if self.policy.manages(member.user_id) => Ok(()),
            _ => Err("forbidden"),
        }
    }

    #[cfg(test)]
    pub(crate) fn snapshot(&self, member: Member, session: Uuid) -> Option<RoomSnapshot> {
        let view = self.recipient(member, session, true, Uuid::nil(), |_| false)?;
        self.project(BTreeMap::from([(session, view)]), &self.relay_limits(&BTreeMap::new()))
            .snapshot(session, true)
    }

    pub(crate) fn projection(
        &self,
        endpoints: &BTreeMap<Uuid, Endpoint>,
        site_owner: Uuid,
    ) -> crate::host::RoomProjection {
        let limits = self.relay_limits(endpoints);
        let mut projection = self.project(
            endpoints
                .iter()
                .filter_map(|(session, endpoint)| {
                    self.recipient(endpoint.member, *session, endpoint.connected, site_owner, |key| {
                        self.files.available(key, *session, endpoints, &limits, &self.helpers)
                    })
                    .map(|view| (*session, view))
                })
                .collect(),
            &limits,
        );
        projection.relay_session_ids.retain(|id| endpoints.get(id).is_some_and(|e| e.can_use_peer_transport));
        projection
    }

    fn recipient(
        &self,
        member: Member,
        session: Uuid,
        connected: bool,
        site_owner: Uuid,
        file_available: impl Fn(&(u64, Uuid)) -> bool,
    ) -> Option<RoomRecipient> {
        let authorized = self.policy.reads(member.user_id);
        let can_manage = self.policy.manages(member.user_id);
        let files = self.files.plans(&self.policy.id, session);
        let watch_bytes = self.watch_byte_plans(session);
        let subscriptions = if authorized {
            self.subscriptions(session).into_iter().collect::<Vec<_>>()
        } else {
            vec![]
        };
        let transit_endpoint = self.selected_service().filter(|service| {
            service.session_id == session
                && (RoomRecipient::relays_bytes(&files, &watch_bytes)
                    || self.flows().any(|flow| flow.through(session, &subscriptions)))
        });
        if !authorized && self.policy.hidden && transit_endpoint.is_none() {
            return None;
        }
        Some(RoomRecipient {
            helper_session_id: authorized.then(|| self.helpers.get(&session).copied()).flatten(),
            handoffs: self.activity.get(&session).filter(|_| authorized).map(|a| a.handoffs.clone()).unwrap_or_default(),
            transit_endpoint,
            watch_subscriptions: self
                .activity
                .get(&session)
                .filter(|_| authorized)
                .map(|a| {
                    a.watch_subscriptions
                        .iter()
                        .map(|(id, (mode, _))| crate::wire::WatchSubscription {
                            id: *id,
                            mode: *mode,
                        })
                        .collect()
                })
                .unwrap_or_default(),
            watch_bytes: if authorized || transit_endpoint.is_some() {
                watch_bytes
            } else {
                vec![]
            },
            can: self.policy.permissions(member.user_id, site_owner),
            members: can_manage.then(|| self.policy.grants.iter().copied().collect()),
            reading: authorized && self.reading(session),
            file_availability: self
                .activity
                .get(&session)
                .filter(|activity| activity.reading && authorized && connected)
                .and_then(|activity| activity.file_observation.as_ref())
                .map(|observation| crate::wire::FileAvailability {
                    observation_id: observation.id,
                    available: observation.keys.iter().map(file_available).collect(),
                }),
            relay_override: self
                .activity
                .get(&session)
                .and_then(|activity| activity.relay_capacity),
            files: if authorized || transit_endpoint.is_some() {
                files
            } else {
                vec![]
            },
            subscriptions,
        })
    }

    fn project(&self, views: BTreeMap<Uuid, RoomRecipient>, limits: &RelayLimits) -> crate::host::RoomProjection {
        let (relay_session_ids, _) = self.relay_sessions(limits);
        let mut projection = crate::host::RoomProjection {
            invitation_digest: self.policy.invitation_digest(),
            password_code_digest: self.policy.password_code_digest(),
            delivery_frontiers: self.delivery_frontiers.clone(),
            relay_session_ids,
            allow_service_relay: self.policy.allow_service_relay,
            watch_activities: self
                .watch_activities
                .iter()
                .map(|(id, activity)| crate::wire::WatchActivity {
                    predecessor: activity.previous_id.map(ViewSource::Watch),
                    id: *id,
                    room_id: self.policy.id.clone(),
                    user_id: activity.user_id,
                    session_id: activity.session_id,
                    source: activity.source.clone(),
                    playback: activity.playback.clone(),
                    byte_source: activity.byte_source.clone(),
                    viewers: views
                        .iter()
                        .filter(|(_, view)| view.reads())
                        .filter_map(|(session, _)| {
                            let (_, state) = self.activity.get(session)?.watch_subscriptions.get(id)?;
                            Some(crate::wire::WatchViewer { session_id: *session, state: state.clone() })
                        })
                        .collect(),
                })
                .collect(),
            history_lineage: self.history_lineage,
            last_message_seq: self.last_message_seq,
            summary: crate::host::RoomSummary::from_policy(&self.policy),
            picture: if views.values().any(|view| view.reads() && view.reading) {
                self.policy.appearance.picture.clone()
            } else {
                None
            },
            capabilities: crate::wire::RoomCapabilities {
                attachments: true,
                invite_code: true,
            },
            participant_session_ids: self
                .media_sessions()
                .into_iter()
                .chain(self.activity.iter().filter_map(|(session, activity)| {
                    (activity.reading || !activity.watch_subscriptions.is_empty())
                        .then_some(*session)
                }))
                .chain(self.watch_activities.values().map(|a| a.session_id))
                .collect::<BTreeSet<_>>()
                .into_iter()
                .collect(),
            publications: self
                .publications
                .values()
                .map(|publication| {
                    let mut info = publication.info.clone();
                    if info.kind == Kind::Screen {
                        info.audience = self
                            .activity
                            .iter()
                            .filter_map(|(session, activity)| {
                                if !activity.watching.contains(&info.id) { return None; }
                                let helper = self.helpers.get(session).copied();
                                    Some((session, helper))
                            })
                            .map(|(session, helper_session_id)| {
                                let failed = publication.video_failure(*session);
                                PublicationAudience {
                                    controlling: false,
                                    waiting_reason: failed.map(|reason| crate::wire::WaitingReason::Other(reason.into()))
                                        .or_else(|| publication.waiting_for_capacity(*session).then_some(crate::wire::WaitingReason::Capacity)),
                                    session_id: *session,
                                    helper_session_id,
                                    state: if failed.is_some() || publication.delivery_failed(*session) {
                                        AudienceState::Failed
                                    } else if publication.has_decoded_lease(*session) {
                                        AudienceState::Active
                                    } else {
                                        AudienceState::Preparing
                                    },
                                }
                            })
                            .collect();
                    }
                    info
                })
                .collect(),
            voice: self.voice().cloned().collect(),
            views,
            next_route_deadline: self.next_route_deadline(),
            flows: self.flows().collect(),
        };
        projection.retain_waiting_frontiers(self.transit_policy, self.selected_service().map(|s| s.session_id));
        projection
    }

    pub(crate) fn set_default_relay_capacity(&mut self, capacity: Option<u32>) {
        self.policy.relay_capacity = capacity;
    }
    pub(crate) fn set_relay_capacity(
        &mut self,
        member: Member,
        session: Uuid,
        capacity: Option<u32>,
    ) -> Result<(), &'static str> {
        self.authorize(member, RoomPermission::Read)?;
        self.activity.entry(session).or_default().relay_capacity = capacity;
        Ok(())
    }

    fn relay_limits<'a>(&self, endpoints: &'a BTreeMap<Uuid, Endpoint>) -> RelayLimits<'a> {
        RelayLimits::room(endpoints, self.policy.relay_capacity, self.selected_service().map(|s| s.session_id),
            self.activity.iter().map(|(&id, activity)| (id, activity.relay_capacity)))
    }

    pub(crate) fn set_writer(&mut self, session: Uuid, mode: crate::wire::HostingMode) {
        self.writer = Some((session, mode));
    }

    pub(crate) fn remove_message_files(&mut self, from: u64, through: u64) -> BTreeSet<Uuid> {
        self.files.remove_messages(from, through)
    }
    pub(crate) fn forwarding_available(
        &mut self,
        sender: Uuid,
        kind: Option<crate::forwarding::ForwardingKind>,
    ) {
        use crate::forwarding::ForwardingKind;
        if kind.is_none_or(|kind| kind == ForwardingKind::File) {
            for tree in self.byte_trees_mut() {
                tree.forwarding_available(sender);
            }
        }
        for publication in self.publications.values_mut() {
            if kind.is_none_or(|kind| {
                matches!(
                    (kind, publication.info.kind),
                    (ForwardingKind::Voice, Kind::Voice) | (ForwardingKind::Screen, Kind::Screen)
                )
            }) {
                publication.forwarding_available(sender);
            }
        }
    }
    pub(crate) fn refuse_byte_branch(
        &mut self, member: Member, sender: Uuid, target: crate::wire::ByteBranchTarget, downstream: Uuid,
    ) -> Result<(), &'static str> {
        if !self.selected_service().is_some_and(|service| service.session_id == sender) {
            self.authorize(member, RoomPermission::Read)?;
        }
        match target {
            crate::wire::ByteBranchTarget::Unknown => Err("unsupported"),
            crate::wire::ByteBranchTarget::File { message_seq, attachment_id, source_id } =>
                self.files.refuse_branch(message_seq, attachment_id, source_id, sender, downstream),
            crate::wire::ByteBranchTarget::Watch { activity_id, source } => {
                let watch = self.watch_activities.get_mut(&activity_id).ok_or("unassigned_watch_branch")?;
                if watch.byte_source.as_ref() != Some(&source) || sender == source.session_id
                    || !watch.bytes.refuse(source.session_id, sender, downstream) {
                    return Err("unassigned_watch_branch");
                }
                Ok(())
            }
        }
    }
    pub(crate) fn file_command(
        &mut self,
        member: Member,
        session: Uuid,
        seq: u64,
        id: Uuid,
        offer: bool,
        enabled: bool,
    ) -> Result<Option<HistoryRequest>, &'static str> {
        self.authorize(member, RoomPermission::Read)?;
        if enabled || offer {
            Ok(Some(HistoryRequest::Attachment {
                room_id: self.policy.id.clone(),
                message_seq: seq,
                attachment_id: id,
            }))
        } else {
            self.files.remove(session, seq, id, offer);
            Ok(None)
        }
    }
    pub(crate) fn finish_file(
        &mut self,
        session: Uuid,
        seq: u64,
        author_id: Uuid,
        attachment: crate::AttachmentDescriptor,
        offer: bool,
        enabled: bool,
    ) {
        if enabled {
            self.files.install(session, seq, author_id, attachment, offer);
        } else {
            self.files.remove(session, seq, attachment.id, offer);
        }
    }
    pub fn reading(&self, session: Uuid) -> bool {
        self.activity
            .get(&session)
            .is_some_and(|activity| activity.reading)
    }
    fn forwarding_participants(&self) -> BTreeSet<Uuid> {
        let mut participants = self.media_sessions();
        participants.extend(self.files.demand());
        for (source, receiver) in self.watch_byte_pairs() {
            participants.extend([source, receiver]);
        }
        participants
    }

    // Active participants can finish a bounded handoff after lowering their limit.
    // A new third-party output always requires a positive effective allowance.
    fn relay_sessions(&self, limits: &RelayLimits) -> (BTreeSet<Uuid>, BTreeSet<Uuid>) {
        use crate::wire::HostingMode;
        let mut active = self.forwarding_participants();
        active.extend(self.helpers.values().copied());
        let service = self.selected_service().map(|endpoint| endpoint.session_id);
        if let Some((id, HostingMode::Lightweight)) = self.writer {
            active.insert(id);
        }
        active.extend(service);
        let mut candidates = active.clone();
        candidates.extend(
            self.activity
                .iter()
                .filter_map(|(id, state)| state.reading.then_some(*id)),
        );
        if let Some((writer, HostingMode::Hosted)) = self.writer {
            if Some(writer) != service {
                active.remove(&writer);
                candidates.remove(&writer);
            }
        }
        candidates.retain(|id| limits.relay_limit(*id) != Some(0));
        (candidates, active)
    }

    fn media_sessions(&self) -> BTreeSet<Uuid> {
        self.activity
            .iter()
            .filter_map(|(session, activity)| {
                (activity.voice.is_some() || !activity.watching.is_empty()).then_some(*session)
            })
            .chain(self.publications.values().map(|p| p.info.session_id))
            .collect()
    }
    pub fn browse(
        &mut self,
        member: Member,
        session: Uuid,
        active: bool,
    ) -> Result<(), &'static str> {
        self.authorize(member, RoomPermission::Read)?;
        let activity = self.activity.entry(session).or_default();
        activity.reading = active;
        if !active {
            activity.file_observation = None;
        }
        Ok(())
    }

    pub(crate) fn observe_files(
        &mut self,
        member: Member,
        session: Uuid,
        observation_id: Uuid,
        keys: Vec<(u64, Uuid)>,
    ) -> Result<(), &'static str> {
        self.authorize(member, RoomPermission::Read)?;
        let Some(activity) = self
            .activity
            .get_mut(&session)
            .filter(|activity| activity.reading)
        else {
            return Err("room_not_reading");
        };
        if observation_id.is_nil()
            || keys
                .iter()
                .any(|(seq, id)| *seq == 0 || *seq > MAX_HISTORY_SEQ || id.is_nil())
        {
            return Err("invalid_file_observation");
        }
        activity.file_observation = (!keys.is_empty()).then_some(FileObservation {
            id: observation_id,
            keys,
        });
        Ok(())
    }

    pub(crate) fn reaction(
        &self,
        member: Member,
        session: Uuid,
        reaction: String,
        target: crate::conversation::ReactionTarget,
        endpoints: &BTreeMap<Uuid, Endpoint>,
        now: u64,
    ) -> Result<crate::conversation::ReactionEvent, &'static str> {
        use crate::conversation::{ReactionEvent, ReactionTarget, INTERACTION_REACTIONS};
        self.authorize(member, RoomPermission::Read)?;
        if !INTERACTION_REACTIONS.contains(&reaction.as_str()) {
            return Err("invalid_interaction");
        }
        if self
            .activity
            .get(&session)
            .is_some_and(|activity| now < activity.next_interaction_at)
        {
            return Err("rate_limited");
        }
        match &target {
            ReactionTarget::Source { source } => {
                self.source_reaction_counts(*source)?;
            }
            ReactionTarget::Person { user_id }
                if !endpoints.values().any(|endpoint| {
                    endpoint.connected
                        && endpoint.member.user_id == *user_id
                        && self.policy.reads(*user_id)
                }) =>
            {
                return Err("target_unavailable")
            }
            _ => {}
        }
        Ok(ReactionEvent {
            id: Uuid::new_v4(),
            occurred_at: now,
            sender_user_id: member.user_id,
            reaction,
            target,
        })
    }

    fn source_reaction_counts(&self, source: ViewSource) -> Result<&crate::history::MessageReactions, &'static str> {
        match source {
            ViewSource::Screen(id) => self.publications.get(&id)
                .filter(|publication| publication.info.kind == Kind::Screen)
                .map(|publication| &publication.reactions)
                .ok_or("publication_unavailable"),
            ViewSource::Watch(id) => self.watch_activities.get(&id)
                .map(|watch| &watch.reactions)
                .ok_or("target_unavailable"),
        }
    }

    pub(crate) fn source_reaction(&self, source: ViewSource) -> Result<crate::conversation::SourceReactions, &'static str> {
        Ok(crate::conversation::SourceReactions {
            source,
            reactions: self.source_reaction_counts(source)?.clone(),
        })
    }

    pub(crate) fn source_reactions(&self) -> Vec<crate::conversation::SourceReactions> {
        self.publications
            .keys()
            .copied()
            .map(ViewSource::Screen)
            .chain(self.watch_activities.keys().copied().map(ViewSource::Watch))
            .filter_map(|source| self.source_reaction(source).ok())
            .collect()
    }

    pub(crate) fn commit_reaction(
        &mut self,
        session: Uuid,
        event: &crate::conversation::ReactionEvent,
    ) -> Result<Option<crate::conversation::ReactionSnapshot>, &'static str> {
        use crate::conversation::{ReactionSnapshot, ReactionTarget, SourceReactions, INTERACTION_INTERVAL_MS};
        let snapshot = if let ReactionTarget::Source { source } = event.target {
            let reactions = match source {
                ViewSource::Screen(id) => self.publications.get_mut(&id)
                    .filter(|publication| publication.info.kind == Kind::Screen)
                    .map(|publication| &mut publication.reactions)
                    .ok_or("publication_unavailable")?,
                ViewSource::Watch(id) => self.watch_activities.get_mut(&id)
                    .map(|watch| &mut watch.reactions)
                    .ok_or("target_unavailable")?,
            };
            reactions.add(&event.reaction)?;
            Some(ReactionSnapshot::Source(SourceReactions { source, reactions: reactions.clone() }))
        } else {
            None
        };
        self.activity
            .entry(session)
            .or_default()
            .next_interaction_at = event.occurred_at.saturating_add(INTERACTION_INTERVAL_MS);
        Ok(snapshot)
    }

    pub(crate) fn enter(
        &mut self,
        member: Member,
        password: Option<&str>,
        invite: Option<&str>,
        now: u64,
        retry_at: &mut BTreeMap<Uuid, u64>,
    ) -> Result<bool, &'static str> {
        self.policy.enter(member.user_id, password, invite, now, retry_at)
    }

    pub fn update(
        &mut self,
        member: Member,
        name: String,
        appearance: crate::RoomAppearance,
        access: RoomAccess,
        hidden: bool,
        password: Option<Option<String>>,
        voice_bitrate: Option<u32>,
    ) -> Result<(), &'static str> {
        self.authorize(member, RoomPermission::Manage)?;
        if voice_bitrate.is_some_and(|bitrate| !crate::supports_audio_send_bitrate(bitrate)) {
            return Err("invalid_audio_bitrate");
        }
        self.policy
            .update(name, appearance, access, hidden, password)?;
        if let Some(bitrate) = voice_bitrate {
            self.policy.voice_bitrate = bitrate;
        }
        Ok(())
    }

    pub fn invite(&mut self, member: Member) -> Result<String, &'static str> {
        self.authorize(member, RoomPermission::Manage)?;
        Ok(self.policy.invite())
    }

    pub fn invitation(&self, member: Member) -> Result<crate::wire::RoomInvitation, &'static str> {
        self.authorize(member, RoomPermission::Manage)?;
        Ok(self.policy.invitation())
    }

    pub fn revoke(&mut self, member: Member, target: Member) -> Result<(), &'static str> {
        if member.user_id != target.user_id || !self.policy.can_leave(member.user_id) {
            self.authorize(member, RoomPermission::Manage)?;
        }
        if self.policy.access != RoomAccess::Private || self.policy.manages(target.user_id) {
            return Err("forbidden");
        }
        self.policy.grants.remove(&target.user_id);
        Ok(())
    }

    pub fn history(
        &self,
        member: Member,
        before: Option<u64>,
        inline_images: crate::history::InlineImages,
    ) -> Result<HistoryRequest, &'static str> {
        self.authorize(member, RoomPermission::Read)?;
        if before.is_some_and(|seq| seq > MAX_HISTORY_SEQ + 1) {
            return Err("invalid_history_cursor");
        }
        Ok(HistoryRequest::Read {
            room_id: self.policy.id.clone(),
            before,
            inline_images,
        })
    }

    pub(crate) fn seek_history(
        &self,
        member: Member,
        after: u64,
    ) -> Result<HistoryRequest, &'static str> {
        self.authorize(member, RoomPermission::Read)?;
        if after > MAX_HISTORY_SEQ {
            return Err("invalid_history_cursor");
        }
        Ok(HistoryRequest::Seek {
            room_id: self.policy.id.clone(),
            after,
            exclude_author: member.user_id,
        })
    }

    pub fn chat(
        &self,
        member: Member,
        text: String,
        nonce: String,
        attachments: Vec<crate::attachment::AttachmentDescriptor>,
        inline_images: BTreeMap<Uuid, crate::attachment::ImageRendition>,
        mentions: Vec<crate::history::Mention>,
        reply: Option<crate::history::ReplyTarget>,
        now: u64,
    ) -> Result<HistoryRequest, &'static str> {
        self.authorize(member, RoomPermission::Read)?;
        Ok(HistoryRequest::Send {
            room_id: self.policy.id.clone(),
            draft: MessageDraft::new(
                member.user_id,
                nonce,
                text,
                attachments,
                inline_images,
                mentions,
                reply,
                now,
            )?,
        })
    }

    pub(crate) fn start_watch(
        &mut self,
        member: Member,
        session: Uuid,
        id: Uuid,
        replace_id: Option<Uuid>,
        source: crate::wire::WatchSource,
        playback: crate::wire::WatchPlayback,
        byte_source: Option<crate::wire::WatchByteSource>,
        endpoints: &BTreeMap<Uuid, Endpoint>,
        previous_id: Option<Uuid>,
    ) -> Result<(), &'static str> {
        self.authorize(member, RoomPermission::Read)?;
        if previous_id.is_some() && (previous_id == Some(id) || replace_id.is_some()) {
            return Err("watch_identity_conflict");
        }
        source.validate()?;
        playback.validate()?;
        if let Some(current) = self.watch_activities.get(&id) {
            if current.session_id != session
                || current.replace_id != replace_id
                || current.source != source
                || current.playback.timeline != playback.timeline
            {
                return Err("watch_identity_conflict");
            }
            // A start retry must preserve later playback and forwarding settings.
            return Ok(());
        }
        self.validate_watch_byte_source(member, byte_source.as_ref(), endpoints)?;
        if let Some(previous) = replace_id {
            if self.watch_owner(previous) != Some(session) {
                return Err("watch_identity_conflict");
            }
            self.handoff(ViewSource::Watch(previous), ViewSource::Watch(id));
            self.stop_watch(member, session, previous)?;
        }
        self.watch_activities.insert(
            id,
            Watch {
                previous_id,
                replace_id,
                bytes: ByteTree::default(),
                user_id: member.user_id,
                session_id: session,
                source,
                playback,
                byte_source,
                reactions: Default::default(),
            },
        );
        Ok(())
    }
    pub(crate) fn handoff(&mut self, old: ViewSource, target: ViewSource) {
        for activity in self.activity.values_mut() {
            if activity.handoffs.iter().any(|pending| pending.target == target) {
                activity.handoffs.retain(|pending| pending.target != old);
                continue;
            }
            if let Some(pending) = activity.handoffs.iter_mut().find(|p| p.target == old) {
                pending.target = target;
            } else {
                let subscribed = match old {
                    ViewSource::Screen(id) => activity.watching.contains(&id),
                    ViewSource::Watch(id) => activity.watch_subscriptions.contains_key(&id),
                };
                if subscribed {
                    activity.handoffs.push(SourceHandoff { predecessor: old, target });
                }
            }
        }
    }

    pub(crate) fn watch_owner(&self, id: Uuid) -> Option<Uuid> {
        self.watch_activities.get(&id).map(|watch| watch.session_id)
    }

    pub(crate) fn watch_user(&self, id: Uuid) -> Option<Uuid> {
        self.watch_activities.get(&id).map(|watch| watch.user_id)
    }

    pub(crate) fn update_watch(
        &mut self,
        member: Member,
        session: Uuid,
        id: Uuid,
        playback: crate::wire::WatchPlayback,
    ) -> Result<(), &'static str> {
        self.authorize(member, RoomPermission::Read)?;
        playback.validate()?;
        let activity = self
            .watch_activities
            .get_mut(&id)
            .ok_or("watch_unavailable")?;
        if activity.session_id != session {
            return Err("not_watch_owner");
        }
        if activity.playback.timeline != playback.timeline {
            return Err("watch_timeline_changed");
        }
        activity.playback = playback;
        Ok(())
    }
    pub(crate) fn set_watch_byte_source(
        &mut self,
        member: Member,
        session: Uuid,
        id: Uuid,
        source: Option<crate::wire::WatchByteSource>,
        endpoints: &BTreeMap<Uuid, Endpoint>,
    ) -> Result<(), &'static str> {
        self.authorize(member, RoomPermission::Read)?;
        let activity = self.watch_activities.get(&id).ok_or("watch_unavailable")?;
        if activity.session_id != session {
            return Err("not_watch_owner");
        }
        self.validate_watch_byte_source(member, source.as_ref(), endpoints)?;
        let activity = self.watch_activities.get_mut(&id).unwrap();
        if activity.byte_source != source {
            activity.bytes.clear_branches();
            activity.byte_source = source;
        }
        Ok(())
    }
    fn validate_watch_byte_source(
        &self,
        member: Member,
        source: Option<&crate::wire::WatchByteSource>,
        endpoints: &BTreeMap<Uuid, Endpoint>,
    ) -> Result<(), &'static str> {
        if let Some(source) = source {
            let provider = endpoints
                .get(&source.session_id)
                .ok_or("watch_provider_unavailable")?;
            if !provider.online_peer() || provider.member.user_id != member.user_id {
                return Err("watch_provider_unavailable");
            }
        }
        Ok(())
    }
    fn watch_receivers(activities: &BTreeMap<Uuid, Activity>, id: Uuid) -> impl Iterator<Item = Uuid> + '_ {
        activities.iter().filter_map(move |(session, activity)| {
            activity.watch_subscriptions.get(&id).is_some_and(|(mode, _)| *mode == crate::wire::WatchMode::Peer)
                .then_some(*session)
        })
    }
    fn watch_byte_pairs(&self) -> impl Iterator<Item = (Uuid, Uuid)> + '_ {
        self.watch_activities
            .iter()
            .filter_map(|(&id, activity)| Some((id, activity.byte_source.as_ref()?.session_id)))
            .flat_map(|(id, source)| {
                Self::watch_receivers(&self.activity, id)
                    .map(move |receiver| (source, receiver))
            })
    }
    fn watch_byte_plans(&self, session: Uuid) -> Vec<crate::wire::WatchBytePlan> {
        self.watch_activities
            .iter()
            .filter_map(|(id, activity)| {
                let source = activity.byte_source.as_ref()?;
                let receivers: BTreeSet<_> = Self::watch_receivers(&self.activity, *id).collect();
                let (upstream, downstream, receiving) =
                    activity.bytes.branch(Some(source.session_id), &receivers, session)?;
                Some(crate::wire::WatchBytePlan {
                    room_id: self.policy.id.clone(),
                    activity_id: *id,
                    source: source.clone(),
                    upstream,
                    downstream,
                    receiving,
                })
            })
            .collect()
    }
    pub(crate) fn report_watch_viewing(&mut self, member: Member, session: Uuid, id: Uuid,
        mode: crate::wire::WatchMode, state: crate::wire::WatchViewingState) -> Result<(), &'static str> {
        self.authorize(member, RoomPermission::Read)?;
        let (_, observed) = self.activity.get_mut(&session)
            .and_then(|activity| activity.watch_subscriptions.get_mut(&id))
            .filter(|(current, _)| *current == mode)
            .ok_or("watch_unavailable")?;
        *observed = state;
        Ok(())
    }
    pub(crate) fn join_watch(
        &mut self,
        member: Member,
        session: Uuid,
        id: Uuid,
        mode: Option<crate::wire::WatchMode>,
    ) -> Result<(), &'static str> {
        self.authorize(member, RoomPermission::Read)?;
        if let Some(mode) = mode {
            let source = self.watch_activities.get(&id).ok_or("watch_unavailable")?;
            if source.session_id != session {
                self.activity
                    .entry(session)
                    .or_default()
                    .watch_subscriptions
                    .entry(id)
                    .and_modify(|subscription| {
                        if subscription.0 != mode { *subscription = (mode, crate::wire::WatchViewingState::Joined); }
                    })
                    .or_insert((mode, crate::wire::WatchViewingState::Joined));
            }
        } else if let Some(activity) = self.activity.get_mut(&session) {
            activity.watch_subscriptions.remove(&id);
        }
        if let Some(activity) = self.activity.get_mut(&session) {
            let source = ViewSource::Watch(id);
            activity.handoffs.retain(|p| p.target != source && (mode.is_some() || p.predecessor != source));
        }
        Ok(())
    }
    pub(crate) fn stop_watch(
        &mut self,
        member: Member,
        session: Uuid,
        id: Uuid,
    ) -> Result<(), &'static str> {
        self.authorize(member, RoomPermission::Read)?;
        if let Some(activity) = self.watch_activities.get(&id) {
            if activity.session_id != session {
                return Err("not_watch_owner");
            }
        }
        self.watch_activities.remove(&id);
        for activity in self.activity.values_mut() {
            activity.watch_subscriptions.remove(&id);
        }
        Ok(())
    }

    pub fn publication(&self, id: Uuid) -> Option<&PublicationInfo> {
        self.publications
            .get(&id)
            .map(|publication| &publication.info)
    }

    pub fn publish(
        &mut self,
        member: Member,
        session: Uuid,
        id: Uuid,
        kind: Kind,
        video_settings: Option<VideoSettings>,
        source: Option<ScreenSource>,
        previous_id: Option<Uuid>,
    ) -> Result<(), &'static str> {
        self.authorize(member, RoomPermission::Read)?;
        validate_video_settings(kind, video_settings)?;
        if previous_id == Some(id) || kind == Kind::Voice && (source.is_some() || previous_id.is_some()) {
            return Err("invalid_screen_publication");
        }
        let source = source.map(Self::screen_source).transpose()?;
        if kind == Kind::Voice && !self.voice_joined(session) {
            return Err("voice_not_joined");
        }
        if let Some(publication) = self.publications.get_mut(&id) {
            if publication.info.session_id != session || publication.info.kind != kind {
                return Err("publication_identity_conflict");
            }
            Self::update_description(publication, video_settings, source);
        } else {
            if kind == Kind::Voice
                && self.publications.values().any(|publication| {
                    publication.info.session_id == session && publication.info.kind == Kind::Voice
                })
            {
                return Err("source_already_published");
            }
            self.publications.insert(
                id,
                Publication::new(PublicationInfo {
                    screen: if kind == Kind::Screen {
                        Some(crate::wire::ScreenInfo {
                            predecessor: previous_id.map(ViewSource::Screen),
                            direct_limit: None,
                            source: source.ok_or("invalid_screen_source")?,
                            title: None,
                        })
                    } else {
                        None
                    },
                    id,
                    room_id: self.policy.id.clone(),
                    session_id: session,
                    user_id: member.user_id,
                    kind,
                    paused: false,
                    audience: Vec::new(),
                    video_settings,
                }),
            );
        }
        Ok(())
    }

    fn screen_source(mut source: ScreenSource) -> Result<ScreenSource, &'static str> {
        source.name = source.name.as_deref()
            .map(|name| crate::wire::title(name).ok_or("invalid_title"))
            .transpose()?;
        Ok(source)
    }

    fn update_description(
        publication: &mut Publication,
        settings: Option<VideoSettings>,
        source: Option<ScreenSource>,
    ) {
        if publication.info.video_settings.and_then(|v| v.strict_codec) != settings.and_then(|v| v.strict_codec) {
            publication.codec_changed();
        }
        publication.info.video_settings = settings;
        if let Some(source) = source {
            publication.info.screen.as_mut().unwrap().source = source;
        }
    }

    fn reconcile_screen(
        &mut self,
        member: Member,
        session: Uuid,
        id: Uuid,
        mut expected: ScreenDescription,
        mut restore: ScreenDescription,
    ) -> Result<(), &'static str> {
        self.authorize(member, RoomPermission::Read)?;
        let publication = self.publications.get_mut(&id).ok_or("publication_unavailable")?;
        let info = &publication.info;
        if info.session_id != session || info.user_id != member.user_id {
            return Err("not_publication_owner");
        }
        let screen = info.screen.as_ref().filter(|_| info.kind == Kind::Screen)
            .ok_or("invalid_screen_publication")?;
        validate_video_settings(Kind::Screen, Some(expected.video_settings))?;
        validate_video_settings(Kind::Screen, Some(restore.video_settings))?;
        expected.source = Self::screen_source(expected.source)?;
        restore.source = Self::screen_source(restore.source)?;
        let matches = |d: &ScreenDescription| {
            screen.source == d.source && info.video_settings == Some(d.video_settings)
        };
        if matches(&restore) {
            return Ok(());
        }
        if !matches(&expected) {
            return Err("publication_identity_conflict");
        }
        Self::update_description(publication, Some(restore.video_settings), Some(restore.source));
        Ok(())
    }

    pub fn unpublish(&mut self, session: Uuid, id: Uuid) -> Result<bool, &'static str> {
        let Some(publication) = self.publications.get(&id) else {
            return Ok(false);
        };
        if publication.info.session_id != session {
            return Err("not_publication_owner");
        }
        self.publications.remove(&id);
        for activity in self.activity.values_mut() { activity.watching.remove(&id); }
        Ok(true)
    }

    fn owned_screen(
        &mut self,
        session: Uuid,
        id: Uuid,
    ) -> Result<&mut crate::wire::ScreenInfo, &'static str> {
        let publication = self
            .publications
            .get_mut(&id)
            .ok_or("publication_unavailable")?;
        if publication.info.session_id != session {
            return Err("not_publication_owner");
        }
        publication
            .info
            .screen
            .as_mut()
            .ok_or("invalid_screen_publication")
    }
    pub(crate) fn set_screen_direct_limit(
        &mut self,
        session: Uuid,
        id: Uuid,
        limit: Option<u32>,
    ) -> Result<(), &'static str> {
        let screen = self.owned_screen(session, id)?;
        if limit == Some(0) {
            return Err("invalid_relay_capacity");
        }
        screen.direct_limit = limit;
        Ok(())
    }
    pub fn set_title(
        &mut self,
        session: Uuid,
        id: Uuid,
        title: Option<String>,
    ) -> Result<(), &'static str> {
        let screen = self.owned_screen(session, id)?;
        screen.title = title
            .as_deref()
            .filter(|value| !value.trim().is_empty())
            .map(|value| crate::wire::title(value).ok_or("invalid_title"))
            .transpose()?;
        Ok(())
    }

    pub fn set_paused(
        &mut self,
        session: Uuid,
        id: Uuid,
        paused: bool,
    ) -> Result<(), &'static str> {
        let publication = self
            .publications
            .get_mut(&id)
            .ok_or("publication_unavailable")?;
        if publication.info.session_id != session {
            return Err("not_publication_owner");
        }
        if publication.info.kind != Kind::Screen {
            return Err("invalid_screen_publication");
        }
        publication.set_paused(paused);
        Ok(())
    }

    pub fn transfer_source(
        &mut self,
        member: Member,
        session: Uuid,
        id: Uuid,
        to_session: Uuid,
        endpoints: &BTreeMap<Uuid, Endpoint>,
    ) -> Result<(), &'static str> {
        self.authorize(member, RoomPermission::Read)?;
        let publication = self.publication(id).ok_or("publication_unavailable")?;
        if publication.session_id != session {
            return Err("not_publication_owner");
        }
        if publication.kind != Kind::Screen {
            return Err("invalid_source_transfer");
        }
        let target = endpoints
            .get(&to_session)
            .filter(|endpoint| endpoint.online_peer())
            .ok_or("source_unavailable")?;
        if target.member.user_id != publication.user_id {
            return Err("forbidden");
        }
        self.publications
            .get_mut(&id)
            .unwrap()
            .transfer_source(to_session);
        if let Some(activity) = self.activity.get_mut(&to_session) {
            activity.watching.remove(&id);
        }
        Ok(())
    }

    pub fn subscribe(
        &mut self,
        member: Member,
        session: Uuid,
        id: Uuid,
        enabled: bool,
    ) -> Result<bool, &'static str> {
        self.authorize(member, RoomPermission::Read)?;
        let Some(publication) = self.publications.get(&id) else {
            if !enabled {
                if let Some(activity) = self.activity.get_mut(&session) {
                    if let Some(index) = activity.handoffs.iter().position(|p| p.predecessor == ViewSource::Screen(id)) {
                        activity.handoffs.remove(index);
                        return Ok(true);
                    }
                }
            }
            return Err("publication_unavailable");
        };
        if publication.info.kind != Kind::Screen || publication.info.session_id == session {
            return Err("invalid_subscription");
        }
        let activity = self.activity.entry(session).or_default();
        let source = ViewSource::Screen(id);
        activity.handoffs.retain(|p| p.target != source && (enabled || p.predecessor != source));
        let publication = self.publications.get_mut(&id).unwrap();
        if enabled && !activity.watching.contains(&id) {
            publication.watch_order.push(session);
        } else if !enabled {
            publication.stop_watching(session);
        }
        Ok(if enabled {
            activity.watching.insert(id)
        } else {
            activity.watching.remove(&id)
        })
    }

    pub fn voice(&self) -> impl Iterator<Item = &VoiceInfo> {
        self.activity
            .values()
            .filter_map(|activity| activity.voice.as_ref())
    }

    pub fn voice_joined(&self, session: Uuid) -> bool {
        self.activity
            .get(&session)
            .is_some_and(|activity| activity.voice.is_some())
    }

    pub fn set_voice(
        &mut self,
        member: Member,
        session: Uuid,
        joined: bool,
        muted: bool,
        deafened: bool,
    ) -> Result<(), &'static str> {
        self.authorize(member, RoomPermission::Read)?;
        self.activity.entry(session).or_default().voice = joined.then(|| VoiceInfo {
            session_id: session,
            room_id: self.policy.id.clone(),
            muted,
            deafened,
        });
        self.publications.retain(|_, publication| {
            publication.info.session_id != session || publication.info.kind != Kind::Voice || joined
        });
        Ok(())
    }

    pub fn subscriptions(&self, session: Uuid) -> BTreeSet<Uuid> {
        let Some(activity) = self.activity.get(&session) else {
            return BTreeSet::new();
        };
        let mut requested = activity.watching.clone();
        if activity.voice.is_some() {
            requested.extend(
                self.publications
                    .values()
                    .filter(|publication| {
                        publication.info.kind == Kind::Voice
                            && publication.info.session_id != session
                    })
                    .map(|publication| publication.info.id),
            );
        }
        requested
    }

    pub(crate) fn has_route_work(&self) -> bool {
        !self.publications.is_empty() || !self.watch_activities.is_empty() || self.files.has_route_work()
    }

    pub(crate) fn reconcile_with_pairs(
        &mut self,
        endpoints: &BTreeMap<Uuid, Endpoint>,
        now: u64,
        confirmed_pairs: &BTreeSet<(Uuid, Uuid)>,
    ) {
        // Keep the retiring service's role while deriving ordinary routing demand.
        let transit_endpoint = self.transit;
        self.transit = self.transit.filter(|service| {
            endpoints
                .get(&service.session_id)
                .is_some_and(Endpoint::online_peer)
        });
        let repair_due = self.repair_at.is_some_and(|deadline| deadline <= now);
        if repair_due {
            self.repair_at = None;
        }
        let mut needs_repair = false;
        let readable: BTreeSet<_> = endpoints
            .iter()
            .filter_map(|(session, endpoint)| {
                self.authorize(endpoint.member, RoomPermission::Read)
                    .is_ok()
                    .then_some(*session)
            })
            .collect();
        let peers: BTreeSet<_> = readable.iter().copied()
            .filter(|id| endpoints[id].can_use_peer_transport).collect();
        self.watch_activities
            .retain(|_, a| readable.contains(&a.session_id));
        for activity in self.watch_activities.values_mut() {
            if activity
                .byte_source
                .as_ref()
                .is_some_and(|source| !peers.contains(&source.session_id))
            {
                activity.byte_source = None;
            }
        }
        let service = self.selected_service().map(|service| service.session_id);
        self.files.reconcile(&peers, service);
        self.publications
            .retain(|_, publication| peers.contains(&publication.info.session_id));
        self.activity
            .retain(|session, _| readable.contains(session));
        for (session, activity) in &mut self.activity {
            activity.handoffs.retain(|p| match p.target {
                ViewSource::Screen(id) => self.publications.contains_key(&id),
                ViewSource::Watch(id) => self.watch_activities.contains_key(&id),
            });
            if !peers.contains(session) {
                activity.voice = None;
                activity.watching.clear();
                activity.watch_subscriptions.retain(|_, (mode, _)| *mode != crate::wire::WatchMode::Peer);
            }
            if !endpoints
                .get(session)
                .is_some_and(|endpoint| endpoint.connected)
            {
                activity.file_observation = None;
            }
        }
        for activity in self.activity.values_mut() {
            activity
                .watch_subscriptions
                .retain(|id, _| self.watch_activities.contains_key(id));
            activity
                .watching
                .retain(|id| self.publications.contains_key(id));
        }
        let linked = std::cell::LazyCell::new(|| endpoints.values().any(|e| e.linked_forwarding_limit.is_some()));
        let mut participating = self.forwarding_participants();
        participating.extend(self.files.requested_holders());
        participating.extend(self.activity.iter().filter_map(|(id, activity)| activity.reading.then_some(*id)));
        self.helpers = endpoints.iter().filter_map(|(&session, endpoint)| {
            let helper = endpoint.helper_session_id?;
            (peers.contains(&session) && peers.contains(&helper)
                && (participating.contains(&session) || participating.contains(&helper))).then_some((session, helper))
        }).collect();
        self.delivery_frontiers.clear();
        if !self.has_route_work() {
            self.failed_data_pairs.clear();
            self.repair_at = None;
            return;
        }
        let requested: BTreeMap<_, _> = self
            .activity
            .keys()
            .map(|session| (*session, self.subscriptions(*session)))
            .collect();
        let limits = self.relay_limits(endpoints);
        let (mut new_relays, active) = self.relay_sessions(&limits);
        let mut routable = peers;
        if let Some(endpoint) = transit_endpoint {
            let session = endpoint.session_id;
            if service.is_none() && !active.contains(&session) && !participating.contains(&session) {
                // Public Read alone is not consent to use the site's service.
                routable.remove(&session);
            }
        }
        if let Some((writer, crate::wire::HostingMode::Hosted)) = self.writer {
            if !participating.contains(&writer) { routable.remove(&writer); }
        }
        routable.extend(service);
        let connected: BTreeSet<_> = endpoints
            .iter()
            .filter_map(|(session, endpoint)| {
                (endpoint.connected && routable.contains(session)).then_some(*session)
            })
            .collect();
        let mut neighbors = BTreeMap::<Uuid, BTreeSet<Uuid>>::new();
        for &(a, b) in confirmed_pairs {
            if connected.contains(&a) && connected.contains(&b) {
                neighbors.entry(a).or_default().insert(b);
                neighbors.entry(b).or_default().insert(a);
            }
        }
        let available = without_pairs(&neighbors, &self.disconnected_pairs);
        new_relays.retain(|id| routable.contains(id));
        let mut activity_relays = new_relays.clone();
        activity_relays.extend(self.helpers.iter().flat_map(|(&page, &app)| [page, app])
            .filter(|id| routable.contains(id)));
        let relays: BTreeSet<_> = activity_relays
            .iter().copied()
            .chain(active.into_iter().filter(|id| routable.contains(id)))
            .collect();
        // The service relays only the kinds its operator offers.
        let policy = self.transit_policy;
        let offered = |relays: &BTreeSet<Uuid>, carried: bool| -> BTreeSet<Uuid> {
            relays.iter().copied().filter(|id| carried || Some(*id) != service).collect()
        };
        let byte_relays = offered(&activity_relays, policy.files != crate::host::TransitMode::Off);
        let byte_limits = limits.for_kind(policy.files);
        self.failed_data_pairs
            .retain(|pair| !repair_due && confirmed_pairs.contains(pair));
        let byte_neighbors = without_pairs(&available, &self.failed_data_pairs);
        let unavailable = &self.failed_data_pairs | &self.disconnected_pairs;
        self.files
            .route(endpoints, &byte_neighbors, &byte_relays, &byte_limits, &self.helpers);
        self.files.collect_frontiers(&byte_neighbors, &byte_relays, &byte_limits, &self.helpers, &unavailable, &mut self.delivery_frontiers);
        let mut waiting_bytes = self.files.waiting();
        for (id, watch) in &mut self.watch_activities {
            let receivers: BTreeSet<_> = Self::watch_receivers(&self.activity, *id).collect();
            watch.bytes.retain_refused(&receivers, |peer| routable.contains(peer));
            let source = watch.byte_source.as_ref().map(|source| source.session_id);
            let activity_limits = byte_limits.clone().for_activity(&self.helpers, &receivers);
            let parents = source
                .map(|source| watch.bytes.branches(source, &receivers, &byte_neighbors, &byte_relays, &activity_limits))
                .unwrap_or_default();
            watch.bytes.commit(source, parents);
            watch.bytes.collect_frontiers(&receivers, &unavailable, &byte_neighbors, &byte_relays,
                &activity_limits, &mut self.delivery_frontiers);
            waiting_bytes |= watch.bytes.waiting(&receivers);
        }
        let consumers: BTreeMap<Uuid, BTreeSet<Uuid>> = self.publications.keys().map(|id| {
            (*id, requested.iter().filter_map(|(session, ids)| ids.contains(id).then_some(*session)).collect())
        }).collect();
        for publication in self.publications.values_mut() {
            publication.retain_sessions(&routable);
        }
        let mut reserved = BTreeMap::<(Uuid, Uuid), usize>::new();
        for (id, publication) in self.publications.iter().filter(|(_, p)| p.info.kind == Kind::Screen) {
            let scope = ActivityScope::new(&self.helpers, &consumers[id]);
            for flow in publication.contributions(scope) {
                *reserved.entry((flow.sender, flow.receiver)).or_default() += 1;
            }
        }
        // Over-budget reservations cannot protect one another across screens.
        // Rebuild only those senders' reservations in publication order.
        let mut reserved_outputs = BTreeMap::<Uuid, usize>::new();
        for &(sender, _) in reserved.keys() {
            *reserved_outputs.entry(sender).or_default() += 1;
        }
        let over_budget: BTreeSet<_> = reserved_outputs.into_iter()
            .filter_map(|(sender, count)| limits.relay_limit(sender).is_some_and(|limit| count > limit).then_some(sender))
            .collect();
        reserved.retain(|(sender, _), _| !over_budget.contains(sender));
        for (id, publication) in &mut self.publications {
            let helpers: BTreeMap<_, _> = self
                .activity
                .iter()
                .filter_map(|(viewer, activity)| {
                    activity
                        .watching
                        .contains(id)
                        .then(|| self.helpers.get(viewer).copied())
                        .flatten()
                        .map(|helper| (*viewer, helper))
                })
                .collect();
            let subscribers = &consumers[id];
            if repair_due {
                publication.retry_required(subscribers, &connected);
            }
            let mode = policy.media(publication.info.kind);
            let mut screen_limits = limits.for_kind(mode)
                .for_publication(&self.helpers, subscribers, &publication.info, endpoints);
            let scope = screen_limits.activity_scope;
            if publication.info.kind == Kind::Screen {
                for flow in publication.contributions(scope) {
                    if let Some(count) = reserved.get_mut(&(flow.sender, flow.receiver)) {
                        *count -= 1;
                    }
                }
                // A screen source owns its outputs. Forwarders share their
                // remaining capacity across all other screens in the room.
                for (&(sender, receiver), &count) in &reserved {
                    if count > 0 && sender != publication.info.session_id {
                        screen_limits
                            .shared
                            .entry(sender)
                            .or_default()
                            .insert(receiver);
                    }
                }
            }
            let carried = mode != crate::host::TransitMode::Off;
            publication.retry_first_copy(now, self.repair_at, subscribers, |source, viewer| {
                // A route wake also retries linked screen budgets for the whole binding.
                !*linked && helpers.is_empty() && mode != crate::host::TransitMode::Required
                    && available.get(&viewer).is_some_and(|peers| peers.contains(&source))
                    && !activity_relays.iter().any(|&id| id != source && id != viewer && (carried || Some(id) != service))
            });
            publication.reconcile(
                &self.disconnected_pairs,
                subscribers,
                &connected,
                &offered(&relays, carried),
                &helpers,
                &screen_limits,
                &neighbors,
                &available,
                now,
            );
            if !publication.info.paused && mode != crate::host::TransitMode::Required {
                publication.collect_frontiers(subscribers, &available, &self.disconnected_pairs,
                    &offered(&activity_relays, carried), &helpers, &screen_limits, &mut self.delivery_frontiers);
            }
            if publication.info.kind == Kind::Screen {
                for flow in publication.contributions(scope) {
                    *reserved.entry((flow.sender, flow.receiver)).or_default() += 1;
                }
            }
            needs_repair |= publication.needs_repair(subscribers, &connected);
        }
        if !waiting_bytes {
            self.failed_data_pairs.clear();
        }
        needs_repair |= !self.failed_data_pairs.is_empty();
        if needs_repair {
            self.repair_at
                .get_or_insert(now.saturating_add(REQUIRED_REPAIR_MS));
        } else {
            self.repair_at = None;
        }
    }

    pub fn next_route_deadline(&self) -> Option<u64> {
        self.publications
            .values()
            .filter_map(Publication::deadline)
            .chain(self.repair_at)
            .min()
    }

    #[cfg(test)]
    pub(crate) fn expire_media(&mut self, now: u64) -> bool {
        self.publications
            .values_mut()
            .fold(false, |changed, publication| {
                publication.expire(now) || changed
            })
    }

    pub fn flows(&self) -> impl Iterator<Item = Flow> + '_ {
        self.publications
            .values()
            .flat_map(Publication::flows)
            .map(|mut flow| {
                flow.presentation = self
                    .activity
                    .get(&flow.receiver)
                    .filter(|activity| activity.watching.contains(&flow.publication_id))
                    .and_then(|_| self.helpers.get(&flow.receiver))
                    == Some(&flow.sender);
                flow
            })
    }

    pub fn room_data_state(
        &mut self,
        endpoint: Uuid,
        peer: Uuid,
        ready: bool,
    ) -> bool {
        let pair = pair(endpoint, peer);
        if ready {
            self.failed_data_pairs.remove(&pair)
        } else {
            self.retire_byte_pair(endpoint, peer) && self.failed_data_pairs.insert(pair)
        }
    }

    fn retire_byte_pair(&mut self, first: Uuid, second: Uuid) -> bool {
        let mut assigned = false;
        for tree in self.byte_trees_mut() {
            assigned |= tree.retire_pair(first, second);
        }
        assigned
    }

    pub fn failed_pair(&mut self, first: Uuid, second: Uuid) {
        self.retire_byte_pair(first, second);
        self.failed_data_pairs
            .remove(&pair(first, second));
        for publication in self.publications.values_mut() {
            publication.failed_pair(first, second);
        }
    }

    pub(crate) fn commit_ready_switches(&mut self, now: u64, down: &BTreeSet<(Uuid, Uuid)>) {
        for publication in self.publications.values_mut() {
            publication.commit_ready_switch(now, down);
        }
    }
    pub(crate) fn flow_state(
        &mut self,
        flow_id: Uuid,
        receiver: Uuid,
        sender: Uuid,
        state: FlowState,
        now: u64,
        down: &BTreeSet<(Uuid, Uuid)>,
    ) -> Result<bool, &'static str> {
        let publication = self
            .publications
            .values_mut()
            .find(|p| {
                p.flows().any(|flow| {
                    flow.id == flow_id && flow.sender == sender && flow.receiver == receiver
                })
            })
            .ok_or("unassigned_flow")?;
        if state == FlowState::Limited && !self.helpers.is_empty() {
            let consumes = self.activity.get(&receiver).is_some_and(|a| a.watching.contains(&publication.info.id));
            let scope = ActivityScope::links(&self.helpers);
            if scope.output_to(publication.info.session_id, sender, receiver, None, consumes) == OutputClass::Internal {
                return Ok(false);
            }
        }
        Ok(publication.flow_state(flow_id, receiver, sender, state, now, down))
    }
}

#[cfg(test)]
mod tests {
    fn confirmed_pairs(pairs: &[(u128, u128)]) -> BTreeSet<(Uuid, Uuid)> {
        pairs
            .iter()
            .map(|&(a, b)| (Uuid::from_u128(a.min(b)), Uuid::from_u128(a.max(b))))
            .collect()
    }

    fn screen_room_pairs() -> BTreeSet<(Uuid, Uuid)> {
        confirmed_pairs(&[(1, 3), (1, 2), (2, 4)])
    }

    fn screen_settings() -> Option<crate::wire::VideoSettings> {
        Some(crate::wire::VideoSettings {
            strict_codec: None,
            degradation_preference: crate::wire::DegradationPreference::Balanced,
            ceiling: crate::wire::VideoCeiling {
                resolution: crate::wire::VideoResolution {
                    width: 1280,
                    height: 720,
                },
                max_framerate: 29.97,
                max_bitrate: 2_500_000,
            },
        })
    }
    use super::*;
    #[test]
    fn watch_byte_demand_preserves_direct_viewers_and_retires_provider() {
        use crate::wire::{WatchByteSource, WatchFormat, WatchMode, WatchPlayback, WatchSource};
        let id = Uuid::from_u128;
        let mut endpoints: BTreeMap<_, _> = (1..=4)
            .map(|value| {
                (
                    id(value),
                    Endpoint {
                        helper_session_id: None,
                        linked_forwarding_limit: None,
                        member: Member {
                            user_id: id(if value == 4 { 1 } else { value }),
                        },
                        can_use_peer_transport: true,
                        can_forward_strict_video: false,
                        connected: true,
                    },
                )
            })
            .collect();
        let mut room = RoomRuntime::new(
            RoomState::new(
                "watch".into(),
                "Watch".into(),
                Default::default(),
                id(1),
                RoomAccess::Public,
                false,
                None,
            )
            .unwrap(),
        );
        room.set_writer(id(1), crate::wire::HostingMode::Lightweight);
        let owner = endpoints[&id(1)].member;
        room.start_watch(
            owner,
            id(1),
            id(10),
            None,
            WatchSource::Media {
                url: "https://example.com/movie.mp4".into(),
            },
            WatchPlayback {
                timeline: crate::wire::WatchTimeline::Media,
                position: 0.,
                paused: true,
                buffering: false,
                rate: 1.,
                anchor_time: 0,
            },
            None,
            &endpoints,
            None,
        )
        .unwrap();
        room.join_watch(
            endpoints[&id(2)].member,
            id(2),
            id(10),
            Some(WatchMode::Direct),
        )
        .unwrap();
        let source = WatchByteSource {
            session_id: id(4),
            resource_id: id(11),
            format: WatchFormat::File,
        };
        assert_eq!(
            room.set_watch_byte_source(
                endpoints[&id(2)].member,
                id(2),
                id(10),
                Some(source.clone()),
                &endpoints
            ),
            Err("not_watch_owner")
        );
        let mut foreign = source.clone();
        foreign.session_id = id(3);
        assert_eq!(
            room.set_watch_byte_source(owner, id(1), id(10), Some(foreign), &endpoints),
            Err("watch_provider_unavailable")
        );
        room.set_watch_byte_source(owner, id(1), id(10), Some(source), &endpoints)
            .unwrap();
        room.reconcile_with_pairs(&endpoints, 0, &Default::default());
        assert!(room.forwarding_participants().is_empty());
        room.join_watch(
            endpoints[&id(3)].member,
            id(3),
            id(10),
            Some(WatchMode::Peer),
        )
        .unwrap();
        room.reconcile_with_pairs(&endpoints, 1, &Default::default());
        assert_eq!(
            room.forwarding_participants(),
            BTreeSet::from([id(3), id(4)])
        );
        let waiting = room.watch_byte_plans(id(3)).pop().unwrap();
        assert!(waiting.receiving && waiting.upstream.is_none());
        assert!(!room.room_data_state(id(3), id(4), false));
        room.browse(owner, id(1), true).unwrap();
        let pairs = confirmed_pairs(&[(1, 4), (1, 3)]);
        room.reconcile_with_pairs(&endpoints, 2, &pairs);
        let source_plan = room.watch_byte_plans(id(4)).pop().unwrap();
        let transit = room.watch_byte_plans(id(1)).pop().unwrap();
        let viewer = room.watch_byte_plans(id(3)).pop().unwrap();
        assert_eq!(source_plan.downstream, vec![id(1)]);
        assert_eq!(transit.upstream, Some(id(4)));
        assert_eq!(transit.downstream, vec![id(3)]);
        assert!(!transit.receiving);
        assert_eq!(viewer.upstream, Some(id(1)));
        assert!(viewer.receiving);
        assert!(room.watch_byte_plans(id(2)).is_empty());
        let file = crate::attachment::AttachmentDescriptor {
            id: id(12),
            name: "sample".into(),
            size: 3,
            media_type: "application/octet-stream".into(),
            sha256: crate::attachment::sha256_hex(b"abc"),
        };
        room.files.install(id(4), 1, endpoints[&id(4)].member.user_id, file.clone(), true);
        room.files.install(id(3), 1, endpoints[&id(4)].member.user_id, file, false);
        room.reconcile_with_pairs(&endpoints, 2, &pairs);
        assert_eq!(room.files.plans("watch", id(3))[0].upstream, Some(id(1)));
        assert!(room.room_data_state(id(3), id(1), false));
        assert_eq!(room.files.plans("watch", id(3))[0].upstream, None);
        assert_eq!(room.watch_byte_plans(id(3))[0].upstream, None);
        assert!(room.room_data_state(id(1), id(3), true));
        room.files.remove_messages(1, 1);
        room.reconcile_with_pairs(&endpoints, 2, &pairs);
        let target = crate::wire::ByteBranchTarget::Watch {
            activity_id: id(10),
            source: source_plan.source,
        };
        room.refuse_byte_branch(owner, id(1), target, id(3)).unwrap();
        room.join_watch(endpoints[&id(3)].member, id(3), id(10), Some(WatchMode::Direct)).unwrap();
        room.reconcile_with_pairs(&endpoints, 2, &pairs);
        room.join_watch(endpoints[&id(3)].member, id(3), id(10), Some(WatchMode::Peer)).unwrap();
        room.reconcile_with_pairs(&endpoints, 2, &pairs);
        assert_eq!(room.watch_byte_plans(id(3))[0].upstream, Some(id(1)));
        room.set_watch_byte_source(owner, id(1), id(10), None, &endpoints)
            .unwrap();
        room.reconcile_with_pairs(&endpoints, 3, &pairs);
        assert!(room.watch_byte_plans(id(3)).is_empty());
        assert_eq!(
            room.activity[&id(2)].watch_subscriptions[&id(10)].0,
            WatchMode::Direct
        );
        assert_eq!(
            room.activity[&id(3)].watch_subscriptions[&id(10)].0,
            WatchMode::Peer
        );
        room.set_watch_byte_source(
            owner,
            id(1),
            id(10),
            Some(WatchByteSource {
                session_id: id(4),
                resource_id: id(12),
                format: WatchFormat::File,
            }),
            &endpoints,
        )
        .unwrap();
        endpoints.get_mut(&id(4)).unwrap().connected = false;
        room.reconcile_with_pairs(&endpoints, 4, &Default::default());
        assert!(room.watch_activities[&id(10)].byte_source.is_some());
        assert_eq!(
            room.forwarding_participants(),
            BTreeSet::from([id(3), id(4)])
        );
        endpoints.remove(&id(4));
        room.reconcile_with_pairs(&endpoints, 5, &Default::default());
        assert!(room.watch_activities[&id(10)].byte_source.is_none());
        assert!(room.forwarding_participants().is_empty());
        assert!(room.watch_activities.contains_key(&id(10)));
    }

    #[test]
    fn assisted_viewing_prepares_native_transit_and_preserves_the_viewer_branch() {
        let id = Uuid::from_u128;
        let (mut room, mut endpoints) = screen_room();
        let viewer = endpoints[&id(2)].member;
        endpoints.insert(
            id(5),
            Endpoint {
                helper_session_id: None,
                linked_forwarding_limit: None,
                member: viewer,
                can_use_peer_transport: true,
                can_forward_strict_video: false,
                connected: true,
            },
        );
        room.subscribe(viewer, id(2), id(10), true).unwrap();
        for flow in room.flows().collect::<Vec<_>>() {
            room.flow_state(
                flow.id,
                flow.receiver,
                flow.sender,
                FlowState::Decoded,
                1,
                &BTreeSet::new(),
            )
            .unwrap();
        }
        // The helper reserves one WAN output for the other viewer. Its paired
        // display also receives the prepared picture under that same cap.
        room.set_relay_capacity(endpoints[&id(5)].member, id(5), Some(1))
            .unwrap();
        let old: BTreeMap<_, _> = room.flows().map(|flow| (flow.receiver, flow)).collect();
        endpoints.get_mut(&id(2)).unwrap().helper_session_id = Some(id(5));
        let pairs = confirmed_pairs(&[(1, 3), (1, 2), (2, 4), (3, 5), (2, 5), (4, 5)]);
        room.reconcile_with_pairs(&endpoints, 2, &pairs);
        assert!(!room
            .snapshot(viewer, id(2))
            .unwrap()
            .room
            .participant_session_ids
            .contains(&id(5)));
        let trial: BTreeMap<_, _> = room
            .flows()
            .filter(|flow| !flow.selected)
            .map(|flow| (flow.receiver, flow))
            .collect();
        assert_eq!(trial.len(), 3);
        assert_eq!(trial[&id(2)].sender, id(5));
        assert_eq!(trial[&id(4)].sender, id(5));
        assert_eq!(trial[&id(2)].input_flow_id, Some(trial[&id(5)].id));
        assert_eq!(trial[&id(4)].input_flow_id, Some(trial[&id(5)].id));
        assert!(old
            .values()
            .all(|old| room.flows().any(|flow| flow.id == old.id && flow.selected)));
        let mut reduced = room.clone();
        reduced.set_default_relay_capacity(Some(1));
        reduced.reconcile_with_pairs(&endpoints, 3, &pairs);
        assert_eq!(reduced.flows().filter(|f| f.sender == id(3)).count(), 1);
        assert!(old.values().all(|old| reduced.flows().any(|f| f.id == old.id && f.selected)));
        let retired = &trial[&id(5)];
        assert_eq!(
            reduced.flow_state(retired.id, retired.receiver, retired.sender, FlowState::Forwardable, 3, &BTreeSet::new()),
            Err("unassigned_flow"),
        );
        for flow in trial.values() {
            room.flow_state(
                flow.id,
                flow.receiver,
                flow.sender,
                FlowState::Forwardable,
                3,
                &BTreeSet::new(),
            )
            .unwrap();
        }
        assert!(old
            .values()
            .all(|old| room.flows().any(|flow| flow.id == old.id && flow.selected)));
        for receiver in [id(2), id(4)] {
            let flow = &trial[&receiver];
            room.flow_state(
                flow.id,
                receiver,
                flow.sender,
                FlowState::SwitchReady,
                4,
                &BTreeSet::new(),
            )
            .unwrap();
            if receiver == id(2) {
                assert!(old.values().all(|old| room.flows().any(|flow| flow.id == old.id && flow.selected)),
                    "keep the entire branch until the downstream viewer is ready");
                let pending = room
                    .flows()
                    .find(|candidate| candidate.id == flow.id)
                    .unwrap();
                assert!(!pending.selected);
                assert_eq!(pending.proof, Some(FlowState::Decoded));
                assert!(pending.presentation);
            }
        }
        room.reconcile_with_pairs(&endpoints, 4, &pairs);
        assert!(!room
            .snapshot(viewer, id(2))
            .unwrap()
            .room
            .participant_session_ids
            .contains(&id(5)));
        assert!(trial
            .values()
            .all(|new| room.flows().any(|flow| flow.id == new.id && flow.selected)));
        assert!(!room.flows().any(|flow| flow.sender == id(2)));
        assert!(room
            .snapshot(viewer, id(5))
            .unwrap()
            .subscriptions
            .is_empty());
        assert_eq!(
            room.snapshot(viewer, id(2)).unwrap().publications[0]
                .audience
                .iter()
                .map(|viewer| viewer.session_id)
                .collect::<Vec<_>>(),
            vec![id(2), id(4)],
            "a helper without its own watch intent is not an audience member"
        );
        room.subscribe(viewer, id(2), id(10), false).unwrap();
        room.reconcile_with_pairs(&endpoints, 5, &pairs);
        assert!(!room.flows().any(|flow| flow.receiver == id(2)));
        assert!(room
            .flows()
            .any(|flow| flow.sender == id(5) && flow.receiver == id(4) && flow.selected));
    }

    #[test]
    fn assisted_viewing_replaces_unproved_inputs_without_waiting_for_the_old_path() {
        let id = Uuid::from_u128;
        for playing in [false, true] {
            let (mut room, mut endpoints) = screen_room();
            let viewer = endpoints[&id(2)].member;
            endpoints.insert(
                id(5),
                Endpoint {
                    helper_session_id: None,
                    linked_forwarding_limit: None,
                    member: viewer,
                    can_use_peer_transport: true,
                    can_forward_strict_video: false,
                    connected: true,
                },
            );
            room.subscribe(viewer, id(2), id(10), true).unwrap();
            // A can already receive while D has never decoded. The helper
            // must not wait for D's failed Browser relay to become usable.
            if playing {
                let refused = room.flows().find(|flow| flow.receiver == id(4)).unwrap();
                room.flow_state(refused.id, refused.receiver, refused.sender,
                    FlowState::CapacityUnavailable, 0, &BTreeSet::new()).unwrap();
                room.forwarding_available(refused.sender, Some(crate::forwarding::ForwardingKind::Screen));
                room.reconcile_with_pairs(&endpoints, 0, &screen_room_pairs());
                assert!(room.publications[&id(10)].waiting_for_capacity(id(4)));
                for flow in room
                    .flows()
                    .filter(|flow| flow.receiver != id(4))
                    .collect::<Vec<_>>()
                {
                    room.flow_state(
                        flow.id,
                        flow.receiver,
                        flow.sender,
                        FlowState::Decoded,
                        1,
                        &BTreeSet::new(),
                    )
                    .unwrap();
                }
            }
            { endpoints.get_mut(&id(2)).unwrap().helper_session_id = Some(id(5)); room.subscribe(viewer, id(2), id(10), true) }
            .unwrap();
            let pairs = confirmed_pairs(&[(1, 3), (1, 2), (2, 4), (3, 5), (2, 5), (4, 5)]);
            room.reconcile_with_pairs(&endpoints, 2, &pairs);
            let candidate: BTreeMap<_, _> = room
                .flows()
                .filter(|flow| {
                    flow.selected != playing && [id(2), id(4), id(5)].contains(&flow.receiver)
                })
                .map(|flow| (flow.receiver, flow))
                .collect();
            assert_eq!(candidate[&id(2)].sender, id(5));
            assert_eq!(candidate[&id(4)].sender, id(5));
            if !playing {
                assert_eq!(
                    room.flows().count(),
                    3,
                    "unused old transit retires in the same turn"
                );
            }
            let native = &candidate[&id(5)];
            room.flow_state(
                native.id,
                native.receiver,
                native.sender,
                FlowState::Forwardable,
                3,
                &BTreeSet::new(),
            )
            .unwrap();
            for receiver in [id(4), id(2)] {
                let flow = &candidate[&receiver];
                room.flow_state(
                    flow.id,
                    receiver,
                    flow.sender,
                    FlowState::Decoded,
                    4,
                    &BTreeSet::new(),
                )
                .unwrap();
            }
            if playing {
                assert!(room.flows().any(|flow| !flow.selected));
                let flow = &candidate[&id(2)];
                room.flow_state(
                    flow.id,
                    flow.receiver,
                    flow.sender,
                    FlowState::SwitchReady,
                    5,
                    &BTreeSet::new(),
                )
                .unwrap();
            }
            room.reconcile_with_pairs(&endpoints, 5, &pairs);
            assert!(candidate
                .values()
                .all(|new| room.flows().any(|flow| flow.id == new.id && flow.selected)));
            assert!(!room.publications[&id(10)].waiting_for_capacity(id(4)),
                "proved shadow adoption supersedes the previous capacity refusal");
            let audience = room.snapshot(viewer, id(2)).unwrap().publications.into_iter()
                .find(|p| p.id == id(10)).unwrap().audience;
            assert!(audience.iter().all(|a| a.state == AudienceState::Active && a.waiting_reason.is_none()));
            assert!(!room.flows().any(|flow| flow.sender == id(2)));
        }
    }

    #[test]
    fn assisted_viewing_failure_preserves_the_incumbent_without_repeating_the_choice() {
        let id = Uuid::from_u128;
        for failure in 0..2 {
            let (mut room, mut endpoints) = screen_room();
            let viewer = endpoints[&id(2)].member;
            endpoints.insert(
                id(5),
                Endpoint {
                    helper_session_id: None,
                    linked_forwarding_limit: None,
                    member: viewer,
                    can_use_peer_transport: true,
                    can_forward_strict_video: false,
                    connected: true,
                },
            );
            room.subscribe(viewer, id(2), id(10), true).unwrap();
            for flow in room.flows().collect::<Vec<_>>() {
                room.flow_state(
                    flow.id,
                    flow.receiver,
                    flow.sender,
                    FlowState::Decoded,
                    1,
                    &BTreeSet::new(),
                )
                .unwrap();
            }
            let old: BTreeSet<_> = room.flows().map(|flow| flow.id).collect();
            { endpoints.get_mut(&id(2)).unwrap().helper_session_id = Some(id(5)); room.subscribe(viewer, id(2), id(10), true) }
            .unwrap();
            let pairs = confirmed_pairs(&[(1, 3), (1, 2), (2, 4), (3, 5), (2, 5), (4, 5)]);
            room.reconcile_with_pairs(&endpoints, 2, &pairs);
            let local = room
                .flows()
                .find(|flow| !flow.selected && flow.receiver == id(2))
                .unwrap();
            match failure {
                0 => {
                    room.flow_state(
                        local.id,
                        local.receiver,
                        local.sender,
                        FlowState::Failed,
                        3,
                        &BTreeSet::new(),
                    )
                    .unwrap();
                }
                1 => {
                    assert!(room.expire_media(20_002));
                }
                _ => unreachable!(),
            }
            for now in [20_003, 25_003, 30_003] {
                room.reconcile_with_pairs(&endpoints, now, &pairs);
                assert!(old
                    .iter()
                    .all(|id| room.flows().any(|flow| flow.id == *id && flow.selected)));
                assert!(!room
                    .flows()
                    .any(|flow| flow.sender == id(5) || flow.receiver == id(5)));
            }
        }
    }

    #[test]
    fn assisted_media_refusal_retires_with_its_failed_upstream_pair() {
        let id = Uuid::from_u128;
        for media_first in [false, true] {
            let (mut room, mut endpoints) = screen_room();
            let viewer = endpoints[&id(2)].member;
            endpoints.insert(
                id(5),
                Endpoint {
                    helper_session_id: None,
                    linked_forwarding_limit: None,
                    member: viewer,
                    can_use_peer_transport: true,
                    can_forward_strict_video: false,
                    connected: true,
                },
            );
            room.subscribe(viewer, id(2), id(10), true).unwrap();
            for flow in room.flows().collect::<Vec<_>>() {
                room.flow_state(
                    flow.id,
                    flow.receiver,
                    flow.sender,
                    FlowState::Decoded,
                    1,
                    &BTreeSet::new(),
                )
                .unwrap();
            }
            let incumbent: BTreeSet<_> = room.flows().map(|flow| flow.id).collect();
            { endpoints.get_mut(&id(2)).unwrap().helper_session_id = Some(id(5)); room.subscribe(viewer, id(2), id(10), true) }
            .unwrap();
            let mut pairs = confirmed_pairs(&[(1, 3), (1, 2), (2, 4), (3, 5), (2, 5), (4, 5)]);
            room.reconcile_with_pairs(&endpoints, 2, &pairs);
            let upstream = room
                .flows()
                .find(|flow| !flow.selected && flow.receiver == id(5))
                .unwrap();
            assert_eq!(upstream.sender, id(3));
            if media_first {
                // The refused upstream (3 -> 5) and the proposed display (5 -> 2)
                // have different senders. Keep both physical connections alive.
                for refusal in [FlowState::Failed, FlowState::CapacityUnavailable] {
                    let mut trial = room.clone();
                    assert!(trial.flow_state(upstream.id, id(5), id(3), refusal, 3, &BTreeSet::new()).unwrap());
                    trial.reconcile_with_pairs(&endpoints, 3, &pairs);
                    trial.set_relay_capacity(viewer, id(5), Some(2)).unwrap();
                    trial.reconcile_with_pairs(&endpoints, 4, &pairs);
                    assert!(!trial.flows().any(|flow| !flow.selected));
                    trial.set_screen_direct_limit(id(3), id(10), Some(8)).unwrap();
                    trial.reconcile_with_pairs(&endpoints, 5, &pairs);
                    let retry = trial.flows().any(|flow| !flow.selected && flow.id != upstream.id
                        && flow.sender == id(3) && flow.receiver == id(5));
                    assert_eq!(retry, refusal == FlowState::CapacityUnavailable, "{refusal:?}");
                    assert!(incumbent.iter().all(|id| trial.flows().any(|flow| flow.id == *id && flow.selected)));
                }
                room.flow_state(
                    upstream.id,
                    upstream.receiver,
                    upstream.sender,
                    FlowState::Failed,
                    3,
                    &BTreeSet::new(),
                )
                .unwrap();
                room.reconcile_with_pairs(&endpoints, 4, &pairs);
                assert!(!room.flows().any(|flow| !flow.selected));
            }
            room.failed_pair(upstream.sender, upstream.receiver);
            pairs.remove(&(id(3), id(5)));
            room.reconcile_with_pairs(&endpoints, 5, &pairs);
            assert!(incumbent
                .iter()
                .all(|id| room.flows().any(|flow| flow.id == *id && flow.selected)));
            assert!(!room.flows().any(|flow| !flow.selected));
            pairs.insert((id(3), id(5)));
            room.reconcile_with_pairs(&endpoints, 6, &pairs);
            let replacement = room
                .flows()
                .find(|flow| !flow.selected && flow.receiver == id(5))
                .expect(
                    "the replaced upstream no longer rejects the helper's separate display edge",
                );
            assert_ne!(replacement.id, upstream.id);
            assert!(incumbent
                .iter()
                .all(|id| room.flows().any(|flow| flow.id == *id && flow.selected)));
        }
    }

    #[test]
    fn screen_spare_charges_a_linked_carrier_to_the_source_direct_limit() {
        let id = Uuid::from_u128;
        let (room, mut endpoints) = screen_room();
        let (source, carrier, relay, viewer) = (id(3), id(1), id(2), id(4));
        let mut projection = room.projection(&endpoints, id(1));
        let owner = endpoints[&source].member;
        endpoints.get_mut(&carrier).unwrap().member = owner;
        endpoints.get_mut(&source).unwrap().helper_session_id = Some(carrier);
        projection.views.get_mut(&source).unwrap().helper_session_id = Some(carrier);
        projection.views.get_mut(&carrier).unwrap().subscriptions.push(id(10));
        projection.views.get_mut(&relay).unwrap().subscriptions.push(id(10));
        let flow = |n, sender, receiver, input_flow_id| Flow {
            id: id(n), publication_id: id(10), sender, receiver, input_flow_id,
            selected: true, proof: Some(FlowState::Decoded), presentation: false,
        };
        projection.flows = vec![
            flow(11, source, carrier, None),
            flow(12, source, relay, None),
            flow(13, relay, viewer, Some(id(12))),
        ];
        let scope = endpoints.keys().copied().collect();
        let down = [(viewer, relay)].into();
        let spare = |p: &crate::host::RoomProjection| p.screen_spare(
            &scope, &endpoints, &down, None,
            |a, b| p.flows.iter().any(|f| (f.sender, f.receiver) == (a,b) || (f.receiver, f.sender) == (a,b)),
            |a, b| (a, b) == (carrier, viewer),
        );
        // The internal source-to-App hop is free, but the relay already uses one origin slot.
        for (limit, expected) in [(2, Some((carrier, viewer))), (1, None)] {
            projection.publications.iter_mut().find(|p| p.id == id(10)).unwrap()
                .screen.as_mut().unwrap().direct_limit = Some(limit);
            assert_eq!(spare(&projection), expected);
        }
    }

    #[test]
    fn a_retained_screen_copy_needs_new_limit_evidence_after_local_delivery() {
        let [source, page, other, screen] = [3, 2, 4, 10].map(Uuid::from_u128);
        let (fixture, mut endpoints) = screen_room();
        let mut room = RoomRuntime::new(fixture.policy);
        let owner = endpoints[&source].member;
        endpoints.get_mut(&page).unwrap().member = owner;
        let pairs = confirmed_pairs(&[(2, 3), (3, 4), (2, 4)]);
        let up = BTreeSet::new();
        room.publish(owner, source, screen, Kind::Screen, screen_settings(), Some(Default::default()), None).unwrap();
        room.set_screen_direct_limit(source, screen, Some(2)).unwrap();
        for viewer in [other, page] {
            room.subscribe(endpoints[&viewer].member, viewer, screen, true).unwrap();
        }
        room.reconcile_with_pairs(&endpoints, 0, &pairs);
        let copy = |room: &RoomRuntime, viewer| room.flows().find(|f| f.selected && f.receiver == viewer).unwrap();
        let a = copy(&room, page).id;
        let b = copy(&room, other).id;
        for (flow, viewer) in [(a, page), (b, other)] {
            assert!(room.flow_state(flow, viewer, source, FlowState::Decoded, 1, &up).unwrap());
        }
        assert!(room.flow_state(a, page, source, FlowState::Limited, 2, &up).unwrap());
        endpoints.get_mut(&page).unwrap().helper_session_id = Some(source);
        room.reconcile_with_pairs(&endpoints, 3, &pairs);
        assert!(copy(&room, page).presentation);
        assert_eq!(copy(&room, page).id, a);
        assert!(!room.flow_state(a, page, source, FlowState::Limited, 4, &up).unwrap());
        assert!(room.flow_state(b, other, source, FlowState::Limited, 5, &up).unwrap());
        room.reconcile_with_pairs(&endpoints, 5, &pairs);
        endpoints.get_mut(&page).unwrap().helper_session_id = None;
        room.reconcile_with_pairs(&endpoints, 6, &pairs);
        assert_eq!(copy(&room, page).id, a);
        assert!(!copy(&room, page).presentation);
        assert_eq!(copy(&room, other).id, b);
        assert!(room.flows().all(|f| f.selected && f.proof == Some(FlowState::Decoded)));

        // The other copy remains limited. Only a new report on this one can open a trial.
        assert!(room.flow_state(a, page, source, FlowState::Limited, 7, &up).unwrap());
        room.reconcile_with_pairs(&endpoints, 7, &pairs);
        assert!(room.flows().any(|f| !f.selected && f.sender == other && f.receiver == page));
    }

    #[test]
    fn a_retained_source_to_app_copy_forgets_its_limit_without_a_display_subscription() {
        let [app, source, viewer, screen] = [1, 3, 4, 10].map(Uuid::from_u128);
        let (fixture, mut endpoints) = screen_room();
        let mut room = RoomRuntime::new(fixture.policy);
        // The App keeps hosting this room when the page unlinks it. Only the remote viewer watches.
        room.set_writer(app, crate::wire::HostingMode::Lightweight);
        let owner = endpoints[&app].member;
        endpoints.get_mut(&source).unwrap().member = owner;
        let pairs = confirmed_pairs(&[(1, 3), (1, 4)]);
        let up = BTreeSet::new();
        room.publish(owner, source, screen, Kind::Screen, screen_settings(), Some(Default::default()), None).unwrap();
        room.subscribe(endpoints[&viewer].member, viewer, screen, true).unwrap();
        room.reconcile_with_pairs(&endpoints, 0, &pairs);
        let copy = |room: &RoomRuntime, receiver| room.flows().find(|f| f.selected && f.receiver == receiver).unwrap();
        let input = copy(&room, app).id;
        let output = copy(&room, viewer).id;
        assert!(room.flow_state(input, app, source, FlowState::Forwardable, 1, &up).unwrap());
        assert!(room.flow_state(output, viewer, app, FlowState::Decoded, 1, &up).unwrap());
        assert!(room.flow_state(input, app, source, FlowState::Limited, 2, &up).unwrap());

        for (now, linked) in [(3, true), (5, false)] {
            endpoints.get_mut(&source).unwrap().helper_session_id = linked.then_some(app);
            room.reconcile_with_pairs(&endpoints, now, &pairs);
            assert!(room.subscriptions(app).is_empty());
            let hop = copy(&room, app);
            let tail = copy(&room, viewer);
            assert_eq!((hop.id, hop.sender, hop.presentation), (input, source, false));
            assert_eq!((tail.id, tail.sender, tail.input_flow_id), (output, app, Some(input)));
            assert_eq!(hop.proof, Some(FlowState::Forwardable));
            assert_eq!(tail.proof, Some(FlowState::Decoded));
            let projection = room.projection(&endpoints, owner.user_id);
            let mut outputs = crate::wire::LinkedOutputs::default();
            projection.collect_linked_outputs(source, &mut outputs);
            assert_eq!(outputs.local_media.contains(&input), linked);
            assert_eq!(room.flow_state(input, app, source, FlowState::Limited, now + 1, &up).unwrap(), !linked);
        }
    }

    #[test]
    fn linked_outputs_distinguish_direct_and_relayed_screen_flows() {
        let id = Uuid::from_u128;
        let (room, endpoints) = screen_room();
        let mut projection = room.projection(&endpoints, id(1));
        let (source, helper, relay, viewer) = (id(3), id(5), id(2), id(4));
        let helper_view = projection.views[&source].clone();
        projection.views.insert(helper, helper_view);
        projection.views.get_mut(&source).unwrap().helper_session_id = Some(helper);
        let flow = |n, sender, receiver, input_flow_id| Flow {
            id: id(n),
            publication_id: id(10),
            sender,
            receiver,
            input_flow_id,
            selected: true,
            proof: None,
            presentation: false,
        };
        projection.flows = vec![
            flow(11, source, helper, None),
            flow(12, source, relay, None),
            flow(13, helper, viewer, Some(id(11))),
            flow(14, relay, id(1), Some(id(12))),
        ];
        let mut linked = crate::wire::LinkedOutputs::default();
        for sender in [source, helper, relay] {
            projection.collect_linked_outputs(sender, &mut linked);
        }
        assert_eq!(linked.local_media, BTreeSet::from([id(11)]));
        assert_eq!(linked.source_media, BTreeSet::from([id(13)]));
    }

    #[test]
    fn voice_repair_rechecks_both_room_grants_before_accepting_late_proof() {
        let [a, b, c, app, voice] = [1, 2, 3, 4, 20].map(Uuid::from_u128);
        let (fixture, mut endpoints) = screen_room();
        endpoints.get_mut(&c).unwrap().helper_session_id = Some(app);
        endpoints.get_mut(&app).unwrap().member = Member { user_id: c };
        let member = |id| endpoints[&id].member;
        let mut room = RoomRuntime::new(fixture.policy);
        room.policy.access = RoomAccess::Private;
        room.policy.hidden = true;
        room.policy.grants.extend([b, c]);
        room.set_writer(a, crate::wire::HostingMode::Lightweight);
        for id in [a, b, c] {
            room.set_voice(member(id), id, true, false, false).unwrap();
        }
        room.set_relay_capacity(member(c), c, Some(1)).unwrap();
        room.publish(member(a), a, voice, Kind::Voice, None, None, None).unwrap();
        let links = confirmed_pairs(&[(1, 2), (1, 3), (2, 3)]);
        room.reconcile_with_pairs(&endpoints, 0, &links);
        for flow in room.flows().collect::<Vec<_>>() {
            room.flow_state(flow.id, flow.receiver, flow.sender, FlowState::Forwardable, 1, &BTreeSet::new()).unwrap();
        }
        let down = BTreeSet::from([(b, a)]);
        room.set_network_policy(&down, Default::default());
        room.reconcile_with_pairs(&endpoints, 2, &links);
        let trial = room.flows().find(|f| !f.selected && f.sender == c && f.receiver == b)
            .expect("the existing listener has a pending alternate via the other voice member");
        assert_eq!(room.helpers.get(&c), Some(&app));
        assert!(room.subscriptions(app).is_empty());

        for leaving in [b, c] {
            for revoke in [false, true] {
                let mut changed = room.clone();
                if revoke {
                    changed.revoke(member(a), member(leaving)).unwrap();
                } else {
                    // No browsing or other room activity remains at this endpoint.
                    changed.set_voice(member(leaving), leaving, false, true, false).unwrap();
                }
                changed.reconcile_with_pairs(&endpoints, 3, &links);
                assert!(!changed.voice_joined(leaving));
                assert!(changed.subscriptions(leaving).is_empty());
                assert!(changed.flows().all(|f| f.sender != leaving && f.receiver != leaving));
                assert!(matches!(changed.flow_state(trial.id, b, c, FlowState::Forwardable, 4, &down),
                    Err("unassigned_flow")));
                if revoke {
                    assert!(changed.snapshot(member(leaving), leaving).is_none());
                }
                if leaving == c {
                    assert!(!changed.helpers.contains_key(&c));
                    assert!(!changed.relay_sessions(&changed.relay_limits(&endpoints)).0.contains(&app));
                    assert_eq!(changed.subscriptions(b), [voice].into());
                } else {
                    assert_eq!(changed.subscriptions(c), [voice].into());
                }
            }
        }
    }

    #[test]
    fn room_helper_projection_follows_binding_and_room_participation() {
        let id = Uuid::from_u128;
        let (mut room, mut endpoints) = screen_room();
        let viewer = endpoints[&id(2)].member;
        endpoints.insert(id(5), Endpoint { member: viewer, can_use_peer_transport: true, can_forward_strict_video: false, connected: true, helper_session_id: None, linked_forwarding_limit: None });
        endpoints.get_mut(&id(2)).unwrap().helper_session_id = Some(id(5));
        room.subscribe(viewer, id(2), id(10), true).unwrap();
        let pairs = confirmed_pairs(&[(1, 3), (1, 2), (2, 4), (3, 5), (2, 5)]);
        room.reconcile_with_pairs(&endpoints, 1, &pairs);
        assert_eq!(room.helpers.get(&id(2)), Some(&id(5)));
        let recipient = &room.projection(&endpoints, id(1)).views[&id(2)];
        assert_eq!(recipient.screen_helper(id(10), Kind::Screen), Some(id(5)));
        assert_eq!(recipient.screen_helper(id(10), Kind::Voice), None);
        assert_eq!(recipient.screen_helper(id(99), Kind::Screen), None);
        assert!(serde_json::to_value(recipient).unwrap().get("screenHelpers").is_none());
        assert!(!room.voice_joined(id(5)));
        assert!(!room.reading(id(5)));
        endpoints.get_mut(&id(2)).unwrap().helper_session_id = None;
        room.reconcile_with_pairs(&endpoints, 2, &pairs);
        assert!(!room.helpers.contains_key(&id(2)));
        assert!(room.subscriptions(id(2)).contains(&id(10)), "clearing assistance preserves viewing intent");
        endpoints.get_mut(&id(2)).unwrap().helper_session_id = Some(id(5));
        room.reconcile_with_pairs(&endpoints, 3, &pairs);
        endpoints.get_mut(&id(5)).unwrap().connected = false;
        room.reconcile_with_pairs(&endpoints, 4, &pairs);
        assert_eq!(room.helpers.get(&id(2)), Some(&id(5)), "transient disconnect retains the Domain binding");
        endpoints.remove(&id(5));
        room.reconcile_with_pairs(&endpoints, 5, &pairs);
        assert!(!room.helpers.contains_key(&id(2)));
        endpoints.insert(id(5), Endpoint { member: viewer, can_use_peer_transport: true, can_forward_strict_video: false, connected: true, helper_session_id: None, linked_forwarding_limit: None });
        room.reconcile_with_pairs(&endpoints, 6, &pairs);
        room.policy.access = RoomAccess::Private;
        room.policy.grants.insert(viewer.user_id);
        room.revoke(endpoints[&id(1)].member, viewer).unwrap();
        room.reconcile_with_pairs(&endpoints, 7, &pairs);
        assert!(!room.helpers.contains_key(&id(2)));
        assert!(!room.relay_sessions(&room.relay_limits(&endpoints)).0.contains(&id(5)));
    }

    mod screen_direct_limit;

    #[test]
    fn file_observation_is_private_and_tracks_live_holders_without_routing() {
        use crate::wire::Command;

        let reader = Uuid::from_u128(1);
        let holder = Uuid::from_u128(2);
        let member = Member { user_id: reader };
        let mut endpoints = BTreeMap::from([
            (
                reader,
                Endpoint {
                    helper_session_id: None,
                    linked_forwarding_limit: None,
                    member,
                    can_use_peer_transport: true,
                    can_forward_strict_video: false,
                    connected: true,
                },
            ),
            (
                holder,
                Endpoint {
                    helper_session_id: None,
                    linked_forwarding_limit: None,
                    member: Member { user_id: holder },
                    can_use_peer_transport: true,
                    can_forward_strict_video: false,
                    connected: true,
                },
            ),
        ]);
        let mut room = RoomRuntime::new(
            RoomState::new(
                "files".into(),
                "Files".into(),
                Default::default(),
                reader,
                RoomAccess::Public,
                false,
                None,
            )
            .unwrap(),
        );
        let attachment = crate::AttachmentDescriptor {
            id: Uuid::from_u128(3),
            name: "file.txt".into(),
            size: 1,
            media_type: "text/plain".into(),
            sha256: crate::attachment::sha256_hex(b"a"),
        };
        let observation_id = Uuid::from_u128(4);
        let observe = |keys| Command::ObserveFiles {
            room_id: "files".into(),
            observation_id,
            keys,
        };
        let mut keys: Vec<_> = (2..=401).map(|seq| (seq, attachment.id)).collect();
        keys.push((1, attachment.id));
        assert_eq!(
            room.command(member, reader, observe(keys.clone()), &endpoints)
                .err(),
            Some("room_not_reading"),
        );
        room.browse(member, reader, true).unwrap();
        room.command(member, reader, observe(keys.clone()), &endpoints)
            .unwrap();
        for (now, available) in [(1, false), (2, true), (3, false)] {
            if now == 2 {
                room.files.install(holder, 1, holder, attachment.clone(), true);
            }
            if now == 3 {
                endpoints.get_mut(&holder).unwrap().connected = false;
            }
            room.reconcile_with_pairs(&endpoints, now, &Default::default());
            let projection = room.projection(&endpoints, Uuid::nil());
            let reader_view = projection.snapshot(reader, true).unwrap();
            let observation = reader_view.room.file_availability.unwrap();
            assert_eq!(observation.observation_id, observation_id);
            assert_eq!(observation.available.len(), 401);
            assert!(observation.available[..400].iter().all(|value| !value));
            assert_eq!(observation.available[400], available);
            assert!(projection
                .snapshot(holder, true)
                .unwrap()
                .room
                .file_availability
                .is_none());
            assert!(reader_view.files.is_empty());
        }
        room.command(member, reader, observe(vec![]), &endpoints)
            .unwrap();
        assert!(room
            .snapshot(member, reader)
            .unwrap()
            .room
            .file_availability
            .is_none());
        room.command(member, reader, observe(keys), &endpoints)
            .unwrap();
        room.browse(member, reader, false).unwrap();
        room.browse(member, reader, true).unwrap();
        assert!(room
            .snapshot(member, reader)
            .unwrap()
            .room
            .file_availability
            .is_none());
    }

    #[test]
    fn file_observation_and_delivery_follow_the_uploaders_offer() {
        let id = Uuid::from_u128;
        let (fixture, endpoints) = screen_room();
        let mut room = RoomRuntime::new(fixture.policy);
        let (reader, author) = (id(1), id(3));
        room.set_writer(reader, crate::wire::HostingMode::Lightweight);
        let file = crate::AttachmentDescriptor {
            id: id(30),
            name: "copy.bin".into(),
            size: 1,
            media_type: "application/octet-stream".into(),
            sha256: crate::attachment::sha256_hex(b"a"),
        };
        let member = endpoints[&reader].member;
        room.browse(member, reader, true).unwrap();
        room.observe_files(member, reader, id(31), vec![(1, file.id)]).unwrap();
        room.finish_file(author, 1, author, file.clone(), true, true);
        room.finish_file(reader, 1, author, file.clone(), false, true);
        let pairs = confirmed_pairs(&[(1, 2), (1, 3)]);
        for step in 1..=2 {
            room.set_relay_capacity(endpoints[&author].member, author, Some(0)).unwrap();
            if step == 2 { room.finish_file(author, 1, author, file.clone(), true, false); }
            let expected_source = (step == 1).then_some(author);
            room.reconcile_with_pairs(&endpoints, step, &pairs);
            let view = room.projection(&endpoints, Uuid::nil()).snapshot(reader, true).unwrap();
            assert_eq!(view.files[0].upstream, expected_source);
            assert_eq!(view.room.file_availability.unwrap().available, [expected_source.is_some()]);
        }
    }

    #[test]
    fn changing_codec_retries_the_only_relay_without_waiting_for_periodic_repair() {
        use crate::wire::StrictCodec;
        let id = Uuid::from_u128;
        let (mut room, mut endpoints) = screen_room();
        let (source, relay, viewer, screen) = (id(3), id(2), id(4), id(10));
        for endpoint in endpoints.values_mut() {
            endpoint.can_forward_strict_video = true;
        }
        let pairs = screen_room_pairs();
        let publish = |room: &mut RoomRuntime, codec| {
            let mut settings = screen_settings().unwrap();
            settings.strict_codec = codec;
            room.publish(endpoints[&source].member, source, screen, Kind::Screen,
                Some(settings), None, None).unwrap();
        };
        let output = |room: &RoomRuntime| room.flows().find(|f| f.selected && f.publication_id == screen
            && f.sender == relay && f.receiver == viewer);
        publish(&mut room, Some(StrictCodec::Av1));
        room.reconcile_with_pairs(&endpoints, 1, &pairs);
        let old = output(&room).unwrap().id;
        assert!(room.flow_state(old, viewer, relay, FlowState::CapacityUnavailable, 2, &BTreeSet::new()).unwrap());
        room.reconcile_with_pairs(&endpoints, 2, &pairs);
        assert!(output(&room).is_none());
        publish(&mut room, Some(StrictCodec::Av1));
        room.reconcile_with_pairs(&endpoints, 3, &pairs);
        assert!(output(&room).is_none());
        for codec in [None, Some(StrictCodec::H264)] {
            let mut changed = room.clone();
            publish(&mut changed, codec);
            changed.reconcile_with_pairs(&endpoints, 4, &pairs);
            assert_ne!(output(&changed).expect("fresh relay on format change").id, old);
        }
        room.reconcile_with_pairs(&endpoints, 2 + REQUIRED_REPAIR_MS, &pairs);
        assert_ne!(output(&room).unwrap().id, old);
    }

    #[test]
    fn a_delayed_refusal_for_the_previous_lock_cannot_retire_a_reused_video_flow() {
        use crate::wire::StrictCodec;
        let id = Uuid::from_u128;
        let (mut room, endpoints) = screen_room();
        let (source, viewer, publication) = (id(3), id(4), id(10));
        let pairs = confirmed_pairs(&[(3, 4)]);
        let set = |room: &mut RoomRuntime, codec| {
            let mut settings = screen_settings().unwrap();
            settings.strict_codec = Some(codec);
            room.publish(endpoints[&source].member, source, publication, Kind::Screen, Some(settings), None, None).unwrap();
        };
        room.publications.get_mut(&publication).unwrap().reset_routes();
        set(&mut room, StrictCodec::H264);
        room.reconcile_with_pairs(&endpoints, 1, &pairs);
        let flow = room.flows().find(|f| f.selected && f.receiver == viewer).unwrap();
        room.set_paused(source, publication, true).unwrap();
        set(&mut room, StrictCodec::Av1);
        room.reconcile_with_pairs(&endpoints, 2, &pairs);
        assert!(room.flows().any(|f| f.id == flow.id && f.selected));
        for during_pause in [true, false] {
            let mut attempt = room.clone();
            if !during_pause {
                attempt.set_paused(source, publication, false).unwrap();
                attempt.reconcile_with_pairs(&endpoints, 3, &pairs);
                assert!(attempt.flow_state(flow.id, viewer, source, FlowState::Decoded, 4, &BTreeSet::new()).unwrap());
            }
            assert!(!attempt.flow_state(flow.id, viewer, source, FlowState::CodecUnsupportedH264, 5, &BTreeSet::new()).unwrap());
            assert_eq!(attempt.publications[&publication].video_failure(viewer), None);
            if during_pause {
                attempt.set_paused(source, publication, false).unwrap();
                attempt.reconcile_with_pairs(&endpoints, 6, &pairs);
                assert!(attempt.flows().any(|f| f.id == flow.id && f.selected));
            } else {
                assert!(attempt.publications[&publication].has_decoded_lease(viewer));
            }
            assert!(attempt.flow_state(flow.id, viewer, source, FlowState::CodecUnsupportedAv1, 7, &BTreeSet::new()).unwrap());
        }
    }

    #[test]
    fn video_refusals_compare_known_families_only() {
        let id = Uuid::from_u128;
        let (mut room, endpoints) = screen_room();
        let (source, viewer, publication) = (id(3), id(4), id(10));
        room.publications.get_mut(&publication).unwrap().reset_routes();
        room.reconcile_with_pairs(&endpoints, 1, &confirmed_pairs(&[(3, 4)]));
        let flow = room.flows().find(|f| f.receiver == viewer && f.selected).unwrap();
        for (lock, reason, accepted) in [
            ("h265", "codec_unsupported_hevc", true),
            ("h265", "codec_unsupported_vp8", false),
            ("vp8", "codec_unsupported_hevc", false),
            ("vp8", "codec_unsupported_vp8", true),
            ("h264", "codec_unsupported_h264", true),
            ("av1", "video_unavailable", true),
            ("future", "codec_unsupported_hevc", true),
            ("future", "video_unavailable", true),
        ] {
            let mut attempt = room.clone();
            let mut settings = serde_json::to_value(screen_settings().unwrap()).unwrap();
            settings["strictCodec"] = serde_json::json!(lock);
            attempt.publish(endpoints[&source].member, source, publication, Kind::Screen,
                Some(serde_json::from_value(settings).unwrap()), None, None).unwrap();
            let state = FlowState::from(reason.to_owned());
            assert_eq!(attempt.flow_state(flow.id, viewer, source, state, 2, &BTreeSet::new()).unwrap(),
                accepted, "{lock} / {reason}");
            assert_eq!(attempt.publications[&publication].video_failure(viewer), accepted.then_some(reason));
        }
    }

    fn screen_room() -> (RoomRuntime, BTreeMap<Uuid, Endpoint>) {
        let id = Uuid::from_u128;
        let endpoints: BTreeMap<_, _> = (1..=4)
            .map(|value| {
                (
                    id(value),
                    Endpoint {
                        helper_session_id: None,
                        linked_forwarding_limit: None,
                        member: Member { user_id: id(value) },
                        can_use_peer_transport: true,
                        can_forward_strict_video: false,
                        connected: true,
                    },
                )
            })
            .collect();
        let mut room = RoomRuntime::new(
            RoomState::new(
                "friends".into(),
                "Friends".into(),
                Default::default(),
                id(1),
                RoomAccess::Public,
                false,
                None,
            )
            .unwrap(),
        );
        room.set_writer(id(1), crate::wire::HostingMode::Lightweight);
        for (session, endpoint) in &endpoints {
            room.browse(endpoint.member, *session, true).unwrap();
            room.set_voice(endpoint.member, *session, true, true, false)
                .unwrap();
        }
        let publication = id(10);
        room.publish(
            endpoints[&id(3)].member,
            id(3),
            publication,
            Kind::Screen,
            screen_settings(),
            Some(crate::wire::ScreenSource::default()),
            None,
        )
        .unwrap();
        room.subscribe(endpoints[&id(4)].member, id(4), publication, true)
            .unwrap();
        room.reconcile_with_pairs(&endpoints, 0, &screen_room_pairs());
        (room, endpoints)
    }

    #[test]
    fn watch_buffering_explains_a_pause_and_clears_at_the_same_position() {
        use crate::wire::{WatchPlayback, WatchSource};
        use serde_json::{from_value, json, to_value};
        let (mut room, endpoints) = screen_room();
        let (owner, viewer, watch) = (Uuid::from_u128(2), Uuid::from_u128(4), Uuid::from_u128(40));
        let member = endpoints[&owner].member;
        let pause = json!({"timeline":"media","position":12.0,"paused":true,"rate":1.0,"anchorTime":50});
        let mut waiting = pause.clone();
        waiting["buffering"] = json!(true);
        let buffering: WatchPlayback = from_value(waiting.clone()).unwrap();
        let snapshot = |room: &RoomRuntime| {
            let state = room.snapshot(endpoints[&viewer].member, viewer).unwrap();
            to_value(&state.watch_activities[0].playback).unwrap()
        };
        room.start_watch(member, owner, watch, None,
            WatchSource::Media { url: "https://example.com/clip.mp4".into() },
            buffering.clone(), None, &endpoints, None).unwrap();
        assert_eq!(snapshot(&room), waiting);
        let invalid = WatchPlayback { paused: false, ..buffering.clone() };
        assert_eq!(room.update_watch(member, owner, watch, invalid), Err("invalid_watch_playback"));
        assert_eq!(snapshot(&room), waiting);
        room.update_watch(member, owner, watch, from_value(pause.clone()).unwrap()).unwrap();
        assert_eq!(snapshot(&room), pause);
        room.update_watch(member, owner, watch, buffering).unwrap();
        assert_eq!(snapshot(&room), waiting);
        let mut resumed = pause;
        resumed["paused"] = json!(false);
        room.update_watch(member, owner, watch, from_value(resumed.clone()).unwrap()).unwrap();
        assert_eq!(snapshot(&room), resumed);
    }

    #[test]
    fn registration_predecessor_is_a_hint_without_authority_over_old_activity() {
        use crate::wire::{WatchMode, WatchPlayback, WatchSource, WatchTimeline};
        let id = Uuid::from_u128;
        let (mut room, endpoints) = screen_room();
        let member = endpoints[&id(2)].member;
        let viewer = endpoints[&id(4)].member;
        let publish = |room: &mut RoomRuntime, previous| room.publish(member, id(2), id(20),
            Kind::Screen, screen_settings(), Some(crate::wire::ScreenSource::default()), previous);
        publish(&mut room, Some(id(10))).unwrap();
        publish(&mut room, Some(id(30))).unwrap();
        let snapshot = room.snapshot(viewer, id(4)).unwrap();
        assert!(snapshot.subscriptions.contains(&id(10)));
        assert!(!snapshot.subscriptions.contains(&id(20)));
        let next = snapshot.publications.iter().find(|p| p.id == id(20)).unwrap();
        assert_eq!(next.user_id, member.user_id);
        assert_eq!(next.screen.as_ref().unwrap().predecessor, Some(ViewSource::Screen(id(10))));
        let start = |room: &mut RoomRuntime, session, target, replace, previous| room.start_watch(
            endpoints[&session].member, session, target, replace,
            WatchSource::Media { url: "https://example.com/movie.mp4".into() },
            WatchPlayback { timeline: WatchTimeline::Media, position: 0., paused: true, buffering: false, rate: 1., anchor_time: 0 },
            None, &endpoints, previous);
        start(&mut room, id(3), id(40), None, None).unwrap();
        room.join_watch(viewer, id(4), id(40), Some(WatchMode::Direct)).unwrap();
        start(&mut room, id(2), id(41), None, Some(id(40))).unwrap();
        assert_eq!(room.watch_owner(id(40)), Some(id(3)));
        let snapshot = room.snapshot(viewer, id(4)).unwrap();
        assert_eq!(snapshot.watch_activities.iter().find(|w| w.id == id(41)).unwrap().predecessor, Some(ViewSource::Watch(id(40))));
        assert!(snapshot.watch_activities.iter().find(|w| w.id == id(41)).unwrap().viewers.is_empty());
        assert!(start(&mut room, id(2), id(42), Some(id(41)), Some(id(40))).is_err());
        room.handoff(ViewSource::Watch(id(40)), ViewSource::Screen(id(20)));
        let snapshot = room.snapshot(viewer, id(4)).unwrap();
        assert_eq!(snapshot.publications.iter().find(|p| p.id == id(20)).unwrap().screen.as_ref().unwrap().predecessor, Some(ViewSource::Watch(id(40))));
    }

    #[test]
    fn paused_screen_applies_relay_limits_immediately() {
        let id = Uuid::from_u128;
        let (relay, publisher, first, second) = (id(2), id(3), id(10), id(20));
        let reduction_at = 10;
        let pairs = confirmed_pairs(&[(3, 1), (1, 2), (2, 4), (2, 5), (2, 6)]);

        for pause_before_reduction in [false, true] {
            let (mut room, mut endpoints) = screen_room();
            for value in [5, 6] {
                let session = id(value);
                let member = Member { user_id: session };
                endpoints.insert(
                    session,
                    Endpoint {
                        helper_session_id: None,
                        linked_forwarding_limit: None,
                        member,
                        can_use_peer_transport: true,
                        can_forward_strict_video: false,
                        connected: true,
                    },
                );
                room.browse(member, session, true).unwrap();
            }
            for flow in room.flows().collect::<Vec<_>>() {
                room.flow_state(
                    flow.id,
                    flow.receiver,
                    flow.sender,
                    FlowState::Decoded,
                    1,
                    &BTreeSet::new(),
                )
                .unwrap();
            }
            let relay_member = endpoints[&relay].member;
            room.set_relay_capacity(relay_member, relay, Some(2)).unwrap();
            room.subscribe(endpoints[&id(6)].member, id(6), first, true)
                .unwrap();
            room.reconcile_with_pairs(&endpoints, 2, &pairs);
            assert!(room.flows().any(|flow| {
                flow.publication_id == first && flow.sender == relay && flow.receiver == id(6)
            }));

            if pause_before_reduction {
                room.set_paused(publisher, first, true).unwrap();
            }
            room.set_relay_capacity(relay_member, relay, Some(1)).unwrap();
            room.reconcile_with_pairs(&endpoints, reduction_at, &pairs);
            if !pause_before_reduction {
                room.set_paused(publisher, first, true).unwrap();
            }
            assert_eq!(room.next_route_deadline(), None);
            assert!(!room.flows().any(|flow| {
                flow.publication_id == first && flow.sender == relay && flow.receiver == id(6)
            }));
            room.publish(
                endpoints[&id(1)].member,
                id(1),
                second,
                Kind::Screen,
                screen_settings(),
                Some(crate::wire::ScreenSource::default()),
                None,
            )
            .unwrap();
            room.subscribe(endpoints[&id(5)].member, id(5), second, true)
                .unwrap();

            let second_can_reach_viewer = |room: &RoomRuntime| {
                room.flows().any(|flow| {
                    flow.publication_id == second && flow.sender == relay && flow.receiver == id(5)
                })
            };
            room.reconcile_with_pairs(&endpoints, reduction_at + 1, &pairs);
            assert!(room.flows().any(|flow| {
                flow.publication_id == first && flow.sender == relay && flow.receiver == id(4)
            }));
            assert!(!second_can_reach_viewer(&room));

        }
    }

    #[test]
    fn file_holder_with_more_requesting_receivers_takes_over() {
        let (fixture, endpoints) = screen_room();
        let mut room = RoomRuntime::new(fixture.policy);
        let [author, copy, first, second] = [1, 2, 3, 4].map(Uuid::from_u128);
        let attachment = crate::AttachmentDescriptor {
            id: Uuid::from_u128(9),
            name: "sample".into(),
            size: 3,
            media_type: "application/octet-stream".into(),
            sha256: crate::attachment::sha256_hex(b"abc"),
        };
        room.set_relay_capacity(endpoints[&first].member, first, Some(0)).unwrap();
        let pairs = confirmed_pairs(&[(1, 3), (2, 3), (2, 4)]);
        for (session, offer) in [(author, true), (first, false), (copy, true)] {
            room.finish_file(session, 1, author, attachment.clone(), offer, true);
            room.reconcile_with_pairs(&endpoints, 0, &pairs);
        }
        assert_eq!(room.snapshot(endpoints[&first].member, first).unwrap().files[0].upstream, Some(author));
        room.finish_file(second, 1, author, attachment, false, true);
        room.reconcile_with_pairs(&endpoints, 1, &pairs);
        for receiver in [first, second] {
            assert_eq!(room.snapshot(endpoints[&receiver].member, receiver).unwrap().files[0].upstream, Some(copy));
        }
    }

    #[test]
    fn refused_file_transit_reuses_confirmed_pair_with_zero_forwarding() {
        let id = Uuid::from_u128;
        let (fixture, endpoints) = screen_room();
        let (a, b, c, writer) = (id(1), id(2), id(3), id(4));
        let mut room = RoomRuntime::new(fixture.policy);
        room.set_writer(writer, crate::wire::HostingMode::Hosted);
        for session in [a, b, c] {
            room.set_relay_capacity(endpoints[&session].member, session, Some(0))
                .unwrap();
            room.set_voice(endpoints[&session].member, session, true, true, false)
                .unwrap();
            room.reconcile_with_pairs(&endpoints, 0, &Default::default());
        }
        let file = crate::AttachmentDescriptor {
            id: id(9),
            name: "sample".into(),
            size: 3,
            media_type: "application/octet-stream".into(),
            sha256: crate::attachment::sha256_hex(b"abc"),
        };
        room.finish_file(b, 1, b, file.clone(), true, true);
        room.finish_file(c, 1, b, file.clone(), false, true);
        let mut confirmed = BTreeSet::from([(a, b), (a, c)]);
        room.reconcile_with_pairs(&endpoints, 0, &confirmed);
        assert!(room.projection(&endpoints, Uuid::nil()).views[&a].files.is_empty());
        assert_eq!(
            room.projection(&endpoints, Uuid::nil()).views[&c].files[0].upstream,
            None
        );
        room.set_relay_capacity(endpoints[&a].member, a, Some(1))
            .unwrap();
        room.reconcile_with_pairs(&endpoints, 1, &confirmed);
        room.refuse_byte_branch(endpoints[&a].member, a, crate::wire::ByteBranchTarget::File { message_seq: 1, attachment_id: file.id, source_id: b }, c).unwrap();
        room.set_relay_capacity(endpoints[&a].member, a, Some(0))
            .unwrap();
        confirmed.insert((b, c));
        room.reconcile_with_pairs(&endpoints, 2, &confirmed);
        room.reconcile_with_pairs(&endpoints, 3, &confirmed);
        let views = room.projection(&endpoints, Uuid::nil()).views;
        assert_eq!(views[&c].files[0].upstream, Some(b));
        assert_eq!(views[&b].files[0].downstream, vec![c]);
        assert!(views[&a].files.is_empty() && views[&writer].files.is_empty());
    }

    #[test]
    fn hosted_repair_reuses_the_helpers_confirmed_hop() {
        let id = Uuid::from_u128;
        let (prior, endpoints) = screen_room();
        let mut room = RoomRuntime::new(prior.policy);
        room.set_writer(id(5), crate::wire::HostingMode::Hosted);
        let (source, first_receiver, helper, waiting) = (id(1), id(2), id(3), id(4));
        for (&peer, endpoint) in &endpoints {
            room.browse(endpoint.member, peer, true).unwrap();
        }
        let file = crate::AttachmentDescriptor {
            id: id(9),
            name: "sample".into(),
            size: 3,
            media_type: "application/octet-stream".into(),
            sha256: crate::attachment::sha256_hex(b"abc"),
        };
        room.finish_file(source, 1, source, file.clone(), true, true);
        room.finish_file(first_receiver, 1, source, file.clone(), false, true);
        let mut pairs = BTreeSet::from([(source, first_receiver), (first_receiver, helper)]);
        room.reconcile_with_pairs(&endpoints, 0, &pairs);
        room.finish_file(waiting, 1, source, file, false, true);
        room.reconcile_with_pairs(&endpoints, 1, &pairs);
        room.failed_pair(source, waiting);
        room.reconcile_with_pairs(&endpoints, 2, &pairs);
        room.failed_pair(first_receiver, waiting);
        room.reconcile_with_pairs(&endpoints, 3, &pairs);
        assert_eq!(
            room.projection(&endpoints, Uuid::nil()).views[&waiting].files[0].upstream,
            None
        );
        pairs.insert((helper, waiting));
        room.reconcile_with_pairs(&endpoints, 4, &pairs);
        let views = room.projection(&endpoints, Uuid::nil()).views;
        assert_eq!(views[&first_receiver].files[0].upstream, Some(source));
        assert_eq!(views[&helper].files[0].upstream, Some(first_receiver));
        assert_eq!(views[&waiting].files[0].upstream, Some(helper));
    }

    #[test]
    fn a_background_receiver_participates_only_while_an_offer_is_registered() {
        let id = Uuid::from_u128;
        for withdrawn in [true, false] {
            let (old, mut ends) = screen_room();
            let mut room = RoomRuntime::new(old.policy);
            room.set_writer(id(5), crate::wire::HostingMode::Hosted);
            room.set_default_relay_capacity(Some(2));
            let file = crate::AttachmentDescriptor {
                id: id(11), name: "a.bin".into(), size: 1,
                media_type: "application/octet-stream".into(),
                sha256: crate::attachment::sha256_hex(b"a"),
            };
            room.files.install(id(1), 1, id(1), file.clone(), true);
            room.files.install(id(2), 1, id(1), file.clone(), false);
            room.reconcile_with_pairs(&ends, 0, &confirmed_pairs(&[(1, 2)]));
            assert_eq!(room.files.plans("friends", id(2))[0].upstream, Some(id(1)));

            // A signaling outage alone can preserve an existing assignment. Lose the data path too.
            assert!(room.room_data_state(id(2), id(1), false));
            if withdrawn {
                room.files.remove(id(1), 1, file.id, true);
            } else {
                ends.get_mut(&id(1)).unwrap().connected = false;
            }
            let pairs = confirmed_pairs(&[(2, 3), (2, 4)]);
            room.reconcile_with_pairs(&ends, 1, &pairs);
            let before = room.projection(&ends, Uuid::nil());
            let waiting = &before.views[&id(2)].files[0];
            assert!(waiting.receiving && waiting.source_id.is_none() && waiting.upstream.is_none());
            assert!(before.requested_pairs(Default::default(), None).is_empty());
            assert!(room.next_route_deadline().is_none());

            let second = crate::AttachmentDescriptor { id: id(12), ..file };
            room.files.install(id(3), 2, id(3), second.clone(), true);
            room.files.install(id(4), 2, id(3), second, false);
            room.reconcile_with_pairs(&ends, 2, &pairs);
            let after = room.projection(&ends, Uuid::nil());
            // A signaling gap retains the offer and the receiver's existing role.
            // Explicit withdrawal or expiry of the holder ends that role.
            assert_eq!(after.views[&id(4)].files[0].upstream, (!withdrawn).then_some(id(2)));
            assert_eq!(after.relay_session_ids.contains(&id(2)), !withdrawn);
            ends.remove(&id(1));
            room.reconcile_with_pairs(&ends, 3, &pairs);
            assert!(!room.forwarding_participants().contains(&id(2)));
            assert_eq!(room.files.plans("friends", id(4))[0].upstream, None);

            // An independent decision to browse this room makes the same relay legitimate.
            room.browse(ends[&id(2)].member, id(2), true).unwrap();
            room.reconcile_with_pairs(&ends, 4, &pairs);
            assert_eq!(room.files.plans("friends", id(4))[0].upstream, Some(id(2)));
        }
    }

    #[test]
    fn hosted_writer_can_send_own_bytes_without_forwarding_another_readers_bytes() {
        use crate::wire::{HostingMode, WatchByteSource, WatchFormat, WatchMode, WatchPlayback, WatchSource};
        let id = Uuid::from_u128;
        let (prior, endpoints) = screen_room();
        let (writer, viewer, other, direct) = (id(1), id(2), id(3), id(4));
        for (allow, offered) in [(false, false), (false, true), (true, true)] {
            let mut room = RoomRuntime::new(prior.policy.clone());
            room.set_writer(writer, HostingMode::Hosted);
            room.set_service_relay_preference(allow);
            room.transit_policy = crate::host::TransitPolicy {
                screen: crate::host::TransitMode::Auto,
                files: crate::host::TransitMode::Off,
                ..Default::default()
            };
            if offered {
                room.service_endpoint(Some(crate::host::ServiceEndpoint {
                    session_id: writer, connection_id: id(41),
                }), &endpoints, 0, &BTreeSet::new());
            }
            // The writer is a reader as well. Read access must not authorize transit.
            room.browse(endpoints[&writer].member, writer, true).unwrap();
            for (seq, source) in [(1, writer), (2, other)] {
                let file = crate::AttachmentDescriptor {
                    id: id(40 + seq as u128), name: "sample".into(), size: 3,
                    media_type: "application/octet-stream".into(),
                    sha256: crate::attachment::sha256_hex(b"abc"),
                };
                room.finish_file(source, seq, source, file.clone(), true, true);
                room.finish_file(viewer, seq, source, file, false, true);
                let watch = id(50 + seq as u128);
                let owner = endpoints[&source].member;
                room.start_watch(owner, source, watch, None,
                    WatchSource::Media { url: "https://example.com/sample.mp4".into() },
                    WatchPlayback { timeline: crate::wire::WatchTimeline::Media,
                        position: 0., paused: true, buffering: false, rate: 1., anchor_time: 0 },
                    None, &endpoints, None).unwrap();
                room.set_watch_byte_source(owner, source, watch, Some(WatchByteSource {
                    session_id: source, resource_id: id(60 + seq as u128), format: WatchFormat::File,
                }), &endpoints).unwrap();
                room.join_watch(endpoints[&viewer].member, viewer, watch, Some(WatchMode::Peer)).unwrap();
                room.join_watch(endpoints[&direct].member, direct, watch, Some(WatchMode::Direct)).unwrap();
            }
            room.reconcile_with_pairs(&endpoints, 1, &confirmed_pairs(&[(1, 2), (1, 3)]));
            let projection = room.projection(&endpoints, Uuid::nil());
            let view = &projection.views[&viewer];
            for (seq, expected) in [(1, Some(writer)), (2, None)] {
                assert_eq!(view.files.iter().find(|p| p.message_seq == seq).unwrap().upstream, expected);
                assert_eq!(view.watch_bytes.iter().find(|p| p.activity_id == id(50 + seq as u128)).unwrap().upstream, expected);
            }
            let host = &projection.views[&writer];
            assert!(!host.transits_bytes());
            assert!(host.transit_endpoint.is_none());
            assert!(room.watch_byte_plans(direct).is_empty());
        }
    }

    #[test]
    fn hosted_file_repair_uses_a_reader_with_both_confirmed_links() {
        let id = Uuid::from_u128;
        let (prior, endpoints) = screen_room();
        let mut room = RoomRuntime::new(prior.policy.clone());
        room.set_writer(id(5), crate::wire::HostingMode::Hosted);
        let (b, c, a, d) = (id(1), id(2), id(3), id(4));
        for (&peer, endpoint) in &endpoints {
            room.browse(endpoint.member, peer, true).unwrap();
        }
        let file = crate::attachment::AttachmentDescriptor {
            id: id(9),
            name: "sample".into(),
            size: 3,
            media_type: "application/octet-stream".into(),
            sha256: crate::attachment::sha256_hex(b"abc"),
        };
        room.files.install(b, 1, b, file.clone(), true);
        room.files.install(c, 1, b, file.clone(), false);
        let mut pairs = BTreeSet::from([(b, c)]);
        room.reconcile_with_pairs(&endpoints, 0, &pairs);
        assert_eq!(
            room.projection(&endpoints, Uuid::nil()).views[&c].files[0].upstream,
            Some(b)
        );
        room.failed_pair(b, c);
        pairs = [(b, a), (b, d)].into();
        room.reconcile_with_pairs(&endpoints, 1, &pairs);
        assert_eq!(
            room.projection(&endpoints, Uuid::nil()).views[&c].files[0].upstream,
            None
        );
        pairs.insert((c, d));
        room.reconcile_with_pairs(&endpoints, 2, &pairs);
        assert_eq!(
            room.snapshot(endpoints[&c].member, c).unwrap().files[0].upstream,
            Some(d)
        );
        assert!(room.projection(&endpoints, Uuid::nil()).views[&a].files.is_empty());
        room.browse(endpoints[&c].member, c, false).unwrap();
        room.reconcile_with_pairs(&endpoints, 2, &pairs);
        let room_view = room.projection(&endpoints, Uuid::nil()).snapshot(a, true).unwrap().room;
        assert!(!room_view.participant_session_ids.contains(&c));
        assert_eq!(
            room_view
                .file_activity
                .iter()
                .map(|entry| (entry.session_id, entry.sending, entry.receiving))
                .collect::<Vec<_>>(),
            [(b, true, false), (c, false, true)]
        );
        room.files.remove(c, 1, file.id, false);
        room.reconcile_with_pairs(&endpoints, 3, &pairs);
        assert!(room
            .projection(&endpoints, Uuid::nil())
            .views
            .values()
            .all(|view| view.files.is_empty()));
        assert!(room
            .projection(&endpoints, Uuid::nil())
            .snapshot(a, true)
            .unwrap()
            .room
            .file_activity
            .is_empty());
    }

    #[test]
    fn writer_rechecks_the_relays_input_after_unwatch() {
        warmed_relay_input(true);
    }

    #[test]
    fn writer_rechecks_the_relays_input_after_reconnection() {
        warmed_relay_input(false);
    }

    fn warmed_relay_input(unwatch: bool) {
        use crate::host::{HostAction, HostInput, RequestContext, RoomHost};
        use crate::wire::PublicationInput;

        let id = Uuid::from_u128;
        let [source, first, second, viewer, screen] = [1, 2, 3, 4, 10].map(id);
        let (fixture, endpoints) = screen_room();
        let mut host = RoomHost::new(fixture.policy);
        let mut input = HostInput {
            hosting_mode: crate::wire::HostingMode::Lightweight,
            channel_owner_id: source,
            service_endpoint: None,
            transit_policy: Default::default(),
            now: 0,
            binding_id: id(30),
            host_session_id: source,
            revision: 0,
            confirmed_pairs: confirmed_pairs(&[(1, 2), (1, 3), (1, 4), (2, 3), (2, 4), (3, 4)]),
            disconnected_pairs: BTreeSet::new(),
            failed_pairs: vec![],
            endpoints,
            action: HostAction::Sync,
        };
        let context = |session_id| RequestContext {
            session_id, connection: session_id, request_id: None, now: 0,
        };
        let command = |session, command| HostAction::Command { context: context(session), command };
        let watch = |session, enabled| command(session, Command::Subscribe { publication_id: screen, enabled });
        let report = |session, flow: &Flow, state| HostAction::FlowState {
            context: context(session), flow_id: flow.id, sender: flow.sender, receiver: flow.receiver, state,
        };
        let mut turn = |action, down: Option<(Uuid, Uuid)>| {
            input.revision += 1;
            input.now += 1;
            input.action = action;
            input.disconnected_pairs = down.into_iter().collect();
            host.dispatch(input.clone()).unwrap();
            host.finish(None).unwrap()
        };
        let done = |output: crate::host::HostOutput| {
            assert!(matches!(output.reply.unwrap().result, RoomResult::Done));
            output.projection
        };
        for session in [source, first, second, viewer] {
            done(turn(command(session, Command::Browse { room_id: "friends".into(), active: true }), None));
        }
        done(turn(command(source, Command::Publish { publication: PublicationInput {
            previous_id: None, source: Some(Default::default()), id: screen, room_id: "friends".into(),
            kind: Kind::Screen, video_settings: screen_settings(),
        } }), None));
        done(turn(command(source, Command::SetScreenDirectLimit { publication_id: screen, limit: Some(3) }), None));
        for session in [first, second, viewer] {
            let view = done(turn(watch(session, true), None));
            let flow = view.flows.iter().find(|f| f.receiver == session && f.selected).unwrap();
            assert_eq!(flow.sender, source);
            done(turn(report(session, flow, FlowState::Decoded), None));
        }
        let original = turn(HostAction::Sync, None).projection;
        let current = original.flows.iter().find(|f| f.receiver == viewer && f.selected).unwrap();
        for flow in &original.flows {
            done(turn(report(source, flow, FlowState::Limited), None));
        }
        let warm = turn(HostAction::Sync, None).projection;
        let trial = warm.flows.iter().find(|f| !f.selected && f.receiver == viewer).unwrap();
        let relay = trial.sender;
        let upstream = warm.flows.iter().find(|f| f.receiver == relay && f.selected).unwrap();
        assert_eq!(trial.input_flow_id, Some(upstream.id));
        done(turn(report(viewer, trial, FlowState::Decoded), None));
        let ready = || report(viewer, trial, FlowState::SwitchReady);
        let retained = |flows: &[Flow]| assert!(flows.iter().any(|f| f.id == current.id && f.selected
            && f.proof == Some(FlowState::Decoded)));
        if unwatch {
            let view = done(turn(watch(relay, false), None));
            assert!(view.views[&relay].reading);
            assert!(!view.views[&relay].subscriptions.contains(&screen));
            assert!(!view.flows.iter().any(|f| f.id == upstream.id));
            assert!(!view.flows.iter().any(|f| f.id == trial.id));
            retained(&view.flows);
            let late = turn(ready(), None);
            assert!(matches!(late.reply.unwrap().result, RoomResult::Error { code } if code == "unassigned_flow"));
            retained(&late.projection.flows);
        } else {
            let down = Some((relay, source));
            retained(&done(turn(ready(), down)).flows);
            retained(&turn(HostAction::Sync, down).projection.flows);
            let restored = turn(HostAction::Sync, None).projection;
            assert!(restored.flows.iter().any(|f| f.id == trial.id && f.selected
                && f.input_flow_id == Some(upstream.id)));
            assert!(!restored.flows.iter().any(|f| f.id == current.id));
        }

    }


    #[test]
    fn new_voice_listener_uses_the_working_path_after_either_end_reports_down() {
        use crate::host::{HostAction, HostInput, RequestContext, RoomHost};
        use crate::wire::{Command, PublicationInput};

        let id = Uuid::from_u128;
        let [source, relay, listener] = [1, 2, 3].map(id);
        let publication = id(20);
        for observation in [(source, listener), (listener, source)] {
            let (fixture, endpoints) = screen_room();
            let mut host = RoomHost::new(fixture.policy);
            let mut input = HostInput {
                hosting_mode: Default::default(),
                channel_owner_id: source,
                service_endpoint: None,
                transit_policy: Default::default(),
                now: 0,
                binding_id: id(30),
                host_session_id: source,
                revision: 0,
                confirmed_pairs: confirmed_pairs(&[(1, 2), (1, 3), (2, 3)]),
                disconnected_pairs: [observation].into(),
                failed_pairs: vec![],
                endpoints,
                action: HostAction::Sync,
            };
            let mut command = |session_id, command| {
                input.revision += 1;
                input.action = HostAction::Command {
                    context: RequestContext { session_id, connection: session_id, request_id: None, now: 0 },
                    command,
                };
                host.dispatch(input.clone()).unwrap();
                host.finish(None).unwrap().projection
            };
            let join = || Command::Voice { room_id: "friends".into(), joined: true, muted: false, deafened: false };
            command(source, join());
            command(relay, join());
            command(source, Command::Publish { publication: PublicationInput {
                previous_id: None, source: None, id: publication, room_id: "friends".into(),
                kind: Kind::Voice, video_settings: None,
            } });
            let projection = command(listener, join());
            let hops: BTreeSet<_> = projection.flows.iter().filter(|f| f.publication_id == publication)
                .map(|f| (f.sender, f.receiver)).collect();
            assert_eq!(hops, [(source, relay), (relay, listener)].into());
        }
    }

    #[test]
    fn existing_voice_listener_keeps_its_input_until_the_alternate_is_forwardable() {
        let [a, b, c, d, voice, screen] = [1, 2, 3, 4, 20, 30].map(Uuid::from_u128);
        let (fixture, endpoints) = screen_room();
        let mut room = RoomRuntime::new(fixture.policy);
        room.set_writer(a, crate::wire::HostingMode::Lightweight);
        let member = |session| endpoints[&session].member;
        for session in [a, b, c] {
            room.set_voice(member(session), session, true, false, false).unwrap();
        }
        room.set_relay_capacity(member(c), c, Some(1)).unwrap();
        room.publish(member(a), a, voice, Kind::Voice, None, None, None).unwrap();
        // Listening follows voice membership. Only the unrelated screen is watched.
        room.publish(member(d), d, screen, Kind::Screen, screen_settings(), Some(Default::default()), None).unwrap();
        room.subscribe(member(b), b, screen, true).unwrap();
        assert!(room.publications[&voice].watch_order.is_empty());
        assert_eq!(room.subscriptions(b), [voice, screen].into());
        assert_eq!(room.subscriptions(c), [voice].into());

        let mut pairs = confirmed_pairs(&[(1, 2), (1, 3), (2, 4)]);
        room.reconcile_with_pairs(&endpoints, 0, &pairs);
        let none = BTreeSet::new();
        for flow in room.flows().collect::<Vec<_>>() {
            let proof = if flow.publication_id == voice { FlowState::Forwardable } else { FlowState::Decoded };
            room.flow_state(flow.id, flow.receiver, flow.sender, proof, 1, &none).unwrap();
        }
        let selected = |room: &RoomRuntime, publication, receiver| room.flows()
            .find(|f| f.publication_id == publication && f.receiver == receiver && f.selected).unwrap();
        let direct = selected(&room, voice, b);
        let upstream = selected(&room, voice, c);
        let picture = selected(&room, screen, b);
        assert_eq!((direct.sender, upstream.sender, picture.sender), (a, a, d));
        assert!(picture.proof == Some(FlowState::Decoded));
        let unchanged = |room: &RoomRuntime| {
            assert!(selected(room, voice, c) == upstream);
            assert!(selected(room, screen, b) == picture);
            assert_eq!(room.subscriptions(b), [voice, screen].into());
            assert!(room.publications[&voice].watch_order.is_empty());
        };
        let down = BTreeSet::from([(b, a)]);
        let sync = |room: &mut RoomRuntime, now, pairs: &BTreeSet<_>, disconnected: &BTreeSet<_>| {
            room.set_network_policy(disconnected, Default::default());
            room.reconcile_with_pairs(&endpoints, now, pairs);
            room.commit_ready_switches(now, disconnected);
            unchanged(room);
        };
        let only_direct = |room: &RoomRuntime| {
            assert!(selected(room, voice, b) == direct);
            assert_eq!(room.flows().filter(|f| f.publication_id == voice && f.receiver == b).count(), 1);
        };

        // A disconnected report alone cannot authorize an unconfirmed link.
        sync(&mut room, 2, &pairs, &down);
        only_direct(&room);
        pairs.insert((b, c));
        let mut no_capacity = room.clone();
        no_capacity.set_relay_capacity(member(c), c, Some(0)).unwrap();
        sync(&mut no_capacity, 3, &pairs, &down);
        only_direct(&no_capacity);

        sync(&mut room, 3, &pairs, &down);
        assert!(selected(&room, voice, b) == direct);
        let trial = room.flows().find(|f| f.publication_id == voice && f.receiver == b && !f.selected)
            .expect("prepare voice over the confirmed relay while retaining the old input");
        assert_eq!((trial.sender, trial.input_flow_id), (c, Some(upstream.id)));
        assert!(trial.proof.is_none());
        sync(&mut room, 4, &pairs, &down);
        assert!(selected(&room, voice, b) == direct);
        assert!(room.flows().any(|f| f == trial));

        let mut recovered = room.clone();
        sync(&mut recovered, 5, &pairs, &none);
        only_direct(&recovered);
        assert!(matches!(recovered.flow_state(trial.id, b, c, FlowState::Forwardable, 6, &none),
            Err("unassigned_flow")));
        only_direct(&recovered);

        room.flow_state(trial.id, b, c, FlowState::Forwardable, 5, &down).unwrap();
        sync(&mut room, 6, &pairs, &down);
        let replacement = selected(&room, voice, b);
        assert_eq!(replacement.id, trial.id);
        assert!(replacement.proof == Some(FlowState::Forwardable));
        assert!(!room.flows().any(|f| f.id == direct.id));
    }

    #[test]
    fn waiting_voice_and_files_use_confirmed_pairs_without_room_ack() {
        let id = Uuid::from_u128;
        let (prior, endpoints) = screen_room();
        let (a, b, c) = (id(1), id(2), id(3));
        for voice in [true, false] {
            let mut room = RoomRuntime::new(prior.policy.clone());
            room.set_writer(b, crate::wire::HostingMode::Lightweight);
            let file = crate::attachment::AttachmentDescriptor {
                id: id(9),
                name: "sample".into(),
                size: 3,
                media_type: "application/octet-stream".into(),
                sha256: crate::attachment::sha256_hex(b"abc"),
            };
            if voice {
                for peer in [a, b, c] {
                    room.set_voice(endpoints[&peer].member, peer, true, true, false)
                        .unwrap();
                }
                room.publish(endpoints[&a].member, a, id(10), Kind::Voice, None, None, None)
                    .unwrap();
            } else {
                room.files.install(a, 1, a, file.clone(), true);
                room.files.install(c, 1, a, file.clone(), false);
            }
            room.reconcile_with_pairs(&endpoints, 0, &BTreeSet::from([(a, b)]));
            assert!(room.flows().all(|flow| flow.receiver != c));
            if !voice {
                assert_eq!(
                    room.projection(&endpoints, Uuid::nil()).views[&c].files[0].upstream,
                    None
                );
                assert!(!room.room_data_state(c, a, false));
            }
            let pairs = BTreeSet::from([(a, b), (a, c)]);
            room.reconcile_with_pairs(&endpoints, 1, &pairs);
            if voice {
                assert!(room
                    .flows()
                    .any(|f| f.sender == a && f.receiver == c && f.proof.is_none()));
                room.set_voice(endpoints[&c].member, c, false, true, false)
                    .unwrap();
            } else {
                assert_eq!(
                    room.snapshot(endpoints[&c].member, c).unwrap().files[0].upstream,
                    Some(a)
                );
                assert!(room.room_data_state(c, a, false));
                room.reconcile_with_pairs(&endpoints, 2, &pairs);
                assert_eq!(
                    room.projection(&endpoints, Uuid::nil()).views[&c].files[0].upstream,
                    None
                );
                assert!(room.room_data_state(c, a, true));
                room.reconcile_with_pairs(&endpoints, 3, &pairs);
                assert_eq!(
                    room.projection(&endpoints, Uuid::nil()).views[&c].files[0].upstream,
                    Some(a)
                );
                room.files.remove(c, 1, file.id, false);
            }
            room.reconcile_with_pairs(&endpoints, 5, &pairs);
            assert!(room.flows().all(|flow| flow.receiver != c));
            assert!(room.projection(&endpoints, Uuid::nil()).views[&c].files.is_empty());
        }
    }

    #[test]
    fn waiting_viewers_share_a_confirmed_branch_and_keep_the_serving_flow() {
        let id = Uuid::from_u128;
        let (original, mut endpoints) = screen_room();
        let mut room = RoomRuntime::new(original.policy.clone());
        room.set_default_relay_capacity(Some(2));
        for number in [5, 6] {
            endpoints.insert(
                id(number),
                Endpoint {
                    helper_session_id: None,
                    linked_forwarding_limit: None,
                    member: Member {
                        user_id: id(number),
                    },
                    can_use_peer_transport: true,
                    can_forward_strict_video: false,
                    connected: true,
                },
            );
        }
        for (&peer, endpoint) in &endpoints {
            room.browse(endpoint.member, peer, true).unwrap();
            let capacity = if peer == id(1) || peer == id(5) { 2 } else { 0 };
            room.set_relay_capacity(endpoint.member, peer, Some(capacity))
                .unwrap();
        }
        room.publish(
            endpoints[&id(1)].member,
            id(1),
            id(10),
            Kind::Screen,
            screen_settings(),
            Some(Default::default()),
            None,
        )
        .unwrap();
        let watch = |room: &mut RoomRuntime, peer| {
            room.subscribe(endpoints[&peer].member, peer, id(10), true)
                .unwrap();
        };
        watch(&mut room, id(6));
        room.reconcile_with_pairs(&endpoints, 0, &confirmed_pairs(&[(1, 6)]));
        let serving = room.flows().next().unwrap();
        room.flow_state(
            serving.id,
            serving.receiver,
            serving.sender,
            FlowState::Decoded,
            1,
            &BTreeSet::new(),
        )
        .unwrap();
        // One source slot remains. Viewer 4 requested first and has a direct
        // path. Readers 2 and 3 can both receive via a single upstream to 5.
        for viewer in [4, 3, 2] {
            watch(&mut room, id(viewer));
        }
        let pairs = confirmed_pairs(&[(1, 6), (1, 4), (1, 5), (5, 2), (5, 3)]);
        // With room for just one receiver behind 5 the candidates tie on
        // coverage, so the older viewer 4 receives the remaining source slot.
        let mut tie = room.clone();
        tie.set_relay_capacity(endpoints[&id(5)].member, id(5), Some(1))
            .unwrap();
        tie.reconcile_with_pairs(&endpoints, 2, &pairs);
        assert!(tie.flows().any(|flow| flow.receiver == id(4)));

        room.reconcile_with_pairs(&endpoints, 2, &pairs);
        let flows = room.flows().collect::<Vec<_>>();
        assert!(flows
            .iter()
            .any(|flow| flow.id == serving.id && flow.proof == Some(FlowState::Decoded)));
        assert_eq!(
            flows
                .iter()
                .filter(|flow| flow.proof.is_none())
                .map(|flow| (flow.sender, flow.receiver))
                .collect::<BTreeSet<_>>(),
            BTreeSet::from([(id(1), id(5)), (id(5), id(3)), (id(5), id(2))])
        );
        let relay = flows.iter().find(|flow| flow.receiver == id(5)).unwrap();
        assert!(flows
            .iter()
            .filter(|flow| flow.sender == id(5))
            .all(|flow| flow.input_flow_id == Some(relay.id)));
        assert_eq!(room.next_route_deadline(), Some(2 + SCREEN_PREPARE_MS));
        room.flow_state(
            relay.id,
            id(5),
            id(1),
            FlowState::Failed,
            3,
            &BTreeSet::new(),
        )
        .unwrap();
        room.reconcile_with_pairs(&endpoints, 3, &pairs);
        assert!(room
            .flows()
            .any(|flow| flow.id == serving.id && flow.proof == Some(FlowState::Decoded)));
        assert!(room
            .flows()
            .any(|flow| flow.sender == id(1) && flow.receiver == id(4)));
    }

    #[test]
    fn reader_keeps_its_picture_lease_when_joining_voice_and_shares_capacity_when_watching() {
        let id = Uuid::from_u128;
        let (template, endpoints) = screen_room();
        let mut room = RoomRuntime::new(template.policy.clone());
        let (a, b, c, d) = (id(1), id(2), id(3), id(4));
        let member = |session| endpoints[&session].member;
        room.browse(member(a), a, true).unwrap();
        room.set_relay_capacity(member(a), a, Some(1)).unwrap();
        for (publisher, publication) in [(b, id(10)), (d, id(11))] {
            room.publish(
                member(publisher),
                publisher,
                publication,
                Kind::Screen,
                screen_settings(),
                Some(crate::wire::ScreenSource::default()),
                None,
            )
            .unwrap();
        }
        room.subscribe(member(c), c, id(10), true).unwrap();
        room.reconcile_with_pairs(&endpoints, 0, &Default::default());
        room.failed_pair(b, c);
        let mut pairs = confirmed_pairs(&[(1, 2), (1, 3)]);
        room.reconcile_with_pairs(&endpoints, 1, &pairs);
        let input = room.flows().find(|f| f.receiver == a).unwrap();
        let output = room.flows().find(|f| f.receiver == c).unwrap();
        assert_eq!(output.sender, a);
        room.flow_state(input.id, a, b, FlowState::Forwardable, 2, &BTreeSet::new())
            .unwrap();
        room.flow_state(output.id, c, a, FlowState::Decoded, 2, &BTreeSet::new())
            .unwrap();
        room.set_voice(member(a), a, true, true, false).unwrap();
        room.reconcile_with_pairs(&endpoints, 3, &pairs);
        room.browse(member(a), a, false).unwrap();
        room.reconcile_with_pairs(&endpoints, 3, &pairs);
        assert!(room.flows().any(|f| f.id == output.id));
        for publication in [id(10), id(11)] {
            room.subscribe(member(a), a, publication, true)
                .unwrap();
        }
        room.subscribe(member(c), c, id(11), true).unwrap();
        pairs.insert((a, d));
        room.reconcile_with_pairs(&endpoints, 4, &pairs);
        let second_input = room
            .flows()
            .find(|f| f.publication_id == id(11) && f.receiver == a)
            .unwrap();
        room.flow_state(
            second_input.id,
            a,
            d,
            FlowState::Decoded,
            5,
            &BTreeSet::new(),
        )
        .unwrap();
        room.failed_pair(d, c);
        room.reconcile_with_pairs(&endpoints, 6, &pairs);
        let outputs: Vec<_> = room.flows().filter(|f| f.sender == a).collect();
        assert_eq!(outputs.len(), 2);
        assert!(outputs.iter().any(|flow| flow.id == output.id));
        assert!(outputs.iter().all(|flow| flow.receiver == c));
        let second = outputs.iter().find(|f| f.publication_id == id(11)).unwrap();
        room.flow_state(second.id, c, a, FlowState::Decoded, 6, &BTreeSet::new())
            .unwrap();
        room.subscribe(member(b), b, id(11), true).unwrap();
        room.failed_pair(d, b);
        room.reconcile_with_pairs(&endpoints, 6, &pairs);
        assert!(!room.flows().any(|f| f.sender == a && f.receiver == b));
        room.set_relay_capacity(member(a), a, Some(2)).unwrap();
        room.reconcile_with_pairs(&endpoints, 7, &pairs);
        assert!(room.flows().any(|f| f.sender == a && f.receiver == b));

        room.set_relay_capacity(member(a), a, Some(1)).unwrap();
        room.reconcile_with_pairs(&endpoints, 8, &pairs);
        let outputs: Vec<_> = room.flows().filter(|f| f.sender == a).collect();
        assert_eq!(outputs.len(), 2);
        assert!(outputs.iter().all(|f| f.receiver == c));
        assert!(outputs.iter().any(|f| f.id == output.id));

        room.set_relay_capacity(member(a), a, Some(0)).unwrap();
        room.reconcile_with_pairs(&endpoints, 9, &pairs);
        assert!(!room
            .flows()
            .any(|flow| flow.sender == a && flow.receiver == c));
        assert!(room
            .flows()
            .any(|flow| flow.receiver == a && flow.publication_id == id(10)));
    }

    #[test]
    fn voice_and_file_transit_release_after_the_last_room_activity() {
        let id = Uuid::from_u128;
        for file_mode in [true, false] {
            let (old, ends) = screen_room();
            let mut r = RoomRuntime::new(old.policy.clone());
            r.set_writer(id(1), crate::wire::HostingMode::Lightweight);
            r.set_default_relay_capacity(Some(1));
            for n in 1..=3 {
                r.set_voice(ends[&id(n)].member, id(n), true, true, false)
                    .unwrap();
                r.browse(ends[&id(n)].member, id(n), true).unwrap();
            }
            if file_mode {
                let a = crate::AttachmentDescriptor {
                    id: id(20),
                    name: "f".into(),
                    size: 3,
                    media_type: "application/octet-stream".into(),
                    sha256: crate::attachment::sha256_hex(b"abc"),
                };
                r.files.install(id(1), 1, id(1), a.clone(), true);
                r.files.install(id(3), 1, id(1), a, false);
            } else {
                r.publish(ends[&id(1)].member, id(1), id(20), Kind::Voice, None, None, None)
                    .unwrap();
            }
            let pairs = confirmed_pairs(&[(1, 2), (2, 3)]);
            for t in [1, 2, 120001] {
                if t == 2 {
                    r.browse(ends[&id(2)].member, id(2), false).unwrap();
                    r.set_voice(ends[&id(2)].member, id(2), false, true, false)
                        .unwrap();
                }
                r.reconcile_with_pairs(&ends, t, &pairs);
                if file_mode {
                    assert_eq!(
                        t == 1,
                        r.snapshot(ends[&id(2)].member, id(2))
                            .unwrap()
                            .files
                            .iter()
                            .any(|p| p.upstream == Some(id(1)) && p.downstream.contains(&id(3)))
                    );
                } else {
                    assert_eq!(
                        t == 1,
                        r.flows().any(|f| f.sender == id(2) && f.receiver == id(3))
                    );
                }
            }
        }
    }
    #[test]
    fn confirmed_screen_transit_ends_with_the_readers_last_room_activity() {
        let id = Uuid::from_u128;
        let (template, endpoints) = screen_room();
        let mut room = RoomRuntime::new(template.policy.clone());
        let (host, source, relay, viewer, screen) = (id(1), id(1), id(2), id(3), id(10));
        let member = |session| endpoints[&session].member;
        room.set_writer(host, crate::wire::HostingMode::Lightweight);
        room.browse(member(relay), relay, true).unwrap();
        room.set_voice(member(relay), relay, true, true, false)
            .unwrap();
        room.publish(
            member(source),
            source,
            screen,
            Kind::Screen,
            screen_settings(),
            Some(Default::default()),
            None,
        )
        .unwrap();
        room.subscribe(member(viewer), viewer, screen, true)
            .unwrap();
        let links = [(source, relay), (relay, viewer)].into();
        room.reconcile_with_pairs(&endpoints, 0, &links);
        let through = |room: &RoomRuntime| {
            room.flows()
                .any(|f| f.publication_id == screen && f.sender == relay && f.receiver == viewer)
        };
        assert!(through(&room));
        room.browse(member(relay), relay, false).unwrap();
        room.reconcile_with_pairs(&endpoints, 1, &links);
        assert!(through(&room));
        room.set_voice(member(relay), relay, false, true, false)
            .unwrap();
        room.reconcile_with_pairs(&endpoints, 2, &links);
        assert!(
            !through(&room),
            "public admission and confirmed links cannot retain inactive screen transit"
        );
        assert!(!room
            .flows()
            .any(|f| f.publication_id == screen && f.receiver == relay));
    }
    #[test]
    fn ready_file_copy_clears_unserved_holder_without_preparing_voice() {
        let id = Uuid::from_u128;
        let endpoints: BTreeMap<_, _> = (1..=3)
            .map(|value| {
                (
                    id(value),
                    Endpoint {
                        helper_session_id: None,
                        linked_forwarding_limit: None,
                        member: Member { user_id: if value == 1 { id(3) } else { id(value) } },
                        can_use_peer_transport: true,
                        can_forward_strict_video: false,
                        connected: true,
                    },
                )
            })
            .collect();
        let mut room = RoomRuntime::new(
            RoomState::new(
                "friends".into(),
                "Friends".into(),
                Default::default(),
                id(1),
                RoomAccess::Public,
                false,
                None,
            )
            .unwrap(),
        );
        room.set_writer(id(1), crate::wire::HostingMode::Lightweight);
        room.set_default_relay_capacity(Some(1));
        room.set_relay_capacity(endpoints[&id(2)].member, id(2), Some(0))
            .unwrap();
        for session in [id(1), id(2)] {
            room.set_voice(endpoints[&session].member, session, true, false, false)
                .unwrap();
        }
        room.reconcile_with_pairs(&endpoints, 0, &Default::default());
        room.publish(
            endpoints[&id(1)].member,
            id(1),
            id(20),
            Kind::Voice,
            None,
            None,
            None,
        )
        .unwrap();
        let pairs = confirmed_pairs(&[(1, 2)]);
        room.reconcile_with_pairs(&endpoints, 1, &pairs);
        let voice = room
            .flows()
            .find(|flow| flow.publication_id == id(20))
            .unwrap();
        room.flow_state(
            voice.id,
            voice.receiver,
            voice.sender,
            FlowState::Forwardable,
            1,
            &BTreeSet::new(),
        )
        .unwrap();

        let attachment = crate::AttachmentDescriptor {
            id: id(30),
            name: "copy.bin".into(),
            size: 3,
            media_type: "application/octet-stream".into(),
            sha256: crate::attachment::sha256_hex(b"abc"),
        };
        room.finish_file(id(3), 1, id(3), attachment.clone(), true, true);
        room.reconcile_with_pairs(&endpoints, 2, &pairs);
        assert!(
            !room
                .projection(&endpoints, Uuid::nil())
                .snapshot(id(2), true)
                .unwrap()
                .room
                .file_activity
                .iter()
                .any(|activity| activity.session_id == id(3)),
            "an idle cached copy has no file activity"
        );
        room.finish_file(id(2), 1, id(3), attachment.clone(), false, true);
        room.reconcile_with_pairs(&endpoints, 2, &pairs);
        assert!(
            room.projection(&endpoints, Uuid::nil())
                .snapshot(id(2), true)
                .unwrap()
                .room
                .file_activity
                .iter()
                .any(|activity| activity.session_id == id(3) && activity.sending),
            "the selected file source participates while its path prepares"
        );
        assert_eq!(
            room.projection(&endpoints, Uuid::nil()).views[&id(2)].files[0].upstream,
            None
        );
        assert!(
            room.flows()
                .all(|flow| flow.id == voice.id && flow.selected),
            "file admission keeps the established voice lease"
        );

        room.finish_file(id(1), 1, id(3), attachment, true, true);
        room.reconcile_with_pairs(&endpoints, 3, &pairs);
        assert!(
            !room
                .projection(&endpoints, Uuid::nil())
                .snapshot(id(2), true)
                .unwrap()
                .room
                .file_activity
                .iter()
                .any(|activity| activity.session_id == id(3)),
            "a replaced file source returns to being only a cached copy"
        );
        assert_eq!(
            room.snapshot(endpoints[&id(2)].member, id(2))
                .unwrap()
                .files[0]
                .source_id,
            Some(id(1))
        );
        assert!(room.projection(&endpoints, Uuid::nil()).views[&id(3)].files.is_empty());
        let retained: Vec<_> = room
            .flows()
            .filter(|flow| flow.publication_id == id(20))
            .collect();
        assert_eq!(
            retained.len(),
            1,
            "the discarded file route leaves one voice lease"
        );
        assert_eq!(retained[0].id, voice.id);
        assert!(retained[0].selected);
    }

    #[test]
    fn voice_uses_the_new_room_default_on_the_next_plan() {
        let id = Uuid::from_u128;
        let endpoints: BTreeMap<_, _> = (1..=5)
            .map(|value| {
                (
                    id(value),
                    Endpoint {
                        helper_session_id: None,
                        linked_forwarding_limit: None,
                        member: Member { user_id: id(value) },
                        can_use_peer_transport: true,
                        can_forward_strict_video: false,
                        connected: true,
                    },
                )
            })
            .collect();
        let mut room = RoomRuntime::new(
            RoomState::new(
                "capacity".into(),
                "Capacity".into(),
                Default::default(),
                id(1),
                RoomAccess::Public,
                false,
                None,
            )
            .unwrap(),
        );
        room.set_writer(id(1), crate::wire::HostingMode::Lightweight);
        room.set_default_relay_capacity(Some(3));
        for (session, capacity) in [(2, 1), (3, 0), (4, 0), (5, 2)] {
            room.set_relay_capacity(endpoints[&id(session)].member, id(session), Some(capacity))
                .unwrap();
        }
        for peer in 1..=5 {
            room.set_voice(endpoints[&id(peer)].member, id(peer), true, false, false)
                .unwrap();
        }
        for source in [1, 5] {
            room.publish(
                endpoints[&id(source)].member,
                id(source),
                id(source + 20),
                Kind::Voice,
                None,
                None,
                None,
            )
            .unwrap();
        }
        let mut pairs = confirmed_pairs(&[(1, 2), (1, 3), (1, 4), (2, 5)]);
        room.reconcile_with_pairs(&endpoints, 2, &pairs);
        for flow in room.flows().collect::<Vec<_>>() {
            room.flow_state(
                flow.id,
                flow.receiver,
                flow.sender,
                FlowState::Forwardable,
                2,
                &BTreeSet::new(),
            )
            .unwrap();
        }
        let outputs = |room: &RoomRuntime| {
            room.flows().filter(|f| f.sender == id(1) && f.publication_id == id(21)).count()
        };
        let sibling = room.flows().find(|f| f.publication_id == id(25) && f.receiver == id(2)).unwrap();
        assert_eq!(outputs(&room), 3);
        room.set_default_relay_capacity(Some(2));
        room.reconcile_with_pairs(&endpoints, 10, &pairs);
        assert_eq!(outputs(&room), 2);
        assert_eq!(room.next_route_deadline(), None);
        pairs.insert((id(3), id(5)));
        room.reconcile_with_pairs(&endpoints, 11, &pairs);
        assert_eq!(outputs(&room), 2);
        assert!(room.flows().all(|flow| flow.selected));
        assert!(room.flows().any(|f| f.id == sibling.id));
        room.set_default_relay_capacity(Some(3));
        room.reconcile_with_pairs(&endpoints, 12, &pairs);
        assert_eq!(outputs(&room), 3);
    }

    #[test]
    fn reduced_relay_output_retires_before_the_replacement_proves_picture() {
        let id = Uuid::from_u128;
        let (mut room, endpoints) = screen_room();
        let pairs = confirmed_pairs(&[(1, 3), (1, 2), (2, 4), (3, 4)]);
        for flow in room.flows().collect::<Vec<_>>() {
            room.flow_state(flow.id, flow.receiver, flow.sender, FlowState::Decoded, 1, &BTreeSet::new()).unwrap();
        }
        let old = room.flows().find(|flow| flow.receiver == id(4)).unwrap();
        for relay in [id(2), id(3)] {
            room.set_relay_capacity(endpoints[&relay].member, relay, Some(0)).unwrap();
        }
        room.reconcile_with_pairs(&endpoints, 2, &pairs);
        let replacement = room.flows().find(|flow| flow.receiver == id(4)).unwrap();
        assert_eq!(replacement.sender, id(3), "a source uses the room default even with a personal relay override of zero");
        assert!(replacement.selected && replacement.proof.is_none());
        assert!(!room.flows().any(|flow| flow.id == old.id || flow.sender == id(2)));
        assert!(room.subscriptions(id(4)).contains(&id(10)));
    }

    #[test]
    fn publishing_voice_and_watch_bytes_uses_the_source_fanout() {
        use crate::wire::{WatchByteSource, WatchFormat, WatchMode, WatchPlayback, WatchSource, WatchTimeline};
        let id = Uuid::from_u128;
        let (existing, endpoints) = screen_room();
        let mut room = RoomRuntime::new(existing.policy);
        room.set_default_relay_capacity(Some(2));
        let source = id(1);
        let owner = endpoints[&source].member;
        let watch = id(10);
        let voice = id(20);
        let listeners = [id(2), id(3)];
        for session in [source, listeners[0], listeners[1]] {
            room.set_voice(endpoints[&session].member, session, true, false, false).unwrap();
        }
        room.publish(owner, source, voice, Kind::Voice, None, None, None).unwrap();
        room.start_watch(owner, source, watch, None,
            WatchSource::Media { url: "https://example.com/movie.mp4".into() },
            WatchPlayback { timeline: WatchTimeline::Media, position: 0., paused: true, buffering: false, rate: 1., anchor_time: 0 },
            Some(WatchByteSource { session_id: source, resource_id: id(11), format: WatchFormat::File }),
            &endpoints,
            None,
        ).unwrap();
        for session in listeners {
            room.join_watch(endpoints[&session].member, session, watch, Some(WatchMode::Peer)).unwrap();
        }
        let pairs = confirmed_pairs(&[(1, 2), (1, 3)]);
        for limit in [Some(1), Some(0), None] {
            room.set_relay_capacity(owner, source, limit).unwrap();
            room.reconcile_with_pairs(&endpoints, 1, &pairs);
            assert_eq!(room.flows().filter(|flow| flow.publication_id == voice && flow.sender == source).count(), 2);
            assert_eq!(room.watch_byte_plans(source)[0].downstream, listeners);
        }
    }

    #[test]
    fn zero_relay_limit_retires_the_branch_immediately_but_allows_own_voice() {
        let id = Uuid::from_u128;
        let (mut room, endpoints) = screen_room();
        let pairs = screen_room_pairs();
        for flow in room.flows().collect::<Vec<_>>() {
            room.flow_state(
                flow.id,
                flow.receiver,
                flow.sender,
                FlowState::Decoded,
                1,
                &BTreeSet::new(),
            )
            .unwrap();
        }
        room.set_default_relay_capacity(Some(1));
        for endpoint in [id(2), id(3), id(4)] {
            room.set_relay_capacity(endpoints[&endpoint].member, endpoint, Some(0))
                .unwrap();
        }
        room.set_voice(endpoints[&id(2)].member, id(2), true, false, false)
            .unwrap();
        room.set_voice(endpoints[&id(1)].member, id(1), true, false, false)
            .unwrap();
        room.publish(
            endpoints[&id(2)].member,
            id(2),
            id(20),
            Kind::Voice,
            None,
            None,
            None,
        )
        .unwrap();
        room.reconcile_with_pairs(&endpoints, 10, &pairs);

        assert!(
            room.flows()
                .any(|flow| flow.publication_id == id(20) && flow.sender == id(2)),
            "zero rejects relaying others, not originating voice"
        );
        assert!(!room
            .flows()
            .any(|flow| flow.publication_id == id(10) && flow.sender == id(2)));
        assert_eq!(
            room.snapshot(endpoints[&id(2)].member, id(2))
                .unwrap()
                .room
                .relay_override,
            Some(0)
        );
    }

    fn service_screen_budget(readable: bool) {
        use crate::forwarding::ForwardingBudget;
        use crate::wire::{FlowBinding, PairInfo};
        let id = Uuid::from_u128;
        let (room, endpoints) = screen_room();
        let service = id(2);
        let view = room.snapshot(endpoints[&service].member, service).unwrap();
        let mut raw = crate::channel::Channel::new("owner".into(), vec![]).snapshot(service);
        if readable {
            let mut room = view.room;
            room.relay_capacity = Some(1);
            raw.channel.rooms.push(room);
        }
        raw.publications = view.publications;
        raw.pairs = (1..=3).map(|n| PairInfo {
            id: id(20 + n), peer_id: id(40 + n), udp_preparation: None,
            can_receive_large_h264: false,
            can_receive_video_layers: false, rooms: vec!["friends".into()], incoming: vec![],
            outgoing: vec![FlowBinding { id: id(30 + n), publication_id: id(10),
                input_flow_id: Some(id(11)), selected: true, presentation: false }],
        }).collect();
        for (limit, expected) in [(None, 2), (Some(3), 3)] {
            let mut budget = ForwardingBudget::new(true);
            let mut projected = raw.clone();
            assert!(budget.apply(limit, &mut projected).is_empty());
            assert_eq!(projected.pairs.iter().map(|p| p.outgoing.len()).sum::<usize>(), expected);
            assert_eq!(budget.pending_screen_copy().map(|p| p.flow_id), limit.is_none().then(|| id(33)));
        }
    }

    #[test]
    fn service_screen_auto_uses_its_own_allowance_in_a_manual_room() {
        service_screen_budget(true);
    }

    #[test]
    fn service_screen_auto_applies_with_only_a_transit_publication() {
        service_screen_budget(false);
    }

    #[test]
    fn auto_screen_capacity_counts_own_and_forwarded_copies_across_rooms() {
        use crate::forwarding::ForwardingBudget;
        use crate::wire::{FlowBinding, PairInfo};
        let id = Uuid::from_u128;
        let (room, endpoints) = screen_room();
        let sender = id(3);
        let view = room.snapshot(endpoints[&sender].member, sender).unwrap();
        let mut raw = crate::channel::Channel::new("owner".into(), vec![]).snapshot(sender);
        raw.channel.rooms.push(view.room.clone());
        let mut other = view.room;
        other.id = "other".into();
        raw.channel.rooms.push(other);
        let own = view.publications.into_iter().find(|p| p.id == id(10)).unwrap();
        let mut relay = own.clone();
        relay.id = id(11);
        relay.session_id = id(2);
        relay.room_id = "other".into();
        raw.publications = vec![own, relay];
        let flow = |n, publication, input| FlowBinding {
            id: id(n), publication_id: id(publication), input_flow_id: input,
            selected: true, presentation: false,
        };
        // One physical connection carries a local screen and a forwarded screen.
        raw.pairs = vec![
            PairInfo { id: id(30), peer_id: id(4), udp_preparation: None, can_receive_large_h264: false, can_receive_video_layers: false,
                rooms: vec!["friends".into(),"other".into()], incoming: vec![],
                outgoing: vec![flow(20, 10, None), flow(21, 11, Some(id(40)))] },
            PairInfo { id: id(31), peer_id: id(5), udp_preparation: None, can_receive_large_h264: false, can_receive_video_layers: false,
                rooms: vec!["friends".into()], incoming: vec![], outgoing: vec![flow(22, 10, None)] },
            PairInfo { id: id(32), peer_id: id(6), udp_preparation: None, can_receive_large_h264: false, can_receive_video_layers: false,
                rooms: vec!["friends".into()], incoming: vec![], outgoing: vec![flow(23, 10, None)] },
        ];
        let mut budget = ForwardingBudget::default();
        let apply = |budget: &mut ForwardingBudget, raw: &crate::wire::Snapshot| {
            let mut projected = raw.clone();
            assert!(budget.apply(None, &mut projected).is_empty());
            projected.pairs.iter().map(|p| p.outgoing.len()).sum::<usize>()
        };
        assert_eq!(apply(&mut budget, &raw), 2);
        let third = budget.pending_screen_copy().unwrap();
        assert_eq!(third.flow_id, id(22));
        assert!(budget.resolve_screen_copy(third, true));
        assert_eq!(apply(&mut budget, &raw), 3);
        let fourth = budget.pending_screen_copy().unwrap();
        assert_eq!(fourth.flow_id, id(23));
        assert_eq!(fourth.previous_flow_id, Some(third.flow_id));
        assert!(!budget.resolve_screen_copy(third, true));
        let mut withdrawn = raw.clone();
        withdrawn.pairs.retain(|pair| pair.id != third.pair_id);
        assert!(budget.resolve_screen_copy(fourth, false));
        assert_eq!(apply(&mut budget, &withdrawn), 2);
        let refreshed = budget.pending_screen_copy().unwrap();
        assert_eq!(refreshed.flow_id, fourth.flow_id);
        assert_eq!(refreshed.previous_flow_id, None);
        assert!(!budget.resolve_screen_copy(fourth, true));
        assert!(budget.resolve_screen_copy(refreshed, true));
        assert_eq!(apply(&mut budget, &withdrawn), 3);
        raw.publications[0].screen.as_mut().unwrap().direct_limit = Some(4);
        assert_eq!(apply(&mut budget, &raw), 4);
        assert!(budget.pending_screen_copy().is_none());
    }

    /// What one sender's forwarding budget is given: the room as that sender sees it, a pair per receiver.
    fn sender_snapshot(room: &RoomRuntime, endpoints: &BTreeMap<Uuid, Endpoint>, source: Uuid) -> crate::wire::Snapshot {
        use crate::wire::{FlowBinding, PairInfo};
        let view = room.snapshot(endpoints[&source].member, source).unwrap();
        let mut snapshot = crate::channel::Channel::new("owner".into(), vec![]).snapshot(source);
        snapshot.channel.rooms.push(view.room);
        snapshot.publications = view.publications;
        snapshot.pairs = room.flows().filter(|f| f.sender == source).map(|f| PairInfo {
            id: f.receiver, peer_id: f.receiver, udp_preparation: None,
            can_receive_large_h264: false,
            can_receive_video_layers: false, rooms: vec!["friends".into()], incoming: vec![],
            outgoing: vec![FlowBinding { id: f.id, publication_id: f.publication_id,
                input_flow_id: f.input_flow_id, selected: f.selected, presentation: f.presentation }],
        }).collect();
        snapshot
    }

    struct WaitingScreen {
        room: RoomRuntime,
        endpoints: BTreeMap<Uuid, Endpoint>,
        pairs: BTreeSet<(Uuid, Uuid)>,
        source: Uuid,
        live: Vec<(Uuid, Uuid)>,
        budget: crate::forwarding::ForwardingBudget,
        pending: crate::forwarding::PendingScreenCopy,
    }

    fn waiting_screen() -> WaitingScreen {
        use crate::forwarding::ForwardingBudget;
        let id = Uuid::from_u128;
        let (mut room, endpoints) = screen_room();
        let source = id(3);
        let publication = id(10);
        for receiver in [id(1), id(2)] {
            room.subscribe(endpoints[&receiver].member, receiver, publication, true).unwrap();
        }
        room.publications.get_mut(&publication).unwrap().reset_routes();
        let pairs = confirmed_pairs(&[(1, 3), (2, 3), (3, 4)]);
        let snapshot = |room: &RoomRuntime| sender_snapshot(room, &endpoints, source);
        room.reconcile_with_pairs(&endpoints, 1, &pairs);
        let mut budget = ForwardingBudget::default();
        let mut projected = snapshot(&room);
        assert!(budget.apply(None, &mut projected).is_empty());
        let live: Vec<_> = projected.pairs.iter().flat_map(|pair| pair.outgoing.iter().map(|f| (pair.peer_id, f.id))).collect();
        assert_eq!(live.len(), 2);
        for &(viewer, flow) in &live {
            room.flow_state(flow, viewer, source, FlowState::Decoded, 1, &BTreeSet::new()).unwrap();
        }
        let pending = budget.pending_screen_copy().unwrap();
        assert!(budget.resolve_screen_copy(pending, false));
        let commands = budget.apply(None, &mut snapshot(&room));
        assert!(matches!(commands.as_slice(), [Command::FlowState { state: FlowState::CapacityUnavailable, .. }]));
        room.flow_state(pending.flow_id, pending.pair_id, source, FlowState::CapacityUnavailable, 2, &BTreeSet::new()).unwrap();
        WaitingScreen { room, endpoints, pairs, source, live, budget, pending }
    }

    const FIRST_COPY_AT: u64 = 2 + crate::publication::FIRST_COPY_RETRY_MS;
    const ORIGINAL_REPAIR_AT: u64 = 2 + REQUIRED_REPAIR_MS;

    fn direct_only_wait() -> WaitingScreen {
        let mut star = waiting_screen();
        for viewer in [1, 2, 4].map(Uuid::from_u128) {
            star.room.set_relay_capacity(star.endpoints[&viewer].member, viewer, Some(0)).unwrap();
        }
        star.reconcile(2);
        assert_eq!(star.room.next_route_deadline(), Some(FIRST_COPY_AT));
        star
    }

    impl WaitingScreen {
        fn reconcile(&mut self, now: u64) {
            self.room.reconcile_with_pairs(&self.endpoints, now, &self.pairs);
        }

        fn waiting_flow(&self) -> Option<Flow> {
            self.room.flows().find(|f| f.publication_id == self.pending.publication_id && f.receiver == self.pending.pair_id)
        }

        fn assert_live(&self) {
            for &(peer, flow) in &self.live {
                assert!(self.room.flows().any(|f| f.receiver == peer && f.id == flow && f.proof == Some(FlowState::Decoded)));
            }
        }
    }

    #[test]
    fn manual_screen_capacity_retries_the_refused_copy_before_repair() {
        for direct in [true, false] {
            let mut star = direct_only_wait();
            let screen = star.pending.publication_id;
            star.room.set_relay_capacity(star.endpoints[&star.source].member, star.source, Some(3)).unwrap();
            star.reconcile(3);
            assert!(star.waiting_flow().is_none(), "personal contribution excludes the origin");
            if direct {
                star.room.set_screen_direct_limit(star.source, screen, Some(3)).unwrap();
            } else {
                star.room.set_default_relay_capacity(Some(3));
            }
            star.reconcile(4);
            assert_eq!(star.waiting_flow().unwrap().sender, star.source);
            star.assert_live();
            let mut snapshot = sender_snapshot(&star.room, &star.endpoints, star.source);
            assert!(star.budget.apply(None, &mut snapshot).is_empty());
            assert!(star.budget.pending_screen_copy().is_none());
            assert_eq!(snapshot.pairs.iter().map(|p| p.outgoing.len()).sum::<usize>(), 3);
        }
    }

    #[test]
    fn removing_a_screen_override_retries_only_if_the_effective_policy_allows_it() {
        for (direct, inherited, retry) in [
            (false, None, true),
            (true, None, true),
            (true, Some(4), true),
            (true, Some(3), false),
            (true, Some(2), false),
        ] {
            let mut star = direct_only_wait();
            let screen = star.pending.publication_id;
            if direct {
                star.room.set_default_relay_capacity(inherited);
                star.room.set_screen_direct_limit(star.source, screen, Some(3)).unwrap();
            } else {
                star.room.set_default_relay_capacity(Some(3));
            }
            star.reconcile(3);
            let refused = star.waiting_flow().unwrap();
            star.room.flow_state(refused.id, refused.receiver, refused.sender, FlowState::CapacityUnavailable, 4, &BTreeSet::new()).unwrap();
            star.reconcile(4);
            assert!(star.waiting_flow().is_none());
            if direct {
                star.room.set_screen_direct_limit(star.source, screen, None).unwrap();
            } else {
                star.room.set_default_relay_capacity(None);
            }
            star.reconcile(5);
            star.assert_live();
            assert_eq!(star.waiting_flow().is_some(), retry, "direct={direct}, inherited={inherited:?}");
            if retry && inherited.is_none() {
                let mut projected = sender_snapshot(&star.room, &star.endpoints, star.source);
                assert!(star.budget.apply(None, &mut projected).is_empty());
                assert_eq!(star.budget.pending_screen_copy().unwrap().flow_id, star.waiting_flow().unwrap().id);
            }
        }
    }

    #[test]
    fn first_copy_retry_retires_on_unsubscribe_or_source_transfer() {
        let mut star = direct_only_wait();
        let viewer = star.pending.pair_id;
        let publication = star.pending.publication_id;
        let mut moved = star.room.publications[&publication].clone();
        moved.transfer_source(Uuid::from_u128(99));
        assert!(moved.deadline().is_none());

        star.room.subscribe(star.endpoints[&viewer].member, viewer, publication, false).unwrap();
        assert_ne!(star.room.next_route_deadline(), Some(FIRST_COPY_AT));
        star.reconcile(FIRST_COPY_AT);
        assert!(star.waiting_flow().is_none());
        assert!(star.room.next_route_deadline().is_none());
    }

    #[test]
    fn another_capacity_wait_keeps_the_original_repair() {
        let mut star = direct_only_wait();
        let (peer, flow) = star.live[0];
        star.room.flow_state(flow, peer, star.source, FlowState::CapacityUnavailable, FIRST_COPY_AT - 1, &BTreeSet::new()).unwrap();
        star.reconcile(FIRST_COPY_AT);
        assert!(star.waiting_flow().is_none());
        assert_eq!(star.room.next_route_deadline(), Some(ORIGINAL_REPAIR_AT));
    }

    #[test]
    fn linked_budget_outside_the_publication_cancels_the_early_wake() {
        let mut star = direct_only_wait();
        let spare = Uuid::from_u128(5);
        let mut endpoint = star.endpoints[&star.live[0].0].clone();
        endpoint.linked_forwarding_limit = Some(crate::identity::LinkedForwardingLimit { owner: spare, limit: None });
        star.endpoints.insert(spare, endpoint);
        star.reconcile(FIRST_COPY_AT - 1);
        assert_eq!(star.room.next_route_deadline(), Some(ORIGINAL_REPAIR_AT));
        star.reconcile(FIRST_COPY_AT);
        assert!(star.waiting_flow().is_none());
    }

    #[test]
    fn first_copy_retry_distinguishes_a_hosted_writer_from_a_service_relay() {
        let mut star = direct_only_wait();
        let spare = Uuid::from_u128(5);
        star.endpoints.insert(spare, star.endpoints[&star.live[0].0].clone());
        star.room.set_writer(spare, crate::wire::HostingMode::Hosted);
        let mut hosted = star.room.clone();
        hosted.reconcile_with_pairs(&star.endpoints, FIRST_COPY_AT, &star.pairs);
        assert!(hosted.flows().any(|f| f.publication_id == star.pending.publication_id
            && f.receiver == star.pending.pair_id && f.sender == star.source));

        star.room.set_service_relay_preference(true);
        star.room.transit_policy = ALL_KINDS;
        star.room.service_endpoint(Some(crate::host::ServiceEndpoint { session_id: spare, connection_id: Uuid::from_u128(15) }),
            &star.endpoints, FIRST_COPY_AT, &star.pairs);
        star.reconcile(FIRST_COPY_AT);
        assert!(star.waiting_flow().is_none_or(|f| f.sender != star.source));
    }

    #[test]
    fn available_viewer_relay_prevents_an_early_direct_copy() {
        let mut star = direct_only_wait();
        let peer = star.live[0].0;
        star.room.set_relay_capacity(star.endpoints[&peer].member, peer, Some(1)).unwrap();
        star.reconcile(FIRST_COPY_AT);
        assert!(star.waiting_flow().is_none_or(|f| f.sender != star.source));
    }

    #[test]
    fn failed_early_measurement_preserves_the_original_deadline_once() {
        let mut star = direct_only_wait();
        star.reconcile(FIRST_COPY_AT);
        let replacement = star.waiting_flow().unwrap();
        assert_eq!(star.room.flow_state(star.pending.flow_id, star.pending.pair_id, star.source,
            FlowState::CapacityUnavailable, FIRST_COPY_AT, &BTreeSet::new()), Err("unassigned_flow"));
        assert_eq!(star.waiting_flow().unwrap().id, replacement.id);
        let denied = FIRST_COPY_AT + crate::publication::FIRST_COPY_RETRY_MS;
        star.room.flow_state(replacement.id, replacement.receiver, star.source, FlowState::CapacityUnavailable,
            denied, &BTreeSet::new()).unwrap();
        star.reconcile(denied);
        star.assert_live();
        assert_eq!(star.room.next_route_deadline(), Some(ORIGINAL_REPAIR_AT));
        star.reconcile(ORIGINAL_REPAIR_AT - 1);
        assert!(star.waiting_flow().is_none());
        star.reconcile(ORIGINAL_REPAIR_AT);
        let recovered = star.waiting_flow().unwrap();
        assert_ne!(recovered.id, replacement.id);
        star.room.flow_state(recovered.id, recovered.receiver, star.source, FlowState::CapacityUnavailable,
            ORIGINAL_REPAIR_AT + 1, &BTreeSet::new()).unwrap();
        star.reconcile(ORIGINAL_REPAIR_AT + 1);
        assert_eq!(star.room.next_route_deadline(), Some(ORIGINAL_REPAIR_AT + 1 + REQUIRED_REPAIR_MS));
    }

    #[test]
    fn early_copy_requires_fresh_capacity_without_consuming_another_repair() {
        let mut star = direct_only_wait();
        star.reconcile(FIRST_COPY_AT - 1);
        assert!(star.waiting_flow().is_none());
        let mut gate = crate::forwarding::ForwardingBudget::default();
        let snapshot = |s: &WaitingScreen| sender_snapshot(&s.room, &s.endpoints, s.source);
        assert!(gate.apply(None, &mut snapshot(&star)).is_empty());
        assert!(gate.pending_screen_copy().is_none());
        star.reconcile(FIRST_COPY_AT);
        let fresh = star.waiting_flow().unwrap();
        assert_ne!(fresh.id, star.pending.flow_id);
        assert!(gate.apply(None, &mut snapshot(&star)).is_empty());
        let check = gate.pending_screen_copy().unwrap();
        assert_eq!(check.flow_id, fresh.id);
        assert!(gate.resolve_screen_copy(check, false));
        assert!(matches!(gate.apply(None, &mut snapshot(&star)).as_slice(),
            [Command::FlowState { state: FlowState::CapacityUnavailable, .. }]));
        star.assert_live();
        star.room.flow_state(fresh.id, fresh.receiver, star.source, FlowState::CapacityUnavailable, FIRST_COPY_AT + 1, &BTreeSet::new()).unwrap();
        star.reconcile(FIRST_COPY_AT + 1);
        assert!(star.waiting_flow().is_none());
        assert_eq!(star.room.next_route_deadline(), Some(ORIGINAL_REPAIR_AT));

        let (peer, flow) = star.live[0];
        star.room.flow_state(flow, peer, star.source, FlowState::Failed, FIRST_COPY_AT + 2, &BTreeSet::new()).unwrap();
        star.reconcile(FIRST_COPY_AT + 2);
        let unrelated = star.room.repair_at.unwrap();
        assert!(unrelated > ORIGINAL_REPAIR_AT);
        star.reconcile(ORIGINAL_REPAIR_AT);
        assert!(star.waiting_flow().is_some());
        assert!(!star.room.flows().any(|f| f.publication_id == star.pending.publication_id && f.receiver == peer));
        assert_eq!(star.room.repair_at, Some(unrelated));
    }

    #[test]
    fn auto_screen_capacity_retries_a_waiting_watch_without_releasing_a_slot() {
        use crate::wire::WaitingReason;
        let WaitingScreen { mut room, endpoints, pairs, source, live, mut budget, pending } = waiting_screen();
        let publication = pending.publication_id;
        let snapshot = |room: &RoomRuntime| sender_snapshot(room, &endpoints, source);
        room.reconcile_with_pairs(&endpoints, 2, &pairs);
        let audience = |room: &RoomRuntime| room.snapshot(endpoints[&source].member, source).unwrap().publications
            .into_iter().find(|p| p.id == publication).unwrap().audience.into_iter().find(|a| a.session_id == pending.pair_id).unwrap();
        assert_eq!(audience(&room).state, AudienceState::Preparing);
        assert_eq!(audience(&room).waiting_reason, Some(WaitingReason::Capacity));
        let deadline = room.next_route_deadline().unwrap();
        room.reconcile_with_pairs(&endpoints, deadline - 1, &pairs);
        budget.apply(None, &mut snapshot(&room));
        assert!(budget.pending_screen_copy().is_none());
        room.reconcile_with_pairs(&endpoints, deadline, &pairs);
        budget.apply(None, &mut snapshot(&room));
        let retry = budget.pending_screen_copy().unwrap();
        assert_eq!(retry.pair_id, pending.pair_id);
        assert_ne!(retry.flow_id, pending.flow_id);
        assert!(!budget.resolve_screen_copy(pending, true));
        assert!(budget.resolve_screen_copy(retry, true));
        let mut admitted = snapshot(&room);
        assert!(budget.apply(None, &mut admitted).is_empty());
        assert_eq!(admitted.pairs.iter().map(|pair| pair.outgoing.len()).sum::<usize>(), 3);
        for (peer, flow) in live {
            assert!(room.flows().any(|f| f.receiver == peer && f.id == flow && f.proof == Some(FlowState::Decoded)));
        }
        // A repaired generation which never proves playback ends as Failed,
        // with no reason left over from the sender's earlier capacity refusal.
        let mut expired = room.clone();
        let expires = expired.publications[&publication].deadline().unwrap();
        assert!(expired.expire_media(expires));
        assert_eq!(audience(&expired).state, AudienceState::Failed);
        assert_eq!(audience(&expired).waiting_reason, None);
        room.flow_state(retry.flow_id, retry.pair_id, source, FlowState::Decoded, deadline, &BTreeSet::new()).unwrap();
        assert_eq!(audience(&room).state, AudienceState::Active);
        assert_eq!(audience(&room).waiting_reason, None);
    }

    #[test]
    fn auto_screen_capacity_checks_a_paused_screen_once_it_resumes() {
        use crate::forwarding::ForwardingBudget;
        let id = Uuid::from_u128;
        let (mut room, endpoints) = screen_room();
        let (source, publication) = (id(3), id(10));
        for receiver in [id(1), id(2)] {
            room.subscribe(endpoints[&receiver].member, receiver, publication, true).unwrap();
        }
        room.publications.get_mut(&publication).unwrap().reset_routes();
        room.reconcile_with_pairs(&endpoints, 1, &confirmed_pairs(&[(1, 3), (2, 3), (3, 4)]));
        let snapshot = |room: &RoomRuntime| sender_snapshot(room, &endpoints, source);
        let mut budget = ForwardingBudget::default();
        assert!(budget.apply(None, &mut snapshot(&room)).is_empty());
        let pending = budget.pending_screen_copy().unwrap();
        room.set_paused(source, publication, true).unwrap();
        // The check in flight finds nothing sent. Its answer is no reading of capacity.
        assert!(budget.resolve_screen_copy(pending, false));
        assert!(budget.apply(None, &mut snapshot(&room)).is_empty());
        assert!(budget.pending_screen_copy().is_none());
        room.set_paused(source, publication, false).unwrap();
        assert!(budget.apply(None, &mut snapshot(&room)).is_empty());
        assert_eq!(budget.pending_screen_copy(), Some(pending));
        assert!(budget.resolve_screen_copy(pending, true));
        let mut admitted = snapshot(&room);
        assert!(budget.apply(None, &mut admitted).is_empty());
        assert_eq!(admitted.pairs.iter().map(|pair| pair.outgoing.len()).sum::<usize>(), 3);
    }

    #[test]
    fn explicit_video_failure_stays_on_the_selected_branch_without_network_repair() {
        use crate::wire::WaitingReason;
        let id = Uuid::from_u128;
        let (mut room, endpoints) = screen_room();
        let pairs = screen_room_pairs();
        for receiver in [id(1), id(2)] {
            room.subscribe(endpoints[&receiver].member, receiver, id(10), true).unwrap();
        }
        room.publish(endpoints[&id(3)].member, id(3), id(11), Kind::Voice, None, None, None).unwrap();
        room.reconcile_with_pairs(&endpoints, 1, &pairs);
        let audience = |room: &RoomRuntime, session| {
            room.snapshot(endpoints[&session].member, session).unwrap().publications.into_iter()
                .find(|p| p.id == id(10)).unwrap().audience.into_iter().find(|a| a.session_id == session).unwrap()
        };
        let incoming = |room: &RoomRuntime, session| room.flows()
            .find(|f| f.selected && f.publication_id == id(10) && f.receiver == session).unwrap();
        let blocked = incoming(&room, id(2));
        let child = incoming(&room, id(4));
        let sibling = incoming(&room, id(1));
        let voice = room.flows().find(|f| f.publication_id == id(11)).unwrap();
        let report = |room: &mut RoomRuntime, f: &Flow, state| {
            room.flow_state(f.id, f.receiver, f.sender, state, 2, &BTreeSet::new()).unwrap()
        };
        assert!(!report(&mut room, &voice, FlowState::VideoUnavailable));
        assert!(report(&mut room, &sibling, FlowState::Decoded));
        assert!(report(&mut room, &blocked, FlowState::CodecUnsupportedHevc));
        assert!(!report(&mut room, &blocked, FlowState::CodecUnsupportedHevc));
        assert!(!report(&mut room, &blocked, FlowState::Forwardable));
        assert!(!report(&mut room, &child, FlowState::Failed));
        for now in [3, 30_000, 60_000] {
            room.reconcile_with_pairs(&endpoints, now, &pairs);
            for flow in [&blocked, &child] {
                assert_eq!(incoming(&room, flow.receiver).id, flow.id);
                let row = audience(&room, flow.receiver);
                assert_eq!(row.state, AudienceState::Failed);
                let reason = if flow.id == blocked.id { "codec_unsupported_hevc" } else { "video_unavailable" };
                assert_eq!(row.waiting_reason, Some(WaitingReason::Other(reason.into())));
            }
            assert_eq!(audience(&room, sibling.receiver).state, AudienceState::Active);
            assert!(room.flows().any(|f| f.id == voice.id));
            assert_eq!(room.next_route_deadline(), None);
        }
        assert!(report(&mut room, &blocked, FlowState::Decoded));
        assert_eq!(audience(&room, blocked.receiver).state, AudienceState::Active);
        assert_eq!(audience(&room, child.receiver).state, AudienceState::Preparing);
        assert!(report(&mut room, &child, FlowState::Decoded));
        assert_eq!(audience(&room, child.receiver).waiting_reason, None);
        assert!(report(&mut room, &child, FlowState::VideoUnavailable));
        room.subscribe(endpoints[&id(4)].member, id(4), id(10), false).unwrap();
        room.reconcile_with_pairs(&endpoints, 60_001, &pairs);
        room.subscribe(endpoints[&id(4)].member, id(4), id(10), true).unwrap();
        room.reconcile_with_pairs(&endpoints, 60_002, &pairs);
        assert_ne!(incoming(&room, id(4)).id, child.id);
        assert_eq!(audience(&room, id(4)).state, AudienceState::Preparing);
        assert_eq!(audience(&room, id(4)).waiting_reason, None);
        assert_eq!(room.flow_state(child.id, child.receiver, child.sender, FlowState::VideoUnavailable,
            60_003, &BTreeSet::new()), Err("unassigned_flow"));
    }

    #[test]
    fn a_refused_transit_input_waits_for_proof_or_loses_its_selected_path() {
        let [sender, relay, source, viewer, publication] = [1, 2, 3, 4, 10].map(Uuid::from_u128);
        let (mut room, mut endpoints) = screen_room();
        let selected = |room: &RoomRuntime, receiver| room.flows()
            .find(|f| f.publication_id == publication && f.selected && f.receiver == receiver).unwrap();
        let input = selected(&room, relay);
        let leaf = selected(&room, viewer);
        assert_eq!((input.sender, leaf.sender), (sender, relay));
        let report = |room: &mut RoomRuntime, flow: &Flow, state, now| {
            room.flow_state(flow.id, flow.receiver, flow.sender, state, now, &BTreeSet::new())
        };
        assert!(report(&mut room, &input, FlowState::VideoUnavailable, 1).unwrap());
        assert!(!report(&mut room, &leaf, FlowState::Decoded, 2).unwrap());
        let mut recovered = room.clone();
        assert!(report(&mut recovered, &input, FlowState::Forwardable, 3).unwrap());
        assert!(report(&mut recovered, &leaf, FlowState::Decoded, 4).unwrap());
        assert!(recovered.publications[&publication].has_decoded_lease(viewer));

        // A new confirmed pair alone is not a delivery proof or a failed old pair.
        let mut pairs = screen_room_pairs();
        pairs.insert((source, viewer));
        room.reconcile_with_pairs(&endpoints, 5, &pairs);
        assert_eq!(selected(&room, viewer).id, leaf.id);
        assert_eq!(room.publications[&publication].video_failure(viewer), Some("video_unavailable"));
        assert!(!room.flows().any(|f| f.publication_id == publication && !f.selected));

        endpoints.remove(&relay);
        pairs.retain(|&(a, b)| a != relay && b != relay);
        room.reconcile_with_pairs(&endpoints, 6, &pairs);
        let fresh = selected(&room, viewer);
        assert_eq!(fresh.sender, source);
        assert_ne!(fresh.id, leaf.id);
        assert_eq!(room.publications[&publication].video_failure(viewer), None);
        assert_eq!(report(&mut room, &input, FlowState::Forwardable, 7), Err("unassigned_flow"));
        assert!(report(&mut room, &fresh, FlowState::Decoded, 8).unwrap());
    }

    #[test]
    fn resubscribing_a_leaf_retires_only_an_exclusive_failed_input() {
        let [relay, viewer, publication] = [2, 4, 10].map(Uuid::from_u128);
        for shared in [false, true] {
            let (mut room, endpoints) = screen_room();
            let pairs = screen_room_pairs();
            if shared {
                room.subscribe(endpoints[&relay].member, relay, publication, true).unwrap();
                room.reconcile_with_pairs(&endpoints, 1, &pairs);
            }
            let input = |room: &RoomRuntime| room.flows()
                .find(|f| f.publication_id == publication && f.selected && f.receiver == relay).unwrap();
            let old = input(&room);
            assert!(room.flow_state(old.id, relay, old.sender, FlowState::VideoUnavailable, 2, &BTreeSet::new()).unwrap());
            for (now, enabled) in [(3, false), (4, true)] {
                room.subscribe(endpoints[&viewer].member, viewer, publication, enabled).unwrap();
                room.reconcile_with_pairs(&endpoints, now, &pairs);
            }
            assert_eq!(input(&room).id == old.id, shared);
            assert_eq!(room.publications[&publication].video_failure(viewer), shared.then_some("video_unavailable"));
        }
    }

    #[test]
    fn failed_picture_delivery_follows_the_watch_until_current_decoded_proof() {
        let id = Uuid::from_u128;
        let (mut room, endpoints) = screen_room();
        let mut pairs = screen_room_pairs();
        for receiver in [id(1), id(2)] {
            room.subscribe(endpoints[&receiver].member, receiver, id(10), true)
                .unwrap();
        }
        room.reconcile_with_pairs(&endpoints, 0, &pairs);
        let failed = room.flows().find(|flow| flow.receiver == id(2)).unwrap();
        let sibling = room.flows().find(|flow| flow.receiver == id(1)).unwrap();
        // Screens whose delivery failed, as the receiver's own audience entry in its own snapshot.
        let failures = |room: &RoomRuntime, receiver| {
            let own = PublicationAudience {
                controlling: false,
                waiting_reason: None,
                session_id: receiver,
                helper_session_id: None,
                state: AudienceState::Failed,
            };
            let ids: Vec<_> = room
                .snapshot(endpoints[&receiver].member, receiver)
                .unwrap()
                .publications
                .into_iter()
                .filter(|publication| publication.audience.contains(&own))
                .map(|publication| publication.id)
                .collect();
            serde_json::json!(ids)
        };
        // An explicit failure supersedes a previous capacity refusal for
        // the whole retried branch, including its still-waiting child.
        let mut refused = room.clone();
        refused.flow_state(failed.id, failed.receiver, failed.sender,
            FlowState::CapacityUnavailable, 0, &BTreeSet::new()).unwrap();
        refused.forwarding_available(failed.sender, Some(crate::forwarding::ForwardingKind::Screen));
        refused.reconcile_with_pairs(&endpoints, 0, &pairs);
        let retry = refused.flows().find(|flow| flow.receiver == id(2)).unwrap();
        refused.flow_state(retry.id, retry.receiver, retry.sender,
            FlowState::Failed, 1, &BTreeSet::new()).unwrap();
        assert_eq!(failures(&refused, id(2)), serde_json::json!([id(10)]));
        assert_eq!(failures(&refused, id(4)), serde_json::json!([id(10)]));
        assert_eq!(failures(&refused, id(1)), serde_json::json!([]));
        room.flow_state(
            failed.id,
            failed.receiver,
            failed.sender,
            FlowState::Failed,
            1,
            &BTreeSet::new(),
        )
        .unwrap();
        pairs.insert((id(2), id(3)));
        room.reconcile_with_pairs(&endpoints, 1, &pairs);
        assert_eq!(failures(&room, id(2)), serde_json::json!([id(10)]));
        assert_eq!(failures(&room, id(4)), serde_json::json!([id(10)]));
        assert_eq!(failures(&room, id(1)), serde_json::json!([]));
        assert!(room.flows().any(|flow| flow.id == sibling.id));
        assert_eq!(
            room.flow_state(
                failed.id,
                failed.receiver,
                failed.sender,
                FlowState::Decoded,
                2,
                &BTreeSet::new()
            ),
            Err("unassigned_flow")
        );
        // Exhaust the alternative too, then let the existing room wake reopen
        // failed choices without erasing the watching page's last result.
        let alternative = room.flows().find(|flow| flow.receiver == id(2)).unwrap();
        room.flow_state(
            alternative.id,
            alternative.receiver,
            alternative.sender,
            FlowState::Failed,
            2,
            &BTreeSet::new(),
        )
        .unwrap();
        room.reconcile_with_pairs(&endpoints, 2, &pairs);
        assert_eq!(room.next_route_deadline(), Some(5_002));
        room.reconcile_with_pairs(&endpoints, 5_001, &pairs);
        assert!(!room.flows().any(|flow| flow.receiver == id(2)));
        room.reconcile_with_pairs(&endpoints, 5_002, &pairs);
        assert_eq!(failures(&room, id(4)), serde_json::json!([id(10)]));
        let restored = room.flows().find(|flow| flow.receiver == id(2)).unwrap();
        room.flow_state(
            restored.id,
            restored.receiver,
            restored.sender,
            FlowState::Forwardable,
            5_002,
            &BTreeSet::new(),
        )
        .unwrap();
        assert_eq!(failures(&room, id(2)), serde_json::json!([id(10)]));
        room.flow_state(
            restored.id,
            restored.receiver,
            restored.sender,
            FlowState::Decoded,
            5_003,
            &BTreeSet::new(),
        )
        .unwrap();
        assert_eq!(failures(&room, id(2)), serde_json::json!([]));
        assert_eq!(failures(&room, id(4)), serde_json::json!([id(10)]));
        assert_eq!(
            room.flow_state(
                failed.id,
                failed.receiver,
                failed.sender,
                FlowState::Failed,
                5_003,
                &BTreeSet::new()
            ),
            Err("unassigned_flow")
        );
        assert_eq!(failures(&room, id(2)), serde_json::json!([]));
        room.reconcile_with_pairs(&endpoints, 5_003, &pairs);
        let child = room
            .flows()
            .find(|flow| flow.receiver == id(4) && flow.selected)
            .unwrap();
        room.flow_state(
            child.id,
            child.receiver,
            child.sender,
            FlowState::Decoded,
            5_004,
            &BTreeSet::new(),
        )
        .unwrap();
        assert_eq!(failures(&room, id(4)), serde_json::json!([]));

        room.flow_state(
            child.id,
            child.receiver,
            child.sender,
            FlowState::Failed,
            5_005,
            &BTreeSet::new(),
        )
        .unwrap();
        room.reconcile_with_pairs(&endpoints, 5_005, &pairs);
        assert_eq!(failures(&room, id(4)), serde_json::json!([id(10)]));
        for action in ["unwatch", "transfer", "unpublish", "revoke"] {
            let mut ended = room.clone();
            let viewer = endpoints[&id(4)].member;
            match action {
                "unwatch" => {
                    ended.subscribe(viewer, id(4), id(10), false).unwrap();
                    ended.reconcile_with_pairs(&endpoints, 5_006, &pairs);
                    ended.subscribe(viewer, id(4), id(10), true).unwrap();
                }
                "transfer" => ended
                    .transfer_source(endpoints[&id(3)].member, id(3), id(10), id(3), &endpoints)
                    .unwrap(),
                "unpublish" => {
                    ended.unpublish(id(3), id(10)).unwrap();
                }
                "revoke" => {
                    ended
                        .update(
                            endpoints[&id(1)].member,
                            "Friends".into(),
                            Default::default(),
                            RoomAccess::Private,
                            false,
                            None,
                            None,
                        )
                        .unwrap();
                    ended.revoke(endpoints[&id(1)].member, viewer).unwrap();
                }
                _ => unreachable!(),
            }
            ended.reconcile_with_pairs(&endpoints, 5_006, &pairs);
            assert_eq!(failures(&ended, id(4)), serde_json::json!([]), "{action}");
        }
    }

    #[test]
    fn reconcile_screen_changes_only_the_owned_matching_description() {
        let [owner, viewer, screen] = [3, 4, 10].map(Uuid::from_u128);
        let (mut room, endpoints) = screen_room();
        let member = endpoints[&owner].member;
        room.set_title(owner, screen, Some("Demo".into())).unwrap();
        room.set_paused(owner, screen, true).unwrap();
        room.set_screen_direct_limit(owner, screen, Some(2)).unwrap();
        let before = room.publication(screen).unwrap().clone();
        let expected = ScreenDescription {
            source: before.screen.as_ref().unwrap().source.clone(),
            video_settings: before.video_settings.unwrap(),
        };
        let mut restore = expected.clone();
        restore.source.name = Some("  Editor  ".into());
        restore.video_settings.strict_codec = Some(crate::wire::StrictCodec::Av1);
        restore.video_settings.ceiling.max_framerate = 60.0;
        let command = |expected, restore| Command::ReconcileScreen {
            binding_id: Uuid::from_u128(30), publication_id: screen, expected, restore,
        };
        let request = command(expected.clone(), restore.clone());
        for (actor, session) in [(member, viewer), (endpoints[&viewer].member, owner)] {
            assert!(matches!(room.command(actor, session, request.clone(), &endpoints), Err("not_publication_owner")));
        }
        room.policy.access = RoomAccess::Private;
        assert!(matches!(room.command(member, owner, request.clone(), &endpoints), Err("room_access_required")));
        room.policy.access = RoomAccess::Public;
        let mut stale = expected.clone();
        stale.video_settings.ceiling.max_bitrate += 1;
        assert!(matches!(room.command(member, owner, command(stale, restore.clone()), &endpoints),
            Err("publication_identity_conflict")));
        let mut stale = expected.clone();
        stale.source.name = Some("Another".into());
        assert!(matches!(room.command(member, owner, command(stale, restore.clone()), &endpoints),
            Err("publication_identity_conflict")));
        let mut invalid = restore.clone();
        invalid.video_settings.ceiling.max_bitrate = 0;
        assert!(matches!(room.command(member, owner, command(expected, invalid), &endpoints),
            Err("invalid_video_settings")));
        assert!(room.publication(screen).unwrap() == &before);
        let mut after = before;
        after.screen.as_mut().unwrap().source.name = Some("Editor".into());
        after.video_settings = Some(restore.video_settings);
        for _ in 0..2 {
            room.command(member, owner, request.clone(), &endpoints).unwrap();
            assert!(room.publication(screen).unwrap() == &after);
            assert!(room.activity[&viewer].watching.contains(&screen));
        }
        room.unpublish(owner, screen).unwrap();
        assert!(matches!(room.command(member, owner, request, &endpoints), Err("publication_unavailable")));
        assert!(room.publication(screen).is_none());
    }

    #[test]
    fn source_title_follows_authority_and_committed_source_without_changing_routes() {
        use crate::wire::ScreenSource;
        let id = Uuid::from_u128;
        let (mut room, mut endpoints) = screen_room();
        let member = endpoints[&id(3)].member;
        let metadata = |name: &str| {
            Some(ScreenSource {
                name: Some(name.into()),
                ..Default::default()
            })
        };
        let flows = serde_json::to_value(room.flows().collect::<Vec<_>>()).unwrap();
        let deadline = room.next_route_deadline();
        room.publish(
            member,
            id(3),
            id(10),
            Kind::Screen,
            screen_settings(),
            metadata("Editor"),
            None,
        )
        .unwrap();
        room.set_title(id(3), id(10), Some("  Demo  ".into()))
            .unwrap();
        room.publish(
            member,
            id(3),
            id(10),
            Kind::Screen,
            screen_settings(),
            metadata("Browser"),
            None,
        )
        .unwrap();
        room.publish(member, id(3), id(10), Kind::Screen, screen_settings(), None, None)
            .unwrap();
        let screen = room.publication(id(10)).unwrap().screen.as_ref().unwrap();
        assert_eq!(screen.title.as_deref(), Some("Demo"));
        assert_eq!(screen.source.name.as_deref(), Some("Browser"));
        assert_eq!(
            serde_json::to_value(room.flows().collect::<Vec<_>>()).unwrap(),
            flows
        );
        assert_eq!(room.next_route_deadline(), deadline);
        endpoints.get_mut(&id(4)).unwrap().member = member;
        for session in [id(1), id(4)] {
            assert_eq!(
                room.set_title(session, id(10), Some("No".into())),
                Err("not_publication_owner")
            );
        }
        assert_eq!(
            room.set_title(id(3), id(10), Some("\u{1f600}".repeat(33))),
            Err("invalid_title")
        );
        room.transfer_source(member, id(3), id(10), id(4), &endpoints)
            .unwrap();
        assert_eq!(
            room.publication(id(10))
                .unwrap()
                .screen
                .as_ref()
                .unwrap()
                .title
                .as_deref(),
            Some("Demo")
        );
        assert_eq!(
            room.set_title(id(3), id(10), None),
            Err("not_publication_owner")
        );
        room.set_title(id(4), id(10), Some("   ".into())).unwrap();
        let projected = serde_json::to_value(room.publication(id(10)).unwrap()).unwrap();
        assert!(projected["title"].is_null());
        assert_eq!(projected["source"]["name"], "Browser");
        room.unpublish(id(4), id(10)).unwrap();
        assert!(room.publication(id(10)).is_none());
        assert_eq!(
            room.publish(member, id(4), id(10), Kind::Screen, screen_settings(), None, None),
            Err("invalid_screen_source")
        );
    }

    #[test]
    fn source_ceiling_upsert_preserves_routes_pause_and_transfer() {
        let id = Uuid::from_u128;
        let (mut room, mut endpoints) = screen_room();
        let member = endpoints[&id(3)].member;
        let flows = serde_json::to_value(room.flows().collect::<Vec<_>>()).unwrap();
        let deadline = room.next_route_deadline();
        let mut ceiling = screen_settings().unwrap();
        ceiling.ceiling.max_framerate = 59.94;
        ceiling.strict_codec = Some(crate::wire::StrictCodec::H264);
        room.publish(
            member,
            id(3),
            id(10),
            Kind::Screen,
            Some(ceiling),
            Some(crate::wire::ScreenSource::default()),
            None,
        )
        .unwrap();
        assert_eq!(
            room.publication(id(10)).unwrap().video_settings,
            Some(ceiling)
        );
        assert_eq!(
            serde_json::to_value(room.flows().collect::<Vec<_>>()).unwrap(),
            flows
        );
        assert_eq!(room.next_route_deadline(), deadline);
        room.set_paused(id(3), id(10), true).unwrap();
        let deadline = room.next_route_deadline();
        ceiling.degradation_preference = crate::wire::DegradationPreference::MaintainFramerate;
        ceiling.strict_codec = Some(crate::wire::StrictCodec::Av1);
        room.publish(
            member,
            id(3),
            id(10),
            Kind::Screen,
            Some(ceiling),
            Some(crate::wire::ScreenSource::default()),
            None,
        )
        .unwrap();
        assert!(room.publication(id(10)).unwrap().paused);
        assert_eq!(
            serde_json::to_value(room.flows().collect::<Vec<_>>()).unwrap(),
            flows
        );
        assert_eq!(room.next_route_deadline(), deadline);
        let mut rejected = ceiling;
        rejected.degradation_preference = crate::wire::DegradationPreference::MaintainResolution;
        assert_eq!(
            room.publish(
                member,
                id(4),
                id(10),
                Kind::Screen,
                Some(rejected),
                Some(crate::wire::ScreenSource::default()), None
            ),
            Err("publication_identity_conflict")
        );
        assert_eq!(
            room.publication(id(10)).unwrap().video_settings,
            Some(ceiling)
        );
        assert_eq!(
            room.publish(
                member,
                id(3),
                id(10),
                Kind::Screen,
                Some(crate::wire::VideoSettings {
                    ceiling: crate::wire::VideoCeiling {
                        max_bitrate: 0,
                        ..ceiling.ceiling
                    },
                    ..ceiling
                }),
                Some(crate::wire::ScreenSource::default()), None
            ),
            Err("invalid_video_settings")
        );
        assert_eq!(
            room.publish(member, id(3), id(11), Kind::Voice, Some(ceiling), None, None),
            Err("invalid_video_settings")
        );
        room.set_voice(member, id(3), false, true, false).unwrap();
        assert_eq!(
            room.publish(member, id(3), id(11), Kind::Voice, None, None, None),
            Err("voice_not_joined")
        );
        endpoints.get_mut(&id(4)).unwrap().member = member;
        room.transfer_source(member, id(3), id(10), id(4), &endpoints)
            .unwrap();
        let publication = room.publication(id(10)).unwrap();
        assert_eq!(publication.video_settings, Some(ceiling));
        assert!(publication.paused);
        ceiling.strict_codec = None;
        room.publish(member, id(4), id(10), Kind::Screen, Some(ceiling), None, None)
            .unwrap();
        assert_eq!(room.publication(id(10)).unwrap().video_settings, Some(ceiling));
        room.publish(member, id(4), id(10), Kind::Screen, None, None, None)
            .unwrap();
        assert!(room.publication(id(10)).unwrap().video_settings.is_none());
        assert!(room.publication(id(10)).unwrap().paused);
    }

    #[test]
    fn two_strict_av1_relay_refusals_keep_their_viewers_and_allow_a_direct_copy() {
        use crate::forwarding::{ForwardingBudget, ForwardingKind};
        use crate::wire::WaitingReason;
        let [a, b, source, late, screen] = [1, 2, 3, 4, 10].map(Uuid::from_u128);
        let (mut room, mut endpoints) = screen_room();
        room.subscribe(endpoints[&late].member, late, screen, false).unwrap();
        let mut pairs = confirmed_pairs(&[(1, 3), (2, 3), (1, 4), (2, 4)]);
        room.reconcile_with_pairs(&endpoints, 1, &pairs);
        let mut settings = screen_settings().unwrap();
        settings.strict_codec = Some(crate::wire::StrictCodec::Av1);
        room.publish(endpoints[&source].member, source, screen, Kind::Screen, Some(settings), None, None).unwrap();
        for viewer in [a, b] {
            endpoints.get_mut(&viewer).unwrap().can_forward_strict_video = true;
            room.subscribe(endpoints[&viewer].member, viewer, screen, true).unwrap();
        }
        room.reconcile_with_pairs(&endpoints, 2, &pairs);
        let selected = |room: &RoomRuntime, viewer| room.flows()
            .find(|f| f.selected && f.publication_id == screen && f.receiver == viewer);
        let live = [a, b].map(|viewer| selected(&room, viewer).unwrap());
        for flow in &live {
            assert_eq!(flow.sender, source);
            room.flow_state(flow.id, flow.receiver, source, FlowState::Decoded, 2, &BTreeSet::new()).unwrap();
        }
        let keep = |room: &RoomRuntime| {
            for old in &live {
                let current = selected(room, old.receiver).unwrap();
                assert_eq!((current.id, current.proof), (old.id, Some(FlowState::Decoded)));
            }
        };
        let audience = |room: &RoomRuntime| room.snapshot(endpoints[&source].member, source).unwrap().publications
            .into_iter().find(|p| p.id == screen).unwrap().audience.into_iter().find(|v| v.session_id == late).unwrap();
        let snapshot = |room: &RoomRuntime| sender_snapshot(room, &endpoints, source);
        room.subscribe(endpoints[&late].member, late, screen, true).unwrap();

        // Without a second path, the next repair reassigns only the outgoing copy.
        // The relay is itself a viewer and keeps its decoded input throughout.
        {
            let mut retry = room.clone();
            let only_a = confirmed_pairs(&[(1, 3), (2, 3), (1, 4)]);
            let up = BTreeSet::new();
            retry.reconcile_with_pairs(&endpoints, 3, &only_a);
            let old = selected(&retry, late).unwrap();
            assert_eq!((old.sender, old.input_flow_id), (a, Some(live[0].id)));
            assert!(retry.flow_state(old.id, late, a, FlowState::CapacityUnavailable, 4, &up).unwrap());
            retry.reconcile_with_pairs(&endpoints, 4, &only_a);
            let due = 4 + REQUIRED_REPAIR_MS;
            assert_eq!(retry.next_route_deadline(), Some(due));
            retry.reconcile_with_pairs(&endpoints, due - 1, &only_a);
            assert!(selected(&retry, late).is_none());
            keep(&retry);
            retry.reconcile_with_pairs(&endpoints, due, &only_a);
            let fresh = selected(&retry, late).unwrap();
            assert_ne!(fresh.id, old.id);
            assert_eq!((fresh.sender, fresh.input_flow_id), (a, Some(live[0].id)));
            assert!(retry.flow_state(fresh.id, late, a, FlowState::Decoded, due + 1, &up).unwrap());
            assert_eq!(retry.flow_state(old.id, late, a, FlowState::CapacityUnavailable, due + 2, &up),
                Err("unassigned_flow"));
            retry.reconcile_with_pairs(&endpoints, due + 2, &only_a);
            let retained = selected(&retry, late).unwrap();
            assert_eq!((retained.id, retained.proof), (fresh.id, Some(FlowState::Decoded)));
            keep(&retry);
        }

        room.reconcile_with_pairs(&endpoints, 3, &pairs);
        let mut refused = BTreeSet::new();
        for now in [4, 5] {
            let leg = selected(&room, late).unwrap();
            let input = live.iter().find(|old| old.receiver == leg.sender).unwrap();
            assert_eq!(leg.input_flow_id, Some(input.id));
            assert!(refused.insert(leg.sender));
            // Each browser can decode the locked codec but cannot send this extra copy.
            assert!(room.flow_state(leg.id, late, leg.sender, FlowState::CapacityUnavailable, now, &BTreeSet::new()).unwrap());
            room.reconcile_with_pairs(&endpoints, now, &pairs);
            keep(&room);
        }
        assert!(selected(&room, late).is_none());
        assert_eq!(audience(&room).waiting_reason, Some(WaitingReason::Capacity));

        let mut raised = room.clone();
        raised.set_relay_capacity(endpoints[&a].member, a, Some(1)).unwrap();
        raised.reconcile_with_pairs(&endpoints, 6, &pairs);
        assert_eq!(selected(&raised, late).unwrap().sender, a);
        keep(&raised);

        let mut linked = room.clone();
        let mut joint = endpoints.clone();
        joint.get_mut(&a).unwrap().linked_forwarding_limit = Some(crate::identity::LinkedForwardingLimit {
            owner: a, limit: None,
        });
        linked.set_relay_capacity(endpoints[&a].member, a, Some(1)).unwrap();
        linked.reconcile_with_pairs(&joint, 6, &pairs);
        assert!(selected(&linked, late).is_none(), "a stale standalone preference cannot raise the linked allowance");
        joint.get_mut(&a).unwrap().linked_forwarding_limit.as_mut().unwrap().limit = Some(1);
        linked.reconcile_with_pairs(&joint, 7, &pairs);
        assert_eq!(selected(&linked, late).unwrap().sender, a);
        let blocked = selected(&linked, late).unwrap();
        linked.flow_state(blocked.id, late, a, FlowState::CapacityUnavailable, 8, &BTreeSet::new()).unwrap();
        linked.reconcile_with_pairs(&joint, 8, &pairs);
        assert!(selected(&linked, late).is_none());
        joint.get_mut(&a).unwrap().linked_forwarding_limit.as_mut().unwrap().limit = None;
        linked.reconcile_with_pairs(&joint, 9, &pairs);
        assert_eq!(selected(&linked, late).unwrap().sender, a);
        keep(&linked);

        let before_direct = snapshot(&room);
        pairs.insert((source, late));
        room.reconcile_with_pairs(&endpoints, 6, &pairs);
        let direct = selected(&room, late).unwrap();
        assert_eq!((direct.sender, direct.input_flow_id), (source, None));
        for full in [false, true] {
            let mut room = room.clone();
            let mut budget = ForwardingBudget::default();
            assert!(budget.apply(None, &mut before_direct.clone()).is_empty());
            assert!(budget.pending_screen_copy().is_none());
            assert!(budget.apply(None, &mut snapshot(&room)).is_empty());
            let mut pending = budget.pending_screen_copy().unwrap();
            assert_eq!((pending.pair_id, pending.flow_id), (late, direct.id));
            if full {
                assert!(budget.resolve_screen_copy(pending, false));
                let commands = budget.apply(None, &mut snapshot(&room));
                assert!(matches!(commands.as_slice(), [Command::FlowState { flow_id, state: FlowState::CapacityUnavailable, .. }] if *flow_id == direct.id));
                assert!(room.flow_state(direct.id, late, source, FlowState::CapacityUnavailable, 7, &BTreeSet::new()).unwrap());
                room.reconcile_with_pairs(&endpoints, 7, &pairs);
                assert!(selected(&room, late).is_none());
                assert_eq!(audience(&room).waiting_reason, Some(WaitingReason::Capacity));
                keep(&room);
                assert!(budget.apply(None, &mut snapshot(&room)).is_empty());
                assert!(budget.pending_screen_copy().is_none());
                room.forwarding_available(source, Some(ForwardingKind::Screen));
                room.reconcile_with_pairs(&endpoints, 8, &pairs);
                let retry = selected(&room, late).unwrap();
                assert_eq!(retry.sender, source);
                assert_ne!(retry.id, direct.id);
                assert!(budget.apply(None, &mut snapshot(&room)).is_empty());
                pending = budget.pending_screen_copy().unwrap();
                assert_eq!(pending.flow_id, retry.id);
            }
            assert!(budget.resolve_screen_copy(pending, true));
            let mut admitted = snapshot(&room);
            assert!(budget.apply(None, &mut admitted).is_empty());
            assert_eq!(admitted.pairs.iter().map(|p| p.outgoing.len()).sum::<usize>(), 3);
            assert!(room.flow_state(pending.flow_id, late, source, FlowState::Decoded, 9, &BTreeSet::new()).unwrap());
            assert_eq!(audience(&room).state, AudienceState::Active);
            assert_eq!(audience(&room).waiting_reason, None);
            keep(&room);
        }
    }

    #[test]
    fn strict_screen_only_requires_forwarders_to_preserve_the_codec() {
        let id = Uuid::from_u128;
        let (mut room, mut endpoints) = screen_room();
        let [source, a, b, viewer] = [3, 1, 2, 4].map(id);
        let screen = id(10);
        let pairs = screen_room_pairs();
        let reaches = |room: &RoomRuntime, sender, receiver| room.flows().any(|flow|
            flow.publication_id == screen && flow.sender == sender && flow.receiver == receiver && flow.selected);
        let owner = endpoints[&source].member;
        assert!(reaches(&room, b, viewer), "Auto already has a route through older readers");
        room.subscribe(endpoints[&a].member, a, screen, true).unwrap();
        room.publish(owner, source, id(11), Kind::Voice, None, None, None).unwrap();
        let mut settings = screen_settings().unwrap();
        settings.strict_codec = Some(crate::wire::StrictCodec::H264);
        room.publish(owner, source, screen, Kind::Screen, Some(settings), None, None).unwrap();
        room.reconcile_with_pairs(&endpoints, 1, &pairs);
        assert!(reaches(&room, source, a), "an older receiver still watches directly");
        assert!(!reaches(&room, a, b) && !reaches(&room, b, viewer));
        assert!(room.flows().any(|f| f.publication_id == id(11) && f.receiver == viewer));
        endpoints.get_mut(&a).unwrap().can_forward_strict_video = true;
        room.reconcile_with_pairs(&endpoints, 2, &pairs);
        assert!(!reaches(&room, b, viewer), "one capable relay cannot speak for the next");
        endpoints.get_mut(&b).unwrap().can_forward_strict_video = true;
        room.reconcile_with_pairs(&endpoints, 3, &pairs);
        assert!(reaches(&room, a, b) && reaches(&room, b, viewer));
        endpoints.get_mut(&a).unwrap().can_forward_strict_video = false;
        room.reconcile_with_pairs(&endpoints, 4, &pairs);
        assert!(reaches(&room, source, a));
        assert!(!reaches(&room, a, b) && !reaches(&room, b, viewer));
        room.publish(owner, source, screen, Kind::Screen, screen_settings(), None, None).unwrap();
        room.reconcile_with_pairs(&endpoints, 5, &pairs);
        assert!(reaches(&room, b, viewer));
    }

    #[test]
    fn screen_repair_admits_permitted_service_instead_of_using_a_presentation_leaf() {
        let id = Uuid::from_u128;
        let [source, display, viewer, service, remote_app, remote_page] = [1, 2, 3, 4, 5, 6].map(id);
        let publication = id(10);
        let mut endpoints: BTreeMap<_, _> = (1..=6)
            .map(|value| {
                (
                    id(value),
                    Endpoint {
                        helper_session_id: None,
                        linked_forwarding_limit: None,
                        member: Member {
                            user_id: id(match value { 2 => 1, 6 => 5, other => other }),
                        },
                        can_use_peer_transport: true,
                        can_forward_strict_video: false,
                        connected: true,
                    },
                )
            })
            .collect();
        let mut room = RoomRuntime::new(
            RoomState::new(
                "screen-repair".into(),
                "Screen repair".into(),
                Default::default(),
                source,
                RoomAccess::Public,
                false,
                None,
            )
            .unwrap(),
        );
        room.set_writer(source, crate::wire::HostingMode::Lightweight);
        room.set_service_relay_preference(true);
        room.transit_policy = ALL_KINDS;
        room.service_endpoint(
            Some(crate::host::ServiceEndpoint { session_id: service, connection_id: id(14) }),
            &endpoints,
            0,
            &BTreeSet::new(),
        );
        for (publication, sender, receiver, helper) in [
            (publication, source, display, Some(source)),
            (id(11), display, source, None),
        ] {
            room.publish(
                endpoints[&sender].member,
                sender,
                publication,
                Kind::Screen,
                screen_settings(),
                Some(crate::wire::ScreenSource::default()),
                None,
            )
            .unwrap();
            endpoints.get_mut(&receiver).unwrap().helper_session_id = helper;
            room.subscribe(endpoints[&receiver].member, receiver, publication, true)
            .unwrap();
        }
        let mut pairs = BTreeSet::from([(source, display)]);
        room.reconcile_with_pairs(&endpoints, 0, &pairs);
        let mut local_only = room.clone();
        local_only.transit_policy = crate::host::TransitPolicy::uniform(crate::host::TransitMode::Required);
        local_only.set_service_relay_preference(false);
        local_only.reconcile_with_pairs(&endpoints, 0, &pairs);
        assert_eq!(local_only.flows().map(|f| (f.sender, f.receiver, f.presentation)).collect::<Vec<_>>(),
            vec![(source, display, true), (display, source, false)],
            "the local preview and the Browser source to its approved App survive without server transit");
        let previews: Vec<_> = room.flows().collect();
        for preview in &previews {
            room.flow_state(
                preview.id,
                preview.receiver,
                preview.sender,
                FlowState::Decoded,
                1,
                &BTreeSet::new(),
            )
            .unwrap();
        }
        let previews: Vec<_> = previews.iter().map(|flow| flow.id).collect();
        room.reconcile_with_pairs(&endpoints, 1, &pairs);
        assert!(room.flows().any(|flow| {
            flow.publication_id == publication && flow.receiver == display && flow.presentation
        }));

        endpoints.get_mut(&remote_page).unwrap().helper_session_id = Some(remote_app);
        room.subscribe(endpoints[&remote_page].member, remote_page, publication, true).unwrap();
        room.subscribe(endpoints[&viewer].member, viewer, publication, true).unwrap();
        pairs.extend([(source, viewer), (source, remote_app), (remote_app, remote_page)]);
        room.reconcile_with_pairs(&endpoints, 2, &pairs);
        let remote_input = room.flows().find(|flow| flow.sender == source && flow.receiver == remote_app).unwrap();
        room.flow_state(remote_input.id, remote_app, source, FlowState::Forwardable, 2, &BTreeSet::new()).unwrap();
        room.reconcile_with_pairs(&endpoints, 2, &pairs);
        let remote_preview = room.flows().find(|flow| flow.sender == remote_app
            && flow.receiver == remote_page && flow.presentation).unwrap();
        room.flow_state(remote_preview.id, remote_page, remote_app, FlowState::Decoded, 2, &BTreeSet::new()).unwrap();
        assert!(!room.flows().any(|flow| flow.receiver == service));
        pairs.remove(&(source, viewer));
        pairs.extend([(viewer, remote_page), (source, service), (viewer, service)]);
        // The local presentation and direct source remain eligible, but the App
        // may not send the locked picture to a third party on the page's behalf.
        let mut locked = room.clone();
        let mut settings = screen_settings().unwrap();
        settings.strict_codec = Some(crate::wire::StrictCodec::Av1);
        locked.publish(endpoints[&source].member, source, publication, Kind::Screen, Some(settings), None, None).unwrap();
        locked.failed_pair(source, viewer);
        let mut linked = pairs.clone();
        linked.insert((viewer, remote_app));
        locked.reconcile_with_pairs(&endpoints, 3, &linked);
        assert!(locked.flows().any(|f| f.id == remote_preview.id && f.presentation));
        assert!(!locked.flows().any(|f| f.publication_id == publication && f.receiver == viewer));
        let mut capable = endpoints.clone();
        capable.get_mut(&service).unwrap().can_forward_strict_video = true;
        locked.reconcile_with_pairs(&capable, 4, &linked);
        assert!(locked.flows().any(|f| f.publication_id == publication && f.sender == service && f.receiver == viewer));
        let mut denied = room.clone();
        denied.set_service_relay_preference(false);
        denied.failed_pair(source, viewer);
        denied.reconcile_with_pairs(&endpoints, 3, &pairs);
        denied.reconcile_with_pairs(&endpoints, 4, &pairs);
        assert!(!denied
            .flows()
            .any(|flow| flow.receiver == viewer || flow.receiver == service));
        let connected = endpoints.keys().copied().collect();
        assert!(!denied.publications[&publication].needs_repair(&[viewer].into(), &connected));
        assert!(denied.delivery_frontiers.iter().any(|f| f.source == source && f.waiting.contains(&viewer)));
        denied.set_service_relay_preference(true);
        denied.reconcile_with_pairs(&endpoints, 4, &pairs);
        assert!(denied
            .flows()
            .any(|flow| flow.sender == source && flow.receiver == service));

        room.failed_pair(source, viewer);
        room.reconcile_with_pairs(&endpoints, 3, &pairs);
        room.reconcile_with_pairs(&endpoints, 4, &pairs);

        let upstream = room
            .flows()
            .find(|flow| flow.sender == source && flow.receiver == service)
            .expect(
                "a healthy base through a display leaf must not suppress service screen repair",
            );
        assert!(!upstream.presentation);
        assert!(room.subscriptions(service).is_empty());
        let deadline = room.publications[&publication].deadline();
        // Another required path may already have scheduled the shared room wake.
        room.repair_at = Some(5_003);
        room.reconcile_with_pairs(&endpoints, 5_003, &pairs);
        assert!(room.flows().any(|flow| flow.id == upstream.id));
        assert_eq!(room.publications[&publication].deadline(), deadline);
        room.flow_state(
            upstream.id,
            service,
            source,
            FlowState::Forwardable,
            5_004,
            &BTreeSet::new(),
        )
        .unwrap();
        room.reconcile_with_pairs(&endpoints, 5_004, &pairs);
        let downstream = room
            .flows()
            .find(|flow| flow.sender == service && flow.receiver == viewer)
            .expect("the service's forwardable input must admit the waiting viewer");
        assert_eq!(downstream.input_flow_id, Some(upstream.id));
        room.flow_state(
            downstream.id,
            viewer,
            service,
            FlowState::Decoded,
            5_005,
            &BTreeSet::new(),
        )
        .unwrap();
        room.reconcile_with_pairs(&endpoints, 5_005, &pairs);
        assert!(room.flows().any(|flow| {
            flow.id == downstream.id && flow.selected && flow.proof == Some(FlowState::Decoded)
        }));

        assert!(previews
            .iter()
            .all(|id| room.flows().any(|flow| flow.id == *id)));
        let mut withdrawn = room.clone();
        withdrawn.set_service_relay_preference(false);
        withdrawn.reconcile_with_pairs(&endpoints, 5_006, &pairs);
        assert!(!withdrawn
            .flows()
            .any(|flow| flow.sender == service || flow.receiver == service));
        assert!(previews
            .iter()
            .all(|id| withdrawn.flows().any(|flow| flow.id == *id)));
        room.subscribe(endpoints[&viewer].member, viewer, publication, false)
            .unwrap();
        room.reconcile_with_pairs(&endpoints, 5_006, &pairs);
        assert!(!room
            .flows()
            .any(|flow| flow.sender == service || flow.receiver == service));
        assert!(previews
            .iter()
            .all(|id| room.flows().any(|flow| flow.id == *id)));
    }

    const ALL_KINDS: crate::host::TransitPolicy =
        crate::host::TransitPolicy::uniform(crate::host::TransitMode::Auto);

    /// Writer 1 shares screen 10 and voice 11 with viewer 9. Participants 5
    /// and 6 browse as relays; 2 is the site's service, offered for `kinds`.
    fn transit_room(
        kinds: Option<crate::host::TransitPolicy>,
        declined: bool,
        pairs: &[(u128, u128)],
    ) -> RoomRuntime {
        transit_room_with_policy(kinds, declined, pairs, false)
    }

    fn transit_room_with_policy(
        kinds: Option<crate::host::TransitPolicy>,
        declined: bool,
        pairs: &[(u128, u128)],
        required: bool,
    ) -> RoomRuntime {
        let id = Uuid::from_u128;
        let [source, service, viewer] = [1, 2, 9].map(id);
        let endpoints: BTreeMap<_, _> = [1, 2, 5, 6, 9]
            .map(|value| {
                let endpoint = Endpoint {
                    helper_session_id: None,
                    linked_forwarding_limit: None,
                    member: Member { user_id: id(value) },
                    can_use_peer_transport: true,
                    can_forward_strict_video: false,
                    connected: true,
                };
                (id(value), endpoint)
            })
            .into();
        let member = |session: Uuid| endpoints[&session].member;
        let policy = RoomState::new(
            "transit".into(),
            "Transit".into(),
            Default::default(),
            source,
            RoomAccess::Public,
            false,
            None,
        );
        let mut room = RoomRuntime::new(policy.unwrap());
        room.set_writer(source, crate::wire::HostingMode::Lightweight);
        room.transit_policy = if required { crate::host::TransitPolicy::uniform(crate::host::TransitMode::Required) } else { kinds.unwrap_or_default() };
        if declined {
            room.set_service_relay_preference(false);
        }
        let endpoint = crate::host::ServiceEndpoint { session_id: service, connection_id: id(12) };
        let offer = kinds.map(|_| endpoint);
        room.service_endpoint(offer, &endpoints, 0, &BTreeSet::new());
        for relay in [5, 6].map(id) {
            room.browse(member(relay), relay, true).unwrap();
        }
        for session in [source, viewer] {
            room.set_voice(member(session), session, true, false, false).unwrap();
        }
        let screen = Some(crate::wire::ScreenSource::default());
        room.publish(member(source), source, id(10), Kind::Screen, screen_settings(), screen, None)
            .unwrap();
        room.publish(member(source), source, id(11), Kind::Voice, None, None, None).unwrap();
        room.subscribe(member(viewer), viewer, id(10), true).unwrap();
        room.reconcile_with_pairs(&endpoints, 0, &confirmed_pairs(pairs));
        room
    }

    fn hops(room: &RoomRuntime, publication: u128) -> BTreeSet<(u128, u128)> {
        room.flows()
            .filter(|flow| flow.publication_id == Uuid::from_u128(publication))
            .map(|flow| (flow.sender.as_u128(), flow.receiver.as_u128()))
            .collect()
    }

    #[test]
    fn required_service_is_the_only_interparticipant_media_parent_even_on_a_connected_room() {
        let pairs = [(1, 9), (1, 5), (5, 9), (1, 2), (2, 9)];
        for (offer, declined) in [(Some(ALL_KINDS), false), (Some(ALL_KINDS), true), (None, false)] {
            let room = transit_room_with_policy(offer, declined, &pairs, true);
            for publication in [10, 11] {
                if offer.is_some() && !declined {
                    assert_eq!(hops(&room, publication), [(1, 2), (2, 9)].into());
                } else {
                    assert!(hops(&room, publication).is_empty());
                }
            }
        }
    }

    #[test]
    fn service_serves_only_receivers_that_no_participant_path_reaches() {
        // The service path is shorter and its identifier sorts first.
        let both = transit_room(Some(ALL_KINDS), false, &[(1, 5), (5, 6), (6, 9), (1, 2), (2, 9)]);
        let only = transit_room(Some(ALL_KINDS), false, &[(1, 5), (1, 2), (2, 9)]);
        for publication in [10, 11] {
            assert_eq!(hops(&both, publication), [(1, 5), (5, 6), (6, 9)].into());
            assert_eq!(hops(&only, publication), [(1, 2), (2, 9)].into());
        }
    }

    #[test]
    fn service_carries_only_the_kinds_its_operator_offers() {
        let pairs = [(1, 5), (1, 2), (2, 9)];
        let screen_off = crate::host::TransitPolicy { screen: crate::host::TransitMode::Off, ..ALL_KINDS };
        let room = transit_room(Some(screen_off), false, &pairs);
        assert_eq!(hops(&room, 11), [(1, 2), (2, 9)].into());
        assert!(hops(&room, 10).is_empty());
        // Without the master switch the Server offers no service at all.
        let room = transit_room(None, false, &pairs);
        assert!(hops(&room, 10).is_empty() && hops(&room, 11).is_empty());
    }

    #[test]
    fn shared_service_withdrawal_and_revocation_precede_a_due_direct_retry() {
        let (mut room, endpoints) = screen_room();
        let [owner, service, source, removed, screen] = [1, 2, 3, 4, 10].map(Uuid::from_u128);
        let none = BTreeSet::new();
        let mut pairs = confirmed_pairs(&[(3, 2), (2, 1), (2, 4)]);
        room.reset_routes();
        room.policy.access = RoomAccess::Private;
        room.policy.grants.extend([source, removed]);
        room.subscribe(endpoints[&owner].member, owner, screen, true).unwrap();
        room.set_network_policy(&none, ALL_KINDS);
        let relay = crate::host::ServiceEndpoint { session_id: service, connection_id: Uuid::from_u128(12) };
        room.service_endpoint(Some(relay), &endpoints, 1, &pairs);
        room.reconcile_with_pairs(&endpoints, 1, &pairs);
        assert_eq!(hops(&room, 10), [(3, 2), (2, 1), (2, 4)].into());
        let upstream = room.flows().find(|flow| flow.receiver == service).unwrap().id;
        for flow in room.flows().collect::<Vec<_>>() {
            if flow.sender == service {
                assert_eq!(flow.input_flow_id, Some(upstream));
            }
            let proof = if flow.receiver == service { FlowState::Forwardable } else { FlowState::Decoded };
            room.flow_state(flow.id, flow.receiver, flow.sender, proof, 2, &none).unwrap();
        }

        // The owner's comparison expires. The other viewer starts one a tick later.
        pairs.extend(confirmed_pairs(&[(3, 1)]));
        room.reconcile_with_pairs(&endpoints, 3, &pairs);
        let trial = |room: &RoomRuntime, viewer| room.flows()
            .find(|f| !f.selected && f.sender == source && f.receiver == viewer).unwrap().id;
        let old = trial(&room, owner);
        let expired = 3 + SCREEN_PREPARE_MS;
        room.reconcile_with_pairs(&endpoints, expired, &pairs);
        let due = expired + SCREEN_PREPARE_MS;
        assert_eq!(room.next_route_deadline(), Some(due));
        pairs.extend(confirmed_pairs(&[(3, 4)]));
        room.reconcile_with_pairs(&endpoints, expired + 1, &pairs);
        let pending = trial(&room, removed);
        room.flow_state(pending, removed, source, FlowState::Decoded, expired + 2, &none).unwrap();
        assert_eq!(room.next_route_deadline(), Some(due + 1));

        // Keep all physical pairs. Only the grants change, before the second trial can expire.
        room.revoke(endpoints[&owner].member, endpoints[&removed].member).unwrap();
        room.set_network_policy(&none, crate::host::TransitPolicy { screen: crate::host::TransitMode::Off, ..ALL_KINDS });
        room.reconcile_with_pairs(&endpoints, due, &pairs);
        room.commit_ready_switches(due, &none);
        assert_eq!(hops(&room, 10), [(3, 1)].into());
        assert!(!room.subscriptions(removed).contains(&screen));
        assert_eq!(room.flow_state(pending, removed, source, FlowState::SwitchReady, due, &none), Err("unassigned_flow"));
        let live = room.flows().find(|f| f.selected && f.receiver == owner).unwrap();
        assert_ne!(live.id, old);
        assert!(room.flow_state(live.id, owner, source, FlowState::Decoded, due + 1, &none).unwrap());
        room.reconcile_with_pairs(&endpoints, due + 1, &pairs);
        assert!(room.publications[&screen].has_decoded_lease(owner));
        assert_eq!(room.next_route_deadline(), None);
    }

    #[test]
    fn new_room_uses_the_offered_service_until_its_manager_declines() {
        let pairs = [(1, 5), (1, 2), (2, 9)];
        let room = transit_room(Some(ALL_KINDS), false, &pairs);
        assert!(room.policy().allow_service_relay);
        assert_eq!(hops(&room, 11), [(1, 2), (2, 9)].into());
        let declined = transit_room(Some(ALL_KINDS), true, &pairs);
        assert!(hops(&declined, 10).is_empty() && hops(&declined, 11).is_empty());
    }

    fn screen_shortcut_room() -> (RoomRuntime, BTreeMap<Uuid, Endpoint>, BTreeSet<(Uuid, Uuid)>) {
        let (mut room, endpoints) = screen_room();
        let pairs = confirmed_pairs(&[(1, 3), (1, 2), (2, 4), (2, 3)]);
        for flow in room.flows().collect::<Vec<_>>() {
            room.flow_state(
                flow.id,
                flow.receiver,
                flow.sender,
                FlowState::Decoded,
                0,
                &BTreeSet::new(),
            )
            .unwrap();
        }
        room.reconcile_with_pairs(&endpoints, 0, &pairs);
        (room, endpoints, pairs)
    }

    fn screen_shortcut(room: &RoomRuntime) -> Option<Flow> {
        let id = Uuid::from_u128;
        room.flows().find(|flow| flow.sender == id(3) && flow.receiver == id(2) && !flow.selected)
    }

    #[test]
    fn silent_screen_retries_share_one_wake_without_retiring_a_decoded_viewer() {
        let id = Uuid::from_u128;
        let (mut room, endpoints) = screen_room();
        let pairs = confirmed_pairs(&[(1, 3), (2, 3), (3, 4)]);
        room.subscribe(endpoints[&id(4)].member, id(4), id(10), false).unwrap();
        room.reconcile_with_pairs(&endpoints, 0, &pairs);
        room.set_screen_direct_limit(id(3), id(10), Some(3)).unwrap();
        let viewers = [id(1), id(2), id(4)];
        for viewer in viewers {
            room.subscribe(endpoints[&viewer].member, viewer, id(10), true).unwrap();
        }
        room.reconcile_with_pairs(&endpoints, 1, &pairs);
        let selected = |room: &RoomRuntime, viewer| {
            room.flows().find(|f| f.selected && f.receiver == viewer && f.sender == id(3)).unwrap()
        };
        let original = selected(&room, id(4));
        let advance = |room: &mut RoomRuntime, from, until| {
            let mut now = from;
            while let Some(wake) = room.next_route_deadline().filter(|wake| *wake <= until) {
                assert!(wake > now);
                now = wake;
                room.reconcile_with_pairs(&endpoints, now, &pairs);
            }
        };

        let deadline = 1 + SCREEN_PREPARE_MS;
        advance(&mut room, 1, deadline - 1);
        for viewer in viewers {
            selected(&room, viewer);
        }
        assert_eq!(room.next_route_deadline(), Some(deadline));
        assert_eq!(selected(&room, id(4)).id, original.id);

        let mut playing = room.clone();
        assert!(playing.flow_state(original.id, id(4), id(3), FlowState::Decoded,
            deadline - 1, &BTreeSet::new()).unwrap());
        playing.reconcile_with_pairs(&endpoints, deadline - 1, &pairs);
        advance(&mut playing, deadline - 1, deadline + 3 * SCREEN_PREPARE_MS);
        let kept = selected(&playing, id(4));
        assert_eq!(kept.id, original.id);
        assert_eq!(kept.proof, Some(FlowState::Decoded));

        // Every still-silent sibling expires on the same wake, including the highest ID.
        let prior = viewers.map(|viewer| selected(&room, viewer).id);
        let repaired_at = deadline + REQUIRED_REPAIR_MS;
        advance(&mut room, deadline - 1, repaired_at);
        let repaired = viewers.map(|viewer| selected(&room, viewer).id);
        for (before, after) in prior.into_iter().zip(repaired) {
            assert_ne!(before, after);
        }
        advance(&mut room, repaired_at, repaired_at + SCREEN_PREPARE_MS + REQUIRED_REPAIR_MS);
        for (viewer, previous) in viewers.into_iter().zip(repaired) {
            assert_ne!(selected(&room, viewer).id, previous);
        }
    }

    #[test]
    fn late_shortcut_confirmation_cannot_cross_revocation_and_readmission() {
        let id = Uuid::from_u128;
        let (mut room, mut endpoints) = screen_room();
        let (a, b, source, viewer, screen) = (id(1), id(2), id(3), id(4), id(10));
        let owner = endpoints[&a].member;
        let member = endpoints[&viewer].member;
        let down = BTreeSet::new();
        let mut links = screen_room_pairs();
        let incoming = |r: &RoomRuntime, receiver, selected| {
            r.flows().find(|f| f.publication_id == screen && f.receiver == receiver && f.selected == selected)
        };
        room.update(owner, "Friends".into(), Default::default(), RoomAccess::Private, false, None, None).unwrap();
        let invite = room.invite(owner).unwrap();
        let mut retry = BTreeMap::new();
        for newcomer in [id(5), id(6)] {
            endpoints.insert(newcomer, Endpoint { member: Member { user_id: newcomer }, ..endpoints[&viewer].clone() });
        }
        for endpoint in endpoints.values() {
            room.enter(endpoint.member, None, Some(&invite), 0, &mut retry).unwrap();
        }
        // Keep the S -> A -> B prefix alive while V loses access.
        room.subscribe(endpoints[&b].member, b, screen, true).unwrap();
        for f in room.flows().collect::<Vec<_>>() {
            room.flow_state(f.id, f.receiver, f.sender, FlowState::Decoded, 0, &down).unwrap();
        }
        links.insert((a, viewer));
        room.reconcile_with_pairs(&endpoints, 1, &links);
        let old = incoming(&room, viewer, false).unwrap();
        assert_eq!(old.sender, a);
        room.flow_state(old.id, viewer, a, FlowState::Decoded, 2, &down).unwrap();
        for newcomer in [id(5), id(6)] {
            links.insert((source, newcomer));
            room.subscribe(endpoints[&newcomer].member, newcomer, screen, true).unwrap();
        }
        room.reconcile_with_pairs(&endpoints, 3, &links);
        let direct = incoming(&room, id(5), true).unwrap();
        assert_eq!(direct.sender, source);
        assert_eq!(incoming(&room, id(6), true).unwrap().sender, source);
        assert_eq!(incoming(&room, viewer, false).unwrap().id, old.id);
        room.failed_pair(source, id(6));
        links.remove(&(source, id(6)));
        links.insert((a, id(6)));
        room.reconcile_with_pairs(&endpoints, 4, &links);
        let moved = incoming(&room, id(6), true).unwrap();
        assert_eq!(moved.sender, a);
        assert!(incoming(&room, viewer, false).is_none());
        let original = incoming(&room, viewer, true).unwrap();
        assert_eq!(original.sender, b);
        let late = |r: &mut RoomRuntime, now| {
            assert_eq!(r.flow_state(old.id, viewer, a, FlowState::SwitchReady, now, &down), Err("unassigned_flow"));
        };
        late(&mut room, 4);
        room.revoke(owner, member).unwrap();
        let renewed = room.invite(owner).unwrap();
        room.reconcile_with_pairs(&endpoints, 5, &links);
        late(&mut room, 5);
        assert!(incoming(&room, viewer, true).is_none());
        for f in [&direct, &moved] {
            assert_eq!(incoming(&room, f.receiver, true).unwrap().id, f.id);
            room.flow_state(f.id, f.receiver, f.sender, FlowState::Decoded, 6, &down).unwrap();
        }

        // Reuse both endpoints first: checking the session alone cannot reject an old flow.
        // Then reconnect the same member on a different session.
        for next in [viewer, id(7)] {
            let (mut room, mut links, mut endpoints) = (room.clone(), links.clone(), endpoints.clone());
            let peer = endpoints.remove(&viewer).unwrap();
            endpoints.insert(next, peer);
            links.retain(|&(p, c)| p != viewer && c != viewer);
            links.insert((b, next));
            assert_eq!(room.enter(member, None, Some(&invite), 7, &mut retry), Err("room_access_required"));
            assert_eq!(room.subscribe(member, next, screen, true), Err("room_access_required"));
            assert!(room.enter(member, None, Some(&renewed), 8, &mut retry).unwrap());
            room.subscribe(member, next, screen, true).unwrap();
            room.reconcile_with_pairs(&endpoints, 8, &links);
            let current = incoming(&room, next, true).unwrap();
            assert_eq!(current.sender, b);
            assert_ne!(current.id, original.id);
            room.flow_state(current.id, next, b, FlowState::Decoded, 9, &down).unwrap();
            links.insert((a, next));
            room.reconcile_with_pairs(&endpoints, 10, &links);
            let fresh = incoming(&room, next, false).unwrap();
            assert_eq!(fresh.sender, a);
            assert_ne!(fresh.id, old.id);
            room.flow_state(fresh.id, next, a, FlowState::Decoded, 11, &down).unwrap();
            assert_eq!(FlowState::SwitchReady.permits_report(viewer, a, next), viewer == next);
            late(&mut room, 12);
            assert_eq!(incoming(&room, next, true).unwrap().id, current.id);
            assert_eq!(incoming(&room, next, false).unwrap().id, fresh.id);
            assert!(room.flow_state(fresh.id, next, a, FlowState::SwitchReady, 13, &down).unwrap());
            assert_eq!(incoming(&room, next, true).unwrap().id, fresh.id);
            for f in [&direct, &moved] {
                assert_eq!(incoming(&room, f.receiver, true).unwrap().id, f.id);
            }
        }
    }

    #[test]
    fn new_viewer_preparation_takes_priority_over_an_optional_shortcut() {
        let id = Uuid::from_u128;
        let (mut room, mut endpoints, mut pairs) = screen_shortcut_room();
        let trial = screen_shortcut(&room).unwrap();
        let playing = room.flows().find(|f| f.selected && f.receiver == id(4)).unwrap();
        let member = Member { user_id: id(5) };
        endpoints.insert(id(5), Endpoint { member, ..endpoints[&id(4)].clone() });
        room.browse(member, id(5), true).unwrap();
        room.subscribe(member, id(5), id(10), true).unwrap();
        pairs.insert((id(1), id(5)));
        room.reconcile_with_pairs(&endpoints, 1, &pairs);
        let new = room.flows().find(|f| f.selected && f.receiver == id(5)).unwrap();
        assert_eq!(new.sender, id(1));
        assert_eq!(room.next_route_deadline(), Some(1 + SCREEN_PREPARE_MS));
        assert_eq!(
            room.flow_state(trial.id, trial.receiver, trial.sender, FlowState::SwitchReady, 2, &BTreeSet::new()),
            Err("unassigned_flow")
        );

        // The old comparison's deadline is still inside the new viewer's first window.
        room.reconcile_with_pairs(&endpoints, SCREEN_PREPARE_MS, &pairs);
        assert!(!room.publications[&id(10)].delivery_failed(id(5)));
        assert!(room.flows().any(|f| f.selected && f.id == new.id));

        let mut decoded = room.clone();
        assert!(decoded.flow_state(new.id, new.receiver, new.sender, FlowState::Decoded,
            SCREEN_PREPARE_MS, &BTreeSet::new()).unwrap());
        decoded.reconcile_with_pairs(&endpoints, SCREEN_PREPARE_MS + 1, &pairs);
        for lease in [new.id, playing.id] {
            assert!(decoded.flows().any(|f| f.selected && f.id == lease && f.proof == Some(FlowState::Decoded)));
        }
        assert!(!decoded.publications[&id(10)].delivery_failed(id(5)));
        assert!(screen_shortcut(&decoded).is_none());

        // The same lease without a receipt now times out.
        room.reconcile_with_pairs(&endpoints, SCREEN_PREPARE_MS + 1, &pairs);
        assert!(room.flows().any(|f| f.selected && f.id == playing.id && f.proof == Some(FlowState::Decoded)));
        assert!(room.publications[&id(10)].delivery_failed(id(5)));
    }

    #[test]
    fn screen_shortcut_interrupted_by_pause_can_resume_over_the_same_relay() {
        let id = Uuid::from_u128;
        let (mut room, endpoints, pairs) = screen_shortcut_room();
        let first = screen_shortcut(&room).unwrap();
        let incumbent: BTreeSet<_> = room.flows()
            .filter(|flow| flow.selected)
            .map(|flow| flow.id)
            .collect();
        room.set_paused(id(3), id(10), true).unwrap();
        room.reconcile_with_pairs(&endpoints, 1, &pairs);
        assert!(screen_shortcut(&room).is_none());
        room.disconnected_pairs.insert((id(3), id(2)));
        room.set_paused(id(3), id(10), false).unwrap();
        room.reconcile_with_pairs(&endpoints, 2, &pairs);
        assert!(screen_shortcut(&room).is_none());
        assert_eq!(room.flows().filter(|flow| flow.selected).map(|flow| flow.id).collect::<BTreeSet<_>>(), incumbent);
        room.disconnected_pairs.clear();
        room.reconcile_with_pairs(&endpoints, 3, &pairs);
        assert_ne!(screen_shortcut(&room).unwrap().id, first.id);
        let selected: BTreeSet<_> = room.flows()
            .filter(|flow| flow.selected)
            .map(|flow| flow.id)
            .collect();
        assert_eq!(selected, incumbent);
    }

    #[test]
    fn screen_shortcut_retries_when_its_source_pair_is_replaced() {
        let id = Uuid::from_u128;
        let (mut room, endpoints, mut pairs) = screen_shortcut_room();
        let first = screen_shortcut(&room).unwrap();
        let incumbent: BTreeSet<_> = room
            .flows()
            .filter(|flow| flow.selected)
            .map(|flow| flow.id)
            .collect();
        room.flow_state(first.id, first.receiver, first.sender, FlowState::Failed, 1, &BTreeSet::new())
            .unwrap();
        room.reconcile_with_pairs(&endpoints, 2, &pairs);
        assert!(screen_shortcut(&room).is_none());
        room.failed_pair(id(3), id(2));
        pairs.remove(&(id(2), id(3)));
        room.reconcile_with_pairs(&endpoints, 3, &pairs);
        assert_eq!(
            room.flows().map(|flow| flow.id).collect::<BTreeSet<_>>(),
            incumbent
        );
        pairs.insert((id(2), id(3)));
        room.reconcile_with_pairs(&endpoints, 4, &pairs);
        let replacement = screen_shortcut(&room).unwrap();
        assert_ne!(replacement.id, first.id);
        room.reconcile_with_pairs(&endpoints, 5, &pairs);
        assert_eq!(screen_shortcut(&room).unwrap().id, replacement.id);
    }

    #[test]
    fn screen_shortcut_retries_once_when_the_incumbent_parent_changes() {
        let id = Uuid::from_u128;
        let (source, viewer, relay_a, relay_b, publication) = (id(3), id(4), id(2), id(1), id(10));
        let (mut room, endpoints) = screen_room();
        let mut pairs = screen_room_pairs();
        // Keep the upstream branch in use while the viewer changes relay.
        room.subscribe(endpoints[&relay_a].member, relay_a, publication, true).unwrap();
        for flow in room.flows().collect::<Vec<_>>() {
            room.flow_state(flow.id, flow.receiver, flow.sender, FlowState::Decoded, 0, &BTreeSet::new()).unwrap();
        }
        let from = |room: &RoomRuntime, sender, selected| {
            room.flows().find(|flow| flow.receiver == viewer && flow.sender == sender && flow.selected == selected)
        };
        pairs.insert((source, viewer));
        room.reconcile_with_pairs(&endpoints, 1, &pairs);
        assert!(from(&room, relay_a, true).is_some());
        let first = from(&room, source, false).unwrap();
        room.flow_state(first.id, viewer, source, FlowState::Failed, 2, &BTreeSet::new()).unwrap();
        room.reconcile_with_pairs(&endpoints, 2, &pairs);
        assert!(from(&room, source, false).is_none());

        // The existing source output feeds both relays. Keep the source pair
        // confirmed while the viewer repairs through the other relay.
        room.set_screen_direct_limit(source, publication, Some(1)).unwrap();
        pairs.insert((relay_b, viewer));
        pairs.remove(&(relay_a, viewer));
        room.failed_pair(relay_a, viewer);
        room.reconcile_with_pairs(&endpoints, 3, &pairs);
        let repaired = from(&room, relay_b, true).unwrap();
        room.flow_state(repaired.id, viewer, relay_b, FlowState::Decoded, 4, &BTreeSet::new()).unwrap();
        room.set_screen_direct_limit(source, publication, None).unwrap();
        room.reconcile_with_pairs(&endpoints, 4, &pairs);
        let second = from(&room, source, false).unwrap();
        assert_ne!(first.id, second.id);
        let selected: BTreeSet<_> = room.flows().filter(|flow| flow.selected).map(|flow| flow.id).collect();
        assert!(selected.contains(&repaired.id));
        room.reconcile_with_pairs(&endpoints, 5, &pairs);
        assert_eq!(from(&room, source, false).unwrap().id, second.id);
        room.flow_state(second.id, viewer, source, FlowState::Failed, 6, &BTreeSet::new()).unwrap();
        for now in [6, 7] {
            room.reconcile_with_pairs(&endpoints, now, &pairs);
            assert_eq!(room.flows().map(|flow| flow.id).collect::<BTreeSet<_>>(), selected);
        }
    }

    #[test]
    fn expired_screen_shortcut_leaves_source_available_for_immediate_repair() {
        let id = Uuid::from_u128;
        let (mut room, endpoints, mut pairs) = screen_shortcut_room();
        assert!(screen_shortcut(&room).is_some());
        room.reconcile_with_pairs(&endpoints, SCREEN_PREPARE_MS, &pairs);
        assert!(screen_shortcut(&room).is_none());
        room.failed_pair(id(1), id(2));
        pairs.remove(&(id(1), id(2)));
        room.reconcile_with_pairs(&endpoints, SCREEN_PREPARE_MS + 1, &pairs);
        assert!(room
            .flows()
            .any(|flow| flow.sender == id(3) && flow.receiver == id(2) && flow.selected));
    }

    #[test]
    fn voice_uses_an_independent_confirmed_path_while_screen_plays() {
        let id = Uuid::from_u128;
        let (fixture, endpoints) = screen_room();
        let mut room = RoomRuntime::new(fixture.policy.clone());
        let (host, source, viewer) = (id(1), id(2), id(3));
        room.set_writer(host, crate::wire::HostingMode::Lightweight);
        room.publish(
            endpoints[&source].member,
            source,
            id(10),
            Kind::Screen,
            screen_settings(),
            Some(crate::wire::ScreenSource::default()),
            None,
        )
        .unwrap();
        room.subscribe(endpoints[&viewer].member, viewer, id(10), true)
            .unwrap();
        let pairs = BTreeSet::from([(source, viewer)]);
        room.reconcile_with_pairs(&endpoints, 0, &pairs);
        let picture = room.flows().find(|flow| flow.receiver == viewer).unwrap();
        assert_eq!(picture.sender, source);
        room.flow_state(
            picture.id,
            viewer,
            source,
            FlowState::Decoded,
            1,
            &BTreeSet::new(),
        )
        .unwrap();

        for peer in [source, viewer] {
            room.failed_pair(host, peer);
        }
        room.reconcile_with_pairs(&endpoints, 2, &pairs);
        assert!(room
            .flows()
            .any(|flow| flow.id == picture.id && flow.proof == Some(FlowState::Decoded)));
        assert_eq!(room.next_route_deadline(), None);

        for peer in [host, viewer] {
            room.set_voice(endpoints[&peer].member, peer, true, false, false)
                .unwrap();
        }
        room.publish(
            endpoints[&host].member,
            host,
            id(20),
            Kind::Voice,
            None,
            None,
            None,
        )
        .unwrap();
        room.reconcile_with_pairs(&endpoints, 3, &pairs);
        assert!(!room.flows().any(|flow| flow.publication_id == id(20)));
        let pairs = BTreeSet::from([(source, viewer), (host, viewer)]);
        room.reconcile_with_pairs(&endpoints, 4, &pairs);
        assert!(room.flows().any(|flow| flow.publication_id == id(20)
            && flow.sender == host
            && flow.receiver == viewer));
        assert!(room
            .flows()
            .any(|flow| flow.id == picture.id && flow.proof == Some(FlowState::Decoded)));
    }

    #[test]
    fn a_two_hop_viewer_keeps_its_parent_until_the_link_fails() {
        let id = Uuid::from_u128;
        let (mut room, endpoints) = screen_room();
        for relay in [id(1), id(2)] {
            room.subscribe(endpoints[&relay].member, relay, id(10), true).unwrap();
        }
        let mut pairs = confirmed_pairs(&[(1, 3), (2, 3), (2, 4)]);
        room.failed_pair(id(1), id(2));
        room.reconcile_with_pairs(&endpoints, 1, &pairs);
        for flow in room.flows().collect::<Vec<_>>() {
            room.flow_state(flow.id, flow.receiver, flow.sender, FlowState::Decoded, 2, &BTreeSet::new()).unwrap();
        }
        pairs.insert((id(1), id(4)));
        room.reconcile_with_pairs(&endpoints, 3, &pairs);
        assert!(room.flows().all(|f| f.selected));
        assert!(room.flows().any(|f| f.receiver == id(4) && f.sender == id(2)));
        room.failed_pair(id(2), id(4));
        pairs.remove(&(id(2), id(4)));
        room.reconcile_with_pairs(&endpoints, 4, &pairs);
        assert!(room.flows().any(|f| f.receiver == id(4) && f.sender == id(1) && f.selected));
    }


    #[test]
    fn physical_recovery_uses_confirmed_pairs_without_a_room_retry_timer() {
        let id = Uuid::from_u128;
        for count in [2, 3] {
            let mut endpoints: BTreeMap<_, _> = (1..=count)
                .map(|n| {
                    (
                        id(n),
                        Endpoint {
                            helper_session_id: None,
                            linked_forwarding_limit: None,
                            member: crate::Member { user_id: id(n) },
                            can_use_peer_transport: true,
                            can_forward_strict_video: false,
                            connected: true,
                        },
                    )
                })
                .collect();
            let mut room = RoomRuntime::new(
                RoomState::new(
                    "repair".into(),
                    "Repair".into(),
                    Default::default(),
                    id(1),
                    RoomAccess::Public,
                    false,
                    None,
                )
                .unwrap(),
            );
            room.set_writer(id(1), crate::wire::HostingMode::Lightweight);
            for (session, endpoint) in &endpoints {
                room.browse(endpoint.member, *session, true).unwrap();
                room.set_voice(endpoint.member, *session, true, true, false)
                    .unwrap();
            }
            let mut pairs: BTreeSet<_> = (2..=count).map(|n| (id(1), id(n))).collect();
            room.reconcile_with_pairs(&endpoints, 0, &pairs);
            room.publish(
                endpoints[&id(1)].member,
                id(1),
                id(10),
                Kind::Screen,
                screen_settings(),
                Some(crate::wire::ScreenSource::default()),
                None,
            )
            .unwrap();
            for n in 2..=count {
                room.subscribe(endpoints[&id(n)].member, id(n), id(10), true)
                    .unwrap();
            }
            room.reconcile_with_pairs(&endpoints, 0, &pairs);
            for flow in room.flows().collect::<Vec<_>>() {
                room.flow_state(
                    flow.id,
                    flow.receiver,
                    flow.sender,
                    FlowState::Decoded,
                    1,
                    &BTreeSet::new(),
                )
                .unwrap();
            }
            room.reconcile_with_pairs(&endpoints, 1, &pairs);
            let old = room.flows().find(|flow| flow.receiver == id(2)).unwrap();
            let healthy = room.flows().find(|flow| flow.receiver == id(3));
            let preparing = if count == 3 {
                room.publish(
                    endpoints[&id(3)].member,
                    id(3),
                    id(11),
                    Kind::Screen,
                    screen_settings(),
                    Some(crate::wire::ScreenSource::default()),
                    None,
                )
                .unwrap();
                room.subscribe(endpoints[&id(1)].member, id(1), id(11), true)
                    .unwrap();
                room.reconcile_with_pairs(&endpoints, 1, &pairs);
                Some(
                    room.flows()
                        .find(|flow| flow.publication_id == id(11))
                        .unwrap(),
                )
            } else {
                None
            };
            room.failed_pair(id(1), id(2));
            pairs.remove(&(id(1), id(2)));
            if count == 3 {
                pairs.insert((id(2), id(3)));
            }
            room.reconcile_with_pairs(&endpoints, 2, &pairs);
            if count == 3 {
                assert!(room
                    .flows()
                    .any(|flow| flow.sender == id(3) && flow.receiver == id(2)));
                room.failed_pair(id(3), id(2));
                pairs.remove(&(id(2), id(3)));
            }
            room.reconcile_with_pairs(&endpoints, 3, &pairs);
            let independent_deadline = preparing.as_ref().map(|_| 1 + SCREEN_PREPARE_MS);
            assert_eq!(room.next_route_deadline(), independent_deadline);
            room.reconcile_with_pairs(&endpoints, 1_000, &pairs);
            assert_eq!(room.next_route_deadline(), independent_deadline);
            assert!(!room.flows().any(|flow| flow.receiver == id(2)));
            let restored_at = 1_001;
            pairs.insert((id(1), id(2)));
            room.reconcile_with_pairs(&endpoints, restored_at, &pairs);
            let restored = room.flows().find(|flow| flow.receiver == id(2)).unwrap();
            assert_ne!(restored.id, old.id);
            assert_eq!(
                room.next_route_deadline(),
                Some(if preparing.is_some() {
                    1 + SCREEN_PREPARE_MS
                } else {
                    restored_at + SCREEN_PREPARE_MS
                })
            );
            if let Some(healthy) = healthy {
                assert!(room
                    .flows()
                    .any(|flow| flow.id == healthy.id && flow.selected));
            }
            let view = room.snapshot(endpoints[&id(2)].member, id(2)).unwrap();
            assert!(view.room.reading && view.subscriptions.contains(&id(10)));
            assert!(view
                .publications
                .iter()
                .any(|p| p.id == id(10) && p.session_id == id(1)));
            assert_eq!(
                room.flow_state(
                    old.id,
                    id(2),
                    id(1),
                    FlowState::Decoded,
                    restored_at,
                    &BTreeSet::new()
                ),
                Err("unassigned_flow")
            );
            room.flow_state(
                restored.id,
                id(2),
                id(1),
                FlowState::Decoded,
                restored_at + 1,
                &BTreeSet::new(),
            )
            .unwrap();
            if let Some(preparing) = preparing {
                assert!(room.flows().any(|flow| flow.id == preparing.id));
                room.flow_state(
                    preparing.id,
                    preparing.receiver,
                    preparing.sender,
                    FlowState::Decoded,
                    restored_at + 1,
                    &BTreeSet::new(),
                )
                .unwrap();
            }
            room.reconcile_with_pairs(&endpoints, restored_at + 1, &pairs);
            assert_eq!(room.next_route_deadline(), None);
            if count == 2 {
                room.failed_pair(id(1), id(2));
                pairs.remove(&(id(1), id(2)));
                room.reconcile_with_pairs(&endpoints, 10_000, &pairs);
                assert_eq!(room.next_route_deadline(), None);
                endpoints.get_mut(&id(2)).unwrap().connected = false;
                room.reconcile_with_pairs(&endpoints, 10_001, &pairs);
                assert_eq!(room.next_route_deadline(), None);
                endpoints.get_mut(&id(2)).unwrap().connected = true;
                room.reconcile_with_pairs(&endpoints, 10_002, &pairs);
                assert_eq!(room.next_route_deadline(), None);
                room.subscribe(endpoints[&id(2)].member, id(2), id(10), false)
                    .unwrap();
                room.browse(endpoints[&id(2)].member, id(2), false).unwrap();
                room.set_voice(endpoints[&id(2)].member, id(2), false, true, false)
                    .unwrap();
                room.reconcile_with_pairs(&endpoints, 10_003, &pairs);
                assert_eq!(
                    room.next_route_deadline(),
                    None,
                    "no demand owns no repair wake"
                );
            }
        }
    }

    #[test]
    fn screen_transfer_requires_the_current_source_and_a_live_same_user_target() {
        let id = Uuid::from_u128;
        let (mut room, mut endpoints) = screen_room();
        endpoints.insert(id(5), endpoints[&id(3)].clone());
        let source = endpoints[&id(3)].member;
        assert_eq!(
            room.transfer_source(endpoints[&id(4)].member, id(4), id(10), id(5), &endpoints),
            Err("not_publication_owner")
        );
        assert_eq!(
            room.transfer_source(source, id(3), id(10), id(4), &endpoints),
            Err("forbidden")
        );
        endpoints.get_mut(&id(5)).unwrap().connected = false;
        assert_eq!(
            room.transfer_source(source, id(3), id(10), id(5), &endpoints),
            Err("source_unavailable")
        );
        endpoints.get_mut(&id(5)).unwrap().connected = true;
        endpoints.get_mut(&id(5)).unwrap().member = source;
        room.publish(
            source,
            id(5),
            id(11),
            Kind::Screen,
            screen_settings(),
            Some(crate::wire::ScreenSource::default()),
            None,
        )
        .unwrap();
        room.transfer_source(source, id(3), id(10), id(5), &endpoints)
            .unwrap();
        assert_eq!(room.publication(id(10)).unwrap().session_id, id(5));
        assert_eq!(room.publication(id(11)).unwrap().session_id, id(5));
        assert!(room
            .snapshot(endpoints[&id(4)].member, id(4))
            .unwrap()
            .subscriptions
            .contains(&id(10)));
    }

    #[test]
    fn screen_transfer_preserves_viewer_intent_and_unrelated_voice() {
        let id = Uuid::from_u128;
        let (mut room, mut endpoints) = screen_room();
        endpoints.insert(id(5), endpoints[&id(3)].clone());
        let source = endpoints[&id(3)].member;
        room.browse(source, id(5), true).unwrap();
        room.subscribe(source, id(5), id(10), true).unwrap();
        for session in [id(3), id(4)] {
            room.set_voice(endpoints[&session].member, session, true, false, false)
                .unwrap();
        }
        room.publish(source, id(3), id(11), Kind::Voice, None, None, None)
            .unwrap();
        let mut pairs = screen_room_pairs();
        pairs.insert((id(3), id(5)));
        room.reconcile_with_pairs(&endpoints, 4, &pairs);
        let old_screen: BTreeSet<_> = room
            .flows()
            .filter(|flow| flow.publication_id == id(10))
            .map(|flow| flow.id)
            .collect();
        let voice: BTreeSet<_> = room
            .flows()
            .filter(|flow| flow.publication_id == id(11))
            .map(|flow| flow.id)
            .collect();
        assert!(!voice.is_empty());

        room.transfer_source(source, id(3), id(10), id(5), &endpoints)
            .unwrap();
        pairs.insert((id(4), id(5)));
        room.reconcile_with_pairs(&endpoints, 5, &pairs);
        let picture = room.publication(id(10)).unwrap();
        assert_eq!(
            (picture.id, picture.user_id, picture.session_id),
            (id(10), source.user_id, id(5))
        );
        assert!(picture.kind == Kind::Screen);
        assert!(room
            .snapshot(endpoints[&id(4)].member, id(4))
            .unwrap()
            .subscriptions
            .contains(&id(10)));
        assert!(!room
            .snapshot(source, id(5))
            .unwrap()
            .subscriptions
            .contains(&id(10)));

        assert_eq!(
            voice,
            room.flows()
                .filter(|flow| flow.publication_id == id(11))
                .map(|flow| flow.id)
                .collect()
        );
        assert_eq!(room.publication(id(11)).unwrap().session_id, id(3));
        assert!(room
            .flows()
            .filter(|flow| flow.publication_id == id(10))
            .all(|flow| !old_screen.contains(&flow.id)));
        assert!(room.flows().any(|flow| flow.publication_id == id(10)
            && flow.sender == id(5)
            && flow.input_flow_id.is_none()));
        assert_eq!(room.unpublish(id(3), id(10)), Err("not_publication_owner"));
        for (now, watching) in [(6, false), (7, true)] {
            room.subscribe(endpoints[&id(4)].member, id(4), id(10), watching)
                .unwrap();
            room.reconcile_with_pairs(&endpoints, now, &pairs);
            assert_eq!(
                room.flows().any(|flow| flow.publication_id == id(10)),
                watching
            );
            assert_eq!(
                voice,
                room.flows()
                    .filter(|flow| flow.publication_id == id(11))
                    .map(|flow| flow.id)
                    .collect()
            );
        }
        room.unpublish(id(5), id(10)).unwrap();
        room.reconcile_with_pairs(&endpoints, 8, &pairs);
        assert_eq!(voice, room.flows().map(|flow| flow.id).collect());
    }

    #[test]
    fn same_endpoint_source_change_preserves_proven_paths_and_retires_old_preparation() {
        let id = Uuid::from_u128;
        let (mut room, endpoints) = screen_room();
        let mut pairs = screen_room_pairs();
        let source = endpoints[&id(3)].member;
        let before: BTreeMap<_, _> = room
            .flows()
            .map(|flow| ((flow.sender, flow.receiver), flow.id))
            .collect();
        room.flow_state(
            before[&(id(3), id(1))],
            id(1),
            id(3),
            FlowState::Forwardable,
            1,
            &BTreeSet::new(),
        )
        .unwrap();
        room.reconcile_with_pairs(&endpoints, 1, &pairs);
        room.transfer_source(source, id(3), id(10), id(3), &endpoints)
            .unwrap();
        room.reconcile_with_pairs(&endpoints, 2, &pairs);
        let after: BTreeMap<_, _> = room
            .flows()
            .map(|flow| ((flow.sender, flow.receiver), flow.id))
            .collect();
        assert_eq!(before[&(id(3), id(1))], after[&(id(3), id(1))]);
        assert_ne!(before[&(id(1), id(2))], after[&(id(1), id(2))]);
        assert_ne!(before[&(id(2), id(4))], after[&(id(2), id(4))]);
        assert_eq!(room.next_route_deadline(), Some(2 + SCREEN_PREPARE_MS));
        assert_eq!(
            room.flow_state(
                before[&(id(1), id(2))],
                id(2),
                id(1),
                FlowState::Decoded,
                3,
                &BTreeSet::new()
            ),
            Err("unassigned_flow")
        );

        pairs.insert((id(2), id(3)));
        for now in 4..=6 {
            let selected: Vec<_> = room.flows().filter(|flow| flow.selected).collect();
            for flow in selected {
                room.flow_state(
                    flow.id,
                    flow.receiver,
                    flow.sender,
                    FlowState::Decoded,
                    now,
                    &BTreeSet::new(),
                )
                .unwrap();
            }
            room.reconcile_with_pairs(&endpoints, now, &pairs);
        }
        let selected: BTreeSet<_> = room
            .flows()
            .filter(|flow| flow.selected)
            .map(|flow| flow.id)
            .collect();
        let trial: Vec<_> = room.flows().filter(|flow| !flow.selected).collect();
        assert!(!trial.is_empty());
        room.transfer_source(source, id(3), id(10), id(3), &endpoints)
            .unwrap();
        room.reconcile_with_pairs(&endpoints, 7, &pairs);
        assert_eq!(
            selected,
            room.flows()
                .filter(|flow| flow.selected)
                .map(|flow| flow.id)
                .collect()
        );
        for flow in trial {
            assert_eq!(
                room.flow_state(
                    flow.id,
                    flow.receiver,
                    flow.sender,
                    FlowState::SwitchReady,
                    8,
                    &BTreeSet::new()
                ),
                Err("unassigned_flow")
            );
        }
    }

    #[test]
    fn media_preparation_waits_for_the_upstream_without_extending_its_own_deadline() {
        let id = Uuid::from_u128;
        let (mut room, endpoints) = screen_room();
        let mut pairs = screen_room_pairs();
        let publication = id(10);
        let flows: BTreeMap<_, _> = room
            .flows()
            .map(|flow| ((flow.sender, flow.receiver), flow.id))
            .collect();
        assert_eq!(
            flows.keys().copied().collect::<BTreeSet<_>>(),
            BTreeSet::from([(id(3), id(1)), (id(1), id(2)), (id(2), id(4))])
        );
        assert_eq!(room.next_route_deadline(), Some(SCREEN_PREPARE_MS));
        room.reconcile_with_pairs(&endpoints, 10_000, &pairs);
        assert_eq!(room.next_route_deadline(), Some(SCREEN_PREPARE_MS));

        room.flow_state(
            flows[&(id(3), id(1))],
            id(1),
            id(3),
            FlowState::Forwardable,
            19_000,
            &BTreeSet::new(),
        )
        .unwrap();
        room.reconcile_with_pairs(&endpoints, 19_000, &pairs);
        assert_eq!(room.next_route_deadline(), Some(39_000));
        assert!(!room.expire_media(20_000));

        room.flow_state(
            flows[&(id(1), id(2))],
            id(2),
            id(1),
            FlowState::Forwardable,
            38_000,
            &BTreeSet::new(),
        )
        .unwrap();
        room.reconcile_with_pairs(&endpoints, 38_000, &pairs);
        assert_eq!(room.next_route_deadline(), Some(58_000));
        assert!(!room.expire_media(39_000));
        assert!(room.expire_media(58_000));
        pairs.insert((id(3), id(4)));
        room.reconcile_with_pairs(&endpoints, 58_000, &pairs);
        assert!(room.flows().all(|flow| flow.id != flows[&(id(2), id(4))]));
        assert!(room
            .flows()
            .any(|flow| flow.sender == id(3) && flow.receiver == id(4)));

        assert_eq!(room.next_route_deadline(), Some(78_000));

        room.subscribe(endpoints[&id(4)].member, id(4), publication, false)
            .unwrap();
        room.reconcile_with_pairs(&endpoints, 60_000, &pairs);
        assert!(room.flows().next().is_none());
        assert_eq!(room.next_route_deadline(), None);
        assert!(!room.expire_media(78_000));
    }

    fn branch_candidate(
        relay_watching: bool,
    ) -> (
        RoomRuntime,
        BTreeMap<Uuid, Endpoint>,
        BTreeSet<(Uuid, Uuid)>,
        Vec<Flow>,
        Vec<Flow>,
    ) {
        let id = Uuid::from_u128;
        let (mut room, endpoints) = screen_room();
        let mut pairs = screen_room_pairs();
        room.subscribe(endpoints[&id(1)].member, id(1), id(10), true)
            .unwrap();
        room.subscribe(
            endpoints[&id(2)].member,
            id(2),
            id(10),
            relay_watching)
        .unwrap();
        // Room voice retains the same physical pairs during the screen change.
        for session in [id(3), id(4)] {
            room.set_voice(endpoints[&session].member, session, true, false, false)
                .unwrap();
        }
        room.publish(
            endpoints[&id(3)].member,
            id(3),
            id(11),
            Kind::Voice,
            None,
            None,
            None,
        )
        .unwrap();
        room.reconcile_with_pairs(&endpoints, 0, &pairs);
        let picture: Vec<_> = room
            .flows()
            .filter(|f| f.publication_id == id(10))
            .collect();
        for flow in &picture {
            room.flow_state(
                flow.id,
                flow.receiver,
                flow.sender,
                FlowState::Forwardable,
                1_000,
                &BTreeSet::new(),
            )
            .unwrap();
        }
        room.reconcile_with_pairs(&endpoints, 1_000, &pairs);
        assert!(
            room.flows().all(|f| f.selected),
            "watchers need an actual decoded baseline"
        );
        for flow in picture
            .iter()
            .filter(|f| f.receiver != id(2) || relay_watching)
        {
            room.flow_state(
                flow.id,
                flow.receiver,
                flow.sender,
                FlowState::Decoded,
                2_000,
                &BTreeSet::new(),
            )
            .unwrap();
        }
        pairs.insert((id(2), id(3)));
        room.reconcile_with_pairs(&endpoints, 2_000, &pairs);
        let shadow: Vec<_> = room.flows().filter(|f| !f.selected).collect();
        assert_eq!(
            shadow
                .iter()
                .map(|f| (f.sender, f.receiver))
                .collect::<BTreeSet<_>>(),
            BTreeSet::from([(id(3), id(2)), (id(2), id(4))])
        );
        let root = shadow.iter().find(|f| f.receiver == id(2)).unwrap();
        let child = shadow.iter().find(|f| f.receiver == id(4)).unwrap();
        assert_eq!(root.input_flow_id, None);
        assert_eq!(child.input_flow_id, Some(root.id));
        assert_eq!(room.next_route_deadline(), Some(22_000));
        (room, endpoints, pairs, picture, shadow)
    }

    #[test]
    fn screen_audience_follows_watch_intent_and_current_decoded_proof() {
        let id = Uuid::from_u128;
        let (mut room, endpoints) = screen_room();
        let audience = |room: &RoomRuntime, recipient| {
            room.snapshot(endpoints[&recipient].member, recipient)
                .unwrap()
                .publications
                .into_iter()
                .find(|publication| publication.id == id(10))
                .unwrap()
                .audience
        };
        let preparing = vec![PublicationAudience {
            controlling: false,
            waiting_reason: None,
            session_id: id(4),
            helper_session_id: None,
            state: AudienceState::Preparing,
        }];
        assert_eq!(audience(&room, id(3)), preparing);
        assert_eq!(audience(&room, id(4)), preparing);
        for flow in room.flows().collect::<Vec<_>>() {
            room.flow_state(
                flow.id,
                flow.receiver,
                flow.sender,
                FlowState::Forwardable,
                1,
                &BTreeSet::new(),
            )
            .unwrap();
        }
        assert_eq!(audience(&room, id(3)), preparing);
        let flow = room.flows().find(|flow| flow.receiver == id(4)).unwrap();
        room.flow_state(
            flow.id,
            flow.receiver,
            flow.sender,
            FlowState::Decoded,
            2,
            &BTreeSet::new(),
        )
        .unwrap();
        let active = vec![PublicationAudience {
            controlling: false,
            waiting_reason: None,
            session_id: id(4),
            helper_session_id: None,
            state: AudienceState::Active,
        }];
        assert_eq!(audience(&room, id(3)), active);
        assert_eq!(audience(&room, id(4)), active);
        // Reading/voice/forwarding never turn an endpoint into a screen watcher.
        assert!(room.reading(id(2)) && room.voice_joined(id(2)));
        room.flow_state(
            flow.id,
            flow.receiver,
            flow.sender,
            FlowState::Failed,
            3,
            &BTreeSet::new(),
        )
        .unwrap();
        assert_eq!(audience(&room, id(3))[0].state, AudienceState::Failed);
        // The viewer reads its own delivery failure from its own entry, by session.
        assert!(audience(&room, id(4)).contains(&PublicationAudience {
            controlling: false,
            waiting_reason: None,
            session_id: id(4),
            helper_session_id: None,
            state: AudienceState::Failed,
        }));

        let (mut room, mut endpoints, pairs, _, _) = branch_candidate(false);
        let viewer = endpoints[&id(4)].member;
        let expected = vec![
            PublicationAudience {
                controlling: false,
                waiting_reason: None,
                session_id: id(1),
                helper_session_id: None,
                state: AudienceState::Active,
            },
            PublicationAudience {
                controlling: false,
                waiting_reason: None,
                session_id: id(4),
                helper_session_id: None,
                state: AudienceState::Active,
            },
        ];
        let snapshot = |room: &RoomRuntime| room.snapshot(viewer, id(4)).unwrap();
        assert_eq!(snapshot(&room).publications[0].audience, expected);
        assert!(snapshot(&room).publications[1].audience.is_empty());
        // The relay's prepared shadow does not replace a decoded incumbent or add a person.
        endpoints.get_mut(&id(4)).unwrap().connected = false;
        room.reconcile_with_pairs(&endpoints, 2_001, &pairs);
        assert_eq!(snapshot(&room).publications[0].audience, expected);
        endpoints.remove(&id(4));
        room.reconcile_with_pairs(&endpoints, 2_002, &pairs);
        assert_eq!(snapshot(&room).publications[0].audience, expected[..1]);
    }

    #[test]
    fn internal_branch_waits_for_all_viewers_then_adopts_the_entire_warmed_lineage() {
        let id = Uuid::from_u128;
        for relay_watching in [false, true] {
            let (mut room, endpoints, pairs, old, shadow) = branch_candidate(relay_watching);
            let voice: BTreeSet<_> = room
                .flows()
                .filter(|f| f.publication_id == id(11))
                .map(|f| f.id)
                .collect();
            let relay = shadow.iter().find(|f| f.receiver == id(2)).unwrap();
            let viewer = shadow.iter().find(|f| f.receiver == id(4)).unwrap();
            assert!(!room
                .flow_state(
                    viewer.id,
                    viewer.receiver,
                    viewer.sender,
                    FlowState::SwitchReady,
                    3_000,
                    &BTreeSet::new()
                )
                .unwrap());
            assert_eq!(room.next_route_deadline(), Some(22_000));
            assert!(old
                .iter()
                .all(|old| room.flows().any(|f| f.id == old.id && f.selected)));
            if relay_watching {
                assert!(!room
                    .flow_state(
                        relay.id,
                        relay.receiver,
                        relay.sender,
                        FlowState::Decoded,
                        4_000,
                        &BTreeSet::new()
                    )
                    .unwrap());
            }
            assert!(room
                .flow_state(
                    relay.id,
                    relay.receiver,
                    relay.sender,
                    if relay_watching {
                        FlowState::SwitchReady
                    } else {
                        FlowState::Forwardable
                    },
                    4_000,
                    &BTreeSet::new()
                )
                .unwrap());
            room.reconcile_with_pairs(&endpoints, 4_000, &pairs);
            let screens: Vec<_> = room
                .flows()
                .filter(|f| f.publication_id == id(10))
                .collect();
            assert_eq!(screens.len(), 3);
            assert!(screens.iter().all(|f| f.selected));
            for warm in &shadow {
                let adopted = screens.iter().find(|f| f.id == warm.id).unwrap();
                assert_eq!(
                    adopted.input_flow_id, warm.input_flow_id,
                    "commit never rebinds the warm sender"
                );
            }
            for retired in old.iter().filter(|f| f.receiver != id(1)) {
                assert_eq!(
                    room.flow_state(
                        retired.id,
                        retired.receiver,
                        retired.sender,
                        FlowState::Failed,
                        5_000,
                        &BTreeSet::new()
                    ),
                    Err("unassigned_flow")
                );
            }
            assert_eq!(room.next_route_deadline(), None);
            assert_eq!(
                room.flows()
                    .filter(|f| f.publication_id == id(11))
                    .map(|f| f.id)
                    .collect::<BTreeSet<_>>(),
                voice
            );
        }
    }
    #[test]
    fn failed_or_expired_shadow_preserves_the_committed_branch_and_attempt_lifetime() {
        let id = Uuid::from_u128;
        for timeout in [false, true] {
            let (mut room, endpoints, pairs, old, shadow) = branch_candidate(true);
            let viewer = shadow.iter().find(|f| f.receiver == id(4)).unwrap();
            if timeout {
                assert!(room.expire_media(22_000));
            } else {
                assert!(room
                    .flow_state(
                        viewer.id,
                        viewer.receiver,
                        viewer.sender,
                        FlowState::Failed,
                        21_999,
                        &BTreeSet::new()
                    )
                    .unwrap());
            }
            room.reconcile_with_pairs(&endpoints, 22_000, &pairs);
            assert!(old
                .iter()
                .all(|old| room.flows().any(|f| f.id == old.id && f.selected)));
            assert!(shadow
                .iter()
                .all(|old| !room.flows().any(|f| f.id == old.id)));
            for receiver in [id(1), id(2), id(4)] {
                assert!(
                    room.snapshot(endpoints[&receiver].member, receiver)
                        .unwrap()
                        .publications
                        .iter()
                        .flat_map(|publication| &publication.audience)
                        .all(|viewer| viewer.session_id != receiver
                            || viewer.state != AudienceState::Failed),
                    "an optional candidate does not fail its healthy incumbent"
                );
            }
            // A different target may be attempted, but toggling local watching
            // cannot reset the relay's consumed source-path attempt.
            room.subscribe(endpoints[&id(2)].member, id(2), id(10), false)
                .unwrap();
            room.reconcile_with_pairs(&endpoints, 23_000, &pairs);
            room.subscribe(endpoints[&id(2)].member, id(2), id(10), true)
                .unwrap();
            room.reconcile_with_pairs(&endpoints, 24_000, &pairs);
            assert!(!room.flows().any(|f| !f.selected && f.receiver == id(2)));
        }
    }

    #[test]
    fn branch_proofs_refresh_independently_and_decoded_withdraws_only_its_permission() {
        let id = Uuid::from_u128;
        for withdrawal in [false, true] {
            let (mut room, endpoints, pairs, old, shadow) = branch_candidate(true);
            let relay = shadow.iter().find(|f| f.receiver == id(2)).unwrap();
            let viewer = shadow.iter().find(|f| f.receiver == id(4)).unwrap();
            room.flow_state(
                relay.id,
                relay.receiver,
                relay.sender,
                FlowState::SwitchReady,
                3_000,
                &BTreeSet::new(),
            )
            .unwrap();
            assert_eq!(
                room.next_route_deadline(),
                Some(22_000),
                "first approval cannot consume another viewer's preparation time"
            );
            let pending_at = if withdrawal {
                room.flow_state(
                    relay.id,
                    relay.receiver,
                    relay.sender,
                    FlowState::Decoded,
                    4_000,
                    &BTreeSet::new(),
                )
                .unwrap();
                4_100
            } else {
                // This is a fresh observation, not a replay of the first approval.
                room.flow_state(
                    relay.id,
                    relay.receiver,
                    relay.sender,
                    FlowState::SwitchReady,
                    7_999,
                    &BTreeSet::new(),
                )
                .unwrap();
                assert_eq!(room.next_route_deadline(), Some(22_000));
                12_999 // Exactly five seconds: the refreshed proof is stale.
            };
            room.flow_state(
                viewer.id,
                viewer.receiver,
                viewer.sender,
                FlowState::SwitchReady,
                pending_at,
                &BTreeSet::new(),
            )
            .unwrap();
            room.reconcile_with_pairs(&endpoints, pending_at, &pairs);
            assert!(old
                .iter()
                .all(|old| room.flows().any(|f| f.id == old.id && f.selected)));
            assert!(
                shadow
                    .iter()
                    .all(|old| room.flows().any(|f| f.id == old.id && !f.selected)),
                "a stale or withdrawn permission does not expire the operation"
            );
            room.flow_state(
                relay.id,
                relay.receiver,
                relay.sender,
                FlowState::SwitchReady,
                pending_at + 100,
                &BTreeSet::new(),
            )
            .unwrap();
            assert!(shadow
                .iter()
                .all(|warm| room.flows().any(|f| f.id == warm.id && f.selected)));
            assert_eq!(room.next_route_deadline(), None);
        }
    }

    #[test]
    fn reconnecting_a_trial_leg_needs_fresh_permission_before_replacing_a_healthy_branch() {
        let (baseline, endpoints, pairs, old, shadow) = branch_candidate(true);
        let relay = shadow.iter().find(|f| f.receiver == Uuid::from_u128(2)).unwrap();
        let child = shadow.iter().find(|f| f.receiver == Uuid::from_u128(4)).unwrap();
        let up = BTreeSet::new();
        let sync = |room: &mut RoomRuntime, now, disconnected: &BTreeSet<_>| {
            room.set_network_policy(disconnected, Default::default());
            room.reconcile_with_pairs(&endpoints, now, &pairs);
            room.commit_ready_switches(now, disconnected);
        };
        let retained = |room: &RoomRuntime| old.iter().all(|f| room.flows().any(|now| now.id == f.id && now.selected));
        for edge in [(relay.receiver, relay.sender), (relay.sender, relay.receiver)] {
            let down = BTreeSet::from([edge]);
            for late in [false, true] {
                let mut room = baseline.clone();
                room.flow_state(relay.id, relay.receiver, relay.sender, FlowState::SwitchReady, 3_000, &up).unwrap();
                sync(&mut room, 3_100, &down);
                room.flow_state(child.id, child.receiver, child.sender, FlowState::SwitchReady, 3_200, &down).unwrap();
                if late {
                    room.flow_state(relay.id, relay.receiver, relay.sender, FlowState::SwitchReady, 3_210, &down).unwrap();
                }
                assert!(retained(&room));
                assert_eq!(room.next_route_deadline(), Some(22_000));

                // The connection can recover before the player withdraws its old permission.
                sync(&mut room, 3_300, &up);
                assert!(retained(&room));
                assert!(shadow.iter().all(|f| room.flows().any(|now|
                    now.id == f.id && !now.selected && now.proof == Some(FlowState::Decoded))));
                room.flow_state(relay.id, relay.receiver, relay.sender, FlowState::Decoded, 3_301, &up).unwrap();
                assert!(retained(&room));
                // The child's proof still counts.
                room.flow_state(relay.id, relay.receiver, relay.sender, FlowState::SwitchReady, 3_400, &up).unwrap();
                assert!(shadow.iter().all(|f| room.flows().any(|now| now.id == f.id && now.selected)));
            }
        }
    }

    #[test]
    fn watching_changes_cancel_shadow_consumers_without_changing_transit() {
        let id = Uuid::from_u128;
        let (mut room, endpoints, pairs, old, shadow) = branch_candidate(true);
        let relay = shadow.iter().find(|f| f.receiver == id(2)).unwrap();
        room.flow_state(
            relay.id,
            relay.receiver,
            relay.sender,
            FlowState::SwitchReady,
            3_000,
            &BTreeSet::new(),
        )
        .unwrap();
        room.subscribe(endpoints[&id(2)].member, id(2), id(10), false)
            .unwrap();
        room.reconcile_with_pairs(&endpoints, 4_000, &pairs);
        assert!(old
            .iter()
            .all(|old| room.flows().any(|f| f.id == old.id && f.selected)));
        assert!(shadow
            .iter()
            .all(|old| !room.flows().any(|f| f.id == old.id)));
    }

    #[test]
    fn incumbent_loss_replaces_the_whole_input_lineage_before_ordinary_media_repair() {
        let id = Uuid::from_u128;
        let (mut room, endpoints, pairs, old, shadow) = branch_candidate(true);
        let relay = old.iter().find(|f| f.receiver == id(2)).unwrap();
        room.flow_state(
            relay.id,
            relay.receiver,
            relay.sender,
            FlowState::Failed,
            3_000,
            &BTreeSet::new(),
        )
        .unwrap();
        let candidate = shadow.iter().find(|f| f.receiver == id(2)).unwrap();
        assert!(!room
            .flow_state(
                candidate.id,
                candidate.receiver,
                candidate.sender,
                FlowState::SwitchReady,
                3_000,
                &BTreeSet::new()
            )
            .unwrap());
        room.reconcile_with_pairs(&endpoints, 3_000, &pairs);
        let screens: Vec<_> = room
            .flows()
            .filter(|f| f.publication_id == id(10))
            .collect();
        assert!(screens.iter().all(|f| f.selected));
        for receiver in [id(2), id(4)] {
            let replacement = screens.iter().find(|f| f.receiver == receiver).unwrap();
            assert!(
                !old.iter().chain(&shadow).any(|f| f.id == replacement.id),
                "changed input means new lease even on an unchanged edge"
            );
        }
        let input = screens.iter().find(|f| f.receiver == id(2)).unwrap();
        let output = screens.iter().find(|f| f.receiver == id(4)).unwrap();
        assert_eq!(output.input_flow_id, Some(input.id));
        assert_eq!(room.next_route_deadline(), Some(23_000));
    }

    #[test]
    fn room_projection_obeys_private_access_before_exposing_activity() {
        let owner = Member {
            user_id: Uuid::new_v4(),
        };
        let viewer = Member {
            user_id: Uuid::new_v4(),
            ..owner
        };
        let owner_session = Uuid::new_v4();
        let viewer_session = Uuid::new_v4();
        let reader_session = Uuid::new_v4();
        let mut room = RoomRuntime::new(
            RoomState::new(
                "private".into(),
                "Friends".into(),
                Default::default(),
                owner.user_id,
                RoomAccess::Private,
                false,
                None,
            )
            .unwrap(),
        );
        room.policy.grants.insert(viewer.user_id);
        room.browse(viewer, reader_session, true).unwrap();
        let picture = Uuid::new_v4();
        let voice = Uuid::new_v4();
        room.publish(
            owner,
            owner_session,
            picture,
            Kind::Screen,
            screen_settings(),
            Some(crate::wire::ScreenSource::default()),
            None,
        )
        .unwrap();
        room.set_voice(owner, owner_session, true, false, false)
            .unwrap();
        room.publish(owner, owner_session, voice, Kind::Voice, None, None, None)
            .unwrap();
        room.set_voice(viewer, viewer_session, true, false, false)
            .unwrap();
        room.subscribe(viewer, viewer_session, picture, true)
            .unwrap();

        let admitted = room.snapshot(viewer, viewer_session).unwrap();
        assert!(admitted.room.reads());
        assert!(admitted.room.history_lineage.is_some());
        let projection = room.project(BTreeMap::from([(
            viewer_session,
            room.recipient(viewer, viewer_session, true, Uuid::nil(), |_| false).unwrap(),
        )]), &room.relay_limits(&BTreeMap::new()));
        assert!(
            projection
                .snapshot(viewer_session, false)
                .unwrap()
                .room
                .history_lineage
                .is_none()
        );
        assert_eq!(
            admitted
                .room
                .participant_session_ids
                .into_iter()
                .collect::<BTreeSet<_>>(),
            BTreeSet::from([owner_session, viewer_session, reader_session])
        );
        assert_eq!(admitted.publications.len(), 2);
        assert_eq!(
            admitted
                .publications
                .iter()
                .find(|p| p.id == picture)
                .unwrap()
                .audience,
            vec![PublicationAudience {
                controlling: false,
                waiting_reason: None,
                session_id: viewer_session,
                helper_session_id: None,
                state: AudienceState::Preparing
            }]
        );
        assert_eq!(
            serde_json::to_value(&admitted.publications).unwrap(),
            serde_json::to_value(&room.snapshot(owner, owner_session).unwrap().publications)
                .unwrap()
        );
        assert_eq!(admitted.voice.len(), 2);
        assert_eq!(
            admitted.subscriptions.into_iter().collect::<BTreeSet<_>>(),
            BTreeSet::from([picture, voice]),
        );

        room.revoke(owner, viewer).unwrap();
        room.reconcile_with_pairs(
            &[(owner_session, owner), (viewer_session, viewer)]
                .into_iter()
                .map(|(session, member)| {
                    (
                        session,
                        Endpoint {
                            helper_session_id: None,
                            linked_forwarding_limit: None,
                            member,
                            can_use_peer_transport: true,
                            can_forward_strict_video: false,
                            connected: true,
                        },
                    )
                })
                .collect(),
            0,
            &Default::default(),
        );
        let locked = room.snapshot(viewer, viewer_session).unwrap();
        assert!(!locked.room.reads());
        assert!(locked.room.history_lineage.is_none());
        assert!(!locked.room.manages());
        assert!(locked.room.participant_session_ids.is_empty());
        assert!(locked.room.file_activity.is_empty());
        assert!(locked.publications.is_empty());
        assert!(locked.voice.is_empty());
        assert!(locked.subscriptions.is_empty());

        room.update(
            owner,
            "Friends".into(),
            Default::default(),
            RoomAccess::Private,
            true,
            None,
            None,
        )
        .unwrap();
        assert!(room.snapshot(viewer, viewer_session).is_none());
        let own = room.snapshot(owner, owner_session).unwrap();
        assert!(own.room.reads() && own.room.manages());
        assert_eq!(own.publications.len(), 2);
        assert!(own
            .publications
            .iter()
            .all(|publication| publication.audience.is_empty()));
    }
}
