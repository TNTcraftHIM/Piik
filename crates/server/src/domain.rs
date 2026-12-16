use anyhow::Context;
#[path = "domain_backup.rs"]
mod backup;
use axum::{
    extract::{
        ws::{Message, Utf8Bytes, WebSocket, WebSocketUpgrade},
        State,
    },
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post, put},
    Json, Router,
};
pub(crate) use backup::RestoreDomain;
use futures_util::{stream::FuturesUnordered, FutureExt, Sink, SinkExt, StreamExt};
use piik_core::{
    backup::DomainMetadata,
    storage,
    wire::{Command, Event, HostingMode, ReplyResult, Request, RoomCreationPolicy},
    Authority, Effects,
};
#[cfg(test)]
use piik_core::PRODUCT_VERSION;
use std::{
    collections::BTreeMap,
    future::Future,
    path::Path,
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::sync::{mpsc, watch, Semaphore};
use uuid::Uuid;

pub(crate) const HEALTH_MARKER: &str = "piik-channel";

// Per-connection budget for encoded payload bytes through flush, following the NATS default.
// https://docs.nats.io/reference/config/max_pending
// It bounds wire payload, not process RSS, so producers can proceed while another socket drains.
const PENDING_BYTES: usize = 64 * 1024 * 1024;

struct Client {
    images: piik_core::wire_images::StateImageEncoder,
    last_state: Option<Utf8Bytes>,
    budget: Arc<Semaphore>,
    events: mpsc::UnboundedSender<EventBatch>,
    close: watch::Sender<bool>,
}

struct EventBatch {
    frames: Vec<(Utf8Bytes, tokio::sync::OwnedSemaphorePermit)>,
    reply_queued_at: Option<Instant>,
    room_creation_reply: Option<(usize, Uuid)>,
}

fn room_creation_diagnostic(stage: &'static str, request_id: Uuid) {
    log::info!(target: "piik.domain", "{}", serde_json::json!({
        "event": "create_room",
        "stage": stage,
        "requestId": request_id,
    }));
}

#[cfg(test)]
impl EventBatch {
    fn decode(self, images: &mut piik_core::wire_images::StateImageDecoder) -> Vec<Event> {
        self.frames.into_iter().map(|(text, _)| images.decode(&text).unwrap()).collect()
    }
}

impl Client {
    fn new(events: mpsc::UnboundedSender<EventBatch>, close: watch::Sender<bool>) -> Self {
        Self { events, close, images: Default::default(), last_state: None, budget: Arc::new(Semaphore::new(PENDING_BYTES)) }
    }

    fn enqueue(&mut self, events: Vec<Event>, create_request: Option<Uuid>, mut shared: Option<&mut BTreeMap<usize, Utf8Bytes>>) {
        if *self.close.borrow() { return; }
        let reply_queued_at = events.iter().any(|event| matches!(event, Event::Reply { .. })).then(Instant::now);
        let mut frames = Vec::with_capacity(events.len());
        let mut room_creation_reply = None;
        for event in events {
            if let (Some(id), Event::Reply { request_id, .. }) = (create_request, &event) {
                if Uuid::parse_str(request_id).ok() == Some(id) {
                    room_creation_reply = Some((frames.len(), id));
                }
            }
            let mut text = Utf8Bytes::from(self.images.encode(&event).expect("typed channel event"));
            // Unrelated presence changes can leave this recipient's entire view unchanged.
            // Never replace an earlier state across a different frame or a command reply.
            if matches!(event, Event::State { .. } | Event::ConversationState { .. }) {
                if self.last_state.as_ref() == Some(&text) { continue; }
                // Each connection advances its own image baseline. Share only identical
                // final bytes, with an independent permit for every recipient.
                if let Some(states) = shared.as_deref_mut() {
                    if let Some(previous) = states.get(&text.len()).filter(|prior| *prior == &text) {
                        text = previous.clone();
                    } else {
                        states.insert(text.len(), text.clone());
                    }
                }
                self.last_state = Some(text.clone());
            } else {
                self.last_state = None;
            }
            let permit = u32::try_from(text.len()).ok()
                .and_then(|size| self.budget.clone().try_acquire_many_owned(size).ok());
            let Some(permit) = permit else {
                log::warn!(target: "piik.domain", "{}", serde_json::json!({
                    "event": "channel_queue_full", "availableBytes": self.budget.available_permits(),
                    "frameBytes": text.len(),
                }));
                self.budget.close();
                self.close.send_replace(true);
                return;
            };
            frames.push((text, permit));
        }
        if frames.is_empty() { return; }
        let batch = EventBatch { frames, reply_queued_at, room_creation_reply };
        if self.events.send(batch).is_ok() {
            if let Some((_, id)) = room_creation_reply {
                room_creation_diagnostic("reply_queued", id);
            }
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Invitation {
    Available(String),
    Preparing,
    Retrying,
    Unavailable,
    None,
}

impl Invitation {
    fn allows(&self, local: &str, origin: &str) -> bool {
        origin == local || self.origin() == Some(origin)
    }

    fn origin(&self) -> Option<&str> {
        match self {
            Self::Available(origin) => Some(origin),
            _ => None,
        }
    }
    fn status(&self) -> Option<&str> {
        match self {
            Self::Preparing => Some("preparing"),
            Self::Retrying => Some("retrying"),
            Self::Unavailable => Some("unavailable"),
            _ => None,
        }
    }
}

struct Hub {
    authority: Authority,
    generation: u64,
    launch_tickets: BTreeMap<String, Instant>,
    clients: BTreeMap<Uuid, Client>,
    storage: storage::DomainStorage,
    _directory_owner: Option<std::fs::File>,
    invitation: watch::Sender<Invitation>,
    room_commands: Option<mpsc::Sender<piik_native::session::HostCommand>>,
}

impl Hub {
    fn client_is_open(&self, connection: Uuid) -> bool {
        self.clients.get(&connection).is_some_and(|client| !*client.close.borrow())
    }

    fn current_writer(&self, slot: &mpsc::OwnedPermit<piik_native::session::HostCommand>) -> bool {
        self.room_commands.as_ref().is_some_and(|writer|
            !writer.is_closed() && slot.same_channel_as_sender(writer))
    }

    fn redeem_launch(&mut self, request: &mut Request) {
        if let Command::Join { owner_key: Some(key), .. } = &mut request.command {
            if self.launch_tickets.remove(key).is_some_and(|expiry| Instant::now() < expiry) {
                *key = self.authority.owner_admission_key().to_owned();
            }
        }
    }

    fn request(&mut self, connection: Uuid, request: Request) {
        self.handle_request(connection, request, false, None);
    }

    fn handle_request(
        &mut self,
        connection: Uuid,
        request: Request,
        defer_room_result: bool,
        create_request: Option<Uuid>,
    ) -> Option<ReplyResult> {
        if !self.client_is_open(connection) {
            return None;
        }
        use piik_core::Checkpoint;
        let mut effects = self.storage.handle(&mut self.authority, connection, request, now());
        if let Some(checkpoint) = effects.checkpoint.take() {
            if let Err(error) = self.storage.save_checkpoint(&self.authority, &checkpoint) {
                storage::report_storage_error("save-checkpoint", "domain-store", error.as_ref());
                match checkpoint {
                    Checkpoint::User(_, rollback) | Checkpoint::Header(rollback) => {
                        rollback.restore(&mut self.authority, &mut effects, now());
                    }
                    Checkpoint::HostedSummary => effects.events.push((connection, Event::Error {
                        code: "directory_storage_failed".into(), room_id: None,
                    })),
                }
                self.apply_for(effects, create_request.map(|id| (connection, id)));
                return None;
            }
        }
        let deferred = if defer_room_result {
            effects
                .events
                .iter()
                .position(|(target, event)| {
                    *target == connection
                        && matches!(
                            event,
                            Event::Reply { result, .. } | Event::Deferred { result, .. }
                                if matches!(result, ReplyResult::RoomCreated { .. } | ReplyResult::Deleted { .. })
                        )
                })
                .map(|index| match effects.events.remove(index).1 {
                    Event::Reply { result, .. } | Event::Deferred { result, .. } => result,
                    _ => unreachable!(),
                })
        } else {
            None
        };
        self.apply_for(effects, create_request.map(|id| (connection, id)));
        deferred
    }

    fn send(&mut self, connection: Uuid, event: Event) {
        self.apply(Effects { events: vec![(connection, event)], ..Default::default() });
    }

    fn apply(&mut self, effects: Effects) {
        self.apply_for(effects, None);
    }

    fn apply_for(&mut self, effects: Effects, creation: Option<(Uuid, Uuid)>) {
        let mut batches = BTreeMap::<Uuid, Vec<Event>>::new();
        // Commit order is established here. The per-socket byte budget covers
        // queued and in-flight data, so reading never waits for the writer.
        let writer_event = effects.conversation_to_writer.filter(|(target, _)| {
            self.clients.get(target).is_some_and(|writer| !*writer.close.borrow())
        });
        for (target, mut event) in effects.events.into_iter().chain(writer_event) {
            if matches!(event, Event::Deferred { .. }) { continue; }
            if let Event::Welcome { state, .. } | Event::State { state } = &mut event {
                let invitation = self.invitation.borrow();
                state.invitation_origin = invitation.origin().map(str::to_owned);
                state.invitation_status = invitation.status().map(str::to_owned);
            }
            batches.entry(target).or_default().push(event);
        }
        // One candidate per encoded length for this dispatch only. Size is a lookup hint.
        let mut shared = (batches.len() > 1).then(BTreeMap::new);
        for (target, events) in batches {
            if let Some(client) = self.clients.get_mut(&target) {
                let request = creation.filter(|(sender, _)| target == *sender).map(|(_, id)| id);
                client.enqueue(events, request, shared.as_mut());
            }
        }
        for connection in effects.close {
            if let Some(client) = self.clients.remove(&connection) {
                let _ = client.close.send(true);
            }
        }
    }

    fn expire(&mut self) {
        let effects = self.authority.expire(now());
        self.apply(effects)
    }
}

#[derive(Clone)]
pub struct Domain {
    // A reverse proxy should reach this listener, even if another channel has the same backup.
    pub(crate) address_check: Uuid,
    hub: Arc<Mutex<Hub>>,
    // WebSocket origin checks don't need to serialize with directory writes.
    invitation: watch::Receiver<Invitation>,
    turns: Arc<Semaphore>,
    room_restore: Arc<Semaphore>,
    closing: watch::Sender<bool>,
    tasks: tokio_util::task::TaskTracker,
    origin: String,
    restores: Option<mpsc::Sender<RestoreDomain>>,
    ice_servers: Vec<serde_json::Value>,
    bootstrap_public_rooms: bool,
}

async fn wait_closing(closing: &mut watch::Receiver<bool>) {
    let _ = closing.wait_for(|closed| *closed).await;
}

// Drop `Domain` (and its directory lock) before releasing the tracker token,
// including when Axum drops the upgrade closure after a failed HTTP upgrade.
struct UpgradeTask {
    domain: Domain,
    token: tokio_util::task::task_tracker::TaskTrackerToken,
}

impl UpgradeTask {
    async fn run(self, socket: WebSocket, local_entry: bool) {
        let _token = self.token;
        let domain = self.domain;
        if !*domain.closing.borrow() {
            session(socket, domain, local_entry).await;
        } else {
            drop((socket, domain));
        }
    }
}

async fn upgrade(
    State(state): State<Domain>,
    headers: HeaderMap,
    socket: WebSocketUpgrade,
) -> Response {
    let Some(origin) = headers.get(header::ORIGIN).and_then(|value| value.to_str().ok()) else {
        return StatusCode::FORBIDDEN.into_response();
    };
    if !state.allows_origin(origin) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let local_entry = origin == state.origin();
    let token = state.tasks.token();
    let task = UpgradeTask {
        domain: state,
        token,
    };
    socket
        .max_message_size(piik_core::wire::CHANNEL_MESSAGE_BYTES)
        .max_frame_size(piik_core::wire::CHANNEL_MESSAGE_BYTES)
        .on_upgrade(move |socket| task.run(socket, local_entry))
}

async fn identify(State(domain): State<Domain>, headers: HeaderMap) -> crate::backup::ApiResult {
    let local = domain.origin.clone();
    domain.turn(move |hub| {
        let forbidden = || crate::backup::error(StatusCode::FORBIDDEN, "forbidden");
        if headers.get(header::ORIGIN).is_some_and(|value| {
            value.to_str().ok().is_none_or(|origin| !hub.invitation.borrow().allows(&local, origin))
        }) {
            return Err(forbidden());
        }
        let credential = crate::backup::bearer(&headers).ok_or_else(forbidden)?;
        let user = hub.authority.user_for_credential(credential).ok_or_else(forbidden)?;
        Ok((
            [(header::CACHE_CONTROL, "no-store")],
            Json(serde_json::json!({"domainId": hub.authority.identity().0, "user": user})),
        ).into_response())
    }).await
}

async fn send(
    socket: &mut (impl Sink<Message, Error = axum::Error> + Unpin),
    event: &Event,
    images: &mut piik_core::wire_images::StateImageEncoder,
) -> bool {
    let text = images.encode(event).expect("typed channel event");
    send_frame(socket, Message::Text(text.into())).await
}

async fn send_batch(
    socket: &mut (impl Sink<Message, Error = axum::Error> + Unpin),
    batch: EventBatch,
) -> bool {
    if let Some(delay) = batch.reply_queued_at.map(|t| t.elapsed()).filter(|t| *t >= Duration::from_secs(5)) {
        log::warn!(target: "piik.domain", "{}", serde_json::json!({
            "event": "slow_channel_queue", "waitMs": delay.as_millis(),
        }));
    }
    for (index, (text, permit)) in batch.frames.into_iter().enumerate() {
        let written = !permit.semaphore().is_closed() && send_frame(socket, Message::Text(text)).await;
        if !written {
            if let Some((reply_index, id)) = batch.room_creation_reply.filter(|(reply_index, _)| *reply_index >= index) {
                room_creation_diagnostic(if reply_index == index { "reply_write_failed" } else { "reply_write_skipped" }, id);
            }
            return false;
        }
        if let Some((_, id)) = batch.room_creation_reply.filter(|(reply_index, _)| *reply_index == index) {
            room_creation_diagnostic("reply_written", id);
        }
        drop(permit);
    }
    true
}

async fn send_frame(
    socket: &mut (impl Sink<Message, Error = axum::Error> + Unpin),
    frame: Message,
) -> bool {
    let kind = match &frame {
        Message::Text(_) => "text",
        Message::Ping(_) => "ping",
        Message::Close(_) => "close",
        _ => "other",
    };
    match tokio::time::timeout(Duration::from_secs(5), socket.send(frame)).await {
        Ok(result) => result.is_ok(),
        Err(_) => {
            log::warn!(target: "piik.domain", "{}", serde_json::json!({
                "event": "channel_write_timeout", "frame": kind,
            }));
            false
        }
    }
}

async fn create_room(domain: &Domain, connection: Uuid, request: Request) {
    use piik_native::session::{HostCommand, OpenRoom};

    let request_id = request.request_id.clone();
    let create_request = request_id.as_deref().and_then(|id| Uuid::parse_str(id).ok());
    if let Some(id) = create_request {
        room_creation_diagnostic("received", id);
    }
    let Some((mut request, commands)) = domain.turn(move |hub| {
        if hub.authority.hosting_mode() == HostingMode::Lightweight {
            hub.handle_request(connection, request, false, create_request);
            return None;
        }
        Some((request, hub.room_commands.clone()))
    }).await else { return };
    // A cancelled wait owns no room. Reserve writer capacity outside the turn.
    let slot = match commands {
        Some(commands) => commands.reserve_owned().await.ok(),
        None => None,
    };
    // Once the directory changes, this task owns the handoff and settlement,
    // even if the requesting socket closes while the blocking job runs.
    let state = domain.clone();
    domain.tasks.spawn(async move {
        let mut domain_closing = state.closing.subscribe();
        let Some((id, session, generation, response)) = state.turn(move |hub| {
            let Command::CreateRoom { has_password, password, picture, allow_service_relay, .. } =
                &mut request.command else { unreachable!() };
            *has_password = password.is_some();
            let (password, picture, relay) = (password.take(), picture.take(), *allow_service_relay);
            let result = hub.handle_request(connection, request, true, create_request);
            let Some(ReplyResult::RoomCreated { room }) = result else { return None };
            let session = hub.authority.session_for_connection(connection).expect("room creator session");
            let response = slot.filter(|slot| hub.current_writer(slot)).map(|slot| {
                let (result, response) = tokio::sync::oneshot::channel();
                let creator_id = room.creator_id;
                let room = piik_core::host::NewRoom::from_summary(&room, password, picture, relay);
                slot.send(HostCommand::Open(OpenRoom { room, creator_id, result }));
                response
            });
            Some((room.id, session, hub.generation, response))
        }).await else { return };
        let result = match response {
            Some(response) => tokio::select! {
                biased;
                _ = wait_closing(&mut domain_closing) => return,
                result = response => match result {
                    Ok(result) => result.map_err(|error| error.to_string()),
                    Err(_) => Err("room_creation_unconfirmed".into()),
                },
            },
            None => Err("hosting_unavailable".into()),
        };
        state.turn(move |hub| {
            if hub.generation != generation {
                return;
            }
            let mut effects = Effects::default();
            let result = match result {
                Ok(room) => ReplyResult::RoomCreated { room },
                Err(code) => {
                    if !matches!(code.as_str(), "room_creation_unconfirmed" | "room_created_connection_failed") {
                        hub.authority.cancel_reservation(session, &id, &mut effects);
                    }
                    ReplyResult::Error { code }
                }
            };
            effects.events.push((connection, Event::completion(request_id, None, result)));
            hub.apply_for(effects, create_request.map(|id| (connection, id)));
        }).await;
    }).await.expect("hosted creation settlement");
}

async fn delete_room(domain: &Domain, connection: Uuid, request: Request, id: String) {
    use piik_native::session::{self, HostCommand};
    let request_id = request.request_id.clone();
    let state = domain.clone();
    // Keep the durable directory removal and subsequent retirement under one owner.
    domain.tasks.spawn(async move {
        let mut domain_closing = state.closing.subscribe();
        let Some((id, creator, generation, commands)) = state.turn(move |hub| {
            let Some(creator) = hub.authority.offline_hosted_creator(&id) else {
                hub.request(connection, request);
                return None;
            };
            let Some(ReplyResult::Deleted { .. }) = hub.handle_request(connection, request, true, None)
                else { return None };
            Some((id, creator, hub.generation, hub.room_commands.clone()))
        }).await else { return };
        let removed = if let Some(commands) = commands {
            tokio::select! {
                biased;
                _ = wait_closing(&mut domain_closing) => return,
                removed = async {
                    session::request(commands.reserve().await, |result| {
                        HostCommand::DeleteRetired { id: id.clone(), creator, result }
                    })
                    .await
                    .unwrap_or(false)
                } => removed,
            }
        } else {
            false
        };
        state.turn(move |hub| {
            if hub.generation != generation { return; }
            if removed {
                let before = hub.authority.clone();
                let mut effects = hub.authority.finish_hosted_deletion(&id);
                if hub.storage.save_header(&hub.authority).is_ok() {
                    effects.events.push((connection, Event::completion(request_id, Some(id), ReplyResult::Deleted { data_removed: true })));
                    return hub.apply(effects);
                }
                hub.authority = before;
            }
            hub.send(connection, Event::completion(request_id, Some(id), ReplyResult::Error { code: "storage_failed".into() }));
        }).await;
    }).await.expect("hosted deletion settlement");
}

async fn dispatch_request(state: &Domain, connection: Uuid, request: Request) {
    if let Command::DeleteRoom { room_id, .. } = &request.command {
        let id = room_id.clone();
        return delete_room(state, connection, request, id).await;
    }
    if matches!(
        &request.command,
        Command::CreateRoom { .. }
    ) {
        return create_room(state, connection, request).await;
    }
    state.turn(move |hub| hub.request(connection, request)).await;
}

async fn session(mut socket: WebSocket, state: Domain, local_entry: bool) {
    let mut domain_closing = state.closing.subscribe();
    if *domain_closing.borrow() {
        return;
    }
    let mut images = piik_core::wire_images::StateImageEncoder::default();
    let first = tokio::select! {
        biased;
        _ = wait_closing(&mut domain_closing) => return,
        first = tokio::time::timeout(Duration::from_secs(10), socket.recv()) => first,
    };
    let text = match first {
        Ok(Some(Ok(Message::Text(text)))) => text,
        _ => return,
    };
    let mut request = match Request::parse_first(&text) {
        Ok(request) => request,
        Err(event) => {
            send(&mut socket, &event, &mut images).await;
            return;
        }
    };
    let connection = Uuid::new_v4();
    let (events, mut queue) = mpsc::unbounded_channel();
    let (close, mut closing) = watch::channel(false);
    let close_writer = close.clone();
    let client = Client::new(events, close);
    let budget = client.budget.clone();
    let generation = state.turn(move |hub| {
        if *domain_closing.borrow() {
            return None;
        }
        if local_entry {
            hub.redeem_launch(&mut request);
        }
        let generation = hub.generation;
        hub.clients.insert(connection, client);
        hub.request(connection, request);
        Some(generation)
    }).await;
    let Some(generation) = generation else { return };
    let (mut writer, mut reader) = socket.split();
    {
        // Only this task writes to the socket. A slow peer must still be able to send HostOutput.
        let writing = tokio_util::task::AbortOnDropHandle::new(tokio::spawn(async move {
            let mut heartbeat = tokio::time::interval(Duration::from_secs(5));
            heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                // A full queue aborts the socket. Only a graceful close drains
                // accepted frames and attempts a final WebSocket close frame.
                if budget.is_closed() { return; }
                tokio::select! {
                    _ = closing.changed() => {
                        if budget.is_closed() { return; }
                        let drained = tokio::time::timeout(Duration::from_secs(5), async {
                            while let Ok(batch) = queue.try_recv() {
                                if !send_batch(&mut writer, batch).await { return false; }
                            }
                            true
                        }).await;
                        if !matches!(drained, Ok(true)) { return; }
                        break;
                    }
                    item = queue.recv() => {
                        let Some(item) = item else { break; };
                        if !send_batch(&mut writer, item).await { return; }
                    }
                    _ = heartbeat.tick() => {
                        if !send_frame(&mut writer, Message::Ping(Vec::new().into())).await { return; }
                    }
                }
            }
            // A failed write must release the binding without waiting on another write.
            send_frame(&mut writer, Message::Close(None)).await;
        }));
        let reading = async {
            loop {
                let incoming = match tokio::time::timeout(Duration::from_secs(20), reader.next()).await {
                    Ok(incoming) => incoming,
                    Err(_) => break,
                };
                match incoming {
                    Some(Ok(Message::Text(text))) => match Request::parse(&text) {
                        Ok(value) => dispatch_request(&state, connection, value).await,
                        Err((request_id, code)) => {
                            state.turn(move |hub| hub.send(connection, Event::completion(
                                request_id, None, ReplyResult::Error { code: code.into() },
                            ))).await;
                        }
                    },
                    // Axum replies to Ping automatically.
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                    _ => break,
                }
            }
        };
        tokio::pin!(writing, reading);
        tokio::select! {
            _ = &mut writing => {},
            _ = &mut reading => {
                let _ = close_writer.send(true);
                let _ = writing.await;
            }
        }
    }
    let closing = state.closing.clone();
    state.turn(move |hub| {
        if hub.generation != generation { return; }
        hub.clients.remove(&connection);
        // close_clients seals every outbound queue under this same lock.
        // Only queued frames can drain while the domain retires.
        if !*closing.borrow() {
            let effects = hub.authority.disconnect(connection, now());
            hub.apply(effects);
        }
    }).await;
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

impl Domain {
    // Each socket awaits its previous turn before reading another request.
    // Reserve the single writer asynchronously, before using a blocking thread.
    // The job owns its permit through storage and publication, even if its caller leaves.
    async fn turn<T: Send + 'static>(&self, work: impl FnOnce(&mut Hub) -> T + Send + 'static) -> T {
        let permit = self.turns.clone().acquire_owned().await.expect("domain writer open");
        let hub = self.hub.clone();
        self.tasks.spawn_blocking(move || {
            let _permit = permit;
            work(&mut hub.lock().unwrap())
        }).await.expect("domain turn")
    }

    pub fn open(
        directory: &Path,
        owner_seed: Option<&str>,
        origin: String,
        invitation_origin: Option<String>,
        ice_servers: Vec<serde_json::Value>,
    ) -> anyhow::Result<Self> {
        Self::open_with_options(
            directory,
            owner_seed,
            origin,
            invitation_origin,
            ice_servers,
            RoomCreationPolicy::Ordinary,
            None,
        )
    }

    /// Seed channel settings on first startup, generating a local key when none
    /// is supplied. Without a Server mode, only lightweight channels can be opened.
    pub fn open_with_options(
        directory: &Path,
        owner_seed: Option<&str>,
        origin: String,
        invitation_origin: Option<String>,
        ice_servers: Vec<serde_json::Value>,
        initial_policy: RoomCreationPolicy,
        server_mode: Option<HostingMode>,
    ) -> anyhow::Result<Self> {
        let origin = crate::web::origin(&origin)?;
        // A site with no other address to give invites people to the one it is served at.
        let invitation = Invitation::Available(match invitation_origin {
            Some(invitation) => crate::web::origin(&invitation)?,
            None => origin.clone(),
        });
        std::fs::create_dir_all(directory)?;
        let directory_owner = std::fs::File::options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(directory.join("channel.lock"))?;
        piik_native::hosted_room::try_lock_file(&directory_owner).map_err(|error| {
            if error.kind() == std::io::ErrorKind::WouldBlock {
                anyhow::anyhow!("This channel data directory is already in use")
            } else {
                error.into()
            }
        })?;
        let storage = storage::DomainStorage::open(&directory.join("channel.sqlite"))
            .map_err(anyhow::Error::from_boxed)?;
        let checkpoint = storage.load().map_err(anyhow::Error::from_boxed)?;
        let created = checkpoint.is_none();
        let authority = match checkpoint {
            Some(metadata) => {
                anyhow::ensure!(
                    server_mode.is_some()
                        || metadata.state.hosting_mode() == HostingMode::Lightweight,
                    "hosted_channel_requires_server",
                );
                metadata
                    .into_authority(ice_servers.clone())
                    .map_err(anyhow::Error::msg)?
            }
            None => {
                let owner_key = owner_seed
                    .map(str::to_owned)
                    .unwrap_or_else(|| Uuid::new_v4().to_string());
                let mut authority = Authority::new(owner_key, ice_servers.clone())
                    .map_err(anyhow::Error::msg)
                    .context("A new channel requires its local owner bootstrap key")?;
                authority.set_room_creation_policy(initial_policy);
                authority.set_hosting_mode(server_mode.unwrap_or(HostingMode::Lightweight));
                authority
            }
        };
        if created {
            storage.save_header(&authority).map_err(anyhow::Error::from_boxed)?;
        }
        let (invitation, published_invitation) = watch::channel(invitation);
        Ok(Domain {
            hub: Arc::new(Mutex::new(Hub {
                authority,
                generation: 0,
                launch_tickets: BTreeMap::new(),
                clients: BTreeMap::new(),
                storage,
                _directory_owner: Some(directory_owner),
                invitation,
                room_commands: None,
            })),
            invitation: published_invitation,
            turns: Arc::new(Semaphore::new(1)),
            room_restore: Arc::new(Semaphore::new(1)),
            closing: watch::channel(false).0,
            tasks: tokio_util::task::TaskTracker::new(),
            origin,
            address_check: Uuid::new_v4(),
            restores: None,
            ice_servers,
            bootstrap_public_rooms: created && initial_policy != RoomCreationPolicy::InviteOnly,
        })
    }

    pub(crate) fn set_transit_policy(&self, policy: piik_core::host::TransitPolicy) {
        self.hub.lock().unwrap().authority.set_transit_policy(policy);
    }

    pub fn set_standby_scope(&self, scope: piik_core::StandbyScope) {
        self.hub.lock().unwrap().authority.set_standby_scope(scope);
    }

    pub fn set_room_scoped_presence(&self, enabled: bool) {
        self.hub.lock().unwrap().authority.set_room_scoped_presence(enabled);
    }

    pub(crate) fn has_online_rooms(&self) -> bool {
        self.hub.lock().unwrap().authority.has_online_rooms()
    }

    pub(crate) fn diagnostic_storage(&self) -> serde_json::Value {
        let hub = self.hub.lock().unwrap();
        let mut state = serde_json::json!({"backend":"sqlite","pathRole":"domain-store",
            "supportedSchemaVersion":storage::DomainStorage::SCHEMA_VERSION});
        match hub.storage.schema_version() {
            Ok(version) => state["schemaVersion"] = serde_json::json!(version),
            Err(error) => state["collectorError"] = storage::storage_error_details(error.as_ref()),
        }
        state
    }

    /// The channel and its owner's user ID; neither carries admission secrets.
    pub fn identity(&self) -> (Uuid, Uuid) {
        self.hub.lock().unwrap().authority.identity()
    }

    pub(crate) async fn register_service(
        &self,
        endpoint: piik_core::host::ServiceEndpoint,
        seeds: &'static [(&'static str, &'static str)],
    ) -> bool {
        self.turn(move |hub| {
            if hub.authority.set_room_writer(endpoint).is_err() || hub.authority.reserve_bootstrap_rooms(endpoint, seeds).is_err() {
                return false;
            }
            let effects = hub.authority.set_service_endpoint(Some(endpoint), now());
            hub.apply(effects);
            true
        }).await
    }

    pub(crate) fn set_room_commands(
        &self,
        commands: Option<mpsc::Sender<piik_native::session::HostCommand>>,
    ) {
        self.hub.lock().unwrap().room_commands = commands;
    }

    pub(crate) fn with_restores(mut self, restores: mpsc::Sender<RestoreDomain>) -> Self {
        self.restores = Some(restores);
        self
    }

    pub(crate) fn should_bootstrap_public_rooms(&self) -> bool {
        self.bootstrap_public_rooms
    }

    pub(crate) async fn is_owner_credential(&self, credential: &str) -> bool {
        let credential = credential.to_owned();
        self.turn(move |hub| hub.authority.is_owner_credential(&credential)).await
    }

    /// Called by the service after joining its Native operators. The checkpoint
    /// and authority change in one Hub turn; old sockets cannot write afterward.
    pub(crate) async fn restore(
        &self,
        metadata: DomainMetadata,
        credential: String,
    ) -> anyhow::Result<Uuid> {
        let ice_servers = self.ice_servers.clone();
        let mut authority = self.tasks.spawn_blocking(move || metadata.into_authority(ice_servers))
            .await?.map_err(anyhow::Error::msg)?;
        self.turn(move |hub| {
            anyhow::ensure!(hub.authority.is_owner_credential(&credential), "forbidden");
            authority.retain_room_storage_from(&hub.authority).map_err(anyhow::Error::msg)?;
            hub.storage.replace(&authority).map_err(anyhow::Error::from_boxed)?;
            authority.set_transit_policy(hub.authority.transit_policy());
            authority.set_standby_scope(hub.authority.standby_scope());
            authority.set_room_scoped_presence(hub.authority.room_scoped_presence());
            hub.generation = hub.generation.wrapping_add(1);
            hub.authority = authority;
            hub.launch_tickets.clear();
            for client in std::mem::take(&mut hub.clients).into_values() {
                client.close.send_replace(true);
            }
            Ok(hub.authority.identity().0)
        }).await
    }

    pub fn origin(&self) -> &str {
        &self.origin
    }

    pub(crate) fn allows_origin(&self, origin: &str) -> bool {
        self.invitation.borrow().allows(&self.origin, origin)
    }

    pub(crate) fn invitation_origin(&self) -> Option<String> {
        self.invitation.borrow().origin().map(str::to_owned)
    }

    /// The address people outside are invited to changed, or there is none for now. The old one
    /// stops being admitted and every connected session learns the new state in the same turn.
    pub(crate) fn set_invitation(&self, invitation: Invitation) -> anyhow::Result<()> {
        let invitation = match invitation {
            Invitation::Available(origin) => Invitation::Available(crate::web::origin(&origin)?),
            other => other,
        };
        let mut hub = self.hub.lock().unwrap();
        if hub.invitation.send_if_modified(|current| {
            if *current == invitation { return false; }
            *current = invitation;
            true
        }) {
            let effects = hub.authority.announce();
            hub.apply(effects);
        }
        Ok(())
    }

    pub fn owner_name(&self) -> Option<String> {
        self.hub
            .lock()
            .unwrap()
            .authority
            .owner_name()
            .map(str::to_owned)
    }

    /// An explicit local operator action issues a bearer for the first Join.
    pub fn launch_ticket(&self) -> String {
        // Allow time for an external browser to start and load the site.
        const LAUNCH_TIMEOUT: Duration = Duration::from_secs(60);
        let mut hub = self.hub.lock().unwrap();
        let now = Instant::now();
        hub.launch_tickets.retain(|_, expiry| *expiry > now);
        let ticket = Uuid::new_v4().to_string();
        hub.launch_tickets.insert(ticket.clone(), now + LAUNCH_TIMEOUT);
        ticket
    }

    /// Private local bootstrap only; this value never enters client state.
    pub fn owner_key(&self) -> String {
        self.hub
            .lock()
            .unwrap()
            .authority
            .owner_admission_key()
            .to_owned()
    }

    pub async fn serve(
        self,
        listener: tokio::net::TcpListener,
        routes: Router,
        stop: impl Future<Output = ()>,
    ) -> anyhow::Result<()> {
        self.serve_with_https(listener, None, routes, stop).await
    }

    /// One domain, clock and shutdown owner serve both pre-bound entries.
    pub async fn serve_with_https(
        self,
        listener: tokio::net::TcpListener,
        https: Option<crate::web::LanHttps>,
        routes: Router,
        stop: impl Future<Output = ()>,
    ) -> anyhow::Result<()> {
        let address_check = self.address_check;
        let app = Router::new()
            .route("/healthz", get(move |uri: axum::http::Uri| async move {
                let headers = [(header::CACHE_CONTROL, "no-store")];
                if uri.query().and_then(|q| q.strip_prefix("piik-check="))
                    .and_then(|id| Uuid::parse_str(id).ok()) == Some(address_check)
                {
                    return (StatusCode::NO_CONTENT, headers).into_response();
                }
                (headers, HEALTH_MARKER).into_response()
            }))
            .route("/channel", get(upgrade))
            .route("/channel/identity", get(identify))
            .route(
                "/channel/backup",
                get(backup::export_domain).put(backup::restore_domain),
            )
            .route(
                "/channel/rooms/{room}/backup",
                get(backup::export).put(backup::restore_existing),
            )
            .route("/channel/rooms/backup", put(backup::restore))
            .route("/channel/rooms/media/clear", post(backup::clear_media))
            .route("/channel/rooms/copy", post(backup::create_copy))
            .route("/channel/hosting", get(backup::describe))
            .with_state(self.clone())
            .merge(routes);
        let (stop_http, mut http_stopped) = watch::channel(false);
        let http = crate::web::serve_http(listener, app.clone(), crate::web::HttpEntry::Channel, async move {
            let _ = http_stopped.changed().await;
        });
        let mut servers = FuturesUnordered::new();
        servers.push(http.boxed());
        let stop_https = axum_server::Handle::new();
        if let Some(https) = https {
            let server = axum_server::from_tcp_rustls(https.listener.into_std()?, https.config)?
                .map(|acceptor| acceptor.acceptor(axum_server::accept::NoDelayAcceptor::new()))
                .handle(stop_https.clone())
                .serve(app.into_make_service());
            servers.push(server.boxed());
        }
        let expiry = async {
            let mut timer = tokio::time::interval(Duration::from_secs(1));
            // Expiry uses the current time. Replaying missed checks after a stall
            // competes with the same connections that are trying to recover.
            timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                let scheduled = timer.tick().await;
                let wake = scheduled.elapsed();
                let period = timer.period();
                let pressure = self.turn(move |hub| {
                    let delay = scheduled.elapsed();
                    let start = Instant::now();
                    hub.expire();
                    let processing = start.elapsed();
                    // Payload permits include in-flight frames. Sample only on a missed tick.
                    (delay + processing >= period).then(|| {
                        let bytes = hub.clients.values()
                            .map(|client| PENDING_BYTES.saturating_sub(client.budget.available_permits()) as u64)
                            .sum::<u64>();
                        (hub.clients.len(), bytes, delay - wake, processing)
                    })
                }).await;
                if let Some((clients, pending, wait, processing)) = pressure {
                    log::warn!(target: "piik.domain", "{}", serde_json::json!({
                        "event": "slow_channel_tick", "wakeDelayMs": wake.as_millis(),
                        "turnWaitMs": wait.as_millis(), "expireMs": processing.as_millis(),
                        "pendingBytes": pending,
                        "connections": clients,
                    }));
                }
            }
        };
        // Drop any queued expiry turn before close_clients requests the same writer.
        let mut result = tokio::select! {
            _ = stop => Ok(()),
            result = servers.next() => result.expect("HTTP entry is present"),
            _ = expiry => unreachable!(),
        };
        // A failed listener must retire its WebSocket owners as well.
        self.close_clients().await;
        let _ = stop_http.send(true);
        stop_https.graceful_shutdown(Some(crate::web::HTTP_DRAIN_TIMEOUT));
        while let Some(closed) = servers.next().await {
            if result.is_ok() {
                result = closed;
            }
        }
        self.tasks.close();
        self.tasks.wait().await;
        Ok(result?)
    }

    async fn close_clients(&self) {
        let closing = self.closing.clone();
        self.turn(move |hub| {
            closing.send_replace(true);
            hub.room_commands = None;
            for client in hub.clients.values() {
                let _ = client.close.send(true);
            }
        }).await;
    }
}

#[cfg(test)]
#[path = "runtime_tests.rs"]
mod runtime_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use piik_core::{
        host::{HostInput, RoomSummary},
        RoomState, StoredRoomHost,
    };
    use serde_json::json;

    #[tokio::test]
    async fn generated_owner_key_persists_and_launch_tickets_follow_restore() {
        let directory = tempfile::tempdir().unwrap();
        let domain = Domain::open(directory.path(), None, "http://127.0.0.1:8787".into(), None, vec![]).unwrap();
        let owner_key = domain.owner_key();
        assert!(Uuid::parse_str(&owner_key).is_ok());
        let identity = domain.identity();
        drop(domain);
        let domain = Domain::open(directory.path(), None, "http://127.0.0.1:8787".into(), None, vec![]).unwrap();
        assert_eq!(domain.identity(), identity);
        assert_eq!(domain.owner_key(), owner_key);
        let redeem = |ticket: &str| {
            let mut join = Request::parse(&json!({"type":"join","name":"Operator","ownerKey":ticket,
                "major":PRODUCT_VERSION.major,"minor":PRODUCT_VERSION.minor}).to_string()).unwrap();
            let mut hub = domain.hub.lock().unwrap();
            hub.redeem_launch(&mut join);
            let Command::Join { owner_key, .. } = join.command else { unreachable!() };
            owner_key.unwrap()
        };
        let first = domain.launch_ticket();
        let second = domain.launch_ticket();
        assert_ne!(first, second);
        assert_eq!(redeem(&first), owner_key);
        assert_eq!(redeem(&first), first);
        assert_eq!(redeem(&second), owner_key);

        let expired = domain.launch_ticket();
        domain.hub.lock().unwrap().launch_tickets.insert(expired.clone(), Instant::now());
        assert_eq!(redeem(&expired), expired);

        let pending = domain.launch_ticket();
        let (credential, mut backup) = {
            let mut hub = domain.hub.lock().unwrap();
            let join = Request::parse(&json!({"type":"join","name":"Operator","ownerKey":owner_key,
                "major":PRODUCT_VERSION.major,"minor":PRODUCT_VERSION.minor}).to_string()).unwrap();
            let effects = hub.authority.handle(Uuid::new_v4(), join, 0);
            let credential = effects.events.into_iter().find_map(|(_, event)| match event {
                Event::Welcome { credential, .. } => Some(credential), _ => None,
            }).unwrap();
            (credential, hub.authority.export_backup())
        };
        backup.owner_key = "restored-owner".into();
        domain.restore(backup, credential).await.unwrap();
        assert_eq!(redeem(&pending), pending);
        assert_eq!(redeem(&domain.launch_ticket()), "restored-owner");
        drop(domain);
        let domain = Domain::open(directory.path(), None, "http://127.0.0.1:8787".into(), None, vec![]).unwrap();
        assert_eq!(domain.identity(), identity);
        assert_eq!(domain.owner_key(), "restored-owner");
    }

    #[test]
    fn failed_deleted_room_checkpoint_keeps_only_an_offline_retry_entry() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("domain.sqlite");
        let authority = Authority::new("owner".into(), vec![]).unwrap();
        let storage = storage::DomainStorage::open(&path).unwrap();
        storage
            .save_header(&authority)
            .unwrap();
        let connection = Uuid::new_v4();
        let (events, mut receiver) = mpsc::unbounded_channel();
        let mut hub = Hub {
            _directory_owner: None,
            authority,
            generation: 0,
            launch_tickets: BTreeMap::new(),
            clients: [(
                connection,
                Client::new(events, watch::channel(false).0),
            )]
            .into(),
            storage,
            invitation: watch::channel(Invitation::None).0,
            room_commands: None,
        };
        let request = |mut value: serde_json::Value| {
            if value["type"] == "join" {
                value["major"] = serde_json::json!(PRODUCT_VERSION.major);
                value["minor"] = serde_json::json!(PRODUCT_VERSION.minor);
            }
            Request::parse(&value.to_string()).unwrap()
        };
        let mut images = piik_core::wire_images::StateImageDecoder::default();
        let mut drain = |receiver: &mut mpsc::UnboundedReceiver<EventBatch>| {
            let mut events = Vec::new();
            while let Ok(batch) = receiver.try_recv() {
                events.extend(batch.decode(&mut images));
            }
            events
        };
        hub.request(
            connection,
            request(
                json!({"type":"join","canUsePeerTransport":false,"name":"Owner","ownerKey":"owner"}),
            ),
        );
        drain(&mut receiver);
        let owner = hub.authority.identity().1;
        let mut policy = RoomState::new(
            "unused".into(),
            "Delete".into(),
            Default::default(),
            owner,
            piik_core::wire::RoomAccess::Public,
            false,
            None,
        )
        .unwrap();
        hub.request(connection, request(json!({"type":"create_room","room":RoomSummary::from_policy(&policy).creation_settings(),"requestId":"create"})));
        policy.id = drain(&mut receiver)
            .into_iter()
            .find_map(|event| match event {
                Event::Reply { result: ReplyResult::RoomCreated { room }, .. } => Some(room.id),
                _ => None,
            })
            .unwrap();
        let id = policy.id.clone();
        let mut host = StoredRoomHost::create(Path::new(":memory:"), policy).unwrap();
        hub.request(
            connection,
            request(json!({"type":"host_register","installation":host.installation(),"room":host.summary()})),
        );
        let input: HostInput = drain(&mut receiver)
            .into_iter()
            .find_map(|event| match event {
                Event::HostInput { input, .. } => Some(input),
                _ => None,
            })
            .unwrap();
        let output = host.dispatch(input).unwrap();
        hub.request(
            connection,
            request(json!({"type":"host_output","roomId":id,"output":output})),
        );
        drain(&mut receiver);
        hub.request(
            connection,
            request(
                json!({"type":"delete_room","deleteData":true,"roomId":id,"requestId":"delete"}),
            ),
        );
        let input = drain(&mut receiver)
            .into_iter()
            .find_map(|event| match event {
                Event::HostInput { input, .. } => Some(input),
                _ => None,
            })
            .unwrap();
        let output = host.dispatch(input).unwrap();
        // A failed directory checkpoint must not complete the deletion twice or lose a sibling request.
        hub.request(connection, request(json!({"type":"browse","roomId":id,"active":true,"requestId":"browse"})));
        assert!(drain(&mut receiver).iter().any(|event| matches!(event, Event::HostInput { .. })));
        let failure = rusqlite::Connection::open(&path).unwrap();
        failure.execute_batch("CREATE TRIGGER reject_checkpoint BEFORE UPDATE ON checkpoint BEGIN SELECT RAISE(ABORT,'held'); END;").unwrap();
        hub.request(
            connection,
            request(json!({"type":"host_output","roomId":id,"output":output})),
        );
        let failed = drain(&mut receiver);
        assert_eq!(failed.iter().filter(|event| matches!(event, Event::Reply { request_id, .. } if request_id == "delete")).count(), 1);
        assert!(failed.iter().any(|event| matches!(event, Event::Reply { result: ReplyResult::Error { code }, request_id, room_id: Some(room_id) } if code == "storage_failed" && request_id == "delete" && room_id == &id)));
        assert!(failed.iter().any(|event| matches!(event, Event::Reply { result: ReplyResult::Unknown, request_id, .. } if request_id == "browse")));
        assert!(failed.iter().any(|event| matches!(event, Event::State { state } if state.channel.rooms.iter().any(|room| room.id == id && !room.available))));
        assert!(!failed.iter().any(|event| matches!(
            event,
            Event::Reply {
                result: ReplyResult::Deleted { .. },
                ..
            }
        )));
        failure
            .execute_batch("DROP TRIGGER reject_checkpoint")
            .unwrap();
        hub.request(
            connection,
            request(
                json!({"type":"delete_room","deleteData":true,"roomId":id,"requestId":"retry"}),
            ),
        );
        assert!(drain(&mut receiver).iter().any(|event| matches!(
            event,
            Event::Reply {
                result: ReplyResult::Deleted {
                    data_removed: false
                },
                ..
            }
        )));
        let saved = serde_json::to_value(hub.storage.load().unwrap().unwrap()).unwrap();
        assert!(saved["state"]["hostedRooms"]
            .as_object()
            .unwrap()
            .is_empty());
    }
}
