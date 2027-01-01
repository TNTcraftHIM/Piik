//! Opaque input follows the core's selected lineage on the existing pair.
use super::*;
#[cfg(any(feature = "capture", test))]
use crate::input::SourceView;
use crate::input::{Desktop, Registration, Reply, Source as InputSource};
use futures_util::{stream::SelectAll, Stream};
use piik_core::input::{self, InputBinding, InputFrame, InputRegistration, InputReroute};
use serde::Deserialize;

pub(super) struct Inputs {
    local: Uuid,
    snapshot: watch::Receiver<Option<Snapshot>>,
    #[cfg(any(feature = "capture", test))]
    desktop: Option<Desktop>,
    bindings: HashMap<(Uuid, Uuid), InputBinding>,
    registrations: Vec<InputRegistration>,
    rerouting: Vec<InputReroute>,
    sources: HashMap<Uuid, InputSource>,
    pub replies: SelectAll<std::pin::Pin<Box<dyn Stream<Item = (Uuid, Reply)> + Send + Sync>>>,
    pub presence: SelectAll<std::pin::Pin<Box<dyn Stream<Item = Uuid> + Send + Sync>>>,
}

pub(super) struct Outgoing {
    pub peer: Uuid,
    pub pair: Uuid,
    pub message: data::Message,
}

impl Inputs {
    pub fn new(
        local: Uuid,
        snapshot: watch::Receiver<Option<Snapshot>>,
        desktop: Option<Desktop>,
    ) -> Self {
        #[cfg(not(any(feature = "capture", test)))]
        let _ = desktop;
        Self {
            local,
            snapshot,
            #[cfg(any(feature = "capture", test))]
            desktop: desktop.filter(|_| {
                cfg!(any(
                    target_os = "windows",
                    target_os = "macos",
                    target_os = "linux"
                ))
            }),
            bindings: HashMap::new(),
            registrations: vec![],
            rerouting: vec![],
            sources: HashMap::new(),
            replies: SelectAll::new(),
            presence: SelectAll::new(),
        }
    }

    #[cfg(any(feature = "capture", test))]
    pub fn source(
        &mut self,
        publication: Uuid,
        video: Uuid,
        target: crate::capture::Target,
        control_off: bool,
    ) -> Result<Option<(InputSource, watch::Receiver<SourceView>)>> {
        let Some(desktop) = &self.desktop else {
            return Ok(None);
        };
        let (source, replies, state) = desktop.source_replacing(
            publication, video, target, self.sources.get(&publication), control_off,
        )?;
        if let Some(publication) = self.snapshot.borrow().as_ref().and_then(|state| {
            state
                .publications
                .iter()
                .find(|p| p.id == publication && p.session_id == self.local)
        }) {
            source.set_share_paused(publication.paused);
        }
        for registration in self
            .registrations
            .iter()
            .filter(|r| r.publication_id == publication)
        {
            source.register(Registration {
                controller: registration.controller_session_id,
                flow: registration.flow_id,
                secret: registration.secret,
            })?;
        }
        self.replies.push(Box::pin(futures_util::stream::unfold(
            replies,
            move |mut replies| async move {
                replies.recv().await.map(|reply| ((video, reply), replies))
            },
        )));
        self.observe_presence(publication, state.clone());
        self.sources.insert(publication, source.clone());
        Ok(Some((source, state)))
    }

    fn observe_presence(&mut self, publication: Uuid, state: watch::Receiver<crate::input::SourceView>) {
        self.presence.push(Box::pin(futures_util::stream::unfold(
            (state, true), move |(mut state, first)| async move {
                if !first && state.changed().await.is_err() { return None; }
                state.borrow_and_update();
                Some((publication, (state, false)))
            },
        )));
    }

    pub fn registrations(&mut self, registrations: Vec<InputRegistration>, rerouting: Vec<InputReroute>) -> Vec<Outgoing> {
        for old in &self.registrations {
            if !registrations.contains(old) {
                if let Some(source) = self.sources.get(&old.publication_id) {
                    let switched = rerouting.contains(&InputReroute {
                        publication_id: old.publication_id,
                        controller_session_id: old.controller_session_id,
                        flow_id: old.flow_id,
                    });
                    let _ = if switched {
                        source.reroute(old.controller_session_id, old.flow_id)
                    } else {
                        source.retire(old.controller_session_id, old.flow_id)
                    };
                }
            }
        }
        // Revocation can arrive while there is no registered route left to retire.
        for old in &self.rerouting {
            if !rerouting.contains(old) && !registrations.iter().any(|next| {
                next.publication_id == old.publication_id && next.controller_session_id == old.controller_session_id
                    && next.flow_id != old.flow_id
            }) {
                if let Some(source) = self.sources.get(&old.publication_id) {
                    let _ = source.cancel_reroute(old.controller_session_id);
                }
            }
        }
        self.rerouting = rerouting;
        let mut ready = Vec::new();
        for registration in &registrations {
            if self.registrations.contains(registration) {
                continue;
            }
            let Some(source) = self.sources.get(&registration.publication_id) else {
                continue;
            };
            if source
                .register(Registration {
                    controller: registration.controller_session_id,
                    flow: registration.flow_id,
                    secret: registration.secret,
                })
                .is_ok()
            {
                let key = (
                    registration.publication_id,
                    registration.controller_session_id,
                );
                if let Some(binding) = self
                    .bindings
                    .get(&key)
                    .filter(|b| b.route_id == registration.flow_id)
                {
                    if let Some(outgoing) = self.reply_frame(binding, None, true) {
                        ready.push(outgoing);
                    }
                }
            }
        }
        self.registrations = registrations;
        ready
    }

    pub fn signaling_lost(&mut self) {
        // Retain registrations and replay counters until the private update.
        for source in self.sources.values() {
            source.signaling_lost();
        }
        // A relay still owes a close notification to the surviving hop.
        self.bindings.retain(|_, binding| binding.upstream.is_some());
        self.rerouting.clear();
    }

    pub fn reconcile(&mut self) {
        let stale: Vec<_> = self
            .bindings
            .iter()
            .filter(|(_, binding)| {
                self.snapshot
                    .borrow()
                    .as_ref()
                    .is_none_or(|state| !binding.current(self.local, state))
            })
            .map(|(key, _)| *key)
            .collect();
        for key in stale {
            self.retire(key, "route_retired");
        }
        let state = self.snapshot.borrow();
        self.sources.retain(|publication, source| {
            if let Some(current) = state.as_ref().and_then(|state| {
                state
                    .publications
                    .iter()
                    .find(|p| p.id == *publication && p.session_id == self.local)
            }) {
                source.set_share_paused(current.paused);
                true
            } else {
                source.close();
                false
            }
        });
    }

    pub fn disconnected(&mut self, pair: Uuid) -> Option<Vec<Outgoing>> {
        let stale: Vec<_> = self
            .bindings
            .iter()
            .filter(|(_, binding)| {
                binding
                    .upstream
                    .iter()
                    .chain(&binding.downstream)
                    .any(|hop| hop.pair_id == pair)
            })
            .map(|(key, _)| *key)
            .collect();
        if stale.is_empty() {
            return None;
        }
        let mut messages = Vec::new();
        for key in stale {
            let binding = &self.bindings[&key];
            for hop in binding
                .upstream
                .iter()
                .chain(&binding.downstream)
                .filter(|hop| hop.pair_id != pair)
            {
                let frame = InputFrame {
                    publication_id: binding.publication_id,
                    controller_session_id: binding.controller_session_id,
                    route_id: binding.route_id,
                    flow_id: hop.flow_id,
                    data: None,
                    closed: Some(true),
                    ready: None,
                };
                if let Some(message) = self.outgoing(hop.peer_id, binding, &frame) {
                    messages.push(message);
                }
            }
            self.retire(key, "pair_or_input_lane_lost");
        }
        Some(messages)
    }

    fn retire(&mut self, key: (Uuid, Uuid), reason: &'static str) {
        if let Some(binding) = self.bindings.remove(&key) {
            if let Some(source) = self.sources.get(&binding.publication_id) {
                let _ = source.release(binding.controller_session_id, binding.route_id, reason);
            }
        }
    }

    #[cfg(any(feature = "capture", test))]
    pub fn end_source(&mut self, publication: Uuid) -> bool {
        self.sources.get(&publication).is_some_and(InputSource::retire_capture)
    }

    pub fn close(&mut self) {
        for source in self.sources.values() {
            source.close();
        }
        self.sources.clear();
        self.bindings.clear();
        self.registrations.clear();
        self.rerouting.clear();
        self.presence = SelectAll::new();
    }

    pub fn presence(&self, publication_id: Uuid) -> Option<Command> {
        Some(Command::InputPresence { publication_id, controllers: self.sources.get(&publication_id)?.participants() })
    }

    pub fn current_presence(&self) -> Vec<Command> {
        self.sources.keys().filter_map(|id| self.presence(*id)).collect()
    }

    pub fn receive(&mut self, peer: Uuid, mut frame: InputFrame) -> Option<Outgoing> {
        let key = (frame.publication_id, frame.controller_session_id);
        let route = {
            let state = self.snapshot.borrow();
            input::route(
                &mut frame,
                self.local,
                state.as_ref()?,
                Some(peer),
                self.bindings.get(&key),
            )
            .ok()?
        };
        if self
            .bindings
            .get(&key)
            .is_some_and(|old| old != &route.binding)
        {
            self.retire(key, "binding_replaced");
        }
        self.bindings.insert(key, route.binding.clone());
        if let Some(next) = route.next_hop {
            let message = self.outgoing(next, &route.binding, &frame);
            if frame.closed == Some(true) {
                self.retire(key, "remote_close");
            }
            return message;
        }
        if frame.closed == Some(true) {
            self.retire(key, "remote_close");
            return None;
        }
        let source = self.sources.get(&frame.publication_id)?;
        let packet: Packet = serde_json::from_value(frame.data?).ok()?;
        if packet.id != frame.controller_session_id.simple().to_string()
            || packet.epoch != frame.route_id.simple().to_string()
        {
            return None;
        }
        // Source returns policy/OS failures through its encrypted state, without
        // invalidating this pair's picture, conversation or other controllers.
        let _ = source.receive(frame.controller_session_id, frame.route_id, &packet.data);
        None
    }

    pub fn reply(&self, video: Uuid, reply: Reply) -> Option<Outgoing> {
        let source = self.sources.get(&reply.publication)?;
        if source.video() != video {
            return None;
        }
        source.reply_dequeued();
        let binding = self.bindings.get(&(reply.publication, reply.controller))?;
        if binding.route_id != reply.flow {
            return None;
        }
        self.reply_frame(binding, Some(serde_json::json!({
            "id": reply.controller.simple().to_string(), "epoch": reply.flow.simple().to_string(), "data": reply.data
        })), false)
    }

    fn reply_frame(
        &self,
        binding: &InputBinding,
        data: Option<serde_json::Value>,
        ready: bool,
    ) -> Option<Outgoing> {
        let mut frame = InputFrame {
            publication_id: binding.publication_id,
            controller_session_id: binding.controller_session_id,
            route_id: binding.route_id,
            flow_id: binding.downstream.as_ref()?.flow_id,
            data,
            closed: None,
            ready: ready.then_some(true),
        };
        let state = self.snapshot.borrow();
        let route =
            input::route(&mut frame, self.local, state.as_ref()?, None, Some(binding)).ok()?;
        self.outgoing(route.next_hop?, &route.binding, &frame)
    }

    fn outgoing(&self, peer: Uuid, binding: &InputBinding, frame: &InputFrame) -> Option<Outgoing> {
        let pair = binding
            .upstream
            .iter()
            .chain(&binding.downstream)
            .find(|hop| hop.peer_id == peer)?
            .pair_id;
        Some(Outgoing {
            peer,
            pair,
            message: data::Message {
                bytes: serde_json::to_vec(frame).unwrap(),
                scope: data::MessageScope::Input {
                    snapshot: self.snapshot.clone(),
                    local: self.local,
                    binding: binding.clone(),
                },
                report_failure: Some(data::WriteFailure::Input),
            },
        })
    }
}

impl Drop for Inputs {
    fn drop(&mut self) {
        for source in self.sources.values() {
            source.close();
        }
    }
}

#[derive(Deserialize)]
struct Packet {
    id: String,
    epoch: String,
    data: String,
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use piik_core::wire::*;

    pub(crate) fn presence_fixture(source: &InputSource, changed: watch::Receiver<crate::input::SourceView>)
        -> impl Stream<Item = Command> + Unpin {
        let (snapshot, current) = watch::channel(None);
        let mut inputs = Inputs::new(Uuid::nil(), current, None);
        inputs.sources.insert(source.publication(), source.clone());
        inputs.observe_presence(source.publication(), changed);
        Box::pin(futures_util::stream::unfold((inputs, snapshot), |(mut inputs, snapshot)| async move {
            let publication = inputs.presence.next().await?;
            let command = inputs.presence(publication)?;
            Some((command, (inputs, snapshot)))
        }))
    }

    fn id(value: u128) -> Uuid {
        Uuid::from_u128(value)
    }
    pub(in crate::peer) fn state() -> Snapshot {
        Snapshot {
            recipient_owners: Default::default(),
            linked_outputs: Default::default(),
            linked_forwarding: None,
            watch_bytes: vec![],
            watch_activities: vec![],
            watch_subscriptions: vec![],
            files: vec![],
            channel: ChannelInfo {
                hosting_mode: Default::default(),
                room_creation_policy: Default::default(),
                ask_unnamed_member_name: false,
                room_invite_codes: true,
                conversation_fanout: false,
                hosting_mode_change: None,
                managed_room_ids: vec![],
                can: vec![],
                removable_rooms: vec![],
                removable_room_count: None,
                user_count: 0,
                directory_version: 0,
                history_window: 100,
                id: id(10),
                name: "input".into(),
                icon: "couch".into(),
                owner_id: None,
                rooms: vec![],
            },
            users: vec![],
            sessions: vec![SessionInfo {
                helper_session_id: None,
                id: id(3),
                user_id: id(3),
                online: true,
                version: piik_core::PRODUCT_VERSION,
            }],
            publications: vec![PublicationInfo {
                screen: Some(piik_core::wire::ScreenInfo {
                    predecessor: None,
                    direct_limit: None,
                    source: Default::default(),
                    title: None,
                }),
                id: id(4),
                room_id: "room".into(),
                session_id: id(1),
                user_id: id(1),
                kind: Kind::Screen,
                paused: false,
                audience: Vec::new(),
                video_settings: Some(
                    crate::capture::Settings {
                        degradation_preference:
                            piik_core::wire::DegradationPreference::Balanced,
                        width: 640,
                        height: 360,
                        fps: 30,
                        bitrate: 5_000_000,
                    }
                    .into(),
                ),
            }],
            voice: vec![],
            subscriptions: vec![],
            ice_servers: vec![],
            invitation_origin: None,
            invitation_status: None,
            pairs: vec![
                PairInfo {
                    can_receive_large_h264: false,
                    can_receive_video_layers: false,
                    udp_preparation: None,
                    id: id(7),
                    peer_id: id(1),
                    rooms: vec![],
                    outgoing: vec![],
                    incoming: vec![FlowBinding {
                        id: id(5),
                        publication_id: id(4),
                        input_flow_id: None,
                        presentation: false,
                        selected: true,
                    }],
                },
                PairInfo {
                    can_receive_large_h264: false,
                    can_receive_video_layers: false,
                    udp_preparation: None,
                    id: id(8),
                    peer_id: id(3),
                    rooms: vec![],
                    incoming: vec![],
                    outgoing: vec![FlowBinding {
                        id: id(6),
                        publication_id: id(4),
                        input_flow_id: Some(id(5)),
                        presentation: false,
                        selected: true,
                    }],
                },
            ],
        }
    }
    fn frame() -> InputFrame {
        InputFrame {
            publication_id: id(4),
            controller_session_id: id(3),
            route_id: id(6),
            flow_id: id(6),
            data: Some(
                serde_json::json!({ "id": id(3).simple().to_string(), "epoch": id(6).simple().to_string(), "data": "opaque" }),
            ),
            closed: None,
            ready: None,
        }
    }

    #[test]
    fn input_frame_and_source_packet_accept_extra_members() {
        let mut value = serde_json::to_value(frame()).unwrap();
        value["extra"] = true.into();
        value["data"]["extra"] = true.into();
        let decoded: InputFrame = serde_json::from_value(value.clone()).unwrap();
        let mut packet = decoded.data.unwrap();
        assert_eq!(
            serde_json::from_value::<Packet>(packet.clone())
                .unwrap()
                .data,
            "opaque"
        );
        packet["epoch"] = 42.into();
        assert!(serde_json::from_value::<Packet>(packet).is_err());
        value["flowId"] = 42.into();
        assert!(serde_json::from_value::<InputFrame>(value).is_err());
    }

    pub(crate) fn share_pause_projection(
        source: &InputSource,
        sibling: &InputSource,
    ) -> impl FnMut(bool) {
        let mut state = state();
        let local = state.publications[0].session_id;
        state.publications[0].id = source.publication();
        let mut other = state.publications[0].clone();
        other.id = sibling.publication();
        state.publications.push(other);
        let (snapshot, current) = watch::channel(Some(state));
        let mut input = Inputs::new(local, current, None);
        input.sources.insert(source.publication(), source.clone());
        input.sources.insert(sibling.publication(), sibling.clone());
        move |paused| {
            snapshot.send_modify(|s| s.as_mut().unwrap().publications[0].paused = paused);
            input.reconcile();
        }
    }

    #[test]
    fn relay_input_disconnect_notifies_the_surviving_hop_once() {
        let (snapshot, current) = watch::channel(Some(state()));
        let mut input = Inputs::new(id(2), current, None);
        let forwarded = input.receive(id(3), frame()).unwrap();
        assert_eq!(forwarded.peer, id(1));
        let packet: InputFrame = serde_json::from_slice(&forwarded.message.bytes).unwrap();
        assert_eq!(packet.flow_id, id(5));
        assert_eq!(
            packet.data,
            frame().data,
            "relay cannot decode or rewrite ciphertext"
        );
        let retained = snapshot.send_replace(None);
        input.signaling_lost();
        snapshot.send_replace(retained);
        input.reconcile();
        let closed = input.disconnected(id(8)).unwrap();
        assert_eq!(closed.len(), 1);
        assert_eq!((closed[0].pair, closed[0].peer), (id(7), id(1)));
        let packet: InputFrame = serde_json::from_slice(&closed[0].message.bytes).unwrap();
        assert_eq!(packet.closed, Some(true));
        assert_eq!(packet.flow_id, id(5));
        assert!(input.disconnected(id(8)).is_none());
        assert!(input.bindings.is_empty());
        assert_eq!(
            snapshot.borrow().as_ref().unwrap().pairs.len(),
            2,
            "input retirement does not edit media routes"
        );
    }

    #[tokio::test]
    async fn lost_disconnected_notification_releases_input_holds_before_control_retirement(
    ) -> Result<()> {
        use crate::peer::tests::support::{vp8, Fixture};
        let mut f = Fixture::new(vp8()).await?;
        let result = async {
            let pair = f.sink;
            f.until(|f| f.driver.pairs.values().all(|p| p.connected() && p.data.control_open())).await?;
            let plan = f.driver.pairs[&pair].plan.clone();
            let instance = f.driver.pairs[&pair].pc.connection_metrics().await?.connection_id;
            let outputs = f.driver.pairs[&pair].output_ids();
            let (input, _snapshot, mut verify_release) = held_source(f.driver.session, f.publication.clone(), plan);
            verify_release(false);
            f.driver.inputs = input;
            // The bounded event queue can lose the notification after Engine stores this fact.
            f.driver.pairs[&pair].state.store(PeerState::Disconnected as u8, Ordering::Release);
            f.driver.pairs[&pair].overflow.store(true, Ordering::Release);
            f.driver.reconcile_pair_events().await;
            verify_release(true);
            let retained = &f.driver.pairs[&pair];
            assert_eq!(retained.pc.connection_metrics().await?.connection_id, instance);
            assert_eq!(retained.output_ids(), outputs);
            assert!(retained.room_data_failed);
            assert!(f.driver.pairs.iter().filter(|(id, _)| **id != pair).all(|(_, p)| p.connected() && p.data.control_open()));
            f.driver.reconcile_pair_events().await;
            verify_release(true);
            Ok(())
        }.await;
        f.close().await;
        result
    }

    #[tokio::test]
    async fn asymmetric_disconnect_retires_the_controllers_input_lane_and_grant() -> Result<()> {
        use crate::peer::{tests::support::{vp8, Fixture}, Event};
        async fn viewer_reply(viewer: &Channel) -> Result<Vec<u8>> {
            tokio::time::timeout(Duration::from_secs(3), async {
                loop {
                    match viewer.poll().await {
                        Some(ChannelEvent::Open) => {}
                        Some(ChannelEvent::Message(bytes)) => break Ok(bytes),
                        _ => break Err(anyhow!("viewer lane ended before an input reply")),
                    }
                }
            }).await?
        }
        let mut f = Fixture::new(vp8()).await?;
        let result = async {
            let id = f.sink;
            let ready = |f: &Fixture| {
                let pair = &f.driver.pairs[&id];
                pair.input.as_ref().is_some_and(|(token, _, _)| {
                    pair.data.senders().current(Lane::Input, *token, true)
                })
            };
            f.until(|f| ready(f) && f.remote_input.contains_key(&id) && f.sink_media_ready()).await?;
            let pair = &f.driver.pairs[&id];
            assert!(!pair.polite);
            let token = pair.input.as_ref().unwrap().0;
            let instance = pair.pc.instance;
            let outputs = pair.output_ids();
            let plan = pair.plan.clone();
            let controller = plan.peer_id;
            let publication = f.publication.id;
            let flow = plan.outgoing[0].id;
            let (input, _snapshot, mut client) =
                held_source_with_client(f.driver.session, f.publication.clone(), plan);
            let video = input.sources[&publication].video();
            f.driver.inputs = input;
            let viewer = f.remote_input[&id].clone();
            let state_packet = |data| InputFrame {
                publication_id: publication, controller_session_id: controller, route_id: flow,
                flow_id: flow, data: Some(serde_json::json!({
                    "id": controller.simple().to_string(), "epoch": flow.simple().to_string(), "data": data,
                })), closed: None, ready: None,
            };
            let read = |bytes: &[u8]| -> Result<String> {
                let frame: InputFrame = serde_json::from_slice(bytes)?;
                anyhow::ensure!(frame.publication_id == publication && frame.route_id == flow);
                Ok(serde_json::from_value::<Packet>(frame.data.context("missing input packet")?)?.data)
            };
            let active = client.replies.try_recv()?;
            let outgoing = f.driver.inputs.reply(video, active).context("initial active reply route")?;
            f.driver.send_input(outgoing).await;
            let active_state = client.decode(&read(&viewer_reply(&viewer).await?)?);
            assert_eq!(active_state["state"], "active");
            assert!(client.replies.try_recv().is_err());

            // Only the source observes this ICE transition. The controller
            // continues to hold the same open physical channel until notified.
            f.driver.pairs[&id].state.store(PeerState::Disconnected as u8, Ordering::Release);
            f.driver.event(Event::State(id, PeerState::Disconnected)).await?;
            client.verify(true);
            let retired = client.replies.try_recv()?;
            assert_eq!(client.decode(&retired.data)["state"], "ready");
            assert!(f.driver.inputs.reply(video, retired).is_none());
            f.driver.pairs[&id].state.store(PeerState::Connected as u8, Ordering::Release);
            f.driver.event(Event::State(id, PeerState::Connected)).await?;
            if ready(&f) && f.driver.pairs[&id].input.as_ref().unwrap().0 == token {
                // Reproduce the stale Browser's next authenticated input with
                // a fresh nonce and its old grant. It cannot revive consent.
                f.driver.event(Event::InputMessage(id, token, state_packet(client.stale_input()))).await?;
                client.verify(true);
                assert!(client.replies.try_recv().is_err());
            }
            let viewer_retired = tokio::time::timeout(Duration::from_secs(2), viewer.poll()).await;
            assert!(matches!(viewer_retired, Ok(Some(ChannelEvent::Close))),
                "the idle controller never observed retirement of its old grant");

            f.until(|f| ready(f) && f.driver.pairs[&id].input.as_ref().unwrap().0 != token
                && f.remote_input.get(&id).is_some_and(|new| !Arc::ptr_eq(new, &viewer))).await?;
            let pair = &f.driver.pairs[&id];
            assert_eq!(pair.pc.instance, instance);
            assert_eq!(pair.output_ids(), outputs);
            let token = pair.input.as_ref().unwrap().0;
            f.driver.event(Event::InputMessage(id, token, state_packet(client.stale_input()))).await?;
            client.verify(true);
            assert!(client.replies.try_recv().is_err());

            let intent = Uuid::new_v4();
            f.driver.event(Event::InputMessage(id, token, state_packet(client.request(intent)))).await?;
            let pending = client.replies.try_recv()?;
            assert_eq!(client.decode(&pending.data)["state"], "pending");
            assert!(f.driver.inputs.reply(video, pending).is_some());
            f.driver.inputs.sources[&publication].decide(controller, intent, true)?;
            let active = client.replies.try_recv()?;
            let outgoing = f.driver.inputs.reply(video, active).context("renewed active reply route")?;
            f.driver.send_input(outgoing).await;
            let new_state = client.decode(&read(&viewer_reply(&f.remote_input[&id]).await?)?);
            assert_eq!(new_state["state"], "active");
            assert_ne!(new_state["grant"], active_state["grant"]);
            Ok(())
        }.await;
        f.close().await;
        result
    }

    pub(in crate::peer) fn held_source(
        local: Uuid, publication: PublicationInfo, plan: PairInfo,
    ) -> (Inputs, watch::Sender<Option<Snapshot>>, impl FnMut(bool)) {
        let (input, saved, mut client) = held_source_with_client(local, publication, plan);
        (input, saved, move |released| client.verify(released))
    }

    fn held_source_with_client(
        local: Uuid, publication: PublicationInfo, plan: PairInfo,
    ) -> (Inputs, watch::Sender<Option<Snapshot>>, crate::input::HeldInputFixture) {
        let flow = plan.outgoing[0].id;
        let controller = plan.peer_id;
        let (source, sync, mut client) = crate::input::held_input_fixture(publication.id, controller, flow);
        let mut snapshot = state();
        snapshot.publications = vec![publication];
        snapshot.publications[0].session_id = local;
        snapshot.sessions[0].id = controller;
        snapshot.pairs = vec![plan];
        snapshot.pairs[0].outgoing[0].input_flow_id = None;
        let (saved, current) = watch::channel(Some(snapshot));
        let mut input = Inputs::new(local, current, None);
        let publication_id = source.publication();
        input.sources.insert(publication_id, source);
        assert!(input.receive(controller, InputFrame {
            publication_id, controller_session_id: controller, route_id: flow, flow_id: flow,
            data: Some(serde_json::json!({"id":controller.simple().to_string(), "epoch":flow.simple().to_string(), "data":sync})),
            closed: None, ready: None,
        }).is_none());
        assert_eq!(input.bindings.len(), 1);
        client.verify(false);
        (input, saved, client)
    }

    #[tokio::test]
    async fn signaling_loss_releases_holds_and_waiting_consent_before_presence_replay() {
        for switching in [false, true] {
            let mut snapshot = state();
            let (mut inputs, saved, mut client) = held_source_with_client(
                id(1), snapshot.publications.remove(0), snapshot.pairs.pop().unwrap(),
            );
            inputs.registrations(vec![InputRegistration {
                publication_id: id(4), controller_session_id: id(3), flow_id: id(6), secret: [7; 32],
            }], vec![]);
            if switching {
                inputs.registrations(vec![], vec![InputReroute {
                    publication_id: id(4), controller_session_id: id(3), flow_id: id(6),
                }]);
            }
            let retained = saved.send_replace(None);
            inputs.signaling_lost();
            assert!(inputs.bindings.is_empty());
            client.verify(true);
            inputs.signaling_lost();
            assert!(matches!(inputs.current_presence().as_slice(),
                [Command::InputPresence { controllers, .. }] if controllers.is_empty()));
            saved.send_replace(retained);
            inputs.reconcile();
            client.verify(true);
            assert_eq!(inputs.registrations.len(), usize::from(!switching));
        }
    }

    #[tokio::test]
    async fn input_registration_changes_release_holds_and_withdraw_pending_resume() -> Result<()> {
        for revoked in [false, true] {
            let mut snapshot = state();
            let (mut inputs, saved, mut client) = held_source_with_client(
                id(1), snapshot.publications.remove(0), snapshot.pairs.pop().unwrap(),
            );
            let registration = |flow_id, secret| InputRegistration {
                publication_id: id(4), controller_session_id: id(3), flow_id, secret,
            };
            let change = |flow_id| InputReroute {
                publication_id: id(4), controller_session_id: id(3), flow_id,
            };
            let packet = |flow: Uuid, data: String| InputFrame {
                route_id: flow, flow_id: flow,
                data: Some(serde_json::json!({
                    "id": id(3).simple().to_string(), "epoch": flow.simple().to_string(), "data": data,
                })),
                ..frame()
            };
            let active = client.replies.try_recv()?;
            let active = client.decode(&active.data);
            let intent = Uuid::parse_str(active["intent"].as_str().unwrap())?;
            inputs.registrations(vec![registration(id(6), [7; 32])], vec![]);

            // The private proof precedes the public picture. Old input must stop immediately.
            inputs.registrations(vec![], vec![change(id(6))]);
            client.verify_reroute(intent);
            assert!(inputs.sources[&id(4)].participants().is_empty());
            assert!(inputs.receive(id(3), packet(id(6), client.stale_input())).is_none());

            // A second switch can win before the first replacement has resumed.
            saved.send_modify(|s| s.as_mut().unwrap().pairs[0].outgoing[0].id = id(9));
            inputs.reconcile();
            inputs.registrations(vec![registration(id(9), [8; 32])], vec![]);
            let _ready = client.replies.try_recv()?;
            inputs.registrations(vec![], vec![change(id(9))]);
            client.verify_reroute(intent);
            if revoked {
                // No registration remains here. Losing the proof alone must retire consent.
                inputs.registrations(vec![], vec![]);
                client.verify(true);
            }
            saved.send_modify(|s| s.as_mut().unwrap().pairs[0].outgoing[0].id = id(10));
            inputs.reconcile();
            inputs.registrations(vec![registration(id(10), [9; 32])], vec![]);
            let ready = client.replies.try_recv()?;
            let resume = client.resume(id(10), [9; 32], intent);
            let offered = client.decode(&ready.data);
            assert_eq!(offered["capabilities"].as_array().unwrap().iter()
                .any(|cap| cap == "route-resume"), !revoked);
            assert!(inputs.receive(id(3), packet(id(10), resume)).is_none());
            let reply = client.replies.try_recv()?;
            let response = client.decode(&reply.data);
            if revoked {
                assert_eq!(response["state"], "ready");
                assert!(response.get("grant").is_none());
                let fresh = Uuid::new_v4();
                assert!(inputs.receive(id(3), packet(id(10), client.request(fresh))).is_none());
                let pending = client.replies.try_recv()?;
                assert_eq!(client.decode(&pending.data)["state"], "pending");
                inputs.sources[&id(4)].decide(id(3), fresh, true)?;
                let approved = client.replies.try_recv()?;
                assert_eq!(client.decode(&approved.data)["state"], "active");
            } else {
                assert_eq!(response["state"], "active");
                assert_ne!(response["grant"], active["grant"]);
            }
            assert_eq!(inputs.sources[&id(4)].participants()[0].flow_id, id(10));
        }
        Ok(())
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn control_opt_out_precedes_registration_and_follows_the_retained_capture() {
        use crate::input::Mode;
        let desktop = crate::input::lifecycle_fixture_desktop();
        let fresh = || Inputs::new(id(1), watch::channel(None).1, Some(desktop.clone()));
        let target = || crate::capture::Target {
            kind: crate::capture::TargetKind::Window,
            source_id: "fixture".into(),
            title: "fixture".into(),
            pid: 0,
            creation_time: None,
        };
        let mut inputs = fresh();
        assert!(inputs.registrations(vec![InputRegistration {
            publication_id: id(4), controller_session_id: id(3), flow_id: id(6), secret: [1; 32],
        }], vec![]).is_empty());
        let (_, initial) = inputs.source(id(4), id(9), target(), true).unwrap().unwrap();
        assert_eq!(initial.borrow().mode, Mode::Off);
        assert!(!initial.has_changed().unwrap(), "registration must not briefly advertise Ask");
        let (next, replaced) = inputs.source(id(4), id(10), target(), false).unwrap().unwrap();
        assert_eq!(replaced.borrow().mode, Mode::Off);

        // Reattach under a new publication using the final policy, never the original flag.
        next.set_mode(Mode::Room).unwrap();
        let off = inputs.end_source(id(4));
        drop(inputs);
        let mut resumed = fresh();
        let (live, view) = resumed.source(id(5), id(10), target(), off).unwrap().unwrap();
        assert_eq!(view.borrow().mode, Mode::Ask);
        live.set_mode(Mode::Off).unwrap();
        let off = resumed.end_source(id(5));
        drop(resumed);
        let mut restored = fresh();
        let (_, view) = restored.source(id(7), id(10), target(), off).unwrap().unwrap();
        assert_eq!(view.borrow().mode, Mode::Off);
        let (_, unrelated) = restored.source(id(8), id(11), target(), false).unwrap().unwrap();
        assert_eq!(unrelated.borrow().mode, Mode::Ask);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn registration_before_capture_and_after_first_packet_both_resolve() {
        let mut state = state();
        state.pairs.remove(0);
        state.pairs[0].outgoing[0].input_flow_id = None;
        let (snapshot, current) = watch::channel(Some(state));
        let desktop = crate::input::lifecycle_fixture_desktop();
        let mut input = Inputs::new(id(1), current, Some(desktop));
        let mut registration = InputRegistration {
            publication_id: id(4),
            controller_session_id: id(3),
            flow_id: id(6),
            secret: [1; 32],
        };
        assert!(input.registrations(vec![registration.clone()], vec![]).is_empty());
        let target = crate::capture::Target {
            kind: crate::capture::TargetKind::Display,
            source_id: "fixture".into(),
            title: "fixture".into(),
            pid: 0,
            creation_time: None,
        };
        let (source, view) = input.source(id(4), id(9), target, false).unwrap().unwrap();
        assert_eq!(view.borrow().mode, crate::input::Mode::Ask);
        assert!(input.receive(id(3), frame()).is_none());
        registration.secret = [2; 32];
        let messages = input.registrations(vec![registration.clone()], vec![]);
        assert_eq!(
            messages.len(),
            1,
            "a late private registration asks the controller to resync"
        );
        let packet: InputFrame = serde_json::from_slice(&messages[0].message.bytes).unwrap();
        assert_eq!(packet.ready, Some(true));
        assert_eq!(packet.flow_id, id(6));
        assert!(
            input.registrations(vec![registration.clone()], vec![]).is_empty(),
            "unchanged registration has no retry loop"
        );
        // Exhaust the source reply queue, then let the peer owner dequeue one.
        for _ in 0..40 {
            source.set_mode(crate::input::Mode::Room).unwrap();
            source.set_mode(crate::input::Mode::Ask).unwrap();
        }
        use futures_util::{FutureExt, StreamExt};
        let mut routed = 0;
        while let Some(Some((video, reply))) = input.replies.next().now_or_never() {
            assert!(input.reply(video, reply).is_some());
            routed += 1;
            assert!(routed <= 65);
        }
        assert_eq!(routed, 65, "one current state follows the 64 queued replies");
        source.set_mode(crate::input::Mode::Room).unwrap();
        for paused in [true, false] {
            snapshot.send_modify(|state| state.as_mut().unwrap().publications[0].paused = paused);
            input.reconcile();
            assert!(input.sources.contains_key(&id(4)));
            assert!(input.registrations(vec![registration.clone()], vec![]).is_empty());
            assert_eq!(view.borrow().mode, crate::input::Mode::Room);
            assert_eq!(source.set_mode(crate::input::Mode::Room).is_ok(), !paused);
        }
        snapshot.send_modify(|state| {
            let screen = state.as_mut().unwrap().publications[0]
                .screen
                .as_mut()
                .unwrap();
            screen.title = Some("Custom title".into());
            screen.source.name = Some("New window".into());
        });
        input.reconcile();
        assert!(input.registrations(vec![registration.clone()], vec![]).is_empty());
        assert!(
            source.set_mode(crate::input::Mode::Room).is_ok(),
            "metadata retired input consent"
        );
        input.end_source(id(4));
        assert!(input.sources.contains_key(&id(4)));
        assert!(input.bindings.contains_key(&(id(4), id(3))));
        assert!(source.set_mode(crate::input::Mode::Room).is_err());
        snapshot.send_modify(|state| state.as_mut().unwrap().publications.clear());
        input.reconcile();
        assert!(source.set_mode(crate::input::Mode::Off).is_err());
    }
}
