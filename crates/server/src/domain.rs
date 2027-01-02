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
pub(crate) use backup::{RestoreDomain, TunnelEntry};
use futures_util::{stream::FuturesUnordered, FutureExt, Sink, SinkExt, StreamExt};
pub(crate) use piik_core::wire::WS_READ_TIMEOUT;
use piik_core::wire::{WS_PING_INTERVAL, WS_WRITE_TIMEOUT};
use piik_core::{
    backup::DomainMetadata,
    storage,
    wire::{Command, Event, HostingMode, ReplyResult, Request, RoomCreationPolicy},
    Authority, Effects,
};
#[cfg(test)]
use piik_core::PRODUCT_VERSION;
use std::{
    collections::{BTreeMap, VecDeque},
    future::Future,
    path::Path,
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::sync::{mpsc, watch, Semaphore};
use uuid::Uuid;

pub(crate) const HEALTH_MARKER: &str = "piik-channel";

// Per-connection budget for queued and in-flight channel signaling frames.
// Sized to exactly two max-size CHANNEL_MESSAGE_BYTES (4 MiB) frames including per-frame queue
// overhead so healthy peers can absorb two full frames while slow sockets close promptly.
const PENDING_BYTES: usize = 2 * frame_budget_cost(piik_core::wire::CHANNEL_MESSAGE_BYTES);
const WS_FIRST_MESSAGE_TIMEOUT: Duration = Duration::from_secs(10);
// One shared budget covering in-flight frame completion, queued frame drain, and the final Close frame.
const WS_SHUTDOWN_DRAIN: Duration = Duration::from_secs(5);
const SLOW_QUEUE_LOG_THRESHOLD: Duration = Duration::from_secs(5);
const EXPIRY_TICK_INTERVAL: Duration = Duration::from_secs(1);

pub(crate) const fn frame_budget_cost(payload_bytes: usize) -> usize {
    payload_bytes
        .saturating_add(std::mem::size_of::<(Utf8Bytes, tokio::sync::OwnedSemaphorePermit)>())
}

struct Client {
    encoder: piik_core::wire_images::SocketEncoder,
    last_state: Option<Utf8Bytes>,
    output: SocketOutput,
}

// The channel writer owns snapshot encoding. A stateless liveness reply
// uses the same physical queue, byte permits and close signal.
#[derive(Clone)]
struct SocketOutput {
    budget: Arc<Semaphore>,
    probes: Arc<Semaphore>,
    events: mpsc::UnboundedSender<EventBatch>,
    close: watch::Sender<bool>,
}

struct EventBatch {
    frames: Vec<(Utf8Bytes, tokio::sync::OwnedSemaphorePermit)>,
    // A probe occupies its slot through the write, including shutdown drain.
    _probe: Option<tokio::sync::OwnedSemaphorePermit>,
    first_reply: Option<(usize, tokio::time::Instant)>,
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

impl SocketOutput {
    fn reserve(&self, bytes: usize) -> Option<tokio::sync::OwnedSemaphorePermit> {
        let permit = u32::try_from(frame_budget_cost(bytes)).ok()
            .and_then(|size| self.budget.clone().try_acquire_many_owned(size).ok());
        if permit.is_none() {
            log::warn!(target: "piik.domain", "{}", serde_json::json!({
                "event": "channel_queue_full", "availableBytes": self.budget.available_permits(),
                "frameBytes": bytes,
            }));
            self.budget.close();
            self.close.send_replace(true);
        }
        permit
    }

    // A slow writer must not accumulate tiny bypass batches. On saturation
    // the caller leaves this request in the normal ordered path.
    fn answer_probe(&self, request_id: &str) -> bool {
        if *self.close.borrow() { return false; }
        let Ok(slot) = self.probes.clone().try_acquire_owned() else { return false };
        let request_id = request_id.to_owned();
        let event = Event::Reply { request_id, room_id: None, result: ReplyResult::Profiles {
            profiles: Vec::new(), total: 0, next_cursor: None, omitted_avatars: Vec::new(),
        }};
        // Request::parse bounds the ID. A reply without a snapshot never uses
        // the socket's patch or picture baseline.
        let text = serde_json::to_string(&event).expect("typed empty profile reply");
        let Some(permit) = self.reserve(text.len()) else { return false };
        let _ = self.events.send(EventBatch {
            frames: vec![(text.into(), permit)],
            _probe: Some(slot),
            first_reply: None,
            room_creation_reply: None,
        });
        true
    }
}

impl Client {
    fn new(events: mpsc::UnboundedSender<EventBatch>, close: watch::Sender<bool>) -> Self {
        Self {
            encoder: Default::default(), last_state: None,
            output: SocketOutput {
                events, close, budget: Arc::new(Semaphore::new(PENDING_BYTES)),
                probes: Arc::new(Semaphore::new(ReadAhead::MAX_FRAMES)),
            },
        }
    }

    fn is_open(&self) -> bool {
        !*self.output.close.borrow()
    }

    fn enqueue(&mut self, events: Vec<Event>, create_request: Option<Uuid>, mut shared: Option<&mut BTreeMap<usize, Utf8Bytes>>) {
        if !self.is_open() { return; }
        let mut first_reply = None;
        let mut frames = Vec::with_capacity(events.len());
        let mut room_creation_reply = None;
        for event in events {
            if let Event::Reply { request_id, .. } = &event {
                first_reply.get_or_insert(frames.len());
                if let Some(id) = create_request.filter(|id| Uuid::parse_str(request_id).ok() == Some(*id)) {
                    room_creation_reply = Some((frames.len(), id));
                }
            }
            let is_state = matches!(event, Event::State { .. } | Event::ConversationState { .. });
            let is_welcome = matches!(event, Event::Welcome { .. } | Event::ConversationWelcome { .. });
            let encoded = match self.encoder.encode(event) {
                Ok(None) => continue,
                Ok(Some(text)) if text.len() <= piik_core::wire::CHANNEL_MESSAGE_BYTES => text,
                rejected => {
                    let frame = if is_welcome { "welcome" } else if is_state { "state" } else { "other" };
                    let reason = if rejected.is_err() { "encode_failed" } else { "oversize" };
                    log::warn!(target: "piik.domain", "{}", serde_json::json!({
                        "event": "channel_frame_rejected", "frame": frame, "reason": reason,
                    }));
                    // Continuing after a lost frame would desynchronize this socket.
                    self.output.close.send_replace(true);
                    return;
                }
            };
            let mut text = Utf8Bytes::from(encoded);
            // Unrelated presence changes can leave this recipient's entire view unchanged.
            // Only adjacent identical state events can coalesce. Stateless
            // transport probes never affect a channel command's baseline.
            if is_state {
                // Repeated patches can remove different elements at the same index.
                let complete = !self.encoder.patches_state();
                if complete && self.last_state.as_ref() == Some(&text) { continue; }
                // Each connection advances its own snapshot baseline. Share only identical
                // final bytes, with an independent permit for every recipient.
                if let Some(states) = shared.as_deref_mut() {
                    if let Some(previous) = states.get(&text.len()).filter(|prior| *prior == &text) {
                        text = previous.clone();
                    } else {
                        states.insert(text.len(), text.clone());
                    }
                }
                self.last_state = complete.then(|| text.clone());
            } else {
                self.last_state = None;
            }
            let Some(permit) = self.output.reserve(text.len()) else { return };
            frames.push((text, permit));
        }
        if frames.is_empty() { return; }
        let first_reply = first_reply.map(|index| (index, tokio::time::Instant::now()));
        let batch = EventBatch { frames, first_reply, room_creation_reply, _probe: None };
        if self.output.events.send(batch).is_ok() {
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

// Identify only the variant. Serializing a command would expose credentials and content.
fn command_kind(command: &Command) -> &'static str {
    macro_rules! kinds {
        ($($kind:ident),*) => {
            match command {
                $(Command::$kind { .. } => stringify!($kind),)*
                Command::Leave => "Leave",
                Command::Unknown => "Unknown",
            }
        };
    }
    kinds!(Join, SetAppForwardingLimit, SetProfile, RemovableRooms, Profiles, HideOfflineMember,
        UpdateDomain, SetRoomCreationPolicy, SetHostingMode, Conversation, ConversationFanout,
        Browse, FileOffer, ByteBranchRefused, ForwardingAvailable, FileReceive, ObserveFiles,
        AcceptRoomInstallation, HostRegister, CancelRoomCreation, CreateRoom, AdmitRoom,
        RevokeRoomRestore, DeleteRoom, HostUnsupported, HostOutput, HostStop, UpdateRoom,
        EnterRoom, EnterRoomCode, IssueRoomCode, RelayCapacity, RoomInvite, GetRoomInvite,
        RoomTopology, RevokeRoomAccess, StartWatch, UpdateWatch, SetWatchByteSource,
        ReportWatchViewing, JoinWatch, StopWatch, Publish, Unpublish, ReconcileScreen,
        SetScreenDirectLimit, SetTitle, SetPaused, TransferSource, SetHelper, Subscribe,
        InputRegister, InputPresence, Voice, Signal, LinkState, ScreenCopyChecked,
        FlowState, RoomDataState)
}

#[derive(Default)]
struct TurnTotals {
    kind: &'static str,
    count: u64,
    work: Duration,
    longest: Duration,
    publish: Duration,
}

// One row per distinct command kind, never per request.
#[derive(Default)]
struct TurnPressure {
    kind: &'static str,
    publish: Duration,
    waits: [Duration; 3],
    start_wait: Duration,
    rows: Vec<TurnTotals>,
}

impl TurnPressure {
    fn finish(&mut self, work: Duration) {
        let kind = self.kind;
        if kind.is_empty() { return; } // The tick closed this interval.
        let [_, blocking, lock] = self.waits;
        self.start_wait += blocking + lock;
        let row = match self.rows.iter_mut().find(|row| row.kind == kind) {
            Some(row) => row,
            None => {
                self.rows.push(TurnTotals { kind, ..Default::default() });
                self.rows.last_mut().unwrap()
            }
        };
        row.count += 1;
        row.work += work;
        row.longest = row.longest.max(work);
        row.publish += self.publish;
    }

    fn close(&mut self, slow: bool) -> Option<Self> {
        self.kind = "";
        if slow { return Some(std::mem::take(self)); }
        self.start_wait = Duration::ZERO;
        self.rows.clear();
        None
    }

    // Called after releasing both the Hub and the permit.
    fn summary(mut self) -> serde_json::Value {
        let work: Duration = self.rows.iter().map(|row| row.work).sum();
        self.rows.sort_unstable_by_key(|row| (std::cmp::Reverse(row.work), row.kind));
        let busiest: Vec<_> = self.rows.iter().take(3).map(|row| serde_json::json!({
            "kind": row.kind, "count": row.count, "workMs": row.work.as_millis(),
            "maxWorkMs": row.longest.as_millis(), "publishMs": row.publish.as_millis(),
        })).collect();
        serde_json::json!({"startWaitMs": self.start_wait.as_millis(), "workMs": work.as_millis(), "busiest": busiest})
    }
}

struct Hub {
    pressure: TurnPressure,
    authority: Authority,
    generation: u64,
    launch_tickets: BTreeMap<String, Instant>,
    clients: BTreeMap<Uuid, Client>,
    storage: storage::DomainStorage,
    _directory_owner: Option<std::fs::File>,
    invitation: watch::Sender<Invitation>,
    identity: watch::Sender<(Uuid, Uuid)>,
    room_commands: Option<mpsc::Sender<piik_native::session::HostCommand>>,
}

impl Hub {
    fn is_owner_credential(&self, credential: &str) -> bool {
        self.storage.user_for_credential(credential).unwrap_or_else(|error| {
            storage::report_storage_error("read-member", "domain-store", error.as_ref());
            None
        }).is_some_and(|user| user.id == self.authority.identity().1)
    }

    fn client_is_open(&self, connection: Uuid) -> bool {
        self.clients.get(&connection).is_some_and(Client::is_open)
    }

    fn current_writer(&self, slot: &mpsc::OwnedPermit<piik_native::session::HostCommand>) -> bool {
        self.room_commands.as_ref().is_some_and(|writer|
            !writer.is_closed() && slot.same_channel_as_sender(writer))
    }

    fn launch_ticket(&mut self) -> String {
        // Allow time for an external browser to start and load the site.
        const LAUNCH_TIMEOUT: Duration = Duration::from_secs(60);
        let now = Instant::now();
        self.launch_tickets.retain(|_, expiry| *expiry > now);
        let ticket = Uuid::new_v4().to_string();
        self.launch_tickets.insert(ticket.clone(), now + LAUNCH_TIMEOUT);
        ticket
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
        let client = self.clients.get_mut(&connection).filter(|c| c.is_open())?;
        // A failed member write permits another Join on this socket.
        if matches!(&request.command, Command::Join { .. })
            && self.authority.session_for_connection(connection).is_none()
        {
            client.encoder = piik_core::wire_images::SocketEncoder::for_join(&request.command);
        }
        use piik_core::Checkpoint;
        self.pressure.kind = command_kind(&request.command);
        let mut effects = self.storage.handle(&mut self.authority, connection, request, now());
        if let Some(checkpoint) = effects.checkpoint.take() {
            if let Err(error) = self.storage.save_checkpoint(&self.authority, &checkpoint) {
                storage::report_storage_error("save-checkpoint", "domain-store", error.as_ref());
                match checkpoint {
                    Checkpoint::User(_, rollback) | Checkpoint::Header(rollback) => {
                        rollback.restore(&mut self.authority, &mut effects, now());
                    }
                    Checkpoint::HostedSummary(_) => effects.events.push((connection, Event::Error {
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
        let start = Instant::now();
        let mut batches = BTreeMap::<Uuid, Vec<Event>>::new();
        // Commit order is established here. The per-socket byte budget covers
        // queued and in-flight data, so reading never waits for the writer.
        let writer_event = effects.conversation_to_writer.filter(|(target, _)| self.client_is_open(*target));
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
                client.output.close.send_replace(true);
            }
        }
        self.pressure.publish += start.elapsed();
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
    // WebSocket origin and identity checks don't need to serialize with directory writes.
    invitation: watch::Receiver<Invitation>,
    identity: watch::Receiver<(Uuid, Uuid)>,
    tmp_dir: std::path::PathBuf,
    turns: Arc<Semaphore>,
    room_restore: Arc<Semaphore>,
    closing: watch::Sender<bool>,
    tasks: tokio_util::task::TaskTracker,
    origin: String,
    last_origin_warning: Arc<Mutex<Option<Instant>>>,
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
        // Never include the request header or channel addresses in diagnostics.
        let mut last = state.last_origin_warning.lock().unwrap();
        if last.is_none_or(|time| time.elapsed() >= Duration::from_secs(60)) {
            *last = Some(Instant::now());
            log::warn!(target: "piik.domain", "WebSocket origin mismatch (403). Check the App public address or Server PIIK_WEB_ORIGIN and PIIK_INVITATION_ORIGIN against the browser scheme, host and port.");
        }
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
        let user = hub.storage.user_for_credential(credential)
            .map_err(|error| crate::backup::storage_error("read-member", error.as_ref()))?
            .ok_or_else(forbidden)?;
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
    closing: &mut watch::Receiver<bool>,
) -> bool {
    let text = images.encode(event).expect("typed channel event");
    tokio::select! {
        biased;
        _ = wait_closing(closing) => false,
        sent = send_frame_timeout(
            socket,
            Message::Text(text.into()),
            tokio::time::Instant::now() + WS_SHUTDOWN_DRAIN,
        ) => sent,
    }
}

fn log_write_timeout(kind: &'static str) {
    log::warn!(target: "piik.domain", "{}", serde_json::json!({
        "event": "channel_write_timeout", "frame": kind,
    }));
}

fn frame_kind(frame: &Message) -> &'static str {
    match frame {
        Message::Text(_) => "text",
        Message::Ping(_) => "ping",
        Message::Close(_) => "close",
        _ => "other",
    }
}

async fn send_frame_timeout(
    socket: &mut (impl Sink<Message, Error = axum::Error> + Unpin),
    frame: Message,
    deadline: tokio::time::Instant,
) -> bool {
    let kind = frame_kind(&frame);
    match tokio::time::timeout_at(deadline, socket.send(frame)).await {
        Ok(result) => result.is_ok(),
        Err(_) => {
            log_write_timeout(kind);
            false
        }
    }
}

async fn send_batch(
    socket: &mut (impl Sink<Message, Error = axum::Error> + Unpin),
    batch: EventBatch,
    closing: &mut watch::Receiver<bool>,
    budget: &Semaphore,
    close_deadline: &mut Option<tokio::time::Instant>,
    next_ping: &mut tokio::time::Instant,
) -> bool {
    for (index, (text, permit)) in batch.frames.into_iter().enumerate() {
        // Interleave a due protocol Ping between frames (while not shutting down) so
        // multi-frame batches and consecutive large writes cannot delay Ping past WS_READ_TIMEOUT.
        if close_deadline.is_none()
            && !*closing.borrow_and_update()
            && tokio::time::Instant::now() >= *next_ping
        {
            if !send_frame(socket, Message::Ping(Vec::new().into()), closing, budget, close_deadline).await {
                if let Some((_, id)) = batch.room_creation_reply.filter(|(reply_index, _)| *reply_index >= index) {
                    room_creation_diagnostic("reply_write_skipped", id);
                }
                return false;
            }
            *next_ping = tokio::time::Instant::now() + WS_PING_INTERVAL;
        }
        if let Some((_, queued)) = batch.first_reply.filter(|(reply, _)| *reply == index) {
            let delay = queued.elapsed();
            if delay >= SLOW_QUEUE_LOG_THRESHOLD {
                log::warn!(target: "piik.domain", "{}", serde_json::json!({
                    "event": "slow_channel_queue", "waitMs": delay.as_millis(),
                }));
            }
        }
        let written = !permit.semaphore().is_closed()
            && send_frame(socket, Message::Text(text), closing, budget, close_deadline).await;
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

async fn drive_ws_writer(
    mut writer: impl Sink<Message, Error = axum::Error> + Unpin,
    mut queue: mpsc::UnboundedReceiver<EventBatch>,
    mut closing: watch::Receiver<bool>,
    budget: Arc<Semaphore>,
) {
    // First Ping fires after one full WS_PING_INTERVAL so Welcome is not raced at t=0.
    let mut next_ping = tokio::time::Instant::now() + WS_PING_INTERVAL;
    let mut close_deadline = None;
    loop {
        // A full queue aborts the socket. Only a graceful close drains
        // accepted frames and attempts a final WebSocket close frame.
        let draining = close_deadline.is_some() || *closing.borrow_and_update();
        if budget.is_closed() {
            return;
        }
        if draining {
            let _ = close_deadline.get_or_insert_with(|| tokio::time::Instant::now() + WS_SHUTDOWN_DRAIN);
            while let Ok(batch) = queue.try_recv() {
                if !send_batch(&mut writer, batch, &mut closing, &budget, &mut close_deadline, &mut next_ping).await {
                    return;
                }
            }
            break;
        }
        tokio::select! {
            biased;
            changed = closing.changed() => {
                if changed.is_err() || *closing.borrow_and_update() {
                    close_deadline = Some(tokio::time::Instant::now() + WS_SHUTDOWN_DRAIN);
                }
            }
            _ = tokio::time::sleep_until(next_ping) => {
                if !send_frame(&mut writer, Message::Ping(Vec::new().into()), &mut closing, &budget, &mut close_deadline).await {
                    return;
                }
                next_ping = tokio::time::Instant::now() + WS_PING_INTERVAL;
            }
            item = queue.recv() => {
                let Some(item) = item else { break; };
                if !send_batch(&mut writer, item, &mut closing, &budget, &mut close_deadline, &mut next_ping).await {
                    return;
                }
            }
        }
    }
    // A failed write must release the binding without waiting on another write.
    let deadline = close_deadline.unwrap_or_else(|| tokio::time::Instant::now() + WS_SHUTDOWN_DRAIN);
    close_socket(&mut writer, deadline).await;
}

// A peer Close has already queued its reply. Closing the sink flushes that reply
// or starts a local close, whereas sending another frame can fail before flushing.
async fn close_socket(socket: &mut (impl Sink<Message, Error = axum::Error> + Unpin), deadline: tokio::time::Instant) {
    if tokio::time::timeout_at(deadline, socket.close()).await.is_err() {
        log_write_timeout("close");
    }
}

async fn send_frame(
    socket: &mut (impl Sink<Message, Error = axum::Error> + Unpin),
    frame: Message,
    closing: &mut watch::Receiver<bool>,
    budget: &Semaphore,
    close_deadline: &mut Option<tokio::time::Instant>,
) -> bool {
    if budget.is_closed() {
        return false;
    }
    let kind = frame_kind(&frame);
    if close_deadline.is_none() && *closing.borrow_and_update() {
        *close_deadline = Some(tokio::time::Instant::now() + WS_SHUTDOWN_DRAIN);
    }
    if let Some(deadline) = *close_deadline {
        return send_frame_timeout(socket, frame, deadline).await;
    }
    // Race the single in-flight write against shutdown so WS_SHUTDOWN_DRAIN starts immediately
    // without cancelling and resending an already-started frame.
    let normal_deadline = tokio::time::Instant::now() + WS_WRITE_TIMEOUT;
    let send = socket.send(frame);
    let sleep = tokio::time::sleep_until(normal_deadline);
    tokio::pin!(send, sleep);
    loop {
        tokio::select! {
            biased;
            result = &mut send => return result.is_ok(),
            _ = &mut sleep => {
                log_write_timeout(kind);
                return false;
            }
            changed = closing.changed() => {
                if budget.is_closed() {
                    return false;
                }
                if changed.is_err() || *closing.borrow_and_update() {
                    let deadline = tokio::time::Instant::now() + WS_SHUTDOWN_DRAIN;
                    *close_deadline = Some(deadline);
                    return match tokio::time::timeout_at(deadline.min(normal_deadline), &mut send).await {
                        Ok(result) => result.is_ok(),
                        Err(_) => {
                            log_write_timeout(kind);
                            false
                        }
                    };
                }
            }
        }
    }
}

const ROOM_REQUEST_WAIT: Duration = Duration::from_millis(piik_core::ROOM_REQUEST_WAIT_MS);

// After handoff the tracked task still owns settlement, even when the reader
// has moved on. Only this task can answer, so the deadline and commit cannot race.
async fn writer_result<T>(
    state: &Domain, connection: Uuid, request: Option<String>, room: Option<String>,
    deadline: tokio::time::Instant, release: tokio::sync::oneshot::Sender<()>,
    response: impl Future<Output = T>,
) -> Option<(T, bool)> {
    let mut closing = state.closing.subscribe();
    tokio::pin!(response);
    tokio::select! {
        biased;
        _ = wait_closing(&mut closing) => None,
        result = &mut response => Some((result, true)),
        _ = tokio::time::sleep_until(deadline) => {
            state.turn(move |hub| hub.send(connection, Event::completion(request, room, ReplyResult::Unknown))).await;
            let _ = release.send(());
            tokio::select! {
                _ = wait_closing(&mut closing) => None,
                result = response => Some((result, false)),
            }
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
        let mut request = request;
        let Command::CreateRoom { hosting_mode, has_password, password, .. } =
            &mut request.command else { unreachable!() };
        let mode = hub.authority.hosting_mode();
        if mode == HostingMode::Lightweight || *hosting_mode == Some(HostingMode::Lightweight) {
            // The authority also rejects a stale lightweight request before it queues.
            hub.handle_request(connection, request, false, create_request);
            return None;
        }
        // Older lightweight clients send a password flag without the password.
        // Never reinterpret it as an unprotected hosted room after a mode change.
        if *has_password && password.is_none() {
            hub.send(connection, Event::completion(request.request_id, None,
                ReplyResult::Error { code: "hosting_mode_unavailable".into() }));
            return None;
        }
        // Pin the chosen path for the authority's check after waiting for a slot.
        *hosting_mode = Some(mode);
        Some((request, hub.room_commands.clone()))
    }).await else { return };
    // A cancelled wait owns no room. Reserve writer capacity outside the turn.
    let deadline = tokio::time::Instant::now() + ROOM_REQUEST_WAIT;
    let slot = match commands {
        Some(commands) => match tokio::time::timeout_at(deadline, commands.reserve_owned()).await {
            Ok(slot) => slot.ok(),
            Err(_) => return domain.turn(move |hub| hub.send(connection, Event::completion(
                request_id, None, ReplyResult::Error { code: "room_busy".into() },
            ))).await,
        },
        None => None,
    };
    // Once the directory changes, this task owns the handoff and settlement,
    // even if the requesting socket closes while the blocking job runs.
    let state = domain.clone();
    let (release, released) = tokio::sync::oneshot::channel();
    let settlement = domain.tasks.spawn(async move {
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
        let Some((result, answer)) = writer_result(&state, connection, request_id.clone(), None, deadline, release, async {
            match response {
                Some(response) => match response.await {
                    Ok(result) => result.map_err(|error| error.to_string()),
                    Err(_) => Err("room_creation_unconfirmed".into()),
                },
                None => Err("hosting_unavailable".into()),
            }
        }).await else { return };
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
            if answer { effects.events.push((connection, Event::completion(request_id, None, result))); }
            hub.apply_for(effects, create_request.map(|id| (connection, id)));
        }).await;
    });
    tokio::select! {
        done = settlement => done.expect("hosted creation settlement"),
        Ok(()) = released => {}
    }
}

async fn delete_room(domain: &Domain, connection: Uuid, request: Request, id: String) {
    use piik_native::session::{self, HostCommand};
    let request_id = request.request_id.clone();
    let state = domain.clone();
    // Keep the durable directory removal and subsequent retirement under one owner.
    let (release, released) = tokio::sync::oneshot::channel();
    let settlement = domain.tasks.spawn(async move {
        let Some((id, creator, generation, commands)) = state.turn(move |hub| {
            let Some(creator) = hub.authority.offline_hosted_creator(&id) else {
                hub.request(connection, request);
                return None;
            };
            let Some(ReplyResult::Deleted { .. }) = hub.handle_request(connection, request, true, None)
                else { return None };
            Some((id, creator, hub.generation, hub.room_commands.clone()))
        }).await else { return };
        let deadline = tokio::time::Instant::now() + ROOM_REQUEST_WAIT;
        let Some((removed, answer)) = writer_result(&state, connection, request_id.clone(), Some(id.clone()), deadline, release, async {
            let Some(commands) = commands else { return Some(false) };
            // The directory already records the unfinished deletion. Expire an
            // unsent retry, but keep settling a command the writer has taken.
            let slot = tokio::select! {
                biased;
                _ = tokio::time::sleep_until(deadline) => return None,
                slot = commands.reserve() => slot,
            };
            let Ok(slot) = slot else { return Some(false) };
            session::request(Ok(slot), |result| {
                HostCommand::DeleteRetired { id: id.clone(), creator, result }
            }).await.ok()
        }).await else { return };
        state.turn(move |hub| {
            if hub.generation != generation { return; }
            if removed == Some(true) {
                let before = hub.authority.clone();
                let mut effects = hub.authority.finish_hosted_deletion(&id);
                if let Err(error) = hub.storage.save_room_removal(&hub.authority, &id) {
                    storage::report_storage_error("finish-room-deletion", "domain-store", error.as_ref());
                    hub.authority = before;
                } else {
                    if answer {
                        effects.events.push((connection, Event::completion(request_id, Some(id), ReplyResult::Deleted { data_removed: true })));
                    }
                    return hub.apply(effects);
                }
            }
            if answer {
                let result = match removed {
                    None => ReplyResult::Unknown,
                    Some(_) => ReplyResult::Error { code: "storage_failed".into() },
                };
                hub.send(connection, Event::completion(request_id, Some(id), result));
            }
        }).await;
    });
    tokio::select! {
        done = settlement => done.expect("hosted deletion settlement"),
        Ok(()) = released => {}
    }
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

async fn next_text(reader: &mut futures_util::stream::SplitStream<WebSocket>) -> Option<Utf8Bytes> {
    loop {
        match tokio::time::timeout(WS_READ_TIMEOUT, reader.next()).await {
            Ok(Some(Ok(Message::Text(text)))) => return Some(text),
            // Axum replies to Ping automatically.
            Ok(Some(Ok(Message::Ping(_) | Message::Pong(_)))) => {}
            _ => return None,
        }
    }
}

// A compact probe with a maximally escaped 128-byte ID still fits in 1 KiB.
// Bigger requests remain valid, but always wait for the ordinary turn.
const PROBE_BYTES: usize = 1024;

fn probe_id(request: &Request, bytes: usize) -> Option<&str> {
    if bytes > PROBE_BYTES { return None; }
    match &request.command {
        Command::Profiles { ids: Some(ids), after: None, query: None, .. } if ids.is_empty() =>
            request.request_id.as_deref(),
        _ => None,
    }
}

// A writer can send several complete projections during one channel turn.
// Bound raw text, rather than retaining whole decoded projections.
#[derive(Default)]
struct ReadAhead {
    frames: VecDeque<String>,
    bytes: usize,
    barrier: bool,
}

impl ReadAhead {
    const MAX_FRAMES: usize = 256;
    fn can_read(&self) -> bool {
        // The socket may yield one more whole frame across the byte limit.
        !self.barrier && self.frames.len() < Self::MAX_FRAMES
            && self.bytes < piik_core::wire::CHANNEL_MESSAGE_BYTES
    }

    fn pop(&mut self) -> Option<Utf8Bytes> {
        let text = self.frames.pop_front()?;
        self.bytes -= text.len();
        if self.frames.is_empty() { self.barrier = false; }
        Some(text.into())
    }

    fn receive(&mut self, text: Utf8Bytes, output: &SocketOutput) {
        if text.len() <= PROBE_BYTES {
            if let Ok(request) = Request::parse(&text) {
                if let Some(id) = probe_id(&request, text.len()) {
                    if output.answer_probe(id) { return; }
                }
                self.barrier = matches!(request.command, Command::Leave);
            }
        } else {
            // Skip large nested values without building a second projection.
            // Defer ambiguous tags (including duplicates) to the wire parser.
            #[derive(serde::Deserialize)]
            struct Header { r#type: String }
            self.barrier = serde_json::from_str::<Header>(&text)
                .map_or(true, |header| header.r#type == "leave");
        }
        // A short frame can share a much larger socket buffer. Copy just its
        // text into the budget. Malformed requests also get their reply in order.
        self.bytes += text.len();
        self.frames.push_back(text.as_str().to_owned());
    }
}

async fn read_commands(
    state: &Domain, connection: Uuid, mut reader: futures_util::stream::SplitStream<WebSocket>,
    output: &SocketOutput, mut joined: bool,
) {
    let mut pending = ReadAhead::default();
    let mut eof = false;
    let writer_closed = output.events.closed();
    tokio::pin!(writer_closed);
    loop {
        if *output.close.borrow() { return; }
        let text = match pending.pop() {
            Some(text) => text,
            None if eof => return,
            None => tokio::select! {
                _ = &mut writer_closed => return,
                next = next_text(&mut reader) => match next {
                    Some(text) => text,
                    None => return,
                },
            },
        };
        let bytes = text.len();
        let request = Request::parse(&text);
        drop(text);
        if joined {
            if let Some(id) = request.as_ref().ok().and_then(|r| probe_id(r, bytes)) {
                if output.answer_probe(id) { continue; }
            }
        }
        let command = request.as_ref().ok().map(|r| &r.command);
        let leaving = matches!(command, Some(Command::Leave));
        let room_wait = matches!(command, Some(Command::CreateRoom { .. } | Command::DeleteRoom { .. }));
        if eof && room_wait { return; }
        let read_ahead = joined && !leaving;
        // Only one ordered operation may commit at a time. The connection
        // check needs neither a directory read nor a turn on the writer.
        let work = async {
            match request {
                // A storage failure may leave this socket available for another Join.
                Ok(request) if !joined => {
                    joined = state.turn(move |hub| {
                        hub.request(connection, request);
                        hub.authority.session_for_connection(connection).is_some()
                    }).await;
                }
                Ok(request) => dispatch_request(state, connection, request).await,
                Err((request_id, code)) => state.turn(move |hub| hub.send(connection, Event::completion(
                    request_id, None, ReplyResult::Error { code: code.into() },
                ))).await,
            }
        };
        tokio::pin!(work);
        loop {
            if *output.close.borrow() { return; }
            tokio::select! {
                biased;
                // After reading Close the next write can fail. That must not
                // cancel ordinary commands that preceded Close on this socket.
                _ = &mut writer_closed, if !eof => return,
                () = &mut work => break,
                next = next_text(&mut reader), if read_ahead && !eof && pending.can_read() => {
                    match next {
                        Some(text) => pending.receive(text, output),
                        // Room admission is cancellable until handoff. Ordinary
                        // commands already read still commit in socket order.
                        None if room_wait => return,
                        None => eof = true,
                    }
                }
            }
        }
        if leaving { return; }
    }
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
        first = tokio::time::timeout(WS_FIRST_MESSAGE_TIMEOUT, socket.recv()) => first,
    };
    let text = match first {
        Ok(Some(Ok(Message::Text(text)))) => text,
        Ok(Some(Ok(Message::Close(_)))) => {
            close_socket(&mut socket, tokio::time::Instant::now() + WS_SHUTDOWN_DRAIN).await;
            return;
        }
        _ => return,
    };
    let parsed = Request::parse_first(&text);
    drop(text);
    let mut request = match parsed {
        Ok(request) => request,
        Err(event) => {
            send(&mut socket, &event, &mut images, &mut domain_closing).await;
            return;
        }
    };
    let connection = Uuid::new_v4();
    let (events, queue) = mpsc::unbounded_channel();
    let (close, closing) = watch::channel(false);
    let client = Client::new(events, close);
    let output = client.output.clone();
    let admission = state.turn(move |hub| {
        if *domain_closing.borrow() {
            return None;
        }
        if local_entry {
            hub.redeem_launch(&mut request);
        }
        let generation = hub.generation;
        hub.clients.insert(connection, client);
        hub.request(connection, request);
        Some((generation, hub.authority.session_for_connection(connection).is_some()))
    }).await;
    let Some((generation, joined)) = admission else { return };
    let (writer, reader) = socket.split();
    {
        // Only this task writes to the socket. A slow peer must still be able to send HostOutput.
        let writing = tokio_util::task::AbortOnDropHandle::new(tokio::spawn(drive_ws_writer(
            writer,
            queue,
            closing,
            output.budget.clone(),
        )));
        read_commands(&state, connection, reader, &output, joined).await;
        output.close.send_replace(true);
        let _ = writing.await;
    }
    let closing = state.closing.clone();
    state.turn(move |hub| {
        if hub.generation != generation { return; }
        hub.pressure.kind = "disconnect";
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
    // Each socket commits its commands in order. Stateless probes take no turn.
    // Reserve the single writer asynchronously, before using a blocking thread.
    // The job owns its permit through storage and publication, even if its caller leaves.
    async fn turn<T: Send + 'static>(&self, work: impl FnOnce(&mut Hub) -> T + Send + 'static) -> T {
        let queued = Instant::now();
        let permit = self.turns.clone().acquire_owned().await.expect("domain writer open");
        let acquired = Instant::now();
        let hub = self.hub.clone();
        self.tasks.spawn_blocking(move || {
            let _permit = permit;
            let dispatched = Instant::now();
            let mut hub = hub.lock().unwrap();
            let start = Instant::now();
            hub.pressure.waits = [acquired - queued, dispatched - acquired, start - dispatched];
            hub.pressure.kind = "other";
            hub.pressure.publish = Duration::ZERO;
            let result = work(&mut hub);
            hub.pressure.finish(start.elapsed());
            result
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
        let tmp_dir = directory.join("tmp");
        if let Err(error) = storage::sqlite::sweep_temp_prefix(&tmp_dir, "piik-restore-") {
            storage::report_storage_error("tmp-cleanup", "domain-tmp", &error);
        }
        let (storage, checkpoint) = storage::DomainStorage::open_for_host(
            &directory.join("channel.sqlite"),
            |mode| match mode {
                HostingMode::Hosted if server_mode.is_none() => Err("hosted_channel_requires_server"),
                _ => Ok(()),
            },
            ice_servers.clone(),
        ).map_err(anyhow::Error::from_boxed)?;
        let created = checkpoint.is_none();
        let authority = match checkpoint {
            Some(authority) => authority,
            None => {
                let owner_key = owner_seed
                    .map(str::to_owned)
                    .unwrap_or_else(|| Uuid::new_v4().to_string());
                let mut authority = Authority::new(owner_key, ice_servers.clone())
                    .map_err(anyhow::Error::msg)
                    .with_context(|| format!(
                        "A new channel requires a local owner bootstrap key. Set PIIK_OWNER_KEY to a private value of 1 to {} bytes.",
                        piik_core::wire::ID_BYTES
                    ))?;
                authority.set_room_creation_policy(initial_policy);
                authority.set_hosting_mode(server_mode.unwrap_or(HostingMode::Lightweight));
                authority
            }
        };
        if created {
            storage.save_header(&authority).map_err(anyhow::Error::from_boxed)?;
        }
        let (invitation, published_invitation) = watch::channel(invitation);
        let (identity, published_identity) = watch::channel(authority.identity());
        Ok(Domain {
            hub: Arc::new(Mutex::new(Hub {
                pressure: TurnPressure::default(),
                authority,
                generation: 0,
                launch_tickets: BTreeMap::new(),
                clients: BTreeMap::new(),
                storage,
                _directory_owner: Some(directory_owner),
                invitation,
                identity,
                room_commands: None,
            })),
            invitation: published_invitation,
            identity: published_identity,
            tmp_dir,
            turns: Arc::new(Semaphore::new(1)),
            room_restore: Arc::new(Semaphore::new(1)),
            closing: watch::channel(false).0,
            tasks: tokio_util::task::TaskTracker::new(),
            origin,
            last_origin_warning: Default::default(),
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

    pub(crate) async fn diagnostic_storage(&self) -> serde_json::Value {
        self.turn(|hub| {
            let mut state = serde_json::json!({"backend":"sqlite","pathRole":"domain-store",
                "supportedSchemaVersion":storage::DomainStorage::SCHEMA_VERSION});
            match hub.storage.schema_version() {
                Ok(version) => state["schemaVersion"] = serde_json::json!(version),
                Err(error) => state["collectorError"] = storage::storage_error_details(error.as_ref()),
            }
            state
        })
        .await
    }

    pub fn channel_settings(&self) -> (RoomCreationPolicy, HostingMode) {
        let hub = self.hub.lock().unwrap();
        (hub.authority.room_creation_policy(), hub.authority.hosting_mode())
    }

    /// The channel and its owner's user ID; neither carries admission secrets.
    pub fn identity(&self) -> (Uuid, Uuid) {
        *self.identity.borrow()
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
        self.turn(move |hub| hub.is_owner_credential(&credential)).await
    }

    /// Called by the service after joining its Native operators. The checkpoint
    /// and authority change in one Hub turn; old sockets cannot write afterward.
    pub(crate) async fn restore(
        &self,
        metadata: DomainMetadata,
        credential: String,
    ) -> Result<Uuid, &'static str> {
        let ice_servers = self.ice_servers.clone();
        let mut authority = self.tasks.spawn_blocking(move || metadata.into_authority(ice_servers))
            .await.map_err(|cause| crate::backup::storage_failure("prepare-domain-restore", &cause))??;
        self.turn(move |hub| {
            if !hub.is_owner_credential(&credential) { return Err("forbidden"); }
            authority.retain_room_storage_from(&hub.authority)?;
            hub.storage.replace(&mut authority)
                .map_err(|cause| crate::backup::storage_failure("restore-domain", cause.as_ref()))?;
            authority.set_transit_policy(hub.authority.transit_policy());
            authority.set_standby_scope(hub.authority.standby_scope());
            authority.set_room_scoped_presence(hub.authority.room_scoped_presence());
            hub.generation = hub.generation.wrapping_add(1);
            let next_identity = authority.identity();
            hub.authority = authority;
            hub.identity.send_replace(next_identity);
            hub.launch_tickets.clear();
            for client in std::mem::take(&mut hub.clients).into_values() {
                client.output.close.send_replace(true);
            }
            Ok(next_identity.0)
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
        self.hub.lock().unwrap().launch_ticket()
    }

    /// The terminal shares its event loop with shutdown and cannot wait on a writer.
    pub(crate) fn try_launch_ticket(&self) -> Option<String> {
        Some(self.hub.try_lock().ok()?.launch_ticket())
    }

    /// Queue local operator requests without blocking the server's shutdown future.
    pub async fn operator_launch_ticket(&self) -> String {
        self.turn(Hub::launch_ticket).await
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
        let app = self.channel_router(routes);
        self.serve_router(listener, https, app, stop).await
    }

    pub(crate) fn channel_router(&self, routes: Router) -> Router {
        let address_check = self.address_check;
        Router::new()
            .route("/healthz", get(move |uri: axum::http::Uri| async move {
                let headers = [(header::CACHE_CONTROL, "no-store")];
                if uri.query().and_then(|q| q.strip_prefix("piik-check="))
                    .and_then(|id| Uuid::parse_str(id).ok()) == Some(address_check)
                {
                    return (StatusCode::NO_CONTENT, headers).into_response();
                }
                (headers, HEALTH_MARKER).into_response()
            }))
            .route("/channel", get(upgrade).connect(upgrade))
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
            .merge(routes)
    }

    pub(crate) async fn serve_router(
        self,
        listener: tokio::net::TcpListener,
        https: Option<crate::web::LanHttps>,
        app: Router,
        stop: impl Future<Output = ()>,
    ) -> anyhow::Result<()> {
        let (stop_servers, http_stopped) = watch::channel(false);
        let mut http_stopped_rx = http_stopped.clone();
        let http = crate::web::serve_http(listener, app.clone(), crate::web::HttpEntry::Channel, async move {
            crate::web::wait_flag(&mut http_stopped_rx).await;
        });
        let mut servers = FuturesUnordered::new();
        servers.push(http.boxed());
        if let Some(https) = https {
            let mut https_stopped_rx = http_stopped;
            let https_server = crate::web::serve_https(
                https,
                app,
                crate::web::HttpEntry::Channel,
                async move {
                    crate::web::wait_flag(&mut https_stopped_rx).await;
                },
            );
            servers.push(https_server.boxed());
        }
        let expiry = async {
            let mut timer = tokio::time::interval(EXPIRY_TICK_INTERVAL);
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
                    hub.pressure.close(delay + processing >= period).map(|interval| {
                        let bytes = hub.clients.values()
                            .map(|client| PENDING_BYTES.saturating_sub(client.output.budget.available_permits()) as u64)
                            .sum::<u64>();
                        (hub.clients.len(), bytes, delay - wake, processing, interval)
                    })
                }).await;
                if let Some((clients, pending, wait, processing, interval)) = pressure {
                    let [permit, blocking, lock] = interval.waits;
                    log::warn!(target: "piik.domain", "{}", serde_json::json!({
                        "event": "slow_channel_tick", "wakeDelayMs": wake.as_millis(),
                        "turnWaitMs": wait.as_millis(), "expireMs": processing.as_millis(),
                        "permitWaitMs": permit.as_millis(), "blockingWaitMs": blocking.as_millis(),
                        "lockWaitMs": lock.as_millis(), "previousTurns": interval.summary(),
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
        let _ = stop_servers.send(true);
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
                // The writer may already have exited while the reader drains
                // accepted commands. Seal admission even with no subscribers.
                client.output.close.send_replace(true);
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

    #[test]
    fn slow_tick_reports_prior_work_without_counting_permit_wait_or_expiry() {
        let mut p = TurnPressure::default();
        let ms = Duration::from_millis;
        p.kind = "other";
        p.finish(ms(900));
        let capacity = p.rows.capacity();
        assert!(p.close(false).is_none());
        p.finish(ms(700));
        assert!(p.rows.is_empty() && p.rows.capacity() == capacity);

        let request = Request::parse(r#"{"type":"profiles","ids":[],"requestId":"private"}"#).unwrap();
        p.waits = [ms(500), ms(5), ms(2)];
        for (kind, time) in [(command_kind(&request.command), 70), ("disconnect", 100),
            ("other", 40), ("Join", 50), ("Profiles", 80)] {
            p.kind = kind;
            p.publish = ms(4);
            p.finish(ms(time));
        }
        p.waits = [ms(800), ms(120), ms(45)];
        let interval = p.close(true).unwrap();
        p.finish(ms(1200));
        assert!(p.rows.is_empty());
        assert_eq!(interval.waits, [ms(800), ms(120), ms(45)]);
        assert_eq!(interval.summary(), json!({"startWaitMs":35,"workMs":340,"busiest":[
            {"kind":"Profiles","count":2,"workMs":150,"maxWorkMs":80,"publishMs":8},
            {"kind":"disconnect","count":1,"workMs":100,"maxWorkMs":100,"publishMs":4},
            {"kind":"Join","count":1,"workMs":50,"maxWorkMs":50,"publishMs":4}
        ]}));
    }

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
        {
            let hub = domain.hub.lock().unwrap();
            assert!(domain.try_launch_ticket().is_none());
            assert!(hub.launch_tickets.is_empty());
        }
        // Cancelling an IPC exchange while queued must not leave a ticket behind.
        {
            let _held = domain.turns.acquire().await.unwrap();
            let queued = domain.operator_launch_ticket();
            tokio::pin!(queued);
            assert!(futures_util::poll!(&mut queued).is_pending());
        }
        let first = domain.operator_launch_ticket().await;
        assert_eq!(domain.hub.lock().unwrap().launch_tickets.len(), 1);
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
            let Hub { authority, storage, .. } = &mut *hub;
            let effects = storage.handle(authority, Uuid::new_v4(), join, 0);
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
        let identity = authority.identity();
        let mut hub = Hub {
            pressure: TurnPressure::default(),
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
            identity: watch::channel(identity).0,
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
        failure.execute_batch("CREATE TRIGGER reject_deletion BEFORE DELETE ON domain_room BEGIN SELECT RAISE(ABORT,'held'); END;").unwrap();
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
            .execute_batch("DROP TRIGGER reject_deletion")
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

    #[tokio::test]
    async fn pre_join_error_send_cancels_promptly_on_domain_shutdown() {
        use std::pin::Pin;
        use std::task::{Context, Poll};

        struct StalledSink;
        impl Sink<Message> for StalledSink {
            type Error = axum::Error;
            fn poll_ready(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
                Poll::Pending
            }
            fn start_send(self: Pin<&mut Self>, _item: Message) -> Result<(), Self::Error> {
                Ok(())
            }
            fn poll_flush(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
                Poll::Pending
            }
            fn poll_close(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
                Poll::Pending
            }
        }

        let (close_tx, mut close_rx) = watch::channel(false);
        let mut sink = StalledSink;
        let mut images = piik_core::wire_images::StateImageEncoder::default();
        let event = Event::Error { code: "invalid_command".into(), room_id: None };
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(25)).await;
            let _ = close_tx.send(true);
        });
        let started = Instant::now();
        let sent = send(&mut sink, &event, &mut images, &mut close_rx).await;
        assert!(!sent);
        assert!(started.elapsed() < Duration::from_secs(1));
    }
}
