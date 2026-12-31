use super::*;
use crate::room::RoomRuntime;

struct Pending {
    before: Option<RoomRuntime>,
    action: HostAction,
    reply: Option<RoomReply>,
}

struct RoomAuthority {
    // Peer turns reconcile routing on the channel's clock alongside this endpoint snapshot.
    channel_now: u64,
    confirmed_pairs: BTreeSet<(Uuid, Uuid)>,
    channel_owner_id: Uuid,
    binding_id: Uuid,
    host_session_id: Uuid,
    revision: u64,
    endpoints: BTreeMap<Uuid, Endpoint>,
    reaction_nonces: BTreeMap<Uuid, u64>,
}

pub struct RoomHost {
    authority: Option<RoomAuthority>,
    room: RoomRuntime,
    // A failed admission rolls back room changes but still consumes its password attempt.
    password_retry_at: BTreeMap<Uuid, u64>,
    pending: Option<Pending>,
}


impl RoomHost {
    pub fn new(policy: RoomState) -> Self {
        Self {
            authority: None,
            room: RoomRuntime::new(policy),
            password_retry_at: BTreeMap::new(),
            pending: None,
        }
    }
    pub fn installation(&self) -> Uuid { self.room.history_lineage() }

    pub fn seed_history(&mut self, history_lineage: Uuid, last_seq: u64) -> Result<(), &'static str> {
        self.room.seed_history(history_lineage, last_seq)
    }
    pub fn policy(&self) -> &RoomState {
        self.room.policy()
    }
    pub fn summary(&self) -> RoomSummary {
        RoomSummary::from_policy(self.policy())
    }

    /// Called inside the adapter's existing serialized room storage turn.
    /// Only the authenticated domain input can replace these authority facts.
    pub fn prepare_peer(
        &mut self,
        packet: &crate::conversation::ConversationPacket,
        now: u64,
    ) -> Result<crate::conversation::PreparedConversation, &'static str> {
        use crate::conversation::{
            unfamiliar_reaction_target, ConversationCommand, ConversationRecord,
            ConversationBody, ConversationWork, PreparedConversation, ReactionSnapshot,
            ReactionTarget, INTERACTION_REACTIONS,
        };
        let authority = self.authority.as_ref().ok_or("room_host_offline")?;
        let endpoint = authority
            .endpoints
            .get(&packet.address.sender)
            .ok_or("session_expired")?;
        let address = packet.address.clone();
        if address.recipient != authority.host_session_id
            || address.binding_id != authority.binding_id
            || address.room_id != self.room.policy().id
            || !crate::wire::valid_id(&address.request_id)
        {
            return Err("invalid_conversation_scope");
        }
        let body = ConversationBody::read(packet, &address, authority.host_session_id)?;
        if body.role != crate::conversation::ConversationRole::Command {
            return Err("invalid_conversation_scope");
        }
        let command = match serde::Deserialize::deserialize(body.raw) {
            Ok(command) => command,
            Err(_) if body.kind == "react" && unfamiliar_reaction_target(&body.raw["target"]) => {
                ConversationCommand::Unknown
            }
            Err(_) => {
                return Ok(PreparedConversation {
                    address,
                    work: Err("invalid_conversation"),
                })
            }
        };
        let actor = endpoint.member.user_id;
        let moderator = self.room.policy().moderates(actor, authority.channel_owner_id);
        let work = match command {
            ConversationCommand::Unknown => self
                .room
                .authorize(endpoint.member, crate::RoomPermission::Read)
                .and(Err("unsupported")),
            ConversationCommand::EditMessage { message_seq, message_id, text, mentions } => self.room.authorize(endpoint.member, crate::RoomPermission::Read).map(|()| ConversationWork::History(HistoryRequest::EditMessage {
                room_id: self.room.policy().id.clone(), message_seq, message_id, author_id: actor, text, mentions, now,
            })),
            ConversationCommand::DeleteMessage {
                message_seq,
                message_id,
            } => self
                .room
                .authorize(endpoint.member, crate::RoomPermission::Read)
                .and_then(|()| {
                    if message_seq == 0 || message_seq > self.room.last_message_seq() {
                        return Err("message_unavailable");
                    }
                    Ok(ConversationWork::History(HistoryRequest::DeleteMessage {
                        room_id: self.room.policy().id.clone(),
                        message_seq,
                        message_id,
                        author_id: (!moderator).then_some(actor),
                    }))
                }),
            ConversationCommand::ClearHistory { through_seq } => self
                .room
                .authorize(endpoint.member, crate::RoomPermission::Read)
                .and_then(|()| {
                    if !moderator {
                        return Err("forbidden");
                    }
                    if through_seq > self.room.last_message_seq() {
                        return Err("message_unavailable");
                    }
                    Ok(ConversationWork::History(HistoryRequest::ClearHistory {
                        room_id: self.room.policy().id.clone(),
                        through_seq,
                    }))
                }),
            ConversationCommand::InteractionReady => self
                .room
                .authorize(endpoint.member, crate::RoomPermission::Read)
                .map(|()| {
                    ConversationWork::Immediate(ConversationRecord::InteractionReady {
                        server_time: now,
                        reaction_ids: INTERACTION_REACTIONS
                            .iter()
                            .map(|id| (*id).into())
                            .collect(),
                        source_reactions: self.room.source_reactions(),
                    })
                }),
            ConversationCommand::React {
                nonce,
                target,
                reaction,
            } => (|| {
                self.room
                    .authorize(endpoint.member, crate::RoomPermission::Read)?;
                if nonce == 0 {
                    return Err("invalid_reaction_nonce");
                }
                let repeated = nonce
                    <= authority
                        .reaction_nonces
                        .get(&packet.address.sender)
                        .copied()
                        .unwrap_or(0);
                let event = if repeated {
                    None
                } else {
                    Some(self.room.reaction(
                        endpoint.member,
                        packet.address.sender,
                        reaction,
                        target.clone(),
                        &authority.endpoints,
                        now,
                    )?)
                };
                if let ReactionTarget::Message {
                    message_seq,
                    message_id,
                } = target
                {
                    return Ok(ConversationWork::History(HistoryRequest::React {
                        room_id: self.room.policy().id.clone(),
                        message_seq,
                        message_id,
                        nonce,
                        event,
                    }));
                }
                let snapshot = match target {
                    ReactionTarget::Source { source } if repeated => Some(
                        ReactionSnapshot::Source(self.room.source_reaction(source)?),
                    ),
                    _ => None,
                };
                Ok(ConversationWork::Immediate(ConversationRecord::Reaction {
                    nonce,
                    event,
                    snapshot,
                }))
            })(),
            ConversationCommand::Chat {
                mentions,
                reply,
                inline_images,
                text,
                nonce,
                attachments,
            } => self
                .room
                .chat(
                    endpoint.member,
                    text,
                    nonce,
                    attachments,
                    inline_images,
                    mentions,
                    reply,
                    now,
                )
                .map(ConversationWork::History),
            ConversationCommand::History { before, parts } => self
                .room
                .history(
                    endpoint.member,
                    before,
                    crate::history::InlineImages::requested(&parts),
                )
                .map(ConversationWork::History),
            ConversationCommand::HistorySeek { after } => self
                .room
                .seek_history(endpoint.member, after)
                .map(ConversationWork::History),
        };
        Ok(PreparedConversation {
            address,
            work,
        })
    }

    /// The adapter's serialized room turn calls this only after its storage
    /// transaction completes. Failed work consumes neither a nonce nor a live effect.
    pub fn finish_peer(
        &mut self,
        address: crate::conversation::ConversationAddress,
        mut result: Result<crate::conversation::ConversationResult, &'static str>,
    ) -> crate::conversation::ConversationOutcome {
        use crate::conversation::{ConversationRecord, ConversationResult};
        let authority = self.authority.as_mut().expect("dispatched room input");
        if let Ok(ConversationResult::History(HistoryResult::Sent(confirmation))) = &result {
            self.room.advance_history(confirmation.message.message.seq);
        }
        let removed_files = match &result {
            Ok(ConversationResult::History(HistoryResult::MessageDeleted { message_seq })) => {
                Some(self.room.remove_message_files(*message_seq, *message_seq))
            }
            Ok(ConversationResult::History(HistoryResult::HistoryCleared { through_seq })) => {
                Some(self.room.remove_message_files(0, *through_seq))
            }
            _ => None,
        };
        let update_projection = removed_files
            .as_ref()
            .is_some_and(|participants| !participants.is_empty());
        if update_projection {
            self.room.reconcile_with_pairs(
                &authority.endpoints,
                authority.channel_now,
                &authority.confirmed_pairs,
            );
        }
        let committed = match &mut result {
            Ok(ConversationResult::History(HistoryResult::Reacted(confirmation))) => confirmation
                .event
                .as_ref()
                .map(|event| (confirmation.nonce, event, None)),
            Ok(ConversationResult::Immediate(ConversationRecord::Reaction {
                nonce,
                event,
                snapshot,
            })) => event.as_ref().map(|event| (*nonce, event, Some(snapshot))),
            _ => None,
        };
        if let Some((nonce, event, snapshot)) = committed {
            match self.room.commit_reaction(address.sender, event) {
                Ok(current) => {
                    if let Some(snapshot) = snapshot {
                        *snapshot = current;
                    }
                    authority.reaction_nonces.insert(address.sender, nonce);
                }
                Err(code) => result = Err(code),
            }
        }
        let edited = matches!(&result, Ok(ConversationResult::History(HistoryResult::MessageEdited(_))));
        crate::conversation::ConversationOutcome {
            address,
            result,
            projection_update: update_projection.then(|| self.output(None)),
            notice_recipients: removed_files.map_or_else(|| if edited { self.current_readers() } else { Vec::new() }, |participants| {
                self.readers_and_file_participants(&participants)
            }),
        }
    }

    /// Called inside the host adapter's serialized room turn.
    pub fn media_clear_request(&self) -> HistoryRequest {
        HistoryRequest::ClearMedia {
            room_id: self.policy().id.clone(),
            history_lineage: self.room.history_lineage(),
            through_seq: self.room.last_message_seq(),
        }
    }

    pub fn media_clear_replies(
        &self,
        through_seq: u64,
    ) -> Vec<crate::conversation::ConversationReply> {
        use crate::conversation::{ConversationAddress, ConversationRecord, ConversationReply};
        let Some(authority) = &self.authority else {
            return vec![];
        };
        let request_id = Uuid::new_v4().to_string();
        self.current_readers()
            .into_iter()
            .map(|recipient| ConversationReply {
                address: ConversationAddress {
                    room_id: self.policy().id.clone(),
                    binding_id: authority.binding_id,
                    sender: authority.host_session_id,
                    recipient,
                    request_id: request_id.clone(),
                },
                body: crate::conversation::WriterBody::Notice(
                    ConversationRecord::RoomMediaCleared { through_seq },
                ),
            })
            .collect()
    }

    pub fn current_readers(&self) -> Vec<Uuid> {
        self.readers_and_file_participants(&BTreeSet::new())
    }

    fn readers_and_file_participants(&self, participants: &BTreeSet<Uuid>) -> Vec<Uuid> {
        self.authority
            .as_ref()
            .map(|authority| {
                authority
                    .endpoints
                    .iter()
                    .filter_map(|(session, endpoint)| {
                        (endpoint.connected
                            && (self.room.reading(*session) || participants.contains(session))
                            && self
                                .room
                                .authorize(endpoint.member, crate::RoomPermission::Read)
                                .is_ok())
                        .then_some(*session)
                    })
                    .collect()
            })
            .unwrap_or_default()
    }

    pub fn dispatch(&mut self, input: HostInput) -> Result<HostWork, &'static str> {
        if self
            .authority
            .as_ref()
            .is_some_and(|authority| authority.binding_id != input.binding_id)
        {
            self.room.reset_routes();
        }
        self.room.set_network_policy(&input.disconnected_pairs, input.transit_policy);
        self.room.service_endpoint(
            input.service_endpoint,
            &input.endpoints,
            input.now,
            &input.confirmed_pairs,
        );
        let applied = self
            .authority
            .as_ref()
            .filter(|authority| authority.binding_id == input.binding_id)
            .map_or(0, |authority| authority.revision);
        for pair in input
            .failed_pairs
            .iter()
            .filter(|pair| pair.revision > applied)
        {
            self.room.failed_pair(pair.first, pair.second);
        }
        let mut reaction_nonces = self
            .authority
            .as_mut()
            .filter(|authority| authority.binding_id == input.binding_id)
            .map(|authority| std::mem::take(&mut authority.reaction_nonces))
            .unwrap_or_default();
        reaction_nonces.retain(|session, _| input.endpoints.contains_key(session));
        self.room
            .set_writer(input.host_session_id, input.hosting_mode);
        self.room
            .reconcile_with_pairs(&input.endpoints, input.now, &input.confirmed_pairs);
        if matches!(&input.action, HostAction::Sync) {
            self.room
                .commit_ready_switches(input.now, &input.disconnected_pairs);
        }
        let context = input.action.request_context();
        // Only commands and active routing can change the reconciled room before finish.
        let before = (context.is_some() || self.room.has_route_work()).then(|| self.room.clone());
        let mut work = HostWork {
            policy: None,
            history: None,
            delete: false,
        };
        let apply = (|| -> Result<RoomResult, &'static str> {
            let member = context
                .map(|c| {
                    input
                        .endpoints
                        .get(&c.session_id)
                        .map(|e| e.member)
                        .ok_or("session_expired")
                })
                .transpose()?;
            match &input.action {
                // Every dispatch has reconciled, and so expired, each publication above.
                HostAction::Unknown => unreachable!(),
                HostAction::Sync | HostAction::RouteWake => {}
                HostAction::RemoveHostedRoom { .. } => {
                    work.delete = true;
                    return Ok(RoomResult::Deleted { data_removed: true });
                }
                HostAction::RoomDataState {
                    context,
                    peer,
                    ready,
                } => {
                    self.room.room_data_state(context.session_id, *peer, *ready);
                }
                HostAction::RedeemRoomCode { digest, password, .. } => {
                    // A rotation can commit between channel lookup and this writer turn.
                    let invite = if password.is_some() {
                        if self.policy().password_code_digest().as_ref() != Some(digest) {
                            return Err("room_access_required");
                        }
                        None
                    } else {
                        if self.policy().has_password() || self.policy().invitation_digest().as_ref() != Some(digest) {
                            return Err("room_access_required");
                        }
                        let crate::wire::RoomInvitation::Available { key } = self.policy().invitation() else {
                            return Err("room_access_required");
                        };
                        Some(key)
                    };
                    if self.room.enter(member.unwrap(), password.as_deref(), invite.as_deref(), input.now, &mut self.password_retry_at)? {
                        work.policy = Some(self.policy().clone());
                    }
                }
                HostAction::Command { command: Command::EnterRoom { password, invite_key, .. }, .. } => {
                    if self.room.enter(
                        member.unwrap(), password.as_deref(), invite_key.as_deref(),
                        input.now, &mut self.password_retry_at,
                    )? {
                        work.policy = Some(self.policy().clone());
                    }
                }
                HostAction::Command { context, command } => {
                    if matches!(
                        command,
                        Command::DeleteRoom {
                            delete_data: true,
                            ..
                        }
                    ) {
                        self.room
                            .authorize(member.unwrap(), crate::RoomPermission::Manage)?;
                        work.delete = true;
                        return Ok(RoomResult::Deleted { data_removed: true });
                    }
                    let op = self.room.command(
                        member.unwrap(),
                        context.session_id,
                        command.clone(),
                        &input.endpoints,
                    )?;
                    if op.policy_changed {
                        work.policy = Some(self.policy().clone());
                    }
                    work.history = op.history;
                    return Ok(
                        if matches!(
                            command,
                            Command::StartWatch { .. } | Command::JoinWatch { mode: Some(_), .. }
                        ) {
                            RoomResult::WatchReady {
                                server_time: context.now,
                            }
                        } else {
                            op.result
                        },
                    );
                }
                HostAction::Revoke { target, .. } => {
                    self.room.revoke(member.unwrap(), *target)?;
                    work.policy = Some(self.policy().clone());
                }
                HostAction::FlowState {
                    context,
                    flow_id,
                    sender,
                    receiver,
                    state,
                } => {
                    if !state.permits_report(context.session_id, *sender, *receiver) {
                        return Err("unassigned_flow");
                    }
                    self.room.flow_state(
                        *flow_id,
                        *receiver,
                        *sender,
                        *state,
                        input.now,
                        &input.disconnected_pairs,
                    )?;
                }
            }
            Ok(RoomResult::Done)
        })();
        let result = match apply {
            Ok(result) => result,
            Err(code) => {
                self.room = before.as_ref().expect("a command has a rollback snapshot").clone();
                work = HostWork {
                    policy: None,
                    history: None,
                    delete: false,
                };
                RoomResult::Error { code: code.into() }
            }
        };
        let reply = context.cloned().map(|context| RoomReply { context, result });
        if before.is_some() {
            self.room
                .reconcile_with_pairs(&input.endpoints, input.now, &input.confirmed_pairs);
        }
        self.authority = Some(RoomAuthority {
            channel_now: input.now,
            confirmed_pairs: input.confirmed_pairs,
            channel_owner_id: input.channel_owner_id,
            binding_id: input.binding_id,
            host_session_id: input.host_session_id,
            revision: input.revision,
            endpoints: input.endpoints,
            reaction_nonces,
        });
        self.pending = Some(Pending {
            before,
            action: input.action,
            reply,
        });
        Ok(work)
    }

    pub fn finish(&mut self, history: Option<HistoryResult>) -> Result<HostOutput, &'static str> {
        let mut pending = self.pending.take().ok_or("no_room_operation")?;
        if let Some(result) = history {
            let HistoryResult::Attachment {
                author_id,
                message_seq,
                attachment,
            } = result
            else {
                unreachable!()
            };
            let HostAction::Command { context, command } = &pending.action else {
                unreachable!()
            };
            let authority = self.authority.as_ref().expect("dispatched room input");
            match command {
                Command::FileOffer { available: true, .. }
                    if authority.endpoints[&context.session_id].member.user_id != author_id =>
                {
                    pending.reply.as_mut().unwrap().result = RoomResult::Error { code: "forbidden".into() };
                }
                Command::FileOffer { sha256, .. }
                    if !attachment.sha256.eq_ignore_ascii_case(sha256) =>
                {
                    pending.reply.as_mut().unwrap().result = RoomResult::Error { code: "attachment_content_mismatch".into() };
                }
                Command::FileOffer { available, .. } => self.room.finish_file(
                    context.session_id,
                    message_seq,
                    author_id,
                    attachment,
                    true,
                    *available,
                ),
                Command::FileReceive { enabled, .. } => self.room.finish_file(
                    context.session_id,
                    message_seq,
                    author_id,
                    attachment,
                    false,
                    *enabled,
                ),
                _ => unreachable!(),
            }
            self.room.reconcile_with_pairs(
                &authority.endpoints,
                context.now,
                &authority.confirmed_pairs,
            );
        }
        Ok(self.output(pending.reply))
    }

    pub fn abort(&mut self, code: String) -> Result<HostOutput, &'static str> {
        let mut pending = self.pending.take().ok_or("no_room_operation")?;
        if let Some(before) = pending.before {
            self.room = before;
        }
        if let Some(reply) = &mut pending.reply {
            reply.result = RoomResult::Error { code };
        }
        Ok(self.output(pending.reply))
    }

    fn output(&self, reply: Option<RoomReply>) -> HostOutput {
        let authority = self.authority.as_ref().expect("dispatched room input");
        HostOutput {
            binding_id: authority.binding_id,
            revision: authority.revision,
            projection: self.room.projection(&authority.endpoints, authority.channel_owner_id),
            reply,
        }
        .within_domain_frame()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wire::Request;

    #[test]
    fn terminal_edges_round_trip_once_per_directed_pair() {
        #[derive(Serialize, Deserialize)]
        struct Advice(#[serde(with = "frontier_wire")] Vec<DeliveryFrontier>);

        let [source, relay, viewer, other] = [1, 2, 3, 4].map(Uuid::from_u128);
        let frontier = DeliveryFrontier {
            source,
            waiting: [viewer, other].into(),
            before: [(source, source)].into(),
            after: vec![relay, viewer, other],
            suffix: vec![1 << 5, 0], // viewer -> other
            bridges: vec![0],
            terminal: [(0, 1)].into(),
            terminal_bridges: [(0, 1)].into(),
        };
        let original = serde_json::to_value(Advice(vec![frontier])).unwrap();
        let mut duplicate_column = original.clone();
        let columns = duplicate_column[1][0]["after"].as_array_mut().unwrap();
        columns.push(columns[1].clone());
        assert!(serde_json::from_value::<Advice>(duplicate_column).is_err());
        let mut repeated = original.clone();
        for name in ["terminal", "terminal_bridges"] {
            let arcs = repeated[1][0][name].as_array_mut().unwrap();
            arcs.push(arcs[0].clone());
        }
        let decoded: Advice = serde_json::from_value(repeated).unwrap();
        let result = &decoded.0[0];
        assert_eq!(result.terminal.len(), 1);
        assert_eq!(result.terminal_bridges.len(), 1);
        let tails = result.confirmed_tails(|_, _| true);
        assert_eq!(tails.tail(viewer)[&relay], viewer);
        assert_eq!(tails.tail(other), [(other, other), (viewer, other)].into());
        assert_eq!(result.candidates(viewer).collect::<Vec<_>>(), [(source, viewer)]);
        assert_eq!(serde_json::to_value(decoded).unwrap(), original);
    }

    #[test]
    fn hosted_writer_sync_plans_cold_file_and_voice_between_participants() {
        let id = Uuid::from_u128;
        let (writer, source, receiver) = (id(1), id(2), id(3));
        let member = Member { user_id: source };
        let endpoints: BTreeMap<_, _> = [writer, source, receiver, id(6)]
            .into_iter()
            .map(|session| {
                (
                    session,
                    Endpoint {
                        helper_session_id: None,
                        linked_forwarding_limit: None,
                        member: Member { user_id: session },
                        can_use_peer_transport: true,
                        can_forward_strict_video: false,
                        connected: true,
                    },
                )
            })
            .collect();
        for voice in [false, true] {
            let mut host = RoomHost::new(
                RoomState::new(
                    "room".into(),
                    "Room".into(),
                    Default::default(),
                    source,
                    crate::wire::RoomAccess::Public,
                    false,
                    None,
                )
                .unwrap(),
            );
            let mut input = HostInput {
                hosting_mode: crate::wire::HostingMode::Hosted,
                channel_owner_id: writer,
                service_endpoint: None,
                transit_policy: Default::default(),
                now: 0,
                binding_id: id(4),
                host_session_id: writer,
                revision: 1,
                confirmed_pairs: Default::default(),
                disconnected_pairs: Default::default(),
                failed_pairs: vec![],
                endpoints: endpoints.clone(),
                action: HostAction::Sync,
            };
            host.dispatch(input.clone()).unwrap();
            assert!(
                host.finish(None)
                    .unwrap()
                    .projection
                    .capabilities
                    .attachments
            );
            // A chat reader is available before either participant starts delivery.
            let reader = Member { user_id: id(6) };
            host.room.browse(reader, id(6), true).unwrap();
            if voice {
                host.room.set_relay_capacity(reader, id(6), Some(0)).unwrap();
            }
            host.room.reconcile_with_pairs(&endpoints, 0, &Default::default());
            assert!(host.room.flows().next().is_none());
            if voice {
                for session in [source, receiver] {
                    host.room
                        .set_voice(Member { user_id: session }, session, true, true, false)
                        .unwrap();
                }
                host.room
                    .publish(member, source, id(5), crate::wire::Kind::Voice, None, None, None)
                    .unwrap();
            } else {
                let attachment = crate::AttachmentDescriptor {
                    id: id(5),
                    name: "file".into(),
                    media_type: "application/octet-stream".into(),
                    size: 3,
                    sha256: crate::attachment::sha256_hex(b"abc"),
                };
                // A waiting receiver and an unrelated idle offer cannot form a path.
                host.room.finish_file(receiver, 1, source, attachment.clone(), false, true);
                host.room.finish_file(source, 2, source, attachment.clone(), true, true);
                input.revision += 1;
                host.dispatch(input.clone()).unwrap();
                assert!(host.pending.as_ref().unwrap().before.is_none());
                let idle = host.abort("storage_failed".into()).unwrap().projection;
                let plan = &idle.views[&receiver].files[0];
                assert!(plan.receiving && plan.source_id.is_none() && plan.upstream.is_none());
                assert!(idle.views[&source].files.is_empty());
                assert!(idle.delivery_frontiers.is_empty() && idle.next_route_deadline.is_none());
                host.room.finish_file(source, 1, source, attachment.clone(), true, true);
                host.room.finish_file(receiver, 1, source, attachment, false, true);
            }
            input.revision += 1;
            host.dispatch(input.clone()).unwrap();
            assert!(host.pending.as_ref().unwrap().before.is_some());
            let waiting = host.finish(None).unwrap().projection;
            assert!(waiting.requested_pairs(Default::default(), None)[&(source, receiver)].waiting_route);
            assert!(waiting.flows.is_empty());
            if !voice {
                assert_eq!(waiting.views[&receiver].files[0].upstream, None);
            }
            input.revision += 1;
            input.confirmed_pairs.insert((source, receiver));
            host.dispatch(input.clone()).unwrap();
            let projection = host.finish(None).unwrap().projection;
            if voice {
                assert!(projection
                    .flows
                    .iter()
                    .any(|flow| flow.sender == source && flow.receiver == receiver));
                // Losing the last publisher is authoritative even if storage later aborts.
                input.endpoints.remove(&source);
                input.revision += 1;
                input.action = HostAction::RouteWake;
                host.dispatch(input.clone()).unwrap();
                let idle = host.abort("storage_failed".into()).unwrap().projection;
                assert!(idle.publications.is_empty() && idle.flows.is_empty());
                assert!(idle.views[&receiver].subscriptions.is_empty());
                assert!(idle.delivery_frontiers.is_empty() && idle.next_route_deadline.is_none());
                input.revision += 1;
                input.action = HostAction::Sync;
                host.dispatch(input).unwrap();
                assert!(host.finish(None).unwrap().projection == idle);
            } else {
                assert_eq!(projection.views[&receiver].files[0].upstream, Some(source));
                // When the direct pair fails, the available reader can carry the same request.
                input.revision += 1;
                input.failed_pairs.push(PairFailure {
                    first: source,
                    second: receiver,
                    revision: input.revision,
                });
                input.confirmed_pairs = [(source, id(6)), (receiver, id(6))].into();
                host.dispatch(input.clone()).unwrap();
                let projection = host.finish(None).unwrap().projection;
                assert_eq!(projection.views[&receiver].files[0].upstream, Some(id(6)));
                assert_eq!(projection.views[&id(6)].files[0].upstream, Some(source));
                // Endpoint retirement must clear the last transfer before the idle fast path.
                input.endpoints.remove(&receiver);
                input.confirmed_pairs.clear();
                input.action = HostAction::RouteWake;
                input.revision += 1;
                host.dispatch(input).unwrap();
                assert!(host.pending.as_ref().unwrap().before.is_none());
                let stopped = host.abort("storage_failed".into()).unwrap().projection;
                assert!(stopped.views.values().all(|view| view.files.is_empty()));
                assert!(!host.room.room_data_state(source, id(6), false));
            }
        }
    }

    #[test]
    fn counted_reactions_commit_once_and_follow_each_live_source_lifetime() {
        use crate::wire::ViewSource;
        use crate::conversation::{
            ConversationAddress, ConversationCommand, ConversationRecord, ConversationRequest,
            ConversationResult, ConversationWork, ReactionSnapshot, ReactionTarget, ConversationPacket,
            INTERACTION_REACTIONS,
        };
        let owner = Member {
            user_id: Uuid::new_v4(),
        };
        let sharer = Member {
            user_id: Uuid::new_v4(),
        };
        let (local, first, second, binding) = (
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
        );

        let endpoints = [(local, owner), (first, sharer), (second, sharer)]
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
            .collect();
        let mut host = RoomHost::new(
            RoomState::new(
                "room".into(),
                "Room".into(),
                Default::default(),
                owner.user_id,
                RoomAccess::Public,
                false,
                None,
            )
            .unwrap(),
        );
        host.dispatch(HostInput {
            hosting_mode: Default::default(),
            channel_owner_id: Uuid::nil(),
            service_endpoint: None,
            transit_policy: Default::default(),
            now: 0,
            binding_id: binding,
            host_session_id: local,
            revision: 1,
            endpoints,
            confirmed_pairs: Default::default(),
            disconnected_pairs: Default::default(),
            failed_pairs: vec![],
            action: HostAction::Sync,
        })
        .unwrap();
        host.finish(None).unwrap();
        let (a, b) = (Uuid::new_v4(), Uuid::new_v4());
        let settings = serde_json::from_value(serde_json::json!({"ceiling":{"resolution":{"width":640,"height":360},"maxFramerate":30,"maxBitrate":1000000},"degradationPreference":"balanced"})).unwrap();
        host.room
            .publish(
                sharer,
                first,
                a,
                crate::wire::Kind::Screen,
                Some(settings),
                Some(crate::wire::ScreenSource::default()),
                None,
            )
            .unwrap();
        host.room
            .publish(
                sharer,
                second,
                b,
                crate::wire::Kind::Screen,
                Some(settings),
                Some(crate::wire::ScreenSource::default()),
                None,
            )
            .unwrap();
        let send = |host: &mut RoomHost, nonce, target, reaction: &str, now, fail| {
            let request = ConversationRequest {
                address: ConversationAddress {
                    room_id: "room".into(),
                    binding_id: binding,
                    sender: local,
                    recipient: local,
                    request_id: format!("action-{nonce}"),
                },
                command: ConversationCommand::React {
                    nonce,
                    target,
                    reaction: reaction.into(),
                },
            };
            let prepared = host
                .prepare_peer(&ConversationPacket::from_message(&request).unwrap(), now)
                .unwrap();
            let result = if fail {
                Err("storage_failed")
            } else {
                prepared.work.map(|work| match work {
                    ConversationWork::Immediate(record) => ConversationResult::Immediate(record),
                    _ => panic!("live reaction needs no history write"),
                })
            };
            host.finish_peer(prepared.address, result)
                .replies()
                .unwrap()
                .remove(0)
                .content()
                .clone()
        };
        let target = ReactionTarget::Source { source: ViewSource::Screen(a) };
        assert!(matches!(
            send(&mut host, 1, target.clone(), "poop", 1000, true),
            ConversationRecord::Error { .. }
        ));
        assert!(host
            .room
            .source_reaction(ViewSource::Screen(a))
            .unwrap()
            .reactions
            .counts
            .is_empty());
        let first_event = send(&mut host, 1, target.clone(), "poop", 1000, false);
        assert!(first_event.broadcast().is_some());
        assert!(send(&mut host, 1, target.clone(), "poop", 1001, false)
            .broadcast()
            .is_none());
        assert!(
            matches!(send(&mut host, 2, target.clone(), "poop", 1001, false), ConversationRecord::Error { ref code } if code=="rate_limited")
        );
        let other = send(
            &mut host,
            2,
            ReactionTarget::Source { source: ViewSource::Screen(b) },
            "poop",
            1800,
            false,
        );
        assert!(
            matches!(other, ConversationRecord::Reaction { snapshot: Some(ReactionSnapshot::Source(ref value)), .. } if value.source == ViewSource::Screen(b)&&value.reactions.counts["poop"]==1)
        );
        for (index, reaction) in INTERACTION_REACTIONS.iter().enumerate() {
            let nonce = index as u64 + 3;
            assert!(send(
                &mut host,
                nonce,
                target.clone(),
                reaction,
                nonce * 800 + 200,
                false
            )
            .broadcast()
            .is_some());
        }
        assert_eq!(
            host.room
                .source_reaction(ViewSource::Screen(a))
                .unwrap()
                .reactions
                .counts
                .len(),
            16
        );
        assert_eq!(
            host.room.source_reaction(ViewSource::Screen(a)).unwrap().reactions.counts["poop"],
            2
        );
        host.room.set_paused(first, a, true).unwrap();
        host.room
            .publish(
                sharer,
                first,
                a,
                crate::wire::Kind::Screen,
                Some(settings),
                Some(crate::wire::ScreenSource::default()),
                None,
            )
            .unwrap();
        assert_eq!(
            host.room
                .source_reaction(ViewSource::Screen(a))
                .unwrap()
                .reactions
                .revision,
            17
        );
        let person = send(
            &mut host,
            19,
            ReactionTarget::Person {
                user_id: sharer.user_id,
            },
            "poop",
            16000,
            false,
        );
        assert!(matches!(
            person,
            ConversationRecord::Reaction {
                event: Some(_),
                snapshot: None,
                ..
            }
        ));
        assert_eq!(
            host.room
                .source_reaction(ViewSource::Screen(b))
                .unwrap()
                .reactions
                .revision,
            1
        );
        host.room.unpublish(first, a).unwrap();
        assert!(
            matches!(send(&mut host, 20, target, "poop", 16800, false), ConversationRecord::Error { ref code } if code=="publication_unavailable")
        );
        assert_eq!(host.room.source_reactions().len(), 1);
        let fresh = Uuid::new_v4();
        host.room
            .publish(
                sharer,
                first,
                fresh,
                crate::wire::Kind::Screen,
                Some(settings),
                Some(crate::wire::ScreenSource::default()),
                None,
            )
            .unwrap();
        assert!(host
            .room
            .source_reaction(ViewSource::Screen(fresh))
            .unwrap()
            .reactions
            .counts
            .is_empty());

        // A synchronized Watch and a screen can use the same opaque ID.
        let watch = ReactionTarget::Source { source: ViewSource::Watch(b) };
        assert!(matches!(send(&mut host, 21, watch.clone(), "heart", 17600, false),
            ConversationRecord::Error { ref code } if code == "target_unavailable"));
        host.room.start_watch(sharer, second, b, None,
            crate::wire::WatchSource::Media { url: "https://video.example/fixture.mp4".into() },
            crate::wire::WatchPlayback { timeline: crate::wire::WatchTimeline::Media,
                position: 0.0, paused: true, buffering: false, rate: 1.0, anchor_time: 0 },
            None, &BTreeMap::new(), None).unwrap();
        let accepted = send(&mut host, 21, watch.clone(), "heart", 17600, false);
        assert!(matches!(accepted, ConversationRecord::Reaction {
            snapshot: Some(ReactionSnapshot::Source(ref value)), ..
        } if value.source == ViewSource::Watch(b) && value.reactions.counts["heart"] == 1));
        assert!(accepted.broadcast().is_some());
        let retried = send(&mut host, 21, watch.clone(), "heart", 17601, false);
        assert!(matches!(retried, ConversationRecord::Reaction {
            event: None, snapshot: Some(ReactionSnapshot::Source(ref value)), ..
        } if value.reactions.revision == 1));
        assert!(retried.broadcast().is_none());
        let ready = ConversationRequest {
            address: ConversationAddress {
                room_id: "room".into(), binding_id: binding, sender: local, recipient: local,
                request_id: "ready".into(),
            },
            command: ConversationCommand::InteractionReady,
        };
        let ready = host.prepare_peer(&ConversationPacket::from_message(&ready).unwrap(), 17602).unwrap();
        assert!(matches!(ready.work,
            Ok(ConversationWork::Immediate(ConversationRecord::InteractionReady { ref source_reactions, .. }))
            if source_reactions.iter().any(|value| value.source == ViewSource::Watch(b) && value.reactions.counts["heart"] == 1)));
        assert_eq!(host.room.source_reaction(ViewSource::Screen(b)).unwrap().reactions.revision, 1);
        host.room.stop_watch(sharer, second, b).unwrap();
        assert!(host.room.source_reaction(ViewSource::Watch(b)).is_err());
        assert!(matches!(send(&mut host, 22, watch, "heart", 18400, false),
            ConversationRecord::Error { ref code } if code == "target_unavailable"));
    }

    #[test]
    fn authorized_entry_projects_a_new_endpoint_without_a_policy_write() {
        let owner = Member {
            user_id: Uuid::new_v4(),
        };
        let friend = Member {
            user_id: Uuid::new_v4(),
            ..owner
        };
        let host_session = Uuid::new_v4();
        let browser = Uuid::new_v4();
        let native = Uuid::new_v4();
        let binding = Uuid::new_v4();
        let mut host = RoomHost::new(
            RoomState::new(
                "room".into(),
                "Private room".into(),
                Default::default(),
                owner.user_id,
                RoomAccess::Private,
                true,
                Some("secret".into()),
            )
            .unwrap(),
        );
        let endpoint = |member| Endpoint {
            helper_session_id: None,
            linked_forwarding_limit: None,
            member,
            can_use_peer_transport: true,
            can_forward_strict_video: false,
            connected: true,
        };
        for (revision, session, password) in [(1, browser, Some("secret")), (2, native, None)] {
            let before = serde_json::to_value(host.policy()).unwrap();
            let mut endpoints =
                BTreeMap::from([(host_session, endpoint(owner)), (browser, endpoint(friend))]);
            if session == native {
                endpoints.insert(native, endpoint(friend));
            }
            let input = HostInput {
                hosting_mode: Default::default(),
                channel_owner_id: Uuid::nil(),
                service_endpoint: None,
                transit_policy: Default::default(),
                now: 0,
                binding_id: binding,
                host_session_id: host_session,
                revision,
                confirmed_pairs: Default::default(),
                disconnected_pairs: Default::default(),
                failed_pairs: Vec::new(),
                endpoints,
                action: HostAction::Command {
                    context: RequestContext {
                        connection: Uuid::new_v4(),
                        session_id: session,
                        request_id: Some(Uuid::new_v4().to_string()),
                        now: 0,
                    },
                    command: Command::EnterRoom {
                        room_id: "room".into(),
                        password: password.map(str::to_owned),
                        invite_key: None,
                    },
                },
            };
            assert_eq!(
                host.dispatch(input).unwrap().policy.is_some(),
                session == browser
            );
            let output = host.finish(None).unwrap();
            let room = output.projection.snapshot(session, true).unwrap().room;
            assert!(room.reads() && room.hidden);
            assert!(!room.reading);
            if session == native {
                assert_eq!(serde_json::to_value(host.policy()).unwrap(), before);
            }
        }
    }

    #[test]
    fn forwarded_room_updates_preserve_or_clear_the_password_and_picture() {
        let owner = Member {
            user_id: Uuid::new_v4(),
        };
        let session = Uuid::new_v4();
        let mut host = RoomHost::new(
            RoomState::new(
                "private".into(),
                "Original".into(),
                Default::default(),
                owner.user_id,
                RoomAccess::Private,
                true,
                Some("secret".into()),
            )
            .unwrap(),
        );
        let image = "data:image/png;base64,iVBORw0KGgo=";
        for (request, has_password, picture, capacity) in [
            (
                r#"{"type":"update_room","icon":"star","picture":"data:image/png;base64,iVBORw0KGgo=","roomId":"private","name":"Original","access":"private","hidden":true,"voiceBitrate":96000,"relayCapacity":3}"#,
                true,
                Some(image), Some(3),
            ),
            (
                r#"{"type":"update_room","icon":"couch","roomId":"private","name":"Renamed","access":"private","hidden":true,"voiceBitrate":96000}"#,
                true,
                Some(image), Some(3),
            ),
            (
                r#"{"type":"update_room","icon":"couch","roomId":"private","name":"Renamed","access":"private","hidden":true,"password":null,"picture":null,"relayCapacity":null}"#,
                false,
                None, None,
            ),
        ] {
            let input = HostInput {
                hosting_mode: Default::default(),
                channel_owner_id: Uuid::nil(),
                service_endpoint: None,
                transit_policy: Default::default(),
                now: 0,
                binding_id: Uuid::new_v4(),
                host_session_id: session,
                revision: 1,
                confirmed_pairs: Default::default(),
                disconnected_pairs: Default::default(),
                failed_pairs: Vec::new(),
                endpoints: BTreeMap::from([(
                    session,
                    Endpoint {
                        helper_session_id: None,
                        linked_forwarding_limit: None,
                        member: owner,
                        can_use_peer_transport: true,
                        can_forward_strict_video: false,
                        connected: true,
                    },
                )]),
                action: HostAction::Command {
                    context: RequestContext {
                        connection: Uuid::new_v4(),
                        session_id: session,
                        request_id: None,
                        now: 0,
                    },
                    command: Request::parse(request).ok().unwrap().command,
                },
            };
            // This is the actual domain -> WebSocket -> Browser Rust boundary.
            let input = serde_json::from_str(&serde_json::to_string(&input).unwrap()).unwrap();
            assert!(host.dispatch(input).unwrap().policy.is_some());
            let output = host.finish(None).unwrap();
            assert_eq!(output.projection.summary.has_password, has_password);
            assert_eq!(output.projection.summary.voice_bitrate, 96_000);
            let restored: RoomState =
                serde_json::from_str(&serde_json::to_string(host.policy()).unwrap()).unwrap();
            assert_eq!(restored.voice_bitrate, 96_000);
            assert_eq!(restored.relay_capacity, capacity);
            assert_eq!(restored.appearance.picture.as_deref(), picture);
        }
    }

    #[test]
    fn room_voice_bitrate_requires_manage_and_rejects_invalid_without_policy_changes() {
        let owner = Member {
            user_id: Uuid::new_v4(),
        };
        let other = Member {
            user_id: Uuid::new_v4(),
            ..owner
        };
        let mut room = RoomRuntime::new(
            RoomState::new(
                "voice".into(),
                "Voice".into(),
                Default::default(),
                owner.user_id,
                RoomAccess::Public,
                false,
                None,
            )
            .unwrap(),
        );
        assert_eq!(room.policy().voice_bitrate, crate::DEFAULT_VOICE_BITRATE);
        for (member, bitrate, expected) in [
            (other, 96_000, "forbidden"),
            (owner, crate::MIN_AUDIO_SEND_BITRATE - 1, "invalid_audio_bitrate"),
            (owner, crate::MAX_AUDIO_SEND_BITRATE + 1, "invalid_audio_bitrate"),
        ] {
            assert_eq!(
                room.update(
                    member,
                    "Changed".into(),
                    Default::default(),
                    RoomAccess::Public,
                    false,
                    None,
                    Some(bitrate)
                ),
                Err(expected)
            );
            assert_eq!(room.policy().name, "Voice");
            assert_eq!(room.policy().voice_bitrate, crate::DEFAULT_VOICE_BITRATE);
        }
        for bitrate in [crate::MIN_AUDIO_SEND_BITRATE, crate::MAX_AUDIO_SEND_BITRATE] {
            room.update(
                owner,
                "Voice".into(),
                Default::default(),
                RoomAccess::Public,
                false,
                None,
                Some(bitrate),
            )
            .unwrap();
            assert_eq!(room.policy().voice_bitrate, bitrate);
        }
    }
}
