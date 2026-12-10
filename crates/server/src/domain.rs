use anyhow::Context;
#[path = "domain_backup.rs"]
mod backup;
use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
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
    budget: Arc<Semaphore>,
    events: mpsc::UnboundedSender<EventBatch>,
    close: watch::Sender<bool>,
    turn: Arc<Mutex<Option<Arc<crate::turn::TurnService>>>>,
}

struct EventBatch {
    frames: Vec<(String, tokio::sync::OwnedSemaphorePermit)>,
    received: Option<tokio::sync::oneshot::Sender<()>>,
    room_creation_reply: Option<(usize, Uuid)>,
}

fn room_creation_diagnostic(stage: &'static str, request_id: Uuid) {
    log::info!(target: "piik.domain", "{}", serde_json::json!({
        "event": "create_room",
        "stage": stage,
        "requestId": request_id,
    }));
}

#[derive(Default)]
pub(crate) struct Delivery(Option<tokio::sync::oneshot::Receiver<()>>);

#[cfg(test)]
impl EventBatch {
    fn decode(self, images: &mut piik_core::wire_images::StateImageDecoder) -> Vec<Event> {
        if let Some(received) = self.received { let _ = received.send(()); }
        self.frames.into_iter().map(|(text, _)| images.decode(&text).unwrap()).collect()
    }
}

impl Client {
    #[cfg(test)]
    fn new(events: mpsc::UnboundedSender<EventBatch>, close: watch::Sender<bool>) -> Self {
        Self::with_turn(events, close, Arc::new(Mutex::new(None)))
    }

    fn with_turn(
        events: mpsc::UnboundedSender<EventBatch>,
        close: watch::Sender<bool>,
        turn: Arc<Mutex<Option<Arc<crate::turn::TurnService>>>>,
    ) -> Self {
        Self {
            events,
            close,
            turn,
            images: Default::default(),
            budget: Arc::new(Semaphore::new(PENDING_BYTES)),
        }
    }

    fn enqueue(&mut self, events: Vec<Event>, own: bool, create_request: Option<Uuid>) -> Delivery {
        if *self.close.borrow() { return Delivery::default(); }
        let mut frames = Vec::with_capacity(events.len());
        let mut room_creation_reply = None;
        for event in events {
            if let (Some(id), Event::Reply { request_id, .. }) = (create_request, &event) {
                if Uuid::parse_str(request_id).ok() == Some(id) {
                    room_creation_reply = Some((frames.len(), id));
                }
            }
            let text = self.images.encode(&event).expect("typed channel event");
            let permit = u32::try_from(text.len()).ok()
                .and_then(|size| self.budget.clone().try_acquire_many_owned(size).ok());
            let Some(permit) = permit else {
                self.budget.close();
                self.close.send_replace(true);
                return Delivery::default();
            };
            frames.push((text, permit));
        }
        let (received, wait) = own.then(tokio::sync::oneshot::channel).unzip();
        if self.events.send(EventBatch { frames, received, room_creation_reply }).is_ok() {
            if let Some((_, id)) = room_creation_reply {
                room_creation_diagnostic("reply_queued", id);
            }
        }
        Delivery(wait)
    }
}

impl Delivery {
    pub(crate) async fn wait(self) {
        if let Some(received) = self.0 {
            let _ = received.await;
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
    invitation: Invitation,
    room_commands: Option<mpsc::Sender<piik_native::session::HostCommand>>,
}

impl Hub {
    fn redeem_launch(&mut self, request: &mut Request) {
        if let Command::Join { owner_key: Some(key), .. } = &mut request.command {
            if self.launch_tickets.remove(key).is_some_and(|expiry| Instant::now() < expiry) {
                *key = self.authority.owner_admission_key().to_owned();
            }
        }
    }

    fn request(&mut self, connection: Uuid, request: Request) -> Delivery {
        self.handle_request(connection, request, false, None).1
    }

    fn handle_request(
        &mut self,
        connection: Uuid,
        request: Request,
        defer_room_result: bool,
        create_request: Option<Uuid>,
    ) -> (Option<ReplyResult>, Delivery) {
        if !self
            .clients
            .get(&connection)
            .is_some_and(|client| !*client.close.borrow())
        {
            return (None, Delivery::default());
        }
        use piik_core::Checkpoint;
        let mut effects = self.authority.handle(connection, request, now());
        if let Some(checkpoint) = effects.checkpoint.take() {
            let saved = match &checkpoint {
                Checkpoint::User(user_id, _) => self.storage.save_user(&self.authority, *user_id),
                Checkpoint::Header(_) | Checkpoint::HostedSummary => self.storage.save_header(&self.authority),
            };
            if let Err(error) = saved {
                storage::report_storage_error("save-checkpoint", "domain-store", error.as_ref());
                match checkpoint {
                    Checkpoint::User(_, rollback) | Checkpoint::Header(rollback) => {
                        rollback.restore(&mut self.authority, &mut effects, now());
                    }
                    Checkpoint::HostedSummary => effects.events.push((connection, Event::Error {
                        code: "directory_storage_failed".into(), room_id: None,
                    })),
                }
                return (None, self.apply_for(effects, Some(connection), create_request));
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
        (deferred, self.apply_for(effects, Some(connection), create_request))
    }

    fn send(&mut self, connection: Uuid, event: Event) -> Delivery {
        self.apply_for(Effects { events: vec![(connection, event)], ..Default::default() }, Some(connection), None)
    }

    fn apply(&mut self, effects: Effects) -> Delivery {
        self.apply_for(effects, None, None)
    }

    fn apply_for(&mut self, effects: Effects, producer: Option<Uuid>, create_request: Option<Uuid>) -> Delivery {
        let mut batches = BTreeMap::<Uuid, Vec<Event>>::new();
        // Queue each recipient's turn in commit order under the Hub lock.
        // Only the originating connection waits for its own dequeue.
        let writer_event = effects.conversation_to_writer.filter(|(target, _)| {
            self.clients.get(target).is_some_and(|writer| !*writer.close.borrow())
        });
        for (target, mut event) in effects.events.into_iter().chain(writer_event) {
            if matches!(event, Event::Deferred { .. }) { continue; }
            let session_id = match &event {
                Event::Welcome { session_id, .. } => Some(*session_id),
                Event::State { .. } => self.authority.session_for_connection(target),
                _ => None,
            };
            if let Event::Welcome { state, .. } | Event::State { state } = &mut event {
                state.invitation_origin = self.invitation.origin().map(str::to_owned);
                state.invitation_status = self.invitation.status().map(str::to_owned);
                let turn = self
                    .clients
                    .get(&target)
                    .and_then(|client| client.turn.lock().unwrap().clone());
                if let (Some(turn), Some(session_id)) = (turn, session_id) {
                    if !has_explicit_turn_server(&state.ice_servers) {
                        let (username, credential) = turn.credentials_for(session_id);
                        state.ice_servers.push(serde_json::json!({
                            "urls": [turn.public_url()],
                            "username": username,
                            "credential": credential,
                        }));
                    }
                }
            }
            batches.entry(target).or_default().push(event);
        }
        let mut delivery = Delivery::default();
        for (target, events) in batches {
            if let Some(client) = self.clients.get_mut(&target) {
                let own = Some(target) == producer;
                let queued = client.enqueue(events, own, create_request.filter(|_| own));
                if own { delivery = queued; }
            }
        }
        for connection in effects.close {
            if let Some(client) = self.clients.remove(&connection) {
                let _ = client.close.send(true);
            }
        }
        delivery
    }

    fn expire(&mut self) -> Delivery {
        let effects = self.authority.expire(now());
        self.apply(effects)
    }
}

#[derive(Clone)]
pub struct Domain {
    hub: Arc<Mutex<Hub>>,
    room_restore: Arc<Semaphore>,
    closing: watch::Sender<bool>,
    tasks: tokio_util::task::TaskTracker,
    origin: String,
    restores: Option<mpsc::Sender<RestoreDomain>>,
    ice_servers: Vec<serde_json::Value>,
    created: bool,
    turn: Arc<Mutex<Option<Arc<crate::turn::TurnService>>>>,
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
    let origin = headers.get("origin").and_then(|value| value.to_str().ok());
    let allowed = origin.is_some_and(|origin| state.allows_origin(origin));
    if !allowed {
        return StatusCode::FORBIDDEN.into_response();
    }
    let local_entry = origin == Some(state.origin());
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
    let forbidden = || crate::backup::error(StatusCode::FORBIDDEN, "forbidden");
    if headers.get(header::ORIGIN).is_some_and(|value| {
        value
            .to_str()
            .ok()
            .is_none_or(|origin| !domain.allows_origin(origin))
    }) {
        return Err(forbidden());
    }
    let credential = crate::backup::bearer(&headers).ok_or_else(forbidden)?;
    let hub = domain.hub.lock().unwrap();
    let user = hub
        .authority
        .user_for_credential(credential)
        .ok_or_else(forbidden)?;
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(serde_json::json!({"domainId": hub.authority.identity().0, "user": user})),
    )
        .into_response())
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
    if let Some(received) = batch.received { let _ = received.send(()); }
    for (index, (text, permit)) in batch.frames.into_iter().enumerate() {
        let written = !permit.semaphore().is_closed() && send_frame(socket, Message::Text(text.into())).await;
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
    matches!(
        tokio::time::timeout(Duration::from_secs(5), socket.send(frame)).await,
        Ok(Ok(()))
    )
}

async fn create_room(state: &Domain, connection: Uuid, mut request: Request) {
    use piik_native::session::{self, HostCommand, OpenRoom};

    let request_id = request.request_id.clone();
    let create_request = request_id.as_deref().and_then(|id| Uuid::parse_str(id).ok());
    if let Some(id) = create_request {
        room_creation_diagnostic("received", id);
    }
    // Wait for the writer before reserving a directory entry. A cancelled wait owns no room.
    let commands = {
        let hub = state.hub.lock().unwrap();
        if hub.authority.hosting_mode() == HostingMode::Hosted { hub.room_commands.clone() } else { None }
    };
    let slot = match &commands {
        Some(commands) => commands.reserve().await.ok(),
        None => None,
    };
    let (start, initial_delivery) = (|| {
        let mut hub = state.hub.lock().unwrap();
        if hub.authority.hosting_mode() == HostingMode::Lightweight {
            return (None, hub.handle_request(connection, request, false, create_request).1);
        }
        let Command::CreateRoom {
            has_password,
            password,
            picture,
            allow_service_relay,
            ..
        } = &mut request.command
        else {
            unreachable!()
        };
        *has_password = password.is_some();
        let password = password.take();
        let picture = picture.take();
        let allow_service_relay = *allow_service_relay;
        let (result, delivery) = hub.handle_request(connection, request, true, create_request);
        let Some(ReplyResult::RoomCreated { room }) = result else { return (None, delivery) };
        (Some((
            room,
            hub.authority.session_for_connection(connection).expect("room creator session"),
            hub.generation,
            password,
            picture,
            allow_service_relay,
        )), delivery)
    })();
    let Some((room, session, generation, password, picture, allow_service_relay)) = start else { initial_delivery.wait().await; return };
    let id = room.id.clone();
    let response = slot.map(|slot| {
        let creator_id = room.creator_id;
        let room = piik_core::host::NewRoom::from_summary(&room, password, picture, allow_service_relay);
        session::request(Ok(slot), move |result| HostCommand::Open(OpenRoom { room, creator_id, result }))
    });
    let state = state.clone();
    // The writer settles the reservation even if the requesting socket closes.
    state.tasks.spawn(async move {
        let mut domain_closing = state.closing.subscribe();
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
        let delivery = {
            let mut hub = state.hub.lock().unwrap();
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
            hub.apply_for(effects, Some(connection), create_request)
        };
        initial_delivery.wait().await;
        delivery.wait().await;
    }).await.expect("hosted creation settlement");
}

async fn delete_room(state: &Domain, connection: Uuid, request: Request, id: String) {
    use piik_native::session::{self, HostCommand};
    let request_id = request.request_id.clone();
    let (start, initial_delivery) = (|| {
        let mut hub = state.hub.lock().unwrap();
        let Some(creator) = hub.authority.offline_hosted_creator(&id) else {
            return (None, hub.request(connection, request));
        };
        // Only the durable, authorized directory removal may retire this room's data.
        let (reply, delivery) = hub.handle_request(connection, request, true, None);
        (matches!(reply, Some(ReplyResult::Deleted { .. })).then(|| (creator, hub.generation, hub.room_commands.clone())), delivery)
    })();
    let Some((creator, generation, commands)) = start else { initial_delivery.wait().await; return };
    let state = state.clone();
    // The directory removal has committed. Finish deleting its data if the socket closes.
    state.tasks.spawn(async move {
        let mut domain_closing = state.closing.subscribe();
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
        let Some(delivery) = (|| {
            let mut hub = state.hub.lock().unwrap();
            if hub.generation != generation {
                return None;
            }
            if removed {
                let before = hub.authority.clone();
                let mut effects = hub.authority.finish_hosted_deletion(&id);
                let saved = hub.storage.save_header(&hub.authority).is_ok();
                if saved {
                    effects.events.push((connection, Event::completion(request_id, Some(id), ReplyResult::Deleted { data_removed: true })));
                    return Some(hub.apply_for(effects, Some(connection), None));
                }
                hub.authority = before;
            }
            Some(hub.send(
                connection,
                Event::completion(request_id, Some(id), ReplyResult::Error { code: "storage_failed".into() }),
            ))
        })() else {
            return;
        };
        initial_delivery.wait().await;
        delivery.wait().await;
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
    let delivery = state.hub.lock().unwrap().request(connection, request);
    delivery.wait().await;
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
    let client = Client::with_turn(events, close, state.turn.clone());
    let budget = client.budget.clone();
    let (welcome, generation) = {
        let mut hub = state.hub.lock().unwrap();
        if *domain_closing.borrow() {
            return;
        }
        if local_entry {
            hub.redeem_launch(&mut request);
        }
        let generation = hub.generation;
        hub.clients.insert(connection, client);
        (hub.request(connection, request), generation)
    };
    let (mut writer, mut reader) = socket.split();
    {
        // The session owns independent reader and writer progress. A blocked write
        // must not stop HostOutput reads, and buffered requests must let replies drain.
        let writing = tokio_util::task::AbortOnDropHandle::new(tokio::spawn(async move {
            let mut heartbeat = tokio::time::interval(Duration::from_secs(5));
            loop {
                if budget.is_closed() { break; }
                tokio::select! {
                    _ = closing.changed() => {
                        if budget.is_closed() { break; }
                        let _ = tokio::time::timeout(Duration::from_secs(5), async {
                            while let Ok(batch) = queue.try_recv() {
                                if !send_batch(&mut writer, batch).await { break; }
                            }
                        }).await;
                        break;
                    }
                    item = queue.recv() => {
                        let Some(item) = item else { break; };
                        if !send_batch(&mut writer, item).await { break; }
                    }
                    _ = heartbeat.tick() => {
                        if !send_frame(&mut writer, Message::Ping(Vec::new().into())).await { break; }
                    }
                }
            }
            send_frame(&mut writer, Message::Close(None)).await;
        }));
        let reading = async {
            welcome.wait().await;
            loop {
                let incoming = match tokio::time::timeout(Duration::from_secs(20), reader.next()).await {
                    Ok(incoming) => incoming,
                    Err(_) => break,
                };
                match incoming {
                    Some(Ok(Message::Text(text))) => match Request::parse(&text) {
                        Ok(value) => dispatch_request(&state, connection, value).await,
                        Err((request_id, code)) => {
                            let delivery = state.hub.lock().unwrap().send(connection, Event::completion(request_id, None, ReplyResult::Error { code: code.into() }));
                            delivery.wait().await;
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
    let delivery = {
        let mut hub = state.hub.lock().unwrap();
        if hub.generation != generation {
            return;
        }
        hub.clients.remove(&connection);
        let effects = hub.authority.disconnect(connection, now());
        hub.apply(effects)
    };
    delivery.wait().await;
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn has_explicit_turn_server(ice_servers: &[serde_json::Value]) -> bool {
    ice_servers.iter().any(|entry| {
        let is_turn_url = |value: &serde_json::Value| {
            value.as_str().is_some_and(|raw| {
                let trimmed = raw.trim();
                (trimmed.len() >= 5 && trimmed[..5].eq_ignore_ascii_case("turn:"))
                    || (trimmed.len() >= 6 && trimmed[..6].eq_ignore_ascii_case("turns:"))
            })
        };
        match entry.get("urls") {
            Some(serde_json::Value::Array(urls)) => urls.iter().any(is_turn_url),
            Some(single) => is_turn_url(single),
            None => false,
        }
    })
}

impl Domain {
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
            room_restore: Arc::new(Semaphore::new(1)),
            closing: watch::channel(false).0,
            tasks: tokio_util::task::TaskTracker::new(),
            origin,
            restores: None,
            ice_servers,
            created,
            turn: Arc::new(Mutex::new(None)),
        })
    }

    pub(crate) fn set_transit_policy(&self, policy: piik_core::host::TransitPolicy) {
        self.hub.lock().unwrap().authority.set_transit_policy(policy);
    }

    pub fn set_turn(&self, turn: Option<Arc<crate::turn::TurnService>>) {
        *self.turn.lock().unwrap() = turn;
    }

    pub fn with_turn(self, turn: Option<Arc<crate::turn::TurnService>>) -> Self {
        self.set_turn(turn);
        self
    }

    pub fn turn(&self) -> Option<Arc<crate::turn::TurnService>> {
        self.turn.lock().unwrap().clone()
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
        seeds: &[(&str, &str)],
    ) -> bool {
        let delivery = {
            let mut hub = self.hub.lock().unwrap();
            if hub.authority.set_room_writer(endpoint).is_err() || hub.authority.reserve_bootstrap_rooms(endpoint, seeds).is_err() {
                return false;
            }
            let effects = hub.authority.set_service_endpoint(Some(endpoint), now());
            hub.apply(effects)
        };
        delivery.wait().await;
        true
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

    pub(crate) fn was_created(&self) -> bool {
        self.created
    }

    pub(crate) fn is_owner_credential(&self, credential: &str) -> bool {
        self.hub
            .lock()
            .unwrap()
            .authority
            .is_owner_credential(credential)
    }

    /// Called by the service after joining its Native operators. The checkpoint
    /// and authority change in one Hub turn; old sockets cannot write afterward.
    pub(crate) fn restore(
        &self,
        metadata: DomainMetadata,
        credential: &str,
    ) -> anyhow::Result<Uuid> {
        let mut authority = metadata
            .clone()
            .into_authority(self.ice_servers.clone())
            .map_err(anyhow::Error::msg)?;
        let mut hub = self.hub.lock().unwrap();
        anyhow::ensure!(hub.authority.is_owner_credential(credential), "forbidden");
        hub.storage
            .replace(metadata)
            .map_err(anyhow::Error::from_boxed)?;
        authority.set_transit_policy(hub.authority.transit_policy());
        hub.generation = hub.generation.wrapping_add(1);
        hub.authority = authority;
        hub.launch_tickets.clear();
        for client in std::mem::take(&mut hub.clients).into_values() {
            client.close.send_replace(true);
        }
        Ok(hub.authority.identity().0)
    }

    pub fn origin(&self) -> &str {
        &self.origin
    }

    pub(crate) fn allows_origin(&self, origin: &str) -> bool {
        origin == self.origin
            || self.hub.lock().unwrap().invitation.origin() == Some(origin)
    }

    pub(crate) fn invitation_origin(&self) -> Option<String> {
        self.hub.lock().unwrap().invitation.origin().map(str::to_owned)
    }

    /// The address people outside are invited to changed, or there is none for now. The old one
    /// stops being admitted and every connected session learns the new state in the same turn.
    pub(crate) fn set_invitation(&self, invitation: Invitation) -> anyhow::Result<Delivery> {
        let invitation = match invitation {
            Invitation::Available(origin) => Invitation::Available(crate::web::origin(&origin)?),
            other => other,
        };
        let mut hub = self.hub.lock().unwrap();
        if hub.invitation != invitation {
            hub.invitation = invitation;
            let effects = hub.authority.announce();
            return Ok(hub.apply(effects));
        }
        Ok(Delivery::default())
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
        let tls = https.map(|https| crate::tls_mux::TlsEndpoint {
            listener: https.listener,
            config: https.config,
        });
        self.serve_with_tls(listener, tls, routes, stop).await
    }

    /// One domain, clock and shutdown owner serve HTTP and optional TLS-multiplexed HTTPS/WSS/TURNS.
    pub async fn serve_with_tls(
        self,
        listener: tokio::net::TcpListener,
        tls: Option<crate::tls_mux::TlsEndpoint>,
        routes: Router,
        stop: impl Future<Output = ()>,
    ) -> anyhow::Result<()> {
        let app = Router::new()
            .route("/healthz", get(|| async { ([(header::CACHE_CONTROL, "no-store")], HEALTH_MARKER) }))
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
        let http = crate::web::serve_http(listener, app.clone(), async move {
            let _ = http_stopped.changed().await;
        });
        let mut servers = FuturesUnordered::new();
        servers.push(http.boxed());
        let (stop_tls, mut tls_stopped) = watch::channel(false);
        if let Some(tls) = tls {
            let turn = self.turn();
            let server =
                crate::tls_mux::serve_reloadable(tls.listener, tls.config, app, turn, async move {
                    let _ = tls_stopped.changed().await;
                });
            servers.push(server.boxed());
        }
        let expiry = async {
            let mut timer = tokio::time::interval(Duration::from_secs(1));
            loop {
                timer.tick().await;
                let delivery = self.hub.lock().unwrap().expire();
                delivery.wait().await;
            }
        };
        tokio::pin!(expiry, stop);
        let mut result = tokio::select! {
            _ = &mut stop => Ok(()),
            result = servers.next() => result.expect("HTTP entry is present"),
            _ = &mut expiry => unreachable!(),
        };
        // A failed listener must retire its WebSocket owners as well.
        self.close_clients();
        let _ = stop_http.send(true);
        let _ = stop_tls.send(true);
        while let Some(closed) = servers.next().await {
            if result.is_ok() {
                result = closed;
            }
        }
        self.tasks.close();
        self.tasks.wait().await;
        Ok(result?)
    }

    fn close_clients(&self) {
        let hub = self.hub.lock().unwrap();
        self.closing.send_replace(true);
        for client in hub.clients.values() {
            let _ = client.close.send(true);
        }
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

    #[test]
    fn generated_owner_key_persists_and_launch_tickets_follow_restore() {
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
        domain.restore(backup, &credential).unwrap();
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
            invitation: Invitation::None,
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
        let failure = rusqlite::Connection::open(&path).unwrap();
        failure.execute_batch("CREATE TRIGGER reject_checkpoint BEFORE UPDATE ON checkpoint BEGIN SELECT RAISE(ABORT,'held'); END;").unwrap();
        hub.request(
            connection,
            request(json!({"type":"host_output","roomId":id,"output":output})),
        );
        let failed = drain(&mut receiver);
        assert!(failed.iter().any(|event| matches!(event, Event::Reply { result: ReplyResult::Error { code }, request_id, room_id: Some(room_id) } if code == "storage_failed" && request_id == "delete" && room_id == &id)));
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

    #[test]
    fn turn_ice_injection_adds_per_session_credentials_only_when_no_operator_turn_exists() {
        let directory = tempfile::tempdir().unwrap();
        let turn = Arc::new(
            crate::turn::TurnService::new(
                "turns:share.example.test:443?transport=tcp".into(),
                None,
                false,
            )
            .unwrap(),
        );
        let stun_only = vec![json!({"urls": ["stun:stun.example.test:3478"]})];
        let domain = Domain::open(
            directory.path(),
            Some("owner"),
            "https://share.example.test".into(),
            None,
            stun_only,
        )
        .unwrap()
        .with_turn(Some(turn.clone()));

        let join_for = |domain: &Domain, name: &str| {
            let connection = Uuid::new_v4();
            let (events, mut receiver) = mpsc::unbounded_channel();
            let mut hub = domain.hub.lock().unwrap();
            hub.clients.insert(
                connection,
                Client::with_turn(events, watch::channel(false).0, domain.turn.clone()),
            );
            let join = Request::parse(
                &json!({
                    "type": "join",
                    "name": name,
                    "ownerKey": "owner",
                    "major": PRODUCT_VERSION.major,
                    "minor": PRODUCT_VERSION.minor,
                })
                .to_string(),
            )
            .unwrap();
            hub.request(connection, join);
            let mut images = piik_core::wire_images::StateImageDecoder::default();
            receiver
                .try_recv()
                .unwrap()
                .decode(&mut images)
                .into_iter()
                .find_map(|event| match event {
                    Event::Welcome {
                        session_id, state, ..
                    } => Some((session_id, state.ice_servers)),
                    _ => None,
                })
                .unwrap()
        };

        let (session_id, ice) = join_for(&domain, "Alice");
        assert_eq!(ice.len(), 2);
        assert_eq!(
            ice[1]["urls"],
            json!(["turns:share.example.test:443?transport=tcp"])
        );
        let username = ice[1]["username"].as_str().unwrap();
        assert!(username.ends_with(&format!(":{session_id}")));
        assert!(!ice[1]["credential"].as_str().unwrap().is_empty());

        // When an explicit operator TURN server is configured, do not append embedded TURN.
        let explicit_dir = tempfile::tempdir().unwrap();
        let explicit_turn = vec![json!({
            "urls": ["turns:custom.example.test:5349?transport=tcp"],
            "username": "op",
            "credential": "pw",
        })];
        let explicit_domain = Domain::open(
            explicit_dir.path(),
            Some("owner"),
            "https://share.example.test".into(),
            None,
            explicit_turn,
        )
        .unwrap()
        .with_turn(Some(turn));
        let (_, explicit_ice) = join_for(&explicit_domain, "Bob");
        assert_eq!(explicit_ice.len(), 1);
        assert_eq!(
            explicit_ice[0]["urls"],
            json!(["turns:custom.example.test:5349?transport=tcp"])
        );
    }
}
