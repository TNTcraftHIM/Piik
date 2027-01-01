//! One explicit hosting session owns its signaling connection and native peers.
//! Room policy and route decisions remain in the shared core.
use crate::{
    backup::RoomSnapshot,
    capture::CaptureOptions,
    hosted_room::{storage_error, HostedRoom, RoomStorageInUse},
    peer::{
        CaptureInput, CaptureLease, CaptureLifetime, CaptureScope, InputAuthority, NativeConnectionMetrics,
        NativeEvent, NativePeers, PreparedExternal, ScreenAnswer, ScreenCheck,
    },
};
use anyhow::{anyhow, bail, Result};
pub use crate::proxy::Routing;
use futures_util::{SinkExt, StreamExt};
use piik_core::{
    backup::OwnCredential,
    conversation::{self, ConversationReply, ConversationPacket},
};
use piik_core::{
    host::{NewRoom, RoomResult, RoomSummary},
    wire::{
        Command, Event, Kind, PublicationInput, ReplyResult, Room, RoomAccess, RoomDelivery, Snapshot,
        VideoSettings,
    },
    RoomState, PRODUCT_VERSION,
};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::{
    collections::{BTreeMap, BTreeSet},
    future::Future,
    path::PathBuf,
    time::Duration,
};
use tokio::{
    sync::{mpsc, oneshot, watch},
    time::{self, Instant},
};
use tokio_tungstenite::{
    tungstenite::{client::IntoClientRequest, protocol::WebSocketConfig, Error as SocketError, Message},
    WebSocketStream,
};
use uuid::Uuid;

type Writer<'a> = dyn futures_util::Sink<Message, Error = tokio_tungstenite::tungstenite::Error>
    + Send
    + Unpin
    + 'a;

// Session-wide across reconnects. Raw frames and admitted room turns retain the same byte budget, which
// holds one message of the Domain's published size.
const SIGNALING_QUEUE_BYTES: usize = piik_core::wire::CHANNEL_MESSAGE_BYTES;

struct Incoming {
    text: tokio_tungstenite::tungstenite::Utf8Bytes,
    _budget: tokio::sync::OwnedSemaphorePermit,
}

#[cfg(test)]
async fn read_messages(
    reader: &mut (impl futures_util::Stream<
        Item = std::result::Result<Message, tokio_tungstenite::tungstenite::Error>,
    > + Unpin),
    messages: mpsc::Sender<Incoming>,
) -> Result<()> {
    // Test reader with one isolated signaling budget.
    read_budgeted(reader, messages, signaling_budget()).await
}
fn signaling_budget() -> Arc<tokio::sync::Semaphore> {
    Arc::new(tokio::sync::Semaphore::new(
        SIGNALING_QUEUE_BYTES + std::mem::size_of::<Incoming>(),
    ))
}
async fn read_budgeted(
    reader: &mut (impl futures_util::Stream<Item = std::result::Result<Message, SocketError>> + Unpin),
    messages: mpsc::Sender<Incoming>,
    budget: Arc<tokio::sync::Semaphore>,
) -> Result<()> {
    let mut deadline = Instant::now() + SIGNALING_IDLE_TIMEOUT;
    loop {
        let message = time::timeout_at(deadline, reader.next()).await?;
        let received = Instant::now();
        deadline = received + SIGNALING_IDLE_TIMEOUT;
        match message {
            Some(Ok(Message::Text(text))) => {
                let charge = text.len() + std::mem::size_of::<Incoming>();
                // The session can finish admitted turns while its reader waits. Keep
                // the last observed wire deadline across this wait and the next read.
                let permit =
                    time::timeout_at(received + SIGNALING_CAPACITY_TIMEOUT, budget.clone().acquire_many_owned(charge.try_into()?))
                        .await??;
                messages
                    .try_send(Incoming {
                        text,
                        _budget: permit,
                    })
                    .map_err(|_| anyhow!("native_signaling_backpressure"))?;
            }
            // tungstenite queues Pong itself; the next read flushes it.
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
            Some(Err(error)) => return Err(error.into()),
            _ => return Ok(()),
        }
    }
}

// Firefox allows 20 seconds to open a WebSocket (network.websocket.timeout.open).
const SIGNALING_CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const SIGNALING_IDLE_TIMEOUT: Duration = piik_core::wire::WS_READ_TIMEOUT;
const SIGNALING_CAPACITY_TIMEOUT: Duration = Duration::from_secs(20);
const CARRIER_DRAIN_TIMEOUT: Duration = Duration::from_secs(20);

// Count only the admitted socket's lifetime, excluding the queue drain after EOF.
fn stable_signaling(welcome: Option<Instant>, end: Instant) -> bool {
    welcome.is_some_and(|start| end.saturating_duration_since(start) >= Duration::from_secs(5))
}

// Spread reconnects after a channel outage (RFC 6455 section 7.2.3).
fn signaling_retry_delay(window: &mut Duration) -> Duration {
    let current = *window;
    *window = (current * 2).min(Duration::from_secs(8));
    let random = f64::from(Uuid::new_v4().as_fields().0) / f64::from(u32::MAX);
    current.mul_f64(0.5 + random * 0.5)
}

#[cfg(test)]
mod composition_tests;
#[cfg(test)]
mod connection_tests;
#[cfg(test)]
mod hosting_ready_tests;
#[cfg(all(test, feature = "capture"))]
mod tests;

// A peer request can drain signaling for other operations while it waits.
// The caller gets the normal disconnect result; the carrier owns recovery.
fn reply_to_request<T>(reply: oneshot::Sender<Result<T, String>>, outcome: Result<T>) -> Result<()> {
    match outcome {
        Err(error) if error.is::<SocketError>() => {
            let _ = reply.send(Err("disconnected".into()));
            Err(error)
        }
        result => {
            let _ = reply.send(result.map_err(|error| error.to_string()));
            Ok(())
        }
    }
}

mod room_owner;
use room_owner::{Finish, Rooms, Writes};

struct RoomTurns {
    local: Uuid,
    rooms: Rooms,
    snapshot: watch::Sender<Option<Snapshot>>,
    // Removed from the authority watch. Only personal forwarding can subtract from it.
    retained_forwarding: Option<Snapshot>,
}
impl RoomTurns {
    fn capture_binding(&self, room_id: &str) -> Option<Uuid> {
        capture_binding(self.snapshot.borrow().as_ref()?, room_id)
    }

    fn conversation_context(&self, packet: &ConversationPacket) -> Result<(conversation::ConversationAddress, bool)> {
        let current = self.snapshot.borrow();
        let snapshot = current
            .as_ref()
            .ok_or_else(|| anyhow!("room_unavailable"))?;
        // The writer can serve a private room without receiving a personal directory view.
        let address = packet.address.clone();
        if !snapshot.sessions.iter().any(|session| session.id == address.sender) {
            bail!("session_expired");
        }
        let body = conversation::ConversationBody::read(packet, &address, self.local)
            .map_err(anyhow::Error::msg)?;
        if address.recipient != self.local || body.role != conversation::ConversationRole::Command {
            bail!("invalid_conversation_scope");
        }
        Ok((address, snapshot.channel.conversation_fanout))
    }
    fn dispatch_packet(
        hosted: &mut HostedRoom,
        local: Uuid,
        packet: ConversationPacket,
        address: conversation::ConversationAddress,
        fanout: bool,
    ) -> Result<Vec<Command>> {
        if hosted.binding() != Some(address.binding_id) {
            bail!("room_host_offline");
        }
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        let mut outcome = hosted
            .dispatch_peer(&packet, now)
            .map_err(anyhow::Error::msg)?;
        let address = outcome.address.reply();
        let mut commands = Vec::new();
        if let Some(output) = outcome.projection_update.take() {
            commands.push(Command::HostOutput {
                room_id: address.room_id.clone(),
                output,
            });
        }
        let (replies, broadcast) = outcome.delivery().map_err(anyhow::Error::msg)?;
        for reply in replies {
            if reply.address.recipient == local && address.recipient != local {
                continue;
            }
            let packet = ConversationPacket::from_message(&reply).map_err(anyhow::Error::msg)?;
            commands.push(Command::Conversation { packet });
        }
        if let Some(notice) = broadcast {
            Self::append_notice(&mut commands, local, hosted.current_readers(), &notice, fanout).map_err(anyhow::Error::msg)?;
        }
        Ok(commands)
    }

    // A notice has one body, including the inline pictures. Only its destination changes.
    fn append_notice(
        commands: &mut Vec<Command>,
        local: Uuid,
        readers: Vec<Uuid>,
        notice: &ConversationReply,
        fanout: bool,
    ) -> Result<(), &'static str> {
        let recipients = conversation::other_readers(notice.address.recipient, readers)
            .filter(|&reader| reader != local)
            .collect();
        commands.extend(conversation::notice_commands(notice, recipients, fanout)?);
        Ok(())
    }

    fn disconnected(&mut self) {
        self.rooms.disconnected();
        if let Some(state) = self.snapshot.send_replace(None) {
            self.retained_forwarding = Some(state);
        }
    }
}

struct PeerEvents {
    commands: mpsc::Receiver<NativeEvent>,
    pairs: BTreeSet<Uuid>,
    held: Vec<(Uuid, piik_core::wire::Signal)>,
    offline: BTreeSet<Uuid>,
}

#[cfg(test)]
pub(crate) async fn consume_offline_report(pair: Uuid, event: NativeEvent) -> Result<()> {
    let mut events = PeerEvents::new(mpsc::channel(1).1);
    events.pairs.insert(pair);
    // Session::offline_peer drains current events without a signaling writer.
    events.collect(event, None).await?;
    assert!(events.take_ready().is_empty());
    Ok(())
}

impl PeerEvents {
    fn new(commands: mpsc::Receiver<NativeEvent>) -> Self {
        Self { commands, pairs: BTreeSet::new(), held: Vec::new(), offline: BTreeSet::new() }
    }

    fn set_pairs(&mut self, state: &Snapshot) {
        self.pairs = state.pairs.iter().map(|pair| pair.id).collect();
        self.held.retain(|(id, _)| self.pairs.contains(id));
    }

    // Room-scoped presence can omit the peer. Keep legacy delivery in that case.
    fn update_presence(&mut self, state: &Snapshot) {
        let offline: BTreeSet<_> = state.sessions.iter().filter(|s| !s.online).map(|s| s.id).collect();
        self.offline = state.pairs.iter().filter(|p| offline.contains(&p.peer_id)).map(|p| p.id).collect();
    }

    fn ready(&self) -> bool {
        self.held.iter().any(|(id, _)| !self.offline.contains(id))
    }

    fn take_ready(&mut self) -> Vec<(Uuid, piik_core::wire::Signal)> {
        self.held.extract_if(.., |(id, _)| !self.offline.contains(id)).collect()
    }

    async fn collect(&mut self, event: NativeEvent, socket: Option<&mut Writer<'_>>) -> Result<Option<Uuid>> {
        match event {
            NativeEvent::Command(command) if current(&self.pairs, &command) => {
                let socket = match &command {
                    Command::Signal { pair_id, payload } if payload.candidate.is_some() => {
                        if self.held.iter().any(|(id, prior)| id == pair_id && prior.candidate == payload.candidate) {
                            return Ok(None);
                        }
                        socket.filter(|_| !self.offline.contains(pair_id))
                    }
                    _ => socket,
                };
                let frame = socket.map(|socket| (socket, command_frame(&command, None)));
                // Move the original into the replay queue before the cancellable write.
                let held = match command {
                    Command::Signal { pair_id, payload } if payload.candidate.is_some() => {
                        self.held.push((pair_id, payload));
                        true
                    }
                    _ => false,
                };
                if let Some((socket, frame)) = frame {
                    write_frame(socket, frame?).await?;
                    if held { self.held.pop(); }
                }
            }
            NativeEvent::CaptureEnded { publication_id, error } => {
                if let Some(error) = error {
                    log::warn!("Native capture ended: {error}");
                }
                return Ok(Some(publication_id));
            }
            _ => {}
        }
        Ok(None)
    }

    async fn process(
        &mut self,
        event: NativeEvent,
        room: &RoomTurns,
        peers: &NativePeers,
        pending: &BTreeMap<String, PendingCapture>,
        socket: &mut Writer<'_>,
    ) -> Result<()> {
        if let Some(id) = self.collect(event, Some(socket)).await? {
            room.retire_orphan_publications(Some(id), self, peers, pending, socket).await?;
        }
        Ok(())
    }
}

impl RoomTurns {
    async fn retire_orphan_publications(
        &self,
        ended: Option<Uuid>,
        events: &mut PeerEvents,
        peers: &NativePeers,
        pending: &BTreeMap<String, PendingCapture>,
        socket: &mut Writer<'_>,
    ) -> Result<()> {
        // A room can recover a committed Publish after its caller has retired.
        // Only a real producer or its current request owns that screen.
        let screens: Vec<_> = self.snapshot.borrow().iter()
            .flat_map(|state| &state.publications)
            .filter(|p| p.session_id == self.local && p.kind == Kind::Screen
                && !pending.values().any(|request| request.publication_id() == p.id))
            .map(|p| p.id)
            .collect();
        let mut batch: Vec<_> = screens.iter().copied()
            .filter(|id| ended.is_none_or(|ended| ended == *id))
            .collect();
        while !batch.is_empty() {
            // The actor may answer before emitting another end. Query that batch again.
            let mut next = BTreeSet::new();
            let mut query = std::pin::pin!(peers.capture_publications());
            let captures = loop {
                tokio::select! {
                    result = &mut query => break result?,
                    event = events.commands.recv() => {
                        let event = event.ok_or_else(|| anyhow!("native_peer_stopped"))?;
                        if let Some(id) = events.collect(event, Some(socket)).await?
                            .filter(|id| screens.contains(id)) {
                            next.insert(id);
                        }
                    }
                }
            };
            for publication_id in batch {
                if !captures.contains(&publication_id) {
                    let command = Command::Unpublish { publication_id, successor_watch_id: None };
                    write(socket, &command, None).await?;
                }
            }
            batch = next.into_iter().collect();
        }
        Ok(())
    }
}

pub struct Config {
    pub url: String,
    pub origin: String,
    pub name: String,
    pub owner_key: Option<String>,
    pub credential: Option<String>,
    pub server_udp: Option<Arc<crate::peer::server_udp::ServerUdp>>,
}

/// Trusted paths supplied by the explicit hosting caller. Existing files restore
/// their policy; a missing file creates a public room for the admitted identity.
#[derive(Clone)]
pub struct RoomFile {
    pub path: PathBuf,
    pub id: String,
    // Creation defaults for explicitly configured files; discoveries leave this
    // empty so a missing saved database is never recreated without its history.
    pub name: String,
    pub bootstrap: bool,
}

type ScreenCopyReply = (ScreenCheck, oneshot::Receiver<ScreenAnswer>);

struct Live {
    screen_copy: Option<ScreenCopyReply>,
    room_open_failures: BTreeMap<String, NativeRoomOpenReason>,
    forwarding_budget: piik_core::forwarding::ForwardingBudget,
    local_retained: Option<BTreeSet<piik_core::forwarding::SenderSlot>>,
    confirmed_retained: Option<BTreeSet<piik_core::forwarding::SenderSlot>>,
    session: Uuid,
    room: RoomTurns,
    peers: NativePeers,
    events: PeerEvents,
}

struct Session {
    release_error: Option<anyhow::Error>,
    ingress: Arc<tokio::sync::Semaphore>,
    turn: room_owner::Admission,
    local_slots: Option<Arc<tokio::sync::Semaphore>>,
    forwarding_limit: Option<u32>,
    forwarding_seq: u64,
    last_decrease_seq: u64,
    min_valid_seq: u64,
    snapshot_jobs: Vec<SnapshotJob>,
    room_discovery: Option<tokio::task::JoinHandle<Result<WelcomeFiles>>>,
    config: Config,
    service_admission: Option<mpsc::Sender<ServiceAdmission>>,
    signaling_retry: Duration,
    starting_service: bool,
    files: Vec<RoomFile>,
    live: Option<Live>,
    hosting: Option<Hosting>,
    opening: BTreeMap<String, OpeningRoom>,
    #[cfg(feature = "capture")]
    retained: crate::peer::RetainedCaptures,
    pending_captures: BTreeMap<String, PendingCapture>,
}

pub struct OpenRoom {
    pub room: NewRoom,
    pub creator_id: Uuid,
    pub result: oneshot::Sender<Result<RoomSummary, OpenRoomError>>,
}

#[derive(Debug)]
pub enum OpenRoomError {
    RejectedSettings(&'static str),
    Operation(String),
}

impl OpenRoomError {
    pub fn reason(&self) -> &str {
        match self {
            Self::RejectedSettings(reason) => reason,
            Self::Operation(reason) => reason,
        }
    }
}

impl std::fmt::Display for OpenRoomError {
    fn fmt(&self, fmt: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        fmt.write_str(self.reason())
    }
}

impl std::error::Error for OpenRoomError {}

impl From<&str> for OpenRoomError {
    fn from(reason: &str) -> Self {
        Self::Operation(reason.to_owned())
    }
}

// Only stable room outcomes cross the App/Server boundary. The storage owner retains
// the platform details in its local diagnostic record.
fn room_reply_error(error: anyhow::Error) -> String {
    if error.is::<RoomStorageInUse>() {
        return "room_storage_in_use".into();
    }
    let code = error.to_string();
    match code.as_str() {
        "invalid_room_id" | "room_already_exists" | "room_not_found" | "room_unavailable"
        | "room_busy" | "hosting_unavailable" | "room_host_conflict" | "room_creation_restricted"
        | "backup_owner_mismatch" | "backup_room_mismatch" | "invalid_backup_identity"
        | "invalid_room_policy" | "invalid_identity_image" | "unsupported_backup_version"
        | "unsupported_storage_version" | "invalid_storage_schema" | "storage_busy"
        | "snapshot_cancelled" | "room_restore_acceptance_unconfirmed" => code,
        _ => "storage_failed".into(),
    }
}

enum RoomInstall {
    Create(NewRoom, Uuid),
    Copy(RoomSnapshot, tokio::sync::OwnedSemaphorePermit),
}

pub type ServiceAdmission = (
    piik_core::host::ServiceEndpoint,
    oneshot::Sender<()>,
);

struct OpeningRoom {
    request_id: String,
    work: OpeningWork,
}
enum OpeningWork {
    Register {
        previous_binding: Option<Uuid>,
        replies: Vec<OpeningReply>,
        unpublished_copy: bool,
    },
    AcceptRestore { summary: RoomSummary, installation: Uuid, previous: Option<Uuid>, reply: OpeningReply },
    AdmitRestore(RestoreRoom, room_owner::Admission, RoomSummary),
    Create(RoomFile),
}
struct LocalAnswer<T> {
    reply: Option<oneshot::Sender<T>>,
    unavailable: Option<T>,
}
impl<T> LocalAnswer<T> {
    fn new(reply: oneshot::Sender<T>, unavailable: T) -> Self {
        Self {
            reply: Some(reply),
            unavailable: Some(unavailable),
        }
    }
    fn is_closed(&self) -> bool {
        self.reply.as_ref().is_none_or(oneshot::Sender::is_closed)
    }
    fn take(mut self) -> oneshot::Sender<T> {
        self.reply.take().expect("local room reply")
    }
}
impl<T> Drop for LocalAnswer<T> {
    fn drop(&mut self) {
        if let (Some(reply), Some(value)) = (self.reply.take(), self.unavailable.take()) {
            let _ = reply.send(value);
        }
    }
}
struct OpeningReply {
    _local: room_owner::Admission,
    result: LocalAnswer<Result<RoomSummary, OpenRoomError>>,
    committed_error: Option<&'static str>,
}
impl OpeningReply {
    fn new(
        local: room_owner::Admission,
        result: oneshot::Sender<Result<RoomSummary, OpenRoomError>>,
        committed_error: Option<&'static str>,
    ) -> Self {
        Self {
            _local: local,
            result: LocalAnswer::new(
                result,
                Err(committed_error.unwrap_or("room_unavailable").into()),
            ),
            committed_error,
        }
    }
    fn finish(self, result: Result<RoomSummary, String>) {
        if let Err(code) = &result {
            log::warn!(target: "piik.app", "{}", serde_json::json!({"component":"storage","operation":"room-opening","outcome":"failed","code":code,"committedCode":self.committed_error}));
        }
        let result = result.map_err(|code| self.committed_error.map(str::to_owned).unwrap_or(code));
        let _ = self.result.take().send(result.map_err(OpenRoomError::Operation));
    }
}
impl OpeningRoom {
    fn fail(self, code: &str) {
        log::warn!(target: "piik.app", "{}", serde_json::json!({"component":"storage","operation":"room-opening","outcome":"failed","code":code}));
        match self.work {
            OpeningWork::Register { replies, .. } => {
                for reply in replies {
                    reply.finish(Err(code.into()));
                }
            }
            OpeningWork::AcceptRestore { reply, .. } => reply.finish(Err(code.into())),
            OpeningWork::AdmitRestore(request, _, _) => {
                let _ = request.result.send(Err(code.into()));
            }
            OpeningWork::Create(_) => {},
        }
    }
}

/// Keep the export slot through the last archive write and temporary directory cleanup.
/// Imports use RoomSnapshot directly and never take an export slot.
pub struct RoomExport {
    pub snapshot: RoomSnapshot,
    pub permit: tokio::sync::OwnedSemaphorePermit,
}

pub struct SnapshotRoom {
    pub room_id: String,
    pub creator: Option<Uuid>,
    pub own_credential: Option<OwnCredential>,
    pub result: oneshot::Sender<Result<RoomExport, String>>,
}

struct SnapshotJob {
    room_id: String,
    cancel: Arc<AtomicBool>,
    task: tokio::task::JoinHandle<()>,
}
impl SnapshotJob {
    async fn join(&mut self) {
        let result = (&mut self.task).await;
        self.finished(result);
    }

    fn finished(&self, result: Result<(), tokio::task::JoinError>) {
        if let Err(error) = result {
            log::warn!(target: "piik.app", "{}", serde_json::json!({"component":"storage","operation":"snapshot",
                "roomId":self.room_id,"snapshotId":self.task.id().to_string(),"outcome":"failed","error":error.to_string()}));
        }
    }
}

async fn next_snapshot(jobs: &mut [SnapshotJob]) -> (usize, Result<(), tokio::task::JoinError>) {
    if jobs.is_empty() { return std::future::pending().await; }
    let (result, index, _) = futures_util::future::select_all(jobs.iter_mut().map(|job| &mut job.task)).await;
    (index, result)
}
impl Drop for SnapshotJob {
    fn drop(&mut self) {
        self.cancel.store(true, Ordering::Release);
    }
}

pub struct ExistingRoomRestore {
    pub room_id: String,
    pub creator: Uuid,
}

/// Consumed once after local commit by the explicit HTTP restore that authorized it.
pub type AcceptInstallation = Box<dyn FnOnce(&str, Uuid) -> Result<(), String> + Send>;

pub struct RestoreRoom {
    pub accept_installation: Option<AcceptInstallation>,
    pub snapshot: RoomSnapshot,
    /// Holds Server scratch admission through staging and installation.
    pub scratch: Option<tokio::sync::OwnedSemaphorePermit>,
    pub existing: Option<ExistingRoomRestore>,
    pub result: oneshot::Sender<Result<RoomSummary, OpenRoomError>>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostingDescription {
    pub session_id: Uuid,
    pub room_ids: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub unavailable: Vec<UnavailableRoom>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum NativeRoomOpenReason {
    InstallationMismatch,
    InUse,
    Ambiguous,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnavailableRoom {
    pub room_id: String,
    pub reason: NativeRoomOpenReason,
}

pub struct PrepareCapture {
    pub publication_id: Uuid,
    pub room_id: String,
    pub options: CaptureOptions,
    pub replaces: Option<Uuid>,
    pub result: oneshot::Sender<Result<CaptureLease, String>>,
}

pub struct CommitCapture {
    pub lifetime: CaptureLifetime,
    pub control_off: bool,
    pub scope: CaptureScope,
    pub capture_id: Uuid,
    pub replacing: bool,
    pub retaining: bool,
    pub video_settings: Option<VideoSettings>,
    pub result: oneshot::Sender<Result<CaptureInput, String>>,
}
pub struct PrepareExternal {
    pub publication_id: Uuid,
    pub room_id: String,
    pub offer: String,
    pub replaces: Option<Uuid>,
    pub result: oneshot::Sender<Result<PreparedExternal, String>>,
}
pub struct TransferSource {
    pub scope: CaptureScope,
    pub capture_id: Uuid,
    pub to_session_id: Uuid,
    pub result: oneshot::Sender<Result<(), String>>,
}
pub enum CaptureEdit {
    Stop { successor_watch_id: Uuid },
    Paused(bool),
    Title(Option<String>),
    DirectLimit(Option<u32>),
}
pub struct EditCapture {
    pub scope: CaptureScope,
    pub capture_id: Uuid,
    pub edit: CaptureEdit,
    pub result: oneshot::Sender<Result<(), String>>,
}
pub struct PublishCaptureSettings {
    pub scope: CaptureScope,
    pub capture_id: Uuid,
    pub settings: VideoSettings,
    pub result: oneshot::Sender<Result<(), String>>,
}
#[cfg(feature = "capture")]
#[derive(Clone, Copy)]
enum RestoreCaptureStep { Enter, Publish, Configure }

enum PendingCapture {
    #[cfg(feature = "capture")]
    Restore { producer: Uuid, publication: Uuid, room: String, step: RestoreCaptureStep },
    Prepare(PrepareCapture),
    External(PrepareExternal),
    Authorize {
        publication_id: Uuid,
        room_id: String,
        result: oneshot::Sender<Result<InputAuthority, String>>,
    },
    Commit(CommitCapture),
    RoomCommand {
        scope: CaptureScope,
        result: oneshot::Sender<Result<(), String>>,
    },
}
impl PendingCapture {
    fn scope(&self) -> Option<&CaptureScope> {
        match self {
            #[cfg(feature = "capture")]
            Self::Restore { .. } => None,
            Self::Prepare(_) | Self::External(_) | Self::Authorize { .. } => None,
            Self::Commit(r) => Some(&r.scope),
            Self::RoomCommand { scope, .. } => Some(scope),
        }
    }
    fn room_id(&self) -> &str {
        match self {
            #[cfg(feature = "capture")]
            Self::Restore { room, .. } => room,
            Self::Prepare(request) => &request.room_id,
            Self::External(request) => &request.room_id,
            Self::Authorize { room_id, .. } => room_id,
            _ => &self.scope().unwrap().room_id,
        }
    }
    fn publication_id(&self) -> Uuid {
        match self {
            #[cfg(feature = "capture")]
            Self::Restore { publication, .. } => *publication,
            Self::Prepare(request) => request.publication_id,
            Self::External(request) => request.publication_id,
            Self::Authorize { publication_id, .. } => *publication_id,
            _ => self.scope().unwrap().publication_id,
        }
    }
    fn closed(&self) -> bool {
        match self {
            #[cfg(feature = "capture")]
            Self::Restore { .. } => false,
            Self::Prepare(request) => request.result.is_closed(),
            Self::External(request) => request.result.is_closed(),
            Self::Authorize { result, .. } => result.is_closed(),
            Self::Commit(r) => r.result.is_closed(),
            Self::RoomCommand { result, .. } => result.is_closed(),
        }
    }
    fn fail(self, code: String) {
        match self {
            #[cfg(feature = "capture")]
            Self::Restore { .. } => {}
            Self::Prepare(request) => {
                let _ = request.result.send(Err(code));
            }
            Self::External(request) => {
                let _ = request.result.send(Err(code));
            }
            Self::Authorize { result, .. } => {
                let _ = result.send(Err(code));
            }
            Self::Commit(r) => {
                let _ = r.result.send(Err(code));
            }
            Self::RoomCommand { result, .. } => {
                let _ = result.send(Err(code));
            }
        }
    }
}

// Current operations require availability; retained CaptureScope authority does not.
fn available_room<'a>(state: &'a Snapshot, room_id: &str) -> Option<(&'a Room, &'a RoomDelivery)> {
    let room = state
        .channel
        .rooms
        .iter()
        .find(|room| room.id == room_id && room.reads() && room.available)?;
    Some((room, room.delivery.as_ref()?))
}

fn capture_binding(state: &Snapshot, room_id: &str) -> Option<Uuid> {
    available_room(state, room_id).map(|(_, delivery)| delivery.binding_id)
}

#[derive(Clone, Debug, serde::Deserialize)]
#[serde(
    tag = "action",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum RelayCapacityRequest {
    Read {},
    Set {
        session_id: Uuid,
        capacity: Option<u32>,
    },
    #[serde(other)]
    Unknown,
}
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelayCapacityState {
    pub session_id: Uuid,
    pub relay_override: Option<u32>,
    pub seq: u64,
    pub min_valid_seq: u64,
    pub retained: Option<BTreeSet<piik_core::forwarding::SenderSlot>>,
}

impl RelayCapacityState {
    pub fn local_forwarding(&self) -> piik_core::forwarding::LocalAppForwarding {
        piik_core::forwarding::LocalAppForwarding {
            app_session_id: self.session_id,
            limit: self.relay_override,
            seq: self.seq,
            min_valid_seq: self.min_valid_seq,
            retained: self.retained.clone(),
        }
    }
}
#[derive(Debug)]
pub struct WatchReaderRegistration {
    pub session_id: Uuid,
    pub retired: watch::Receiver<bool>,
}

#[derive(Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaClearReport {
    pub cleared_rooms: usize,
    pub failed_rooms: usize,
    pub compaction_failures: usize,
    pub cache_failures: usize,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct QuitImpact {
    pub rooms: bool,
    pub sharing: bool,
}

pub enum HostCommand {
    QuitImpact(oneshot::Sender<QuitImpact>),
    RelayCapacity {
        request: RelayCapacityRequest,
        result: oneshot::Sender<Result<RelayCapacityState, String>>,
    },
    RegisterWatchReader {
        resource_id: Uuid,
        reader: Arc<dyn crate::byte_delivery::Reader>,
        result: oneshot::Sender<Result<WatchReaderRegistration, String>>,
    },
    RevokeWatchReader {
        resource_id: Uuid,
    },
    /// Exact current or recovery-retained identity, not hosting admission.
    LocalEndpoint(oneshot::Sender<Option<Uuid>>),
    ClearMedia(oneshot::Sender<Result<MediaClearReport, String>>),
    Describe(oneshot::Sender<Result<HostingDescription, String>>),
    LocalDiagnostics(oneshot::Sender<LocalDiagnostics>),
    ConnectionMetrics {
        room_id: String,
        publication_id: Option<Uuid>,
        result: oneshot::Sender<Result<NativeConnectionMetrics, String>>,
    },
    Open(OpenRoom),
    CreateCopy {
        snapshot: RoomSnapshot,
        scratch: tokio::sync::OwnedSemaphorePermit,
        result: oneshot::Sender<Result<RoomSummary, OpenRoomError>>,
    },
    DeleteRetired {
        id: String,
        creator: Uuid,
        result: oneshot::Sender<bool>,
    },
    Snapshot(SnapshotRoom),
    Restore(RestoreRoom),
    PrepareCapture(PrepareCapture),
    PrepareExternal(PrepareExternal),
    AuthorizeInput {
        publication_id: Uuid,
        room_id: String,
        result: oneshot::Sender<Result<InputAuthority, String>>,
    },
    CommitCapture(CommitCapture),
    TransferSource(TransferSource),
    EditCapture(EditCapture),
    PublishCaptureSettings(PublishCaptureSettings),
}

/// The export owns the collected session state and the outstanding writer reads.
pub struct LocalDiagnostics {
    snapshot: serde_json::Value,
    reads: Option<Vec<room_owner::DiagnosticRead>>,
    metrics: Option<oneshot::Receiver<Result<serde_json::Value, String>>>,
}

impl LocalDiagnostics {
    pub async fn finish(self, deadline: Instant) -> serde_json::Value {
        use serde_json::json;

        let Self { mut snapshot, reads, metrics } = self;
        let mut rooms = reads.as_ref().map(|reads| {
            reads.iter().map(|(room_id, _)| {
                (room_id.clone(), json!({"roomId":room_id,"collectorError":"timeout"}))
            }).collect::<BTreeMap<_, _>>()
        });
        let mut measured = metrics.as_ref().map(|_| Err("peer_metrics_timeout".into()));
        let collect_rooms = async {
            if let (Some(reads), Some(rooms)) = (reads, &mut rooms) {
                let mut pending: futures_util::stream::FuturesUnordered<_> =
                    reads.into_iter().map(|(room_id, read)| async move {
                        let value = match read {
                            Err(error) => json!({"roomId":room_id,"collectorError":error}),
                            Ok(receive) => match receive.await {
                                Ok(Some(value)) => value,
                                Ok(None) => json!({"roomId":room_id,"state":"not-open"}),
                                Err(_) => json!({"roomId":room_id,"collectorError":"room_owner_stopped"}),
                            },
                        };
                        (room_id, value)
                    }).collect();
                while let Some((room_id, value)) = pending.next().await {
                    rooms.insert(room_id, value);
                }
            }
        };
        let collect_metrics = async {
            if let Some(metrics) = metrics {
                measured = Some(metrics.await.unwrap_or_else(|_| Err("peer_metrics_stopped".into())));
            }
        };
        let _ = time::timeout_at(deadline, async { tokio::join!(collect_rooms, collect_metrics); }).await;
        if let Some(measured) = measured {
            match measured {
                Ok(serde_json::Value::Object(fields)) => {
                    for (name, value) in fields {
                        snapshot[name] = value;
                    }
                }
                Ok(_) => {}
                Err(error) => {
                    snapshot["collectorError"] = json!(error);
                    snapshot["partial"] = json!(true);
                }
            }
        }
        if let Some(rooms) = rooms {
            let failed = rooms.values().any(|room| room.get("collectorError").is_some());
            snapshot["partial"] = json!(snapshot["partial"].as_bool().unwrap_or(false) || failed);
            snapshot["storage"]["rooms"] = json!(rooms.into_values().collect::<Vec<_>>());
        }
        snapshot
    }
}

/// Hand the command to its reserved queue slot now so callers can time or detach just the reply.
pub fn request<T>(
    slot: Result<mpsc::Permit<'_, HostCommand>, mpsc::error::SendError<()>>,
    command: impl FnOnce(oneshot::Sender<T>) -> HostCommand,
) -> impl Future<Output = Result<T>> {
    let (result, response) = oneshot::channel();
    if let Ok(slot) = slot {
        slot.send(command(result));
    }
    // A closed queue drops the sender here, just as a host that exits without answering does.
    async move { response.await.map_err(|_| anyhow!("hosting_unavailable")) }
}

impl HostCommand {
    async fn unavailable(self, session: &mut Session) -> Result<()> {
        let live = session.live.as_ref();
        match self {
            Self::QuitImpact(result) => { let _ = result.send(session.quit_impact(false)); }
            Self::LocalEndpoint(result) => {
                let _ = result.send(live.map(|live| live.session));
            }
            Self::RelayCapacity { request, result } => return session.relay_capacity(request, result, None).await,
            Self::RegisterWatchReader { result, .. } => {
                let _ = result.send(Err("hosting_unavailable".into()));
            }
            Self::RevokeWatchReader { resource_id } => {
                if let Some(live) = live {
                    let _ = live.peers.revoke_watch_reader(resource_id).await;
                }
            }
            Self::ClearMedia(result) => {
                let _ = result.send(Err("hosting_unavailable".into()));
            }
            Self::Describe(result) => {
                let _ = result.send(Err("hosting_unavailable".into()));
            }
            Self::LocalDiagnostics(result) => {
                // The reconnect loop also serves local commands, but has no admitted turn.
                // Never wait here: this same loop delivers the completions that free slots.
                if let Some(slots) = session.local_slots.as_ref().filter(|_| session.turn.is_none()) {
                    let Ok(permit) = slots.clone().try_acquire_owned() else {
                        let _ = result.send(LocalDiagnostics {
                            snapshot: serde_json::json!({"admitted":false,"partial":true,"collectorError":"room_busy"}),
                            reads: None,
                            metrics: None,
                        });
                        return Ok(());
                    };
                    session.admit(Some(Arc::new(permit)));
                    session.send_local_diagnostics(false, None, result);
                    session.admit(None);
                } else {
                    session.send_local_diagnostics(false, None, result);
                }
            }
            Self::ConnectionMetrics { result, .. } => {
                let _ = result.send(Err("hosting_unavailable".into()));
            }
            Self::DeleteRetired { result, .. } => {
                let _ = result.send(false);
            }
            Self::CreateCopy { result, .. } => {
                let _ = result.send(Err("hosting_unavailable".into()));
            }
            Self::Open(request) => {
                let _ = request.result.send(Err("hosting_unavailable".into()));
            }
            Self::Snapshot(request) => {
                let _ = request.result.send(Err("hosting_unavailable".into()));
            }
            Self::Restore(request) => {
                let _ = request.result.send(Err("hosting_unavailable".into()));
            }
            Self::PrepareCapture(request) => {
                let _ = request.result.send(Err("hosting_unavailable".into()));
            }
            Self::PrepareExternal(request) => {
                let _ = request.result.send(Err("hosting_unavailable".into()));
            }
            Self::AuthorizeInput { result, .. } => {
                let _ = result.send(Err("hosting_unavailable".into()));
            }
            Self::CommitCapture(request) => {
                let _ = request.result.send(Err("hosting_unavailable".into()));
            }
            Self::TransferSource(request) => {
                let _ = request.result.send(Err("hosting_unavailable".into()));
            }
            Self::EditCapture(request) => {
                let _ = request.result.send(Err("hosting_unavailable".into()));
            }
            Self::PublishCaptureSettings(request) => {
                let _ = request.result.send(Err("hosting_unavailable".into()));
            }
        }
        Ok(())
    }
}

pub struct Hosting {
    pub preparation: Option<crate::peer::PreparationUpdates>,
    pub relay_capacity: Option<watch::Sender<Option<RelayCapacityState>>>,
    pub directory: PathBuf,
    pub identity: (Uuid, Uuid),
    pub commands: mpsc::Receiver<HostCommand>,
    pub ready: watch::Sender<Option<Result<Uuid, String>>>,
    pub desktop: Option<crate::input::Desktop>,
}

impl Hosting {
    fn manages_room(&self, state: &Snapshot, service_admitted: bool, id: &str) -> bool {
        let service = service_hosts_rooms(service_admitted, state);
        (service && state.channel.managed_room_ids.iter().any(|room| room == id))
            || state.channel.rooms.iter().any(|room| room.id == id && (service || room.creator_id == self.identity.1))
    }

    fn forwarding_limit(directory: &std::path::Path) -> Result<Option<u32>> {
        match std::fs::File::open(directory.join("forwarding-limit.json")) {
            Ok(file) => match serde_json::from_reader(file) {
                Ok(limit) => Ok(limit),
                Err(error) if error.is_io() => Err(error.into()),
                Err(_) => {
                    // Auto could widen a saved limit. Leave the file untouched until an explicit Set.
                    log::warn!(target: "piik.app", "Invalid forwarding-limit.json; forwarding disabled until set again");
                    Ok(Some(0))
                }
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.into()),
        }
        .map_err(|error| file_failure("read-forwarding-limit", error))
    }
}

fn file_failure(operation: &str, error: anyhow::Error) -> anyhow::Error {
    log::warn!(target: "piik.app", "{}", serde_json::json!({"component":"storage",
        "operation":operation,"backend":"file","outcome":"failed",
        "error":piik_core::storage::storage_error_details(error.as_ref())}));
    anyhow!("storage_failed")
}

/// The calling App or Server owns this hosting future independently of its pages.
pub async fn run(
    config: Config,
    files: Vec<RoomFile>,
    stop: impl Future<Output = ()> + Send,
) -> Result<()> {
    run_host(Routing::Configured, config, files, None, None, stop).await
}

pub async fn run_host(
    routing: Routing,
    config: Config,
    files: Vec<RoomFile>,
    hosting: Option<Hosting>,
    service_admission: Option<mpsc::Sender<ServiceAdmission>>,
    stop: impl Future<Output = ()> + Send,
) -> Result<()> {
    if let Some(dir) = hosting.as_ref().map(|h| h.directory.join("tmp")) {
        let _ = tokio::task::spawn_blocking(move || {
            if let Err(error) = piik_core::storage::sqlite::sweep_temp_prefix(&dir, "piik-backup-") {
                piik_core::storage::report_storage_error("tmp-cleanup", "room-backup-tmp", &error);
            }
        })
        .await;
    }
    let mut session = Session {
        release_error: None,
        ingress: signaling_budget(),
        turn: None,
        local_slots: None,
        forwarding_limit: None,
        forwarding_seq: 0,
        last_decrease_seq: 0,
        min_valid_seq: 0,
        config,
        signaling_retry: Duration::from_secs(1),
        // Only the Server accepts work before its own first connection is ready.
        starting_service: service_admission.is_some(),
        service_admission,
        files,
        live: None,
        hosting,
        opening: BTreeMap::new(),
        #[cfg(feature = "capture")]
        retained: Default::default(),
        pending_captures: BTreeMap::new(),

        snapshot_jobs: Vec::new(),

        room_discovery: None,
    };
    let mut stop = std::pin::pin!(stop);
    // The process entry point polls this on the Windows main thread, whose
    // stack must also accommodate the current room turn and its wire data.
    let result = Box::pin(session.drive(&mut stop, routing)).await;
    session.fail_pending_requests("hosting_stopped");
    let closed = session.release().await;
    #[cfg(feature = "capture")]
    session.retained.reap(true).await;
    let error = result
        .as_ref()
        .err()
        .map(ToString::to_string)
        .unwrap_or_else(|| "hosting_stopped".into());
    if let Some(hosting) = &session.hosting {
        hosting.ready.send_replace(Some(Err(error.clone())));
    }
    for opening in session.opening.into_values() {
        opening.fail(&error);
    }
    result.and(closed)
}

impl Session {
    fn admit(&mut self, permit: room_owner::Admission) {
        self.turn = permit.clone();
        if let Some(l) = &mut self.live {
            l.room.rooms.admission = permit;
        }
    }
    async fn finish_room(
        &mut self,
        done: room_owner::Completion,
        writer: Option<&mut Writer<'_>>,
    ) -> Result<()> {
        let rooms = &mut self.live.as_mut().unwrap().room.rooms;
        rooms.completed(&mut self.release_error);
        let current = rooms
            .get(&done.id)
            .is_some_and(|s| Arc::ptr_eq(&s.identity, &done.identity));
        let connected = writer.is_some() && done.carrier.load(Ordering::Acquire) && current;
        let admitted = writer.is_some() && done.carrier.load(Ordering::Acquire);
        let writes = (done.result?)(self, room_owner::Delivery { current, connected })?;
        if admitted {
            self.settle_hosting();
        }
        let online = writer.is_some();
        if let Some(writer) = writer.filter(|_| connected) {
            for (cmd, id) in writes {
                write(writer, &cmd, id.as_deref()).await?;
            }
        }
        if online {
            if let Some(error) = self.release_error.take() {
                return Err(error);
            }
        }
        Ok(())
    }
    #[cfg(test)]
    async fn event(&mut self, event: Event, writer: &mut Writer<'_>) -> Result<()> {
        self.route_event(event, writer).await?;
        self.flush_tests(writer).await
    }
    #[cfg(test)]
    async fn flush_tests(&mut self, writer: &mut Writer<'_>) -> Result<()> {
        while self.live.as_ref().is_some_and(|l| l.room.rooms.has_pending_turns()) {
            let done = self
                .live
                .as_mut()
                .unwrap()
                .room
                .rooms
                .finished
                .recv()
                .await
                .unwrap();
            self.finish_room(done, Some(writer)).await?;
        }
        Ok(())
    }
    fn hosting_unready(&self) {
        if let Some(hosting) = &self.hosting {
            hosting.ready.send_replace(None);
            if let Some(updates) = &hosting.preparation { updates.send_replace(Vec::new()); }
        }
    }

    fn disconnect_openings(&mut self) {
        for (_, opening) in self.opening.extract_if(.., |_, opening| match &mut opening.work {
            // A lost acceptance reply leaves the local restore committed. Its request
            // cannot be completed by a registration on the replacement connection.
            OpeningWork::AcceptRestore { .. } => true,
            OpeningWork::Register { unpublished_copy, .. } => {
                // The Domain may have accepted the registration before the link closed.
                *unpublished_copy = false;
                false
            }
            _ => false,
        }) {
            opening.fail("disconnected");
        }
    }

    fn fail_pending_requests(&mut self, code: &str) {
        for request in std::mem::take(&mut self.pending_captures).into_values() {
            request.fail(code.into());
        }
    }

    fn stopped_capture(&self) -> impl Future<Output = ()> + 'static {
        #[cfg(feature = "capture")]
        let retained = self.retained.clone();
        async move {
            #[cfg(feature = "capture")]
            retained.ended().await;
            #[cfg(not(feature = "capture"))]
            std::future::pending::<()>().await;
        }
    }

    async fn reap_stopped_captures(&mut self) {
        #[cfg(feature = "capture")]
        self.retained.reap(false).await;
    }

    async fn release_network(&mut self) -> Result<()> {
        self.release_live(true).await
    }

    async fn release(&mut self) -> Result<()> {
        self.release_live(false).await
    }

    async fn release_live(&mut self, retain_capture: bool) -> Result<()> {
        if let Some(live) = &mut self.live {
            live.room.disconnected();
        }
        self.hosting_unready();
        for snapshot in &self.snapshot_jobs {
            snapshot.cancel.store(true, Ordering::Release);
        }
        self.fail_pending_requests("hosting_unavailable");
        let restoring: Vec<_> = self
            .opening
            .iter()
            .filter_map(|(id, opening)| {
                (!matches!(opening.work, OpeningWork::Register { .. })).then(|| id.clone())
            })
            .collect();
        for id in restoring {
            self.opening
                .remove(&id)
                .unwrap()
                .fail("hosting_unavailable");
        }
        // A canceled connection turn must leave the Driver's join owned here.
        if let Some(live) = self.live.as_mut() {
            live.room.rooms.stop();
        }
        // Once the registry is closed, EOF follows the last actual room producer.
        // A task that exits before publishing an accepted request cannot strand release.
        while let Some(live) = self.live.as_mut() {
            let Some(done) = live.room.rooms.finished.recv().await else {
                break;
            };
            if let Err(error) = self.finish_room(done, None).await {
                self.release_error.get_or_insert(error);
            }
        }
        if let Some(live) = self.live.as_mut() {
            live.room.rooms.join(&mut self.release_error).await;
        }
        if let Some(live) = self.live.as_mut() {
            let closed = if retain_capture { live.peers.disconnect().await } else { live.peers.close().await };
            if let Err(error) = closed {
                self.release_error.get_or_insert(error);
            }
        }
        self.live = None;
        publish_relay_capacity(self.hosting.as_ref(), None);
        while let Some(snapshot) = self.snapshot_jobs.last_mut() {
            snapshot.join().await;
            self.snapshot_jobs.pop();
        }
        if let Some(job) = self.room_discovery.as_mut() {
            if let Err(error) = job.await {
                self.release_error.get_or_insert_with(|| error.into());
            }
        }
        self.room_discovery = None;
        self.release_error.take().map_or(Ok(()), Err)
    }

    async fn drive(
        &mut self,
        stop: &mut (impl Future<Output = ()> + Unpin),
        routing: Routing,
    ) -> Result<()> {
        if let Some(hosting) = &self.hosting {
            let directory = hosting.directory.clone();
            self.forwarding_limit = tokio::task::spawn_blocking(move || Hosting::forwarding_limit(&directory)).await??;
        }
        let mut signaling = crate::proxy::Signaling::new(&self.config.url, routing).await?;
        let mut last_connect_failure: Option<String> = None;
        loop {
            #[cfg(feature = "capture")]
            self.retained.reap(false).await;
            self.hosting_unready();
            let mut request = self.config.url.as_str().into_client_request()?;
            request
                .headers_mut()
                .insert("Origin", self.config.origin.parse()?);
            let limits = WebSocketConfig::default()
                .max_message_size(Some(piik_core::wire::CHANNEL_MESSAGE_BYTES))
                .max_frame_size(Some(piik_core::wire::CHANNEL_MESSAGE_BYTES));
            let connecting = time::timeout(
                SIGNALING_CONNECT_TIMEOUT,
                signaling.connect(request, limits),
            );
            let Some(connection) = self.wait_unadmitted(Box::pin(connecting), stop).await? else { return Ok(()) };
            match connection {
                Ok(Ok(mut socket)) => {
                    last_connect_failure = None;
                    let join = Command::Join {
                        snapshot_form: Default::default(),
                        can_patch_state: false,
                        // The Server needs managed IDs on Welcome, even before writer registration, but no removal rows.
                        can_page_room_removals: self.service_admission.is_some(),
                        version: PRODUCT_VERSION,
                        can_use_peer_transport: true,
                        can_forward_strict_video: true,
                        can_prepare_udp: self.config.server_udp.is_none(),
                        can_receive_large_h264: crate::media::derived_codec(
                            &crate::media::RtpCodec::h264([0x42, 0xe0, 0x1f]),
                        ).is_some(),
                        can_receive_video_layers: true,
                        app_forwarding_limit: self.hosting.as_ref().filter(|_| self.service_admission.is_none()).map(|_| self.forwarding_limit),
                        app_forwarding_seq: if self.hosting.is_some() && self.service_admission.is_none() { self.forwarding_seq } else { 0 },
                        name: self.config.name.clone(),
                        avatar: None,
                        credential: self.config.credential.clone(),
                        owner_key: self.config.owner_key.clone(),
                        session_id: self.live.as_ref().map(|live| live.session.to_string()),
                    };
                    let result = Box::pin(self.connected(&mut socket, join, stop)).await;
                    self.admit(None);
                    if let Some(l) = self.live.as_mut() {
                        l.room.rooms.disconnected();
                    }
                    self.disconnect_openings();
                    self.hosting_unready();
                    self.fail_pending_requests("disconnected");
                    if let Some(live) = &mut self.live {
                        live.screen_copy = None;
                        live.room.disconnected();
                    }
                    let result = if matches!(result, Ok(false))
                        && self
                            .opening
                            .values()
                            .any(|opening| matches!(opening.work, OpeningWork::Create(_)))
                    {
                        Err(anyhow!("room_creation_interrupted: the channel did not confirm room creation; restart explicitly to try again"))
                    } else {
                        result
                    };
                    if !matches!(result, Ok(false)) {
                        let released = self.release().await;
                        leave(&mut socket).await;
                        return result.map(|_| ()).and(released);
                    }
                }
                Ok(Err(error)) => {
                    let tls = crate::diagnostics::tls_name_failure(error.as_ref());
                    let detail = format!("{error:#}");
                    let signature = format!("error:{detail}:{tls:?}");
                    if last_connect_failure.as_deref() != Some(signature.as_str()) {
                        let mut fact = serde_json::json!({
                            "event": "signaling_connect_failed",
                            "kind": "error",
                            "error": detail,
                        });
                        if let Some(tls) = tls {
                            fact["tls"] = tls;
                        }
                        log::warn!(target: "piik.app", "{fact}");
                        last_connect_failure = Some(signature);
                    }
                    if let Some(hosting) = &self.hosting {
                        hosting.ready.send_replace(Some(Err("hosting_unavailable".into())));
                    }
                }
                Err(_) => {
                    const TIMEOUT: &str = "timeout";
                    if last_connect_failure.as_deref() != Some(TIMEOUT) {
                        let fact = serde_json::json!({
                            "event": "signaling_connect_failed",
                            "kind": "timeout",
                            "timeoutMs": SIGNALING_CONNECT_TIMEOUT.as_millis(),
                        });
                        log::warn!(target: "piik.app", "{fact}");
                        last_connect_failure = Some(TIMEOUT.into());
                    }
                    if let Some(hosting) = &self.hosting {
                        hosting.ready.send_replace(Some(Err("hosting_unavailable".into())));
                    }
                }
            }
            // A failed attempt releases queued work. Reconnects report unavailable normally.
            self.starting_service = false;
            let delay = signaling_retry_delay(&mut self.signaling_retry);
            if self.wait_unadmitted(time::sleep(delay), stop).await?.is_none() {
                return Ok(());
            }
        }
    }

    fn discard_cancelled_restores(&mut self) {
        self.opening.retain(|_, opening| {
            !matches!(&opening.work, OpeningWork::AdmitRestore(request, ..) if request.result.is_closed())
        });
    }

    async fn wait_unadmitted<T>(
        &mut self,
        progress: impl Future<Output = T>,
        stop: &mut (impl Future<Output = ()> + Unpin),
    ) -> Result<Option<T>> {
        // An outage can span many reconnect attempts without a Welcome.
        self.discard_cancelled_restores();
        tokio::pin!(progress);
        loop {
            let stopped_source = self.stopped_capture();
            let (events, rooms) = match &mut self.live {
                Some(live) => (Some(&mut live.events.commands), Some(&mut live.room.rooms.finished)),
                None => (None, None),
            };
            tokio::select! {
                _ = &mut *stop => return Ok(None),
                result = &mut progress => return Ok(Some(result)),
                (index, result) = next_snapshot(&mut self.snapshot_jobs) => {
                    self.snapshot_jobs.swap_remove(index).finished(result);
                },
                _ = stopped_source => self.reap_stopped_captures().await,
                Some(done) = recv_optional(rooms) => self.finish_room(done, None).await?,
                event = next_peer_event(events) => self.offline_peer(event).await?,
                command = next_host_command(&mut self.hosting), if !self.starting_service => {
                    command.ok_or_else(|| anyhow!("hosting_control_closed"))?
                        .unavailable(self).await?;
                }
            }
        }
    }

    async fn offline_peer(&mut self, event: Option<NativeEvent>) -> Result<()> {
        let event = event.ok_or_else(|| anyhow!("native_peer_stopped"))?;
        if let Some(live) = &mut self.live {
            live.events.collect(event, None).await?;
        }
        Ok(())
    }

    /// true: caller stopped; false: connection lost, attempt the existing resume.
    async fn connected<S>(
        &mut self,
        socket: &mut WebSocketStream<S>,
        join: Command,
        stop: &mut (impl Future<Output = ()> + Unpin),
    ) -> Result<bool>
    where
        S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send,
    {
        let declared_limit = match &join {
            Command::Join { app_forwarding_limit: Some(limit), app_forwarding_seq, .. } => Some((*limit, *app_forwarding_seq)),
            _ => None,
        };
        // Preserve the original initial-command ordering before a split reader
        // can consume a server rejection followed immediately by Close.
        match self.wait_unadmitted(write(socket, &join, None), stop).await? {
            None => return Ok(true),
            Some(Err(error)) if error.is::<SocketError>() => return Ok(false),
            Some(result) => result?,
        }
        let (mut writer, mut reader) = socket.split();
        let capacity = SIGNALING_QUEUE_BYTES / std::mem::size_of::<Incoming>() + 1;
        let (messages, mut incoming) = mpsc::channel(capacity);
        let (ended, end) = watch::channel(None);
        let ingress = self.ingress.clone();
        let reading = async {
            let result = read_budgeted(&mut reader, messages, ingress).await;
            ended.send_replace(Some(Instant::now()));
            if let Err(error) = result {
                // Tungstenite's UTF-8 error can contain bytes from the private message.
                if matches!(
                    error.downcast_ref::<tokio_tungstenite::tungstenite::Error>(),
                    Some(tokio_tungstenite::tungstenite::Error::Utf8(_))
                ) {
                    log::warn!("Native signaling reader stopped: invalid UTF-8 message");
                } else {
                    log::warn!("Native signaling reader stopped: {error}");
                }
            }
            // Sender closure is ordered behind accepted application frames. Keep
            // the reader outcome alive until the business owner retires this turn.
            std::future::pending::<()>().await;
        };
        tokio::select! {
            _ = reading => unreachable!(),
            // Keep the business loop off the caller stack for this connection.
            result = Box::pin(self.connected_messages(&mut writer, &mut incoming, end, stop, declared_limit)) => result,
        }
    }

    async fn connected_messages(
        &mut self,
        socket: &mut Writer<'_>,
        incoming: &mut mpsc::Receiver<Incoming>,
        carrier_end: watch::Receiver<Option<Instant>>,
        stop: &mut (impl Future<Output = ()> + Unpin),
        declared_limit: Option<(Option<u32>, u64)>,
    ) -> Result<bool> {
        enum Step {
            Stop,
            Expired,
            Work(Result<bool>),
        }
        let local_slots = self
            .local_slots
            .get_or_insert_with(|| {
                Arc::new(tokio::sync::Semaphore::new(
                    self.hosting
                        .as_ref()
                        .map_or(1, |h| h.commands.max_capacity()),
                ))
            })
            .clone();
        if let Some(live) = self.live.as_mut() {
            live.room.rooms.connected();
        }
        let mut pending = None;
        let mut welcomed_at = None;
        let mut images = piik_core::wire_images::StateImageDecoder::default();
        loop {
            let step = {
                let work = async {
                    if let Some((event, _budget)) = pending.take() {
                        let welcome = matches!(&event, Event::Welcome { .. });
                        if welcome
                            && declared_limit.is_some_and(|sent| sent != (self.forwarding_limit, self.forwarding_seq))
                        {
                            write(socket, &Command::SetAppForwardingLimit { limit: self.forwarding_limit, seq: self.forwarding_seq }, None).await?;
                        }
                        self.admit(Some(Arc::new(_budget)));
                        self.route_event(event, socket).await?;
                        if welcome {
                            welcomed_at = Some(Instant::now());
                        }
                        self.admit(None);
                        return Ok(true);
                    }
                    let stopped_source = self.stopped_capture();
                    let (peer_events, room_events, screen_copy) = match &mut self.live {
                        Some(live) => (
                            Some(&mut live.events.commands),
                            Some(&mut live.room.rooms.finished),
                            welcomed_at.is_some().then_some(&mut live.screen_copy),
                        ),
                        None => (None, None, None),
                    };
                    tokio::select! {
                        (index, result) = next_snapshot(&mut self.snapshot_jobs) => {
                            self.snapshot_jobs.swap_remove(index).finished(result);
                        },
                        _ = stopped_source => self.reap_stopped_captures().await,
                        Some(done) = recv_optional(room_events) => {self.finish_room(done,Some(socket)).await?;}
                        (request,permit) = async {let permit=local_slots.clone().acquire_owned().await.expect("local work capacity");(next_host_command(&mut self.hosting).await,permit)}, if !self.starting_service => {
                            self.admit(Some(Arc::new(permit)));
                            let request = request.ok_or_else(|| anyhow!("hosting_control_closed"))?;
                            if let (Some(_), Some(live)) = (welcomed_at, self.live.as_mut()) { match request {
                                HostCommand::QuitImpact(result) => { let _ = result.send(self.quit_impact(true)); }
                                HostCommand::LocalEndpoint(result) => {
                                    let _ = result.send(Some(live.session));
                                },
                                HostCommand::RelayCapacity { request, result } => self.relay_capacity(request, result, Some(socket)).await?,
                                HostCommand::RegisterWatchReader { resource_id, reader, result } => {
                                    let registered = live.peers.register_watch_reader(resource_id, reader).await.map(|retired| WatchReaderRegistration { session_id: live.session, retired });
                                    reply_to_request(result, registered)?;
                                },
                                HostCommand::RevokeWatchReader { resource_id } => {
                                    // A closed inbox means the actor already retired its readers.
                                    let _ = live.peers.revoke_watch_reader(resource_id).await;
                                },
                                HostCommand::ClearMedia(result) => self.clear_media(result),
                                HostCommand::Describe(result) => {
                                    let _ = result.send(self.hosting_description());
                                },
                                HostCommand::LocalDiagnostics(result) => {
                                    let (metrics, receive) = oneshot::channel();
                                    if self.send_local_diagnostics(true, Some(receive), result) {
                                        let measured = async {
                                            let live = self.live.as_mut().ok_or_else(|| anyhow!("hosting_unavailable"))?;
                                            live.await_peer(&self.pending_captures, socket, NativePeers::diagnostic_connection_metrics).await
                                        }.await;
                                        match measured {
                                            Err(error) if error.is::<SocketError>() => {
                                                let _ = metrics.send(Err("disconnected".into()));
                                                return Err(error);
                                            }
                                            measured => { let _ = metrics.send(measured.map_err(|error| error.to_string())); }
                                        }
                                    }
                                }
                                HostCommand::ConnectionMetrics { room_id, publication_id, result } => {
                                    let measured = self.connection_metrics(&room_id, publication_id, socket).await;
                                    reply_to_request(result, measured)?;
                                },
                                HostCommand::DeleteRetired { id, creator, result } => {
                                    self.delete_retired_room(id,creator,result)?;
                                }
                                HostCommand::Open(request) => {
                                    self.open_room(RoomInstall::Create(request.room, request.creator_id), request.result)?;
                                }
                                HostCommand::CreateCopy { snapshot, scratch, result } => {
                                    self.open_room(RoomInstall::Copy(snapshot, scratch), result)?;
                                }
                                HostCommand::Snapshot(request) => self.snapshot_room(request).await,
                                HostCommand::Restore(request) => self.restore_room(request).await?,
                                HostCommand::PrepareCapture(request) => self.prepare_capture(request, socket).await?,
                                HostCommand::PrepareExternal(request) => self.prepare_external(request, socket).await?,
                                HostCommand::AuthorizeInput { publication_id, room_id, result } => self.authorize_input(publication_id, room_id, result, socket).await?,
                                HostCommand::CommitCapture(request) => self.commit_capture(request, socket).await?,
                                HostCommand::TransferSource(request) => self.transfer_source(request, socket).await?,
                                HostCommand::EditCapture(request) => self.edit_capture(request, socket).await?,
                                HostCommand::PublishCaptureSettings(request) => self.publish_capture_settings(request, socket).await?,
                            } } else { request.unavailable(self).await?; }
                            self.admit(None);
                        },
                        (pending, answer) = next_screen_copy(screen_copy) => {
                            if let Some(live) = &mut self.live {
                                let budget = &mut live.forwarding_budget;
                                let resolved = match (pending, answer) {
                                    (ScreenCheck::Candidate(check), ScreenAnswer::Measured(fits)) => budget.resolve_screen_copy(check, fits),
                                    (ScreenCheck::Candidate(check), ScreenAnswer::NeedsReference(cost)) => budget.resolve_screen_copy_without_reference(check, Some(cost)),
                                    (ScreenCheck::Candidate(check), ScreenAnswer::Unavailable) if check.check_id.is_none() => budget.resolve_screen_copy(check, false),
                                    (ScreenCheck::Candidate(check), ScreenAnswer::Unavailable) => budget.resolve_screen_copy_without_reference(check, None),
                                    (ScreenCheck::Reference(check), answer) => budget.resolve_screen_reference(check, match answer {
                                        ScreenAnswer::Measured(fits) => Some(fits),
                                        _ => None,
                                    }),
                                };
                                if resolved {
                                    let snapshot = live.room.snapshot.borrow().clone();
                                    if let Some(state) = snapshot {
                                        let local_app = live.relay_capacity(self.forwarding_limit, self.forwarding_seq, self.min_valid_seq).local_forwarding();
                                        live.apply_forwarding(
                                            state,
                                            &local_app,
                                            &self.pending_captures,
                                            socket,
                                        )
                                        .await?;
                                    }
                                }
                            }
                        },
                        command = next_peer_event(peer_events) => {
                            if welcomed_at.is_none() { self.offline_peer(command).await?; return Ok(true); }
                            let command = command.ok_or_else(|| anyhow!("native_peer_stopped"))?;
                            if let Some(live) = &mut self.live {
                                live.events.process(command, &live.room, &live.peers, &self.pending_captures, socket).await?;
                            }
                        },
                        message = incoming.recv() => {
                            match message {
                                Some(Incoming { text, _budget }) => {
                                    let event = images.decode(&text).map_err(anyhow::Error::msg)?;
                                    match &event {
                                        Event::Welcome { .. } => {
                                            self.starting_service = false;
                                        }
                                        Event::IncompatibleVersion { version } => {
                                            let (code, update) = if version.major > PRODUCT_VERSION.major {
                                                ("app-update", "Update the App")
                                            } else {
                                                ("domain_update_required", "Ask the channel administrator to update the Piik App or Server that hosts this channel.")
                                            };
                                            return Err(anyhow!("{update} (App {}.{}, Server {}.{})",
                                                PRODUCT_VERSION.major, PRODUCT_VERSION.minor, version.major, version.minor)
                                                .context(code));
                                        }
                                        Event::Error { code, .. } if welcomed_at.is_none() => {
                                            bail!("admission failed: {code}");
                                        }
                                        _ => {}
                                    }
                                    pending = Some((event, _budget));
                                },
                                _ => return Ok(false),
                            }
                        },
                    }
                    Ok(true)
                };
                tokio::select! {
                    biased;
                    _ = &mut *stop => Step::Stop,
                    _ = carrier_drain_deadline(carrier_end.clone()) => Step::Expired,
                    result = work => Step::Work(result),
                }
            };
            if !matches!(&step, Step::Work(Ok(true)))
                && stable_signaling(welcomed_at, (*carrier_end.borrow()).unwrap_or_else(Instant::now))
            {
                self.signaling_retry = Duration::from_secs(1);
            }
            match step {
                Step::Stop => return Ok(true),
                Step::Expired => return Ok(false),
                Step::Work(Ok(false)) => return Ok(false),
                Step::Work(Err(error)) => {
                    if error.is::<SocketError>() {
                        return Ok(false);
                    }
                    return Err(error);
                }
                Step::Work(Ok(true)) => {}
            }
        }
    }

    async fn relay_capacity(
        &mut self,
        request: RelayCapacityRequest,
        result: oneshot::Sender<Result<RelayCapacityState, String>>,
        socket: Option<&mut Writer<'_>>,
    ) -> Result<()> {
        if result.is_closed() {
            return Ok(());
        }
        let response = async {
            anyhow::ensure!(!matches!(request, RelayCapacityRequest::Unknown), "unsupported");
            let live = self
                .live
                .as_ref()
                .ok_or_else(|| anyhow!("hosting_unavailable"))?;
            let session_id = live.session;
            if let RelayCapacityRequest::Set {
                session_id: expected,
                capacity,
            } = request
            {
                anyhow::ensure!(expected == session_id, "app_context_changed");
                let hosting = self
                    .hosting
                    .as_ref()
                    .ok_or_else(|| anyhow!("hosting_unavailable"))?;
                // tempfile passes both paths directly to Win32 when publishing.
                (|| -> Result<()> {
                    let directory = std::fs::canonicalize(&hosting.directory)?;
                    let file = tempfile::NamedTempFile::new_in(&directory)
                        .map_err(crate::hosted_room::without_temp_path)?;
                    serde_json::to_writer(file.as_file(), &capacity)?;
                    file.persist(directory.join("forwarding-limit.json")).map_err(|failure| failure.error)?;
                    Ok(())
                })().map_err(|error| file_failure("save-forwarding-limit", error))?;
                self.set_forwarding_limit(capacity, socket).await?;
            }
            self.relay_capacity_state()
                .ok_or_else(|| anyhow!("hosting_unavailable"))
        }
        .await;
        reply_to_request(result, response)
    }
    async fn connection_metrics(
        &mut self,
        room_id: &str,
        publication_id: Option<Uuid>,
        socket: &mut Writer<'_>,
    ) -> Result<NativeConnectionMetrics> {
        let live = self
            .live
            .as_mut()
            .ok_or_else(|| anyhow!("hosting_unavailable"))?;
        let binding = |state: &Snapshot| -> Result<Uuid> {
            let binding =
                capture_binding(state, room_id).ok_or_else(|| anyhow!("room_unavailable"))?;
            if publication_id.is_some_and(|id| {
                !state.publications.iter().any(|publication| {
                    publication.id == id
                        && publication.room_id == room_id
                        && publication.kind == Kind::Screen
                })
            }) {
                bail!("publication_unavailable");
            }
            Ok(binding)
        };
        let binding_id = binding(
            live.room
                .snapshot
                .borrow()
                .as_ref()
                .ok_or_else(|| anyhow!("hosting_unavailable"))?,
        )?;
        let mut connections = live.await_peer(&self.pending_captures, socket, |peers| {
            peers.connection_metrics(room_id.into(), publication_id)
        }).await?;
        let snapshot = live.room.snapshot.borrow();
        let state = snapshot
            .as_ref()
            .ok_or_else(|| anyhow!("hosting_unavailable"))?;
        if binding(state)? != binding_id {
            bail!("room_context_changed");
        }
        connections.retain_mut(|connection| {
            let Some(pair) = state
                .pairs
                .iter()
                .find(|pair| pair.id == connection.pair_id && pair.peer_id == connection.peer_id)
            else {
                return false;
            };
            connection.streams.retain(|stream| {
                let flows = if stream.direction == "send" {
                    &pair.outgoing
                } else {
                    &pair.incoming
                };
                flows.iter().any(|flow| {
                    flow.id == stream.flow_id
                        && flow.publication_id == stream.publication_id
                        && flow.selected == stream.selected
                }) && state.publications.iter().any(|publication| {
                    publication.id == stream.publication_id && publication.room_id == room_id
                })
            });
            !connection.streams.is_empty()
                || (publication_id.is_none() && pair.rooms.iter().any(|id| id == room_id))
        });
        Ok(NativeConnectionMetrics {
            session_id: live.session,
            binding_id,
            connections,
        })
    }
    async fn route_event(&mut self, event: Event, socket: &mut Writer<'_>) -> Result<()> {
        self.apply_event(event, socket).await?;
        self.settle_hosting();
        Ok(())
    }
    async fn reply(
        &mut self,
        request_id: String,
        scope: Option<&str>,
        result: ReplyResult,
        socket: &mut Writer<'_>,
    ) -> Result<()> {
        if let Some(live) = &mut self.live {
            live.forwarding_budget.capacity_reply(&request_id);
        }
        if let Some(request) = self.pending_captures.get(&request_id) {
            if scope.is_some_and(|room| room != request.room_id()) {
                return Ok(());
            }
            let request = self.pending_captures.remove(&request_id).unwrap();
            if scope.is_none() && matches!(result, ReplyResult::Done) {
                request.fail("invalid_capture_reply".into());
                return Ok(());
            }
            match (request, result) {
                #[cfg(feature = "capture")]
                (PendingCapture::Restore { producer, publication, step, .. }, result) => {
                    match result {
                        ReplyResult::Done => match step {
                            RestoreCaptureStep::Enter => self.retained.entered(producer),
                            RestoreCaptureStep::Publish => self.retained.confirmed(producer),
                            RestoreCaptureStep::Configure => {}
                        },
                        ReplyResult::Error { code } if code == "room_host_offline" => {
                            return Ok(());
                        }
                        ReplyResult::Error { .. } => self.retained.stop(producer),
                        _ => {
                            return Ok(());
                        }
                    }
                    self.restore_captures(socket).await?;
                    if let Some(live) = &mut self.live {
                        live.room.retire_orphan_publications(
                            Some(publication), &mut live.events, &live.peers,
                            &self.pending_captures, socket,
                        ).await?;
                    }
                }
                (PendingCapture::Prepare(request), ReplyResult::Done) => {
                    self.prepare_source(request, socket).await?
                }
                (PendingCapture::External(request), ReplyResult::Done) => {
                    self.prepare_external_source(request, socket).await?
                }
                (
                    PendingCapture::Authorize {
                        publication_id,
                        room_id,
                        result,
                    },
                    ReplyResult::Done,
                ) => {
                    let authority =
                        self.live
                            .as_ref()
                            .and_then(|live| {
                                let binding_id = live.room.capture_binding(&room_id)?;
                                Some(InputAuthority {
                                    scope: CaptureScope {
                                        publication_id,
                                        room_id,
                                        binding_id,
                                    },
                                    snapshot: live.room.snapshot.subscribe(),
                                })
                            })
                            .ok_or_else(|| "room_unavailable".to_string());
                    let _ = result.send(authority);
                }
                (PendingCapture::Commit(request), ReplyResult::Done) => {
                    self.finish_capture(request, socket).await?
                }
                (PendingCapture::RoomCommand { result, .. }, ReplyResult::Done) => {
                    let _ = result.send(Ok(()));
                }
                (request, ReplyResult::Error { code }) => request.fail(code),
                (request, ReplyResult::Unknown) => request.fail("unknown_outcome".into()),
                (request, _) => request.fail("invalid_capture_reply".into()),
            }
            return Ok(());
        }
        let opening_id = self.opening.iter().find_map(|(room, opening)| {
            (opening.request_id == request_id).then(|| room.clone())
        });
        if scope.is_some_and(|room| room != opening_id.as_ref().unwrap_or(&request_id)) {
            return Ok(());
        }
        if let ReplyResult::Error { code } = result {
            if let Some(id) = &opening_id {
                match &self.opening[id].work {
                    OpeningWork::Register {
                        unpublished_copy: true,
                        ..
                    } => {
                        let OpeningWork::Register { replies, .. } =
                            self.opening.remove(id).unwrap().work
                        else {
                            unreachable!()
                        };
                        let rooms = &mut self.live.as_mut().unwrap().room.rooms;
                        let rejected = code.clone();
                        let target = id.clone();
                        if rooms.contains_key(id) {
                            rooms.post(id, true, true, move |host| {
                                let path = host.as_ref().map(|h| h.snapshot_source().0);
                                if let Some(room) = host.take() {
                                    if let Err(error) = room.discard_unpublished() {
                                        log::warn!("Native copy cleanup failed: {error}");
                                    }
                                }
                                Ok(Box::new(move |s, _| {
                                    if let Some(path) = path {
                                        s.files.retain(|file| file.path != path);
                                    }
                                    for reply in replies {
                                        let _ = reply.result.take().send(Err(OpenRoomError::Operation(rejected.clone())));
                                    }
                                    Ok(vec![])
                                }))
                            })?;
                            rooms.remove(&target);
                        } else {
                            for reply in replies {
                                let _ = reply.result.take().send(Err(OpenRoomError::Operation(rejected.clone())));
                            }
                        }
                        return Ok(());
                    }
                    OpeningWork::Register { .. } => {}
                    _ => {
                        self.opening.remove(id).unwrap().fail(&code);
                        return Ok(());
                    }
                }
            }
            let id = opening_id.as_ref().unwrap_or(&request_id);
            if self.live.as_ref().is_some_and(|live| live.room.rooms.contains_key(id)) {
                if self.hosting.is_none()
                    && !matches!(code.as_str(), "room_not_in_domain" | "room_creation_restricted" | "room_already_hosted" | "room_installation_mismatch")
                {
                    bail!("room registration failed: {code}");
                }
                log::warn!(target: "piik.app", "Storage register-room failed: room={id} code={code}");
                let live = self.live.as_mut().unwrap();
                live.room.rooms.remove(id);
                if code == "room_installation_mismatch" {
                    live.room_open_failures.insert(id.clone(), NativeRoomOpenReason::InstallationMismatch);
                }
                // A rejected registration leaves the saved copy with this host.
                self.files.retain(|file| &file.id != id || !file.bootstrap);
                if let Some(opening) = self.opening.remove(id) {
                    opening.fail(&code);
                }
                return Ok(());
            }
            log::warn!("Channel error: {code}");
            return Ok(());
        }
        let Some(room_id) = opening_id else { return Ok(()) };
        let opening = self.opening.remove(&room_id).unwrap();
        match (result, opening) {
            (ReplyResult::RoomCreated { room }, OpeningRoom { work: OpeningWork::Create(mut file), .. }) => {
                let policy = room
                    .new_policy(None, None, None)
                    .map_err(anyhow::Error::msg)?;
                let Some(live) = self.live.as_mut() else {
                    return Ok(());
                };
                file.id = room.id.clone();
                live.room.rooms.reserve(&room.id, policy.creator_id);
                let id = room.id.clone();
                live.room.rooms.post(&id, true, false, move |host| {
                    let result = HostedRoom::create(&file.path, policy);
                    Ok(match result {
                        Ok(opened) => {
                            let installation = opened.installation();
                            *host = Some(opened);
                            Box::new(move |s: &mut Session, ctx: room_owner::Delivery| {
                                s.installed_file(&room.id, file.path, &room, ctx.current);
                                Ok(vec![(
                                    Command::HostRegister {
                                        installation,
                                        room: room.clone(),
                                        resume_binding: None,
                                    },
                                    Some(room.id),
                                )])
                            }) as Finish
                        }
                        Err(error) => {
                            log::warn!("Native room {} installation failed: {error}", room.id);
                            Box::new(move |s: &mut Session, ctx: room_owner::Delivery| {
                                if ctx.current {
                                    s.live.as_mut().unwrap().room.rooms.remove(&room.id);
                                }
                                Ok(vec![])
                            })
                        }
                    })
                })?;
            }
            (ReplyResult::Done, OpeningRoom { work: OpeningWork::Register { replies, .. }, .. }) => {
                let Some(live) = self
                    .live
                    .as_mut()
                    .filter(|l| l.room.rooms.contains_key(&room_id))
                else {
                    return Ok(());
                };
                // This reply owns exactly these callers from this point on. A retired or
                // rejected mailbox drops their LocalAnswers with their original error.
                live.room.rooms.post(&room_id, true, false, move |host| {
                    let summary = host
                        .as_ref()
                        .filter(|h| h.binding().is_some())
                        .map(HostedRoom::summary);
                    Ok(Box::new(move |_, delivery| {
                        if delivery.current {
                            for reply in replies {
                                reply.finish(
                                    summary
                                        .clone()
                                        .ok_or_else(|| "room_unavailable".into()),
                                );
                            }
                        }
                        Ok(vec![])
                    }))
                })?;
            }
            (ReplyResult::Done, OpeningRoom { work: OpeningWork::AcceptRestore { summary, installation, previous, reply }, .. }) => {
                let reply = OpeningReply::new(reply._local, reply.result.take(), Some("room_restored_connection_failed"));
                for (command, id) in self.register_room(summary, installation, previous, false, reply) {
                    write(socket, &command, id.as_deref()).await?;
                }
            }
            (ReplyResult::Done, OpeningRoom { work: OpeningWork::AdmitRestore(request, local, _), .. }) => {
                self.install_room_backup(request, local).await?
            }
            (unexpected, opening) => {
                let code = match (&opening.work, unexpected) {
                    (OpeningWork::Register { .. } | OpeningWork::Create(_), _) => "room_creation_unconfirmed",
                    (_, ReplyResult::Unknown) => "unknown_outcome",
                    _ => "invalid_response",
                };
                opening.fail(code);
            }
        }
        Ok(())
    }
    async fn apply_event(&mut self, event: Event, socket: &mut Writer<'_>) -> Result<()> {
        match event {
            Event::Welcome {
                credential,
                session_id,
                connection_id,
                state,
                ..
            } => {
                let user = state
                    .sessions
                    .iter()
                    .find(|session| session.id == session_id)
                    .ok_or_else(|| anyhow!("welcome omitted current session"))?
                    .user_id;
                let hosting_mode = state.channel.hosting_mode;
                let service_hosts_room =
                    service_hosts_rooms(self.service_admission.is_some(), &state);
                if self
                    .hosting
                    .as_ref()
                    .is_some_and(|hosting| hosting.identity != (state.channel.id, user))
                {
                    bail!("owner_mismatch");
                }
                let resumed = self
                    .live
                    .as_ref()
                    .is_some_and(|live| live.session == session_id);
                if !resumed {
                    self.release_network().await?;
                }
                let owned = self
                    .live
                    .as_ref()
                    .into_iter()
                    .flat_map(|l| l.room.rooms.iter())
                    .filter_map(|(id, slot)| slot.source.clone().map(|path| (path, id.clone())))
                    .collect();
                let directory = self.hosting.as_ref().map(|h| h.directory.clone());
                let files = self.files.clone();
                self.room_discovery = Some(tokio::task::spawn_blocking(move || {
                    welcome_files(files, directory, owned, resumed)
                }));
                let discovered = self.room_discovery.as_mut().unwrap().await;
                self.room_discovery = None;
                let WelcomeFiles {
                    candidates,
                    ambiguous,
                } = discovered??;
                self.config.credential = Some(credential);
                let mut creating = Vec::new();
                if !resumed {
                    self.files.clear();
                    let mut rooms = Rooms::from(BTreeMap::new());
                    rooms.admission = self.turn.clone();
                    let room_open_failures = BTreeMap::new();
                    for (file, creator) in candidates {
                        let initial = match creator {
                            Some(creator) => {
                                if ambiguous.contains(&file.id) {
                                    continue;
                                }
                                if !file.bootstrap
                                    && !state.channel.rooms.iter().any(|room| room.id == file.id)
                                    && !(self.service_admission.is_some()
                                        && state.channel.managed_room_ids.contains(&file.id))
                                {
                                    self.files.push(file);
                                    continue;
                                }
                                if !service_hosts_room && creator != user {
                                    log::warn!(target: "piik.app", "{}", serde_json::json!({"component":"storage","operation":"discover-room","roomId":file.id,"outcome":"failed","code":"owner_mismatch"}));
                                    continue;
                                }
                                (creator, None)
                            }
                            None if !file.name.is_empty() && !ambiguous.contains(&file.id) => {
                                let policy = match RoomState::new(
                                    file.id.clone(),
                                    file.name.clone(),
                                    Default::default(),
                                    user,
                                    RoomAccess::Public,
                                    false,
                                    None,
                                ) {
                                    Ok(policy) => policy,
                                    Err(error) => {
                                        log::warn!(target: "piik.app", "{}", serde_json::json!({"component":"storage","operation":"create-room","roomId":file.id,"outcome":"failed","code":error}));
                                        continue;
                                    }
                                };
                                if !file.bootstrap {
                                    let request_id = Uuid::new_v4().to_string();
                                    creating.push((
                                        request_id.clone(),
                                        RoomSummary::from_policy(&policy).creation_settings(),
                                    ));
                                    self.opening.insert(
                                        file.id.clone(),
                                        OpeningRoom {
                                            request_id,
                                            work: OpeningWork::Create(file),
                                        },
                                    );
                                    continue;
                                }
                                (policy.creator_id, Some(policy))
                            }
                            None => continue,
                        };
                        let (creator, policy) = initial;
                        if rooms.contains_key(&file.id) {
                            bail!("duplicate room id")
                        }
                        rooms.reserve(&file.id, creator);
                        let path = file.path.clone();
                        let id = file.id.clone();
                        rooms.post(&file.id, true, false, move |slot| {
                            let opened = match policy {
                                Some(policy) => HostedRoom::create(&path, policy),
                                None => HostedRoom::open(&path, &id, creator),
                            };
                            let summary = opened.as_ref().map(HostedRoom::summary);
                            match summary {
                                Ok(summary) => {
                                    *slot = Some(opened.unwrap());
                                    Ok(Box::new(move |s, ctx| {
                                        s.installed_file(&id, path, &summary, ctx.current);
                                        Ok(vec![])
                                    }))
                                }
                                Err(error) => {
                                    let in_use = error.is::<RoomStorageInUse>();
                                    log::warn!("Native room {id} unavailable: {error}");
                                    Ok(Box::new(move |s, ctx| {
                                        let live = s.live.as_mut().unwrap();
                                        if ctx.current {
                                            live.room.rooms.remove(&id);
                                        }
                                        s.files.retain(|f| f.path != path);
                                        if ctx.current && in_use && s.hosting.is_some() {
                                            live.room_open_failures
                                                .insert(id, NativeRoomOpenReason::InUse);
                                        }
                                        Ok(vec![])
                                    }))
                                }
                            }
                        })?;
                        self.files.push(file);
                    }
                    let ice = state
                        .ice_servers
                        .iter()
                        .cloned()
                        .map(ice_server)
                        .collect::<Result<Vec<_>, _>>()?;
                    let (commands, receiver) = mpsc::channel(64);
                    let snapshot = watch::channel(None).0;
                    let peers = NativePeers::for_session(
                        session_id,
                        ice,
                        commands,
                        snapshot.subscribe(),
                        self.hosting
                            .as_ref()
                            .and_then(|hosting| hosting.desktop.clone()),
                        self.config.server_udp.clone(),
                        #[cfg(feature = "capture")]
                        Some(self.retained.clone()),
                    );
                    if let Some(updates) = self.hosting.as_ref().and_then(|h| h.preparation.clone()) {
                        peers.observe_preparation(updates).await?;
                    }
                    self.live = Some(Live {
                        screen_copy: None,
                        room_open_failures,
                        forwarding_budget: piik_core::forwarding::ForwardingBudget::new(self.service_admission.is_some()),
                        local_retained: None,
                        confirmed_retained: None,
                        session: session_id,
                        room: RoomTurns {
                            retained_forwarding: None,
                            rooms,
                            local: session_id,
                            snapshot,
                        },
                        peers,
                        events: PeerEvents::new(receiver),
                    });
                } else {
                    self.files = candidates.into_iter().map(|(file, _)| file).collect();
                }
                let mut retired = BTreeSet::new();
                if let Some(live) = &mut self.live {
                    live.room_open_failures.retain(|_, reason| *reason != NativeRoomOpenReason::Ambiguous);
                    for id in ambiguous {
                        live.room_open_failures.insert(id.clone(), NativeRoomOpenReason::Ambiguous);
                        if let Some(binding) = live.room.rooms.remove(&id).and_then(|room| room.binding()) {
                            retired.insert((id, binding));
                        }
                    }
                    live.forwarding_budget.reconnected();
                    live.room.retained_forwarding = None;
                }
                self.admit(self.turn.clone());
                if let Some(live) = &mut self.live { live.events.update_presence(&state); }
                if resumed {
                    // Replay current input presence on the resumed signaling socket.
                    let live = self.live.as_mut().unwrap();
                    live.await_peer(&self.pending_captures, socket, |peers| peers.resumed()).await?;
                }
                self.state(state, socket, retired).await?;
                if let Some(admission) = &self.service_admission {
                    let (ack, registered) = oneshot::channel();
                    admission
                        .send((
                            piik_core::host::ServiceEndpoint {
                                session_id,
                                connection_id,
                            },
                            ack,
                        ))
                        .await
                        .map_err(|_| anyhow!("service_registration_closed"))?;
                    registered
                        .await
                        .map_err(|_| anyhow!("service_registration_closed"))?;
                }
                if resumed {
                    let live = self.live.as_mut().unwrap();
                    live.resync(&self.pending_captures, socket).await?;
                }
                // The caller may have gone away while disconnected. Only uncommitted
                // restores can be abandoned before replaying admission.
                self.discard_cancelled_restores();
                let rooms = &mut self.live.as_mut().unwrap().room.rooms;
                for id in rooms.keys().cloned().collect::<Vec<_>>() {
                    let request = self
                        .opening
                        .get(&id)
                        .map_or_else(|| id.clone(), |o| o.request_id.clone());
                    rooms.post(&id, false, false, move |host| {
                        let mut writes = Vec::new();
                        if let Some(host) = host {
                            writes.push((
                                Command::HostRegister {
                                    installation: host.installation(),
                                    room: host.summary(),
                                    resume_binding: host.binding(),
                                },
                                Some(request),
                            ));
                        }
                        Ok(Box::new(move |_, _| Ok(writes)))
                    })?;
                }
                for (request_id, room) in creating {
                    write(
                        socket,
                        &Command::CreateRoom {
                            room,
                            hosting_mode: Some(hosting_mode),
                            has_password: false,
                            picture: None,
                            password: None,
                            allow_service_relay: None,
                        },
                        Some(&request_id),
                    )
                    .await?;
                }
                let restoring: Vec<_> = self
                    .opening
                    .values()
                    .filter_map(|opening| match &opening.work {
                        OpeningWork::AdmitRestore(_, _, summary) => Some((
                            opening.request_id.clone(),
                            summary.clone(),
                        )),
                        _ => None,
                    })
                    .collect();
                for (request_id, room) in restoring {
                    write(socket, &Command::AdmitRoom { room }, Some(&request_id)).await?;
                }
                log::info!(
                    "Native session admitted ({})",
                    if resumed { "resumed" } else { "new" }
                );
            }
            Event::State { state } => {
                if let Some(live) = &mut self.live { live.events.update_presence(&state); }
                self.state(state, socket, BTreeSet::new()).await?;
                if let Some(live) = &mut self.live {
                    if live.events.ready() {
                        live.replay_ice(&self.pending_captures, socket, false).await?;
                    }
                }
            }
            Event::InputState { registrations, rerouting } => {
                if let Some(live) = &mut self.live {
                    live.await_peer(&self.pending_captures, socket, |peers| {
                        peers.input_registrations(registrations, rerouting)
                    }).await?;
                }
            }
            Event::HostBound {
                room_id,
                binding_id,
            } => {
                if self
                    .opening
                    .get(&room_id)
                    .is_some_and(|opening| matches!(opening.work, OpeningWork::Register { previous_binding: Some(previous), .. } if previous == binding_id))
                {
                    return Ok(());
                }
                if let Some(live) = self.live.as_mut() {
                    if !live.room.rooms.contains_key(&room_id) {
                        return Ok(());
                    }
                    if let Some(OpeningRoom {
                        work:
                            OpeningWork::Register {
                                unpublished_copy, ..
                            },
                        ..
                    }) = self.opening.get_mut(&room_id)
                    {
                        *unpublished_copy = false;
                    }
                    let id = room_id.clone();
                    live.room.rooms.post(&room_id, false, false, move |host| {
                        let failed = host
                            .as_mut()
                            .is_some_and(|room| room.bind(binding_id).is_err());
                        Ok(Box::new(move |session, current| {
                            if !current.connected {
                                return Ok(vec![]);
                            }
                            let mut writes = vec![];
                            if failed {
                                session.live.as_mut().unwrap().room.rooms.remove(&id);
                                writes.push((
                                    Command::HostStop {
                                        room_id: id,
                                        binding_id,
                                    },
                                    None,
                                ));
                            }
                            Ok(writes)
                        }))
                    })?;
                }
            }
            Event::Reply { request_id, room_id, result } => {
                self.reply(request_id, room_id.as_deref(), result, socket).await?;
            }
            Event::Conversation { packet } => {
                if let Some(live) = self.live.as_mut() {
                    let (addr, fanout) = match live.room.conversation_context(&packet) {
                        Ok(context) => context,
                        Err(e) => {
                            log::warn!("Native conversation unavailable: {e}");
                            return Ok(());
                        }
                    };
                    let id = addr.room_id.clone();
                    if !live.room.rooms.contains_key(&id) {
                        return Ok(());
                    }

                    let local = live.session;
                    live.room.rooms.post(&id, false, false, move |host| {
                        let commands = host
                            .as_mut()
                            .map(|host| {
                                RoomTurns::dispatch_packet(host, local, packet, addr, fanout)
                            })
                            .transpose();
                        let commands = match commands {
                            Ok(commands) => commands.unwrap_or_default(),
                            Err(e) => {
                                log::warn!("Native conversation unavailable: {e}");
                                vec![]
                            }
                        };
                        Ok(Box::new(move |_, _| {
                            Ok(commands.into_iter().map(|c| (c, None)).collect())
                        }))
                    })?;
                }
            }
            Event::HostInput { room_id, input } => {
                if let Some(live) = self.live.as_mut() {
                    if input.host_session_id != live.session
                        || !live.room.rooms.contains_key(&room_id)
                    {
                        return Ok(());
                    }
                    let id = room_id.clone();
                    live.room.rooms.post(&room_id, false, false, move |host| {
                        let Some(room) = host
                            .as_mut()
                            .filter(|r| r.binding() == Some(input.binding_id))
                        else {
                            return Ok(Box::new(|_, _| Ok(vec![])));
                        };
                        if let Some(command) = input.unsupported_rejection(&id) {
                            return Ok(Box::new(move |_, _| Ok(vec![(command, None)])));
                        }
                        let path = room.snapshot_source().0;
                        let output = room.dispatch(input).map_err(anyhow::Error::msg)?;
                        let deleted = output.reply.as_ref().is_some_and(|r| {
                            matches!(r.result, RoomResult::Deleted { data_removed: true })
                        });
                        if deleted {
                            *host = None;
                        }
                        Ok(Box::new(move |s, ctx| {
                            if deleted {
                                s.files.retain(|f| f.path != path);
                                if ctx.current {
                                    s.live.as_mut().unwrap().room.rooms.remove(&id);
                                }
                            }
                            Ok(vec![(
                                Command::HostOutput {
                                    room_id: id,
                                    output,
                                },
                                None,
                            )])
                        }))
                    })?;
                }
            }
            Event::Signal { pair_id, payload } => {
                if let Some(live) = &mut self.live {
                    if live.events.pairs.contains(&pair_id) {
                        let resumed = payload.resync == Some(true) && live.events.offline.remove(&pair_id);
                        live.await_peer(&self.pending_captures, socket, |peers| {
                            peers.signal(pair_id, payload)
                        }).await?;
                        if resumed && live.events.ready() {
                            live.replay_ice(&self.pending_captures, socket, false).await?;
                        }
                    }
                }
            }
            Event::Error { code, .. } => log::warn!("Channel error: {code}"),
            _ => {}
        }
        Ok(())
    }

    async fn prepare_capture(
        &mut self,
        request: PrepareCapture,
        socket: &mut Writer<'_>,
    ) -> Result<()> {
        if request.result.is_closed() {
            return Ok(());
        }
        if let Err(error) = request.options.encoding_execution.validate(request.options.codec_mode) {
            let _ = request.result.send(Err(error.to_string()));
            return Ok(());
        }
        if !cfg!(feature = "capture") {
            let _ = request.result.send(Err("capture_unavailable".into()));
            return Ok(());
        }
        if self.live.is_none() {
            let _ = request.result.send(Err("room_unavailable".into()));
            return Ok(());
        }
        let command = Command::EnterRoom {
            room_id: request.room_id.clone(),
            password: None,
            invite_key: None,
        };
        let id = Uuid::new_v4().to_string();
        self.pending_captures
            .insert(id.clone(), PendingCapture::Prepare(request));
        // The room host confirms access and projects this endpoint before replying.
        write(socket, &command, Some(&id)).await
    }

    async fn authorize_input(
        &mut self,
        publication_id: Uuid,
        room_id: String,
        result: oneshot::Sender<Result<InputAuthority, String>>,
        socket: &mut Writer<'_>,
    ) -> Result<()> {
        if result.is_closed() {
            return Ok(());
        }
        if self.live.is_none() {
            let _ = result.send(Err("external_input_unavailable".into()));
            return Ok(());
        }
        let command = Command::EnterRoom {
            room_id: room_id.clone(),
            password: None,
            invite_key: None,
        };
        let id = Uuid::new_v4().to_string();
        self.pending_captures.insert(
            id.clone(),
            PendingCapture::Authorize {
                publication_id,
                room_id,
                result,
            },
        );
        write(socket, &command, Some(&id)).await
    }

    async fn prepare_external(
        &mut self,
        request: PrepareExternal,
        socket: &mut Writer<'_>,
    ) -> Result<()> {
        if request.result.is_closed() {
            return Ok(());
        }
        if !crate::peer::supports_external_input() || self.live.is_none() {
            let _ = request
                .result
                .send(Err("external_input_unavailable".into()));
            return Ok(());
        }
        let command = Command::EnterRoom {
            room_id: request.room_id.clone(),
            password: None,
            invite_key: None,
        };
        let id = Uuid::new_v4().to_string();
        self.pending_captures
            .insert(id.clone(), PendingCapture::External(request));
        write(socket, &command, Some(&id)).await
    }

    async fn prepare_external_source(
        &mut self,
        request: PrepareExternal,
        socket: &mut Writer<'_>,
    ) -> Result<()> {
        if request.result.is_closed() {
            return Ok(());
        }
        let binding_id = self.live.as_ref().and_then(|live| live.room.capture_binding(&request.room_id));
        let Some(binding_id) = binding_id else {
            let _ = request.result.send(Err("room_unavailable".into()));
            return Ok(());
        };
        let live = self.live.as_mut().unwrap();
        let result = live.await_peer(&self.pending_captures, socket, |peers| {
            peers.prepare_external(
                CaptureScope {
                    publication_id: request.publication_id,
                    room_id: request.room_id,
                    binding_id,
                },
                request.replaces,
                request.offer,
            )
        }).await;
        reply_to_request(request.result, result)
    }

    async fn prepare_source(
        &mut self,
        request: PrepareCapture,
        socket: &mut Writer<'_>,
    ) -> Result<()> {
        if request.result.is_closed() {
            return Ok(());
        }
        let binding_id = self.live.as_ref().and_then(|live| live.room.capture_binding(&request.room_id));
        let Some(binding_id) = binding_id else {
            let _ = request.result.send(Err("room_unavailable".into()));
            return Ok(());
        };
        let live = self.live.as_mut().unwrap();
        let result = live.await_peer(&self.pending_captures, socket, |peers| {
            peers.prepare_capture(
                CaptureScope {
                    publication_id: request.publication_id,
                    room_id: request.room_id,
                    binding_id,
                },
                request.replaces,
                request.options,
            )
        }).await;
        reply_to_request(request.result, result)
    }

    async fn commit_capture(
        &mut self,
        request: CommitCapture,
        socket: &mut Writer<'_>,
    ) -> Result<()> {
        if request.result.is_closed() {
            return Ok(());
        }
        let Some(live) = self.live.as_mut() else {
            let _ = request.result.send(Err("hosting_unavailable".into()));
            return Ok(());
        };
        if live.room.capture_binding(&request.scope.room_id) != Some(request.scope.binding_id) {
            let _ = request.result.send(Err("room_unavailable".into()));
            return Ok(());
        }
        let current = live.await_peer(&self.pending_captures, socket, |peers| {
            peers.capture_current(request.capture_id, false)
        }).await?;
        if !current {
            let _ = request.result.send(Err("capture_unavailable".into()));
            return Ok(());
        }
        if request.retaining {
            return self.finish_capture(request, socket).await;
        }
        // The room acknowledgement orders the local commit after authority, even
        // when Browser transfer and App control arrive over different sockets.
        let command = if request.replacing {
            Command::TransferSource {
                publication_id: request.scope.publication_id,
                to_session_id: live.session,
            }
        } else {
            Command::Publish {
                publication: PublicationInput {
                    previous_id: None,
                    source: Some(Default::default()),
                    id: request.scope.publication_id,
                    room_id: request.scope.room_id.clone(),
                    kind: Kind::Screen,
                    video_settings: request.video_settings,
                },
            }
        };
        let id = Uuid::new_v4().to_string();
        self.pending_captures
            .insert(id.clone(), PendingCapture::Commit(request));
        write(socket, &command, Some(&id)).await
    }

    async fn transfer_source(
        &mut self,
        request: TransferSource,
        socket: &mut Writer<'_>,
    ) -> Result<()> {
        if request.result.is_closed() {
            return Ok(());
        }
        let Some(live) = self.live.as_mut() else {
            let _ = request.result.send(Err("hosting_unavailable".into()));
            return Ok(());
        };
        let current = live.await_peer(&self.pending_captures, socket, |peers| {
            peers.capture_current(request.capture_id, true)
        }).await?;
        if !current {
            let _ = request.result.send(Err("capture_unavailable".into()));
            return Ok(());
        }
        let command = Command::TransferSource {
            publication_id: request.scope.publication_id,
            to_session_id: request.to_session_id,
        };
        self.send_capture_command(request.scope, request.result, command, socket)
            .await
    }

    async fn edit_capture(&mut self, request: EditCapture, socket: &mut Writer<'_>) -> Result<()> {
        if request.result.is_closed() {
            return Ok(());
        }
        let Some(live) = self.live.as_mut() else {
            let _ = request.result.send(Err("hosting_unavailable".into()));
            return Ok(());
        };
        let current = live.await_peer(&self.pending_captures, socket, |peers| {
            peers.capture_current(request.capture_id, true)
        }).await?;
        if !current
            || live.room.capture_binding(&request.scope.room_id) != Some(request.scope.binding_id)
        {
            let _ = request.result.send(Err("capture_unavailable".into()));
            return Ok(());
        }
        let publication_id = request.scope.publication_id;
        let command = match request.edit {
            CaptureEdit::Stop { successor_watch_id } => Command::Unpublish {
                publication_id,
                successor_watch_id: Some(successor_watch_id),
            },
            CaptureEdit::Paused(paused) => Command::SetPaused {
                publication_id,
                paused,
            },
            CaptureEdit::Title(title) => Command::SetTitle {
                publication_id,
                title,
            },
            CaptureEdit::DirectLimit(limit) => Command::SetScreenDirectLimit {
                publication_id,
                limit,
            },
        };
        self.send_capture_command(request.scope, request.result, command, socket)
            .await
    }

    async fn publish_capture_settings(
        &mut self,
        request: PublishCaptureSettings,
        socket: &mut Writer<'_>,
    ) -> Result<()> {
        if request.result.is_closed() {
            return Ok(());
        }
        let Some(live) = self.live.as_mut() else {
            let _ = request.result.send(Err("hosting_unavailable".into()));
            return Ok(());
        };
        let owned = live.room.snapshot.borrow().as_ref().is_some_and(|state| {
            capture_binding(state, &request.scope.room_id) == Some(request.scope.binding_id)
                && state.publications.iter().any(|publication| {
                    publication.id == request.scope.publication_id
                        && publication.room_id == request.scope.room_id
                        && publication.session_id == live.session
                        && publication.kind == Kind::Screen
                })
        });
        if !owned {
            let _ = request.result.send(Err("publication_unavailable".into()));
            return Ok(());
        };
        let current = live.await_peer(&self.pending_captures, socket, |peers| {
            peers.capture_current(request.capture_id, true)
        }).await?;
        if !current {
            let _ = request.result.send(Err("capture_unavailable".into()));
            return Ok(());
        }
        // A previous edit may already be acknowledged but not yet projected here.
        // In particular, never suppress a rollback against that older snapshot.
        if request.result.is_closed() { return Ok(()); }
        let command = Command::Publish {
            publication: PublicationInput {
                previous_id: None,
                source: None,
                id: request.scope.publication_id,
                room_id: request.scope.room_id.clone(),
                kind: Kind::Screen,
                video_settings: Some(request.settings),
            },
        };
        self.send_capture_command(request.scope, request.result, command, socket)
            .await
    }

    async fn send_capture_command(
        &mut self,
        scope: CaptureScope,
        result: oneshot::Sender<Result<(), String>>,
        command: Command,
        socket: &mut Writer<'_>,
    ) -> Result<()> {
        let id = Uuid::new_v4().to_string();
        self.pending_captures
            .insert(id.clone(), PendingCapture::RoomCommand { scope, result });
        write(socket, &command, Some(&id)).await
    }

    async fn finish_capture(
        &mut self,
        request: CommitCapture,
        socket: &mut Writer<'_>,
    ) -> Result<()> {
        let publication_id = request.scope.publication_id;
        let live = self
            .live
            .as_mut()
            .ok_or_else(|| anyhow!("hosting_unavailable"))?;
        let publication = live.room.snapshot.borrow().as_ref().and_then(|state| {
            state
                .publications
                .iter()
                .find(|publication| {
                    publication.id == publication_id
                        && publication.room_id == request.scope.room_id
                        && publication.session_id == live.session
                        && matches!(publication.kind, Kind::Screen)
                })
                .cloned()
        });
        let Some(publication) = publication.filter(|_| !request.result.is_closed()) else {
            let _ = request.result.send(Err("publication_unavailable".into()));
            return Ok(());
        };
        let video_settings = if request.retaining { publication.video_settings } else { request.video_settings };
        let result = live.await_peer(&self.pending_captures, socket, |peers| {
            peers.commit_capture(request.capture_id, request.lifetime, request.control_off)
        }).await;
        let source = result.as_ref().ok().and_then(|input| input.source.clone());
        reply_to_request(request.result, result)?;
        // The producer is committed. Metadata follows the normal room projection;
        // reporting failure must never roll back or cancel that producer.
        if let Some(source) = source {
            write(
                socket,
                &Command::Publish {
                    publication: PublicationInput {
                        previous_id: None,
                        id: publication_id,
                        room_id: request.scope.room_id,
                        kind: Kind::Screen,
                        video_settings,
                        source: Some(source),
                    },
                },
                None,
            )
            .await?;
        }
        Ok(())
    }

    fn settle_hosting(&mut self) {
        let Some(live) = &self.live else {
            return;
        };
        if live.room.snapshot.borrow().is_none() {
            return;
        }
        for (_, opening) in self.opening.extract_if(.., |id, opening| {
            matches!(opening.work, OpeningWork::Register { .. })
                && !live.room.rooms.contains_key(id)
        }) {
            opening.fail("room_unavailable");
        }
        if let Some(hosting) = &self.hosting {
            if hosting.ready.borrow().is_none()
                && live
                    .room
                    .rooms
                    .values()
                    .all(|host| host.binding().is_some())
            {
                hosting.ready.send_replace(Some(Ok(live.session)));
            }
        }
    }

    fn delete_retired_room(
        &mut self,
        id: String,
        creator: Uuid,
        result: oneshot::Sender<bool>,
    ) -> Result<()> {
        let (Some(hosting), Some(live), Some(_)) =
            (&self.hosting, &mut self.live, &self.service_admission)
        else {
            let _ = result.send(false);
            return Ok(());
        };
        let directory = hosting.directory.clone();
        let result = LocalAnswer::new(result, false);
        live.room.rooms.reserve(&id, creator);
        let target = id.clone();
        // The directory already committed removal. A rejected startup registration may retire this slot.
        live.room.rooms.post(&id, true, true, move |host| {
            let removed = (|| -> Result<()> {
                if let Some(room) = host {
                    if room.creator_id() != creator {
                        bail!("owner_mismatch")
                    }
                    room.delete_data()?;
                } else {
                    let mut unreadable = None;
                    let mut files = discover_rooms(&directory, |_, e| {
                        unreadable = Some(e);
                        Ok(())
                    })?;
                    if let Some(file) = files
                        .remove(&target)
                        .transpose()
                        .map_err(anyhow::Error::msg)?
                    {
                        HostedRoom::open(&file.path, &target, creator)?.delete_data()?;
                    } else if let Some(e) = unreadable {
                        return Err(e);
                    }
                }
                *host = None;
                Ok(())
            })();
            if let Err(error) = &removed {
                piik_core::storage::report_storage_error("delete-room", "room-store", error.as_ref());
            }
            let empty = host.is_none();
            Ok(Box::new(move |s, ctx| {
                if removed.is_ok() {
                    s.files.retain(|file| file.id != target);
                }
                if empty && ctx.current {
                    s.live.as_mut().unwrap().room.rooms.remove(&target);
                }
                let _ = result.take().send(removed.is_ok());
                Ok(vec![])
            }))
        })
    }
    fn open_room(
        &mut self,
        install: RoomInstall,
        result: oneshot::Sender<Result<RoomSummary, OpenRoomError>>,
    ) -> Result<()> {
        let (id, creator) = match &install {
            RoomInstall::Create(room, creator) => (room.id.clone(), *creator),
            RoomInstall::Copy(snapshot, _) => {
                let policy = &snapshot.room.metadata().policy;
                (policy.id.clone(), policy.creator_id)
            }
        };
        let copied = matches!(install, RoomInstall::Copy(..));
        // A Server file alone cannot restore a room before the channel registers it.
        let committed_error = if self.service_admission.is_some() {
            Some("room_creation_unconfirmed")
        } else {
            copied.then_some("room_created_connection_failed")
        };
        let Some(hosting) = &self.hosting else {
            let _ = result.send(Err("hosting_control_closed".into()));
            return Ok(());
        };
        let identity = hosting.identity;
        let directory = hosting.directory.clone();
        let Some(live) = &mut self.live else {
            let _ = result.send(Err("hosting_unavailable".into()));
            return Ok(());
        };
        if self.service_admission.is_none() && creator != identity.1 {
            let _ = result.send(Err("owner_mismatch".into()));
            return Ok(());
        }
        if copied && (live.room.rooms.contains_key(&id) || self.opening.contains_key(&id)) {
            let _ = result.send(Err("room_already_exists".into()));
            return Ok(());
        }
        live.room.rooms.reserve(&id, creator);
        let target = id.clone();
        let local = self.turn.clone();
        let mut answer = LocalAnswer::new(result, Err("room_unavailable".into()));
        live.room.rooms.post(&id, true, false, move |host| {
            let opening = (|| -> Result<(RoomSummary, Uuid, bool, PathBuf)> {
                if host.is_none() {
                    if !Uuid::parse_str(&target).is_ok_and(|id| id.to_string() == target) {
                        bail!("invalid_room_id")
                    }
                    let existing = available_room_files(&directory)?
                        .remove(&target)
                        .transpose()
                        .map_err(anyhow::Error::msg)?;
                    if copied && existing.is_some() {
                        bail!("room_already_exists")
                    }
                    let path = existing
                        .map(|f| f.path)
                        .unwrap_or_else(|| directory.join(format!("{target}.sqlite")));
                    *host = Some(match install {
                        RoomInstall::Copy(copy, _scratch) => {
                            if path.try_exists()? {
                                bail!("room_already_exists")
                            }
                            HostedRoom::from_backup(
                                &path,
                                &copy.room,
                                (identity.0, creator),
                            )?
                        }
                        RoomInstall::Create(_, _) if path.try_exists()? => {
                            HostedRoom::open(&path, &target, creator)?
                        }
                        RoomInstall::Create(room, _) => {
                            let policy = room.into_policy(creator).map_err(OpenRoomError::RejectedSettings)?;
                            HostedRoom::create(&path, policy)?
                        }
                    });
                }
                let host = host.as_ref().unwrap();
                Ok((
                    host.summary(),
                    host.installation(),
                    host.binding().is_some(),
                    host.snapshot_source().0,
                ))
            })();
            if let (Ok(_), Some(code)) = (&opening, committed_error) {
                answer.unavailable = Some(Err(code.into()));
            }
            let empty = host.is_none();
            Ok(Box::new(move |s, ctx| match opening {
                Err(e) => {
                    if empty && ctx.current {
                        s.live.as_mut().unwrap().room.rooms.remove(&target);
                    }
                    let error = e.downcast::<OpenRoomError>()
                        .unwrap_or_else(|error| OpenRoomError::Operation(room_reply_error(error)));
                    let _ = answer.take().send(Err(error));
                    Ok(vec![])
                }
                Ok((summary, installation, bound, path)) => {
                    s.installed_file(&target, path, &summary, ctx.current);
                    if bound {
                        let _ = answer.take().send(Ok(summary));
                        return Ok(vec![]);
                    }
                    let reply = OpeningReply::new(
                        local,
                        answer.take(),
                        committed_error,
                    );
                    if !ctx.connected {
                        reply.finish(Err("hosting_unavailable".into()));
                        return Ok(vec![]);
                    }
                    Ok(s.register_room(summary, installation, None, copied, reply))
                }
            }))
        })
    }
    fn installed_file(&mut self, id: &str, path: PathBuf, summary: &RoomSummary, current: bool) {
        let live = self.live.as_mut().unwrap();
        if current {
            if let Some(slot) = live.room.rooms.slot_mut(id) {
                slot.source = Some(path.clone());
                slot.installing = false;
            }
            live.room_open_failures.remove(id);
        }
        if !self.files.iter().any(|f| f.path == path) {
            self.files.push(RoomFile {
                path,
                id: id.into(),
                name: summary.name.clone(),
                bootstrap: false,
            });
        }
    }
    fn clear_media(&mut self, result: oneshot::Sender<Result<MediaClearReport, String>>) {
        let (Some(live), Some(hosting)) = (&mut self.live, &self.hosting) else {
            let _ = result.send(Err("hosting_unavailable".into()));
            return;
        };
        let state = live.room.snapshot.borrow();
        let Some(state) = state.as_ref() else {
            let _ = result.send(Err("hosting_unavailable".into()));
            return;
        };
        let server = service_hosts_rooms(self.service_admission.is_some(), state);
        let rooms = &mut live.room.rooms;
        let user = hosting.identity.1;
        let mut targets: BTreeMap<String, Option<PathBuf>> = rooms
            .iter()
            .filter(|(_, slot)| server || slot.creator_id() == user)
            .map(|(id, _)| (id.clone(), None))
            .collect();
        for file in &self.files {
            if !file.bootstrap
                && !rooms.contains_key(&file.id)
                && !live.room_open_failures.contains_key(&file.id)
            {
                targets.insert(file.id.clone(), Some(file.path.clone()));
            }
        }
        let mut report = MediaClearReport {
            failed_rooms: live
                .room_open_failures
                .keys()
                .filter(|id| !rooms.contains_key(*id))
                .count(),
            ..Default::default()
        };
        let mut active_pending = Vec::new();
        let mut dormant_pending = Vec::new();
        // Enqueue every cutoff before later room work can enter this session. Active rooms run
        // their fast SQLite media cutoff on the execution lane immediately, then reclaim disk
        // space (VACUUM + WAL TRUNCATE) on the writer's maintenance lane.
        for (id, path) in targets {
            let target = id.clone();
            let local = live.session;
            if let Some(path) = path {
                rooms.reserve(&id, user);
                let (answer, response) = oneshot::channel();
                let posted = rooms.post_maintenance(&id, true, move |_host| {
                    let mut saved = (|| -> Result<HostedRoom> {
                        let creator = if server {
                            stored_room_policy(&path)?
                                .ok_or_else(|| anyhow!("room_unavailable"))?
                                .creator_id
                        } else {
                            user
                        };
                        HostedRoom::open(&path, &target, creator)
                    })();
                    let cleared = saved.as_mut().ok().and_then(|room| room.clear_media().ok());
                    let reclaimed = cleared.map(|(_, reclaimed)| reclaimed);
                    let _ = answer.send(reclaimed);
                    Ok(Box::new(|_, _| Ok(vec![])))
                });
                // A later registration queues behind this file's exclusive turn.
                rooms.remove(&id);
                if posted.is_ok() {
                    dormant_pending.push(response);
                } else {
                    report.failed_rooms += 1;
                }
                continue;
            }
            let (answer, response) = oneshot::channel();
            let (reclaim, reclaimed) = oneshot::channel();
            let posted = rooms.post(&id, true, false, move |host| {
                let Some((installation, replies)) = host.as_mut().and_then(|room| {
                    room.clear_media_records().ok().map(|replies| (room.installation(), replies))
                }) else {
                    let _ = answer.send(false);
                    return Ok(Box::new(|_, _| Ok(vec![])));
                };
                let _ = answer.send(true);
                Ok(Box::new(move |s, delivery| {
                    if delivery.current {
                        // Queue only after the cutoff, on this writer. A restore can change
                        // its installation while it is waiting for maintenance capacity.
                        let rooms = &mut s.live.as_mut().expect("current room writer").room.rooms;
                        let _ = rooms.post_maintenance(&target, false, move |host| {
                            let compacted = host.as_mut()
                                .filter(|room| room.installation() == installation)
                                .is_some_and(HostedRoom::reclaim_space);
                            let _ = reclaim.send(compacted);
                            Ok(Box::new(|_, _| Ok(vec![])))
                        });
                    }
                    if !delivery.connected || replies.is_empty() {
                        return Ok(vec![]);
                    }
                    let live = s.live.as_ref().expect("connected room delivery");
                    let current = live.room.snapshot.borrow();
                    let Some(state) = current.as_ref() else {
                        return Ok(vec![]);
                    };
                    let binding = replies[0].address.binding_id;
                    let owns = live.room.rooms.get(&target).and_then(|slot| slot.binding())
                        == Some(binding)
                        && match state
                            .channel
                            .rooms
                            .iter()
                            .find(|r| r.id == target)
                            .and_then(|r| r.delivery.as_ref())
                        {
                            Some(writer) => {
                                writer.host_session_id == local && writer.binding_id == binding
                            }
                            // The service is the only writer in Hosted mode. A private
                            // room can omit the service's personal delivery view.
                            None => server && state.channel.managed_room_ids.contains(&target),
                        };
                    if !owns {
                        return Ok(vec![]);
                    }
                    replies
                        .into_iter()
                        .filter(|r| r.address.recipient != local)
                        .map(|r| {
                            ConversationPacket::from_message(&r)
                                .map(|packet| (Command::Conversation { packet }, None))
                                .map_err(anyhow::Error::msg)
                        })
                        .collect()
                }))
            });
            if posted.is_ok() {
                active_pending.push((response, reclaimed));
            } else {
                report.failed_rooms += 1;
            }
        }
        if active_pending.is_empty() && dormant_pending.is_empty() {
            let _ = result.send(Ok(report));
            return;
        }
        rooms.tasks.spawn(async move {
            for (cleared, reclaimed) in active_pending {
                if !matches!(cleared.await, Ok(true)) {
                    report.failed_rooms += 1;
                    continue;
                }
                report.cleared_rooms += 1;
                if !matches!(reclaimed.await, Ok(true)) {
                    report.compaction_failures += 1;
                }
            }
            for response in dormant_pending {
                match response.await {
                    Ok(Some(reclaimed)) => {
                        report.cleared_rooms += 1;
                        if !reclaimed {
                            report.compaction_failures += 1;
                        }
                    }
                    _ => report.failed_rooms += 1,
                }
            }
            let _ = result.send(Ok(report));
        });
    }

    fn quit_impact(&self, admitted: bool) -> QuitImpact {
        let mut impact = QuitImpact::default();
        if let Some(live) = self.live.as_ref().filter(|_| admitted) {
            impact.rooms = live.room.rooms.values().any(|slot| slot.binding().is_some());
            impact.sharing = live.room.snapshot.borrow().as_ref().is_some_and(|state|
                state.publications.iter().any(|p| p.session_id == live.session && p.kind == Kind::Screen));
        }
        #[cfg(feature = "capture")]
        { impact.sharing |= self.retained.is_sharing(); }
        impact
    }

    fn send_local_diagnostics(
        &mut self,
        admitted: bool,
        metrics: Option<oneshot::Receiver<Result<serde_json::Value, String>>>,
        result: oneshot::Sender<LocalDiagnostics>,
    ) -> bool {
        if result.is_closed() { return false; }
        let mut snapshot = serde_json::json!({
            "admitted":admitted,
            "sessionId":self.live.as_ref().map(|live| live.session),
        });
        snapshot["storage"] = serde_json::json!({
            "backend":"sqlite",
            "supportedSchemaVersion":piik_core::storage::Storage::SCHEMA_VERSION,
            "savedRooms":self.files.iter().map(|file| &file.id).collect::<Vec<_>>(),
            "opening":self.opening.iter().map(|(room_id, opening)| serde_json::json!({
                "roomId":room_id,"requestId":opening.request_id,
                "phase":match &opening.work {
                    OpeningWork::Create(_) => "create",
                    OpeningWork::AdmitRestore(..) => "restore-admission",
                    OpeningWork::AcceptRestore { .. } => "restore-acceptance",
                    OpeningWork::Register { .. } => "register",
                },
                "localCommitted":matches!(&opening.work, OpeningWork::AcceptRestore { .. } | OpeningWork::Register { .. }),
            })).collect::<Vec<_>>(),
            "snapshots":self.snapshot_jobs.iter().map(|job| serde_json::json!({
                "roomId":job.room_id,"snapshotId":job.task.id().to_string(),
                "finished":job.task.is_finished(),"cancelled":job.cancel.load(Ordering::Acquire),
            })).collect::<Vec<_>>(),
            "discovery":self.room_discovery.as_ref().map(|job| serde_json::json!({"finished":job.is_finished()})),
        });
        let reads = if let Some(live) = self.live.as_mut() {
            snapshot["storage"]["owners"] = live.room.rooms.diagnostic_state();
            snapshot["storage"]["unavailable"] = serde_json::json!(live.room_open_failures.iter()
                .map(|(id, reason)| serde_json::json!({"roomId":id,"reason":reason})).collect::<Vec<_>>());
            Some(live.room.rooms.diagnostic_reads())
        } else {
            snapshot["storage"]["state"] = serde_json::json!("session-unavailable");
            None
        };
        result.send(LocalDiagnostics { snapshot, reads, metrics }).is_ok()
    }

    fn hosting_description(&self) -> Result<HostingDescription, String> {
        let (live, hosting) = self
            .live
            .as_ref()
            .zip(self.hosting.as_ref())
            .ok_or("hosting_unavailable")?;
        let snapshot = live.room.snapshot.borrow();
        let unavailable = live.room_open_failures.iter()
            .filter(|(id, _)| !live.room.rooms.contains_key(*id) && snapshot.as_ref().is_some_and(|state| {
                hosting.manages_room(state, self.service_admission.is_some(), id)
            }))
            .map(|(id, reason)| UnavailableRoom { room_id: id.clone(), reason: *reason })
            .collect();
        Ok(HostingDescription {
            unavailable,
            session_id: live.session,
            room_ids: live
                .room
                .rooms
                .iter()
                .filter(|(_, host)| {
                    host.source.is_some() && host.creator_id() == hosting.identity.1
                })
                .map(|(id, _)| id.clone())
                .collect(),
        })
    }

    async fn snapshot_room(&mut self, mut request: SnapshotRoom) {
        if request.result.is_closed() {
            return;
        }
        let (Some(hosting), Some(live)) = (&self.hosting, &mut self.live) else {
            let _ = request.result.send(Err("hosting_unavailable".into()));
            return;
        };
        let id = request.room_id.clone();
        let domain = hosting.identity.0;
        let expected = request.creator.unwrap_or(hosting.identity.1);
        let channel_owner = live.room.snapshot.borrow().as_ref()
            .and_then(|state| state.channel.owner_id);
        let require_binding = request.creator.is_some();
        if !live
            .room
            .rooms
            .get(&id)
            .is_some_and(|s| s.creator_id() == expected)
        {
            let _ = request.result.send(Err("room_unavailable".into()));
            return;
        }
        let (send, source) = oneshot::channel();
        if live
            .room
            .rooms
            .post(&id, true, false, move |room| {
                let src = room
                    .as_ref()
                    .filter(|room| {
                        room.creator_id() == expected
                            && (!require_binding || room.binding().is_some())
                    })
                    .map(|room| (room.snapshot_source(), room.installation()));
                let _ = send.send(src);
                Ok(Box::new(|_, _| Ok(vec![])))
            })
            .is_err()
        {
            let _ = request.result.send(Err("room_unavailable".into()));
            return;
        }
        let cancel = Arc::new(AtomicBool::new(false));
        let stopped = cancel.clone();
        let room_id = id;
        let task_room = room_id.clone();
        let snapshot_permits = live.room.rooms.snapshot_permits();
        let tmp_dir = hosting.directory.join("tmp");
        let task = tokio::spawn(async move {
            let snapshot_id = tokio::task::id().to_string();
            let worker_id = snapshot_id.clone();
            log::info!(target: "piik.app", "{}", serde_json::json!({"component":"storage","operation":"snapshot",
                "roomId":task_room,"snapshotId":snapshot_id,"phase":"source","outcome":"started"}));
            let source = tokio::select! {
                _ = request.result.closed() => {
                    log::info!(target: "piik.app", "{}", serde_json::json!({"component":"storage","operation":"snapshot",
                        "roomId":task_room,"snapshotId":snapshot_id,"phase":"source","outcome":"cancelled"}));
                    return;
                }
                source = source => source,
            };
            let ((source, source_room, creator), installation) = match source {
                Ok(Some(source)) => source,
                unavailable => {
                    log::info!(target: "piik.app", "{}", serde_json::json!({"component":"storage","operation":"snapshot",
                        "roomId":task_room,"snapshotId":snapshot_id,"phase":"source",
                        "outcome":if stopped.load(Ordering::Acquire) || request.result.is_closed() {"cancelled"} else {"failed"},
                        "code":"room_unavailable","error":unavailable.err().map(|error| error.to_string())}));
                    let _ = request.result.send(Err("room_unavailable".into()));
                    return;
                }
            };
            let permit = tokio::select! {
                biased;
                _ = request.result.closed() => {
                    log::info!(target: "piik.app", "{}", serde_json::json!({"component":"storage","operation":"snapshot",
                        "roomId":source_room,"snapshotId":snapshot_id,"phase":"queue","outcome":"cancelled"}));
                    return;
                }
                permit = snapshot_permits.acquire_owned() => match permit {
                    Ok(permit) => permit,
                    Err(_) => {
                        let _ = request.result.send(Err("hosting_stopped".into()));
                        return;
                    }
                },
            };
            if let Err(error) = tokio::task::spawn_blocking(move || {
                if stopped.load(Ordering::Acquire) || request.result.is_closed() {
                    log::info!(target: "piik.app", "{}", serde_json::json!({"component":"storage","operation":"snapshot",
                        "roomId":source_room,"snapshotId":snapshot_id,"outcome":"cancelled"}));
                    return;
                }
                let work = (|| -> Result<RoomSnapshot> {
                    std::fs::create_dir_all(&tmp_dir)?;
                    let directory = tempfile::Builder::new()
                        .prefix("piik-backup-")
                        .tempdir_in(&tmp_dir)
                        .map_err(crate::hosted_room::without_temp_path)?;
                    let backup = piik_core::RoomBackup::snapshot_readonly(
                        &source,
                        &directory.path().join("room.sqlite"),
                        domain,
                        &source_room,
                        creator,
                        // Keep the channel owner's login out of room archives.
                        request.own_credential
                            .filter(|_| channel_owner.is_some_and(|owner| owner != creator)),
                        || stopped.load(Ordering::Acquire) || request.result.is_closed(),
                    )
                    .map_err(anyhow::Error::from_boxed)?;
                    // Waiting for an export slot can span a restore with the same path and creator.
                    if backup.snapshot_installation().map_err(storage_error)? != installation {
                        bail!("room_unavailable");
                    }
                    Ok(RoomSnapshot { room: backup, directory })
                })();
                let cancelled = stopped.load(Ordering::Acquire) || request.result.is_closed();
                log::info!(target: "piik.app", "{}", serde_json::json!({"component":"storage","operation":"snapshot",
                    "roomId":source_room,"snapshotId":snapshot_id,"phase":"copy",
                    "outcome":if cancelled {"cancelled"} else if work.is_ok() {"completed"} else {"failed"},
                    "error":work.as_ref().err().map(|error| piik_core::storage::storage_error_details(error.as_ref()))}));
                if !cancelled {
                    let export = work.map(|snapshot| RoomExport { snapshot, permit });
                    let _ = request.result.send(export.map_err(room_reply_error));
                }
            })
            .await {
                log::warn!(target: "piik.app", "{}", serde_json::json!({"component":"storage","operation":"snapshot",
                    "roomId":task_room,"snapshotId":worker_id,"outcome":"failed","error":error.to_string()}));
            }
        });
        self.snapshot_jobs.push(SnapshotJob { room_id, cancel, task });
    }

    async fn restore_room(&mut self, request: RestoreRoom) -> Result<()> {
        if request.result.is_closed() {
            return Ok(());
        }
        let id = request.snapshot.room.metadata().policy.id.clone();
        if request.existing.is_some() {
            return self
                .install_room_backup(request, self.turn.clone())
                .await;
        }
        let checked = (|| -> Result<(PathBuf, Uuid)> {
            let hosting = self
                .hosting
                .as_ref()
                .ok_or_else(|| anyhow!("hosting_unavailable"))?;
            crate::hosted_room::backup_identity(&request.snapshot.room, hosting.identity)?;
            if self.opening.contains_key(&id) {
                bail!("room_busy");
            }
            let live = self
                .live
                .as_ref()
                .ok_or_else(|| anyhow!("hosting_unavailable"))?;
            if live.room.rooms.get(&id).is_some_and(|s| s.installing) {
                bail!("room_busy");
            }
            if live.room.snapshot.borrow().is_none() {
                bail!("hosting_unavailable");
            }
            Ok((hosting.directory.clone(), hosting.identity.1))
        })();
        let (directory, creator) = match checked {
            Ok(v) => v,
            Err(error) => {
                let _ = request.result.send(Err(OpenRoomError::Operation(room_reply_error(error))));
                return Ok(());
            }
        };
        let rooms = &mut self.live.as_mut().unwrap().room.rooms;
        rooms.reserve(&id, creator);
        rooms.slot_mut(&id).unwrap().installing = true;
        let local = self.turn.clone();
        let target = id.clone();
        rooms.post(&id, true, false, move |host| {
            let prepared = (|| -> Result<RoomSummary> {
                if request.result.is_closed() {
                    bail!("room_unavailable");
                }
                if let Some(room) = host {
                    effective_restore_summary(
                        &request.snapshot.room.metadata().policy,
                        Some(room.policy()),
                    )
                } else {
                    let current = stored_rooms(&directory)?
                        .remove(&target)
                        .transpose()
                        .map_err(anyhow::Error::msg)?
                        .map(|file| stored_room_policy(&file.path))
                        .transpose()?
                        .flatten();
                    effective_restore_summary(
                        &request.snapshot.room.metadata().policy,
                        current.as_ref(),
                    )
                }
            })();
            let empty = host.is_none();
            Ok(Box::new(move |s, ctx| {
                if ctx.current {
                    let rooms = &mut s.live.as_mut().unwrap().room.rooms;
                    if empty {
                        rooms.remove(&target);
                    } else if let Some(slot) = rooms.slot_mut(&target) {
                        slot.installing = false;
                    }
                }
                // Admission can create a directory entry. Recheck the caller after
                // releasing the policy read's slot and before sending that command.
                if request.result.is_closed() {
                    return Ok(vec![]);
                }
                if !ctx.current || !ctx.connected {
                    let _ = request.result.send(Err(OpenRoomError::Operation("hosting_unavailable".into())));
                    return Ok(vec![]);
                }
                if s.opening.contains_key(&target) {
                    let _ = request.result.send(Err(OpenRoomError::Operation("room_busy".into())));
                    return Ok(vec![]);
                }
                match prepared {
                    Ok(room) => {
                        let request_id = Uuid::new_v4().to_string();
                        s.opening.insert(
                            target,
                            OpeningRoom {
                                request_id: request_id.clone(),
                                work: OpeningWork::AdmitRestore(request, local, room.clone()),
                            },
                        );
                        Ok(vec![(Command::AdmitRoom { room }, Some(request_id))])
                    }
                    Err(error) => {
                        let _ = request.result.send(Err(OpenRoomError::Operation(room_reply_error(error))));
                        Ok(vec![])
                    }
                }
            }))
        })
    }

    async fn install_room_backup(
        &mut self,
        request: RestoreRoom,
        local: room_owner::Admission,
    ) -> Result<()> {
        if request.result.is_closed() {
            return Ok(());
        }
        let id = request.snapshot.room.metadata().policy.id.clone();
        let checked = (|| -> Result<_> {
            let hosting = self
                .hosting
                .as_ref()
                .ok_or_else(|| anyhow!("hosting_unavailable"))?;
            if self.opening.contains_key(&id) {
                bail!("room_busy")
            }
            let live = self
                .live
                .as_ref()
                .ok_or_else(|| anyhow!("hosting_unavailable"))?;
            if live.room.rooms.get(&id).is_some_and(|s| s.installing) {
                bail!("room_busy")
            }
            let state = live.room.snapshot.borrow();
            let channel = &state
                .as_ref()
                .ok_or_else(|| anyhow!("hosting_unavailable"))?
                .channel;
            let policy_gate = (channel.owner_id, channel.room_creation_policy);
            let creator = if let Some(target) = &request.existing {
                if target.room_id != id {
                    bail!("backup_room_mismatch")
                }
                // The existing-room HTTP route checks the creator before supplying its acceptance callback.
                // A refused registration may already have released the local slot.
                if !live.room.rooms.get(&id).map_or(request.accept_installation.is_some(), |slot| slot.creator_id() == target.creator)
                {
                    bail!("room_unavailable")
                }
                target.creator
            } else {
                // Command::AdmitRoom already verified domain membership and policy; a pending
                // creation reservation stays hidden from channel.rooms until HostRegister.
                if let Some(room) = channel
                    .rooms
                    .iter()
                    .find(|r| r.id == id && r.creator_id == hosting.identity.1)
                {
                    if request.accept_installation.is_none()
                        && room.available
                        && room
                            .delivery
                            .as_ref()
                            .is_none_or(|delivery| delivery.host_session_id != live.session)
                    {
                        bail!("room_host_conflict")
                    }
                }
                hosting.identity.1
            };
            Ok((hosting.directory.clone(), (hosting.identity.0, creator), policy_gate))
        })();
        let (directory, identity, policy_gate) = match checked {
            Ok(v) => v,
            Err(e) => {
                let _ = request.result.send(Err(OpenRoomError::Operation(room_reply_error(e))));
                return Ok(());
            }
        };
        let rooms = &mut self.live.as_mut().unwrap().room.rooms;
        rooms.reserve(&id, identity.1);
        rooms.slot_mut(&id).unwrap().installing = true;
        let answer = LocalAnswer::new(request.result, Err("room_unavailable".into()));
        let target = id.clone();
        let creator_socket = request.accept_installation.is_none();
        rooms.post(&id, true, false, move |host| {
            let _scratch = request.scratch;
            let restored = (|| -> Result<_> {
                if answer.is_closed() {
                    bail!("room_unavailable")
                }
                let check_policy = |current: Option<&RoomState>| -> Result<()> {
                    let summary = effective_restore_summary(
                        &request.snapshot.room.metadata().policy,
                        current,
                    )?;
                    if !policy_gate.1.permits(policy_gate.0, &summary) {
                        bail!("room_creation_restricted");
                    }
                    Ok(())
                };
                let previous = if let Some(room) = host {
                    check_policy(Some(room.policy()))?;
                    let bound = room.binding();
                    room.replace(&request.snapshot.room, identity)?;
                    bound
                } else {
                    let existing = stored_rooms(&directory)?
                        .remove(&target)
                        .transpose()
                        .map_err(anyhow::Error::msg)?;
                    *host = Some(if let Some(file) = existing {
                        let mut room = HostedRoom::open(&file.path, &target, identity.1)?;
                        check_policy(Some(room.policy()))?;
                        room.replace(&request.snapshot.room, identity)?;
                        room
                    } else {
                        check_policy(None)?;
                        let path = directory.join(format!("{}.sqlite", Uuid::new_v4()));
                        HostedRoom::from_backup(&path, &request.snapshot.room, identity)?
                    });
                    None
                };
                let room = host.as_ref().unwrap();
                let installation = room.installation();
                if let Some(accept) = request.accept_installation {
                    accept(&target, installation).map_err(|_| anyhow!("room_restore_acceptance_unconfirmed"))?;
                }
                Ok((room.summary(), installation, previous, room.snapshot_source().0))
            })();
            let empty = host.is_none();
            drop(request.snapshot);
            Ok(Box::new(move |s, ctx| {
                match restored {
                    Ok((summary, installation, previous, path)) => {
                        s.installed_file(&target, path, &summary, ctx.current);
                        let reply = OpeningReply::new(
                            local,
                            answer.take(),
                            Some(if creator_socket { "room_restore_acceptance_unconfirmed" } else { "room_restored_connection_failed" }),
                        );
                        if !ctx.connected {
                            reply.finish(Err("hosting_unavailable".into()));
                            return Ok(vec![]);
                        }
                        if creator_socket {
                            let request_id = Uuid::new_v4().to_string();
                            s.opening.insert(target.clone(), OpeningRoom {
                                request_id: request_id.clone(),
                                work: OpeningWork::AcceptRestore { summary, installation, previous, reply },
                            });
                            return Ok(vec![(Command::AcceptRoomInstallation { room_id: target, installation }, Some(request_id))]);
                        }
                        Ok(s.register_room(summary, installation, previous, false, reply))
                    }
                    Err(e) => {
                        if ctx.current {
                            let rooms = &mut s.live.as_mut().unwrap().room.rooms;
                            if empty {
                                rooms.remove(&target);
                            } else if let Some(slot) = rooms.slot_mut(&target) {
                                slot.installing = false;
                            }
                        }
                        let _ = answer.take().send(Err(OpenRoomError::Operation(room_reply_error(e))));
                        Ok(vec![])
                    }
                }
            }))
        })
    }
    fn register_room(
        &mut self,
        summary: RoomSummary,
        installation: Uuid,
        previous_binding: Option<Uuid>,
        unpublished_copy: bool,
        reply: OpeningReply,
    ) -> Writes {
        let opening = self
            .opening
            .entry(summary.id.clone())
            .or_insert_with(|| OpeningRoom {
                request_id: Uuid::new_v4().to_string(),
                work: OpeningWork::Register {
                    previous_binding,
                    replies: vec![],
                    unpublished_copy,
                },
            });
        let OpeningWork::Register { replies, .. } = &mut opening.work else {
            reply.finish(Err("room_busy".into()));
            return vec![];
        };
        replies.push(reply);
        if replies.len() == 1 {
            vec![(
                Command::HostRegister {
                    installation,
                    room: summary,
                    resume_binding: None,
                },
                Some(opening.request_id.clone()),
            )]
        } else {
            vec![]
        }
    }
    fn relay_capacity_state(&self) -> Option<RelayCapacityState> {
        Some(self.live.as_ref()?.relay_capacity(self.forwarding_limit, self.forwarding_seq, self.min_valid_seq))
    }

    async fn set_forwarding_limit(
        &mut self,
        limit: Option<u32>,
        socket: Option<&mut Writer<'_>>,
    ) -> Result<()> {
        let previous_limit = self.forwarding_limit;
        let changed = previous_limit != limit;
        if changed {
            self.forwarding_limit = limit;
            self.forwarding_seq = self.forwarding_seq.saturating_add(1);
            let decreased = limit.is_some_and(|new| previous_limit.is_none_or(|old| new < old));
            let increased = previous_limit.is_some_and(|old| limit.is_none_or(|new| new > old));
            if limit == Some(0) {
                self.last_decrease_seq = self.forwarding_seq;
                self.min_valid_seq = self.forwarding_seq;
            } else if decreased {
                self.last_decrease_seq = self.forwarding_seq;
            } else if increased && self.last_decrease_seq > 0 {
                self.min_valid_seq = self.min_valid_seq.max(self.last_decrease_seq);
            }
        }
        if let Some(live) = &mut self.live {
            let mut current = live.room.snapshot.borrow().clone();
            let decision = current.as_ref().or(live.room.retained_forwarding.as_ref())
                .and_then(|s| s.linked_forwarding.as_ref())
                .filter(|d| d.app_session_id == live.session);
            if changed || decision.is_none_or(|d| d.limit_seq < self.forwarding_seq) {
                live.local_retained = piik_core::forwarding::shrink_retained(
                    limit,
                    live.local_retained.as_ref(),
                    decision,
                );
            }
            let local = live.relay_capacity(self.forwarding_limit, self.forwarding_seq, self.min_valid_seq);
            let local_app = local.local_forwarding();
            publish_relay_capacity(self.hosting.as_ref(), Some(local));
            if let Some(state) = current.as_mut().or(live.room.retained_forwarding.as_mut()) {
                anyhow::ensure!(state.sessions.iter().any(|session| session.id == live.session), "session_expired");
                live.forwarding_budget.apply_linked_retained(live.session, local_app.limit, Some(&local_app), state);
                let (pairs, files, watches) = (state.pairs.clone(), state.files.clone(), state.watch_bytes.clone());
                // Local withdrawal must not wait for a writable site connection.
                live.drive_peer(&self.pending_captures, None, |peers| peers.withdraw_forwarding(pairs, files, watches)).await?;
            }
        }
        let Some(socket) = socket else { return Ok(()); };
        if self.hosting.is_some() && self.service_admission.is_none() {
            write(socket, &Command::SetAppForwardingLimit { limit, seq: self.forwarding_seq }, None).await?;
        }
        let state = self
            .live
            .as_ref()
            .and_then(|live| live.room.snapshot.borrow().clone());
        if let Some(state) = state {
            self.state(state, socket, BTreeSet::new()).await?;
        }
        Ok(())
    }

    async fn state(
        &mut self,
        state: Snapshot,
        socket: &mut Writer<'_>,
        retired: BTreeSet<(String, Uuid)>,
    ) -> Result<()> {
        // Once the directory confirms a seed, reconnects may only reopen it.
        for file in self.files.iter_mut().filter(|file| file.bootstrap) {
            if state.channel.managed_room_ids.contains(&file.id)
                || state.channel.rooms.iter().any(|room| room.id == file.id)
            {
                file.bootstrap = false;
                file.name.clear();
            }
        }
        if let Some(live) = &mut self.live {
            live.room_open_failures.retain(|id, _| self.hosting.as_ref().is_some_and(|hosting| {
                hosting.manages_room(&state, self.service_admission.is_some(), id)
            }));
            live.room.rooms.retain(|id, room| {
                room.binding().is_none()
                    || state.channel.rooms.iter().any(|summary| &summary.id == id)
                    || (self.service_admission.is_some()
                        && state.channel.managed_room_ids.contains(id))
            });
        }
        self.retire_missing_hosts(&state, socket, retired).await?;
        let retired: Vec<_> = self
            .pending_captures
            .iter()
            .filter_map(|(id, pending)| {
                (pending.closed()
                    || pending.scope().is_some_and(|scope| {
                        capture_binding(&state, &scope.room_id) != Some(scope.binding_id)
                    }))
                .then_some(id.clone())
            })
            .collect();
        for id in retired {
            self.pending_captures
                .remove(&id)
                .unwrap()
                .fail("room_unavailable".into());
        }
        if let Some(live) = &mut self.live {
            if let Some(user) = state
                .sessions
                .iter()
                .find(|session| session.id == live.session)
                .and_then(|session| state.users.iter().find(|user| user.id == session.user_id))
            {
                self.config.name.clone_from(&user.name);
            }
            if let Some(decision) = state
                .linked_forwarding
                .as_ref()
                .filter(|d| d.app_session_id == live.session)
            {
                if decision.limit_seq >= self.forwarding_seq {
                    if decision.limit_seq > 0
                        && live.retained()
                            .is_some_and(|retained| !decision.group_admitted.is_subset(retained))
                    {
                        self.min_valid_seq = self.min_valid_seq.max(decision.limit_seq);
                    }
                    live.local_retained = None;
                    live.confirmed_retained = Some(decision.group_admitted.clone());
                } else if live.local_retained.is_none() {
                    live.local_retained = piik_core::forwarding::shrink_retained(
                        self.forwarding_limit,
                        None,
                        Some(decision),
                    );
                }
            } else {
                live.confirmed_retained = None;
            }
            live.room.snapshot.send_replace(Some(state.clone()));
            let local = live.relay_capacity(self.forwarding_limit, self.forwarding_seq, self.min_valid_seq);
            let local_app = local.local_forwarding();
            publish_relay_capacity(self.hosting.as_ref(), Some(local));
            live.apply_forwarding(state, &local_app, &self.pending_captures, socket).await?;
        }
        #[cfg(feature = "capture")]
        self.restore_captures(socket).await?;
        Ok(())
    }

    #[cfg(feature = "capture")]
    async fn restore_captures(&mut self, socket: &mut Writer<'_>) -> Result<()> {
        self.retained.reap(false).await;
        let Some(live) = &mut self.live else { return Ok(()) };
        let candidates = self.retained.candidates(live.session);
        if candidates.is_empty() { return Ok(()); }
        let Some(state) = live.room.snapshot.borrow().clone() else { return Ok(()) };
        for (producer, desired, previous_id, entered, confirmed) in candidates {
            if self.pending_captures.values().any(|r| r.publication_id() == desired.id) { continue; }
            let binding = capture_binding(&state, &desired.room_id);
            if entered && binding.is_none() { continue; }
            let current = state.publications.iter().find(|p| p.id == desired.id && p.room_id == desired.room_id
                && p.session_id == live.session && p.kind == Kind::Screen);
            let screen = desired.screen.as_ref().ok_or_else(|| anyhow!("invalid_screen_publication"))?;
            let (step, command) = if !entered {
                (RestoreCaptureStep::Enter, Command::EnterRoom { room_id: desired.room_id.clone(), password: None, invite_key: None })
            } else if current.is_none() && confirmed {
                continue;
            } else if !confirmed && current.is_none_or(|p| p.video_settings != desired.video_settings) {
                (RestoreCaptureStep::Publish, Command::Publish { publication: PublicationInput {
                    previous_id: if current.is_none() { previous_id } else { None },
                    id: desired.id, room_id: desired.room_id.clone(), kind: Kind::Screen,
                    source: Some(screen.source.clone()), video_settings: desired.video_settings,
                } })
            } else {
                let current = current.unwrap();
                let current_screen = current.screen.as_ref().ok_or_else(|| anyhow!("invalid_screen_publication"))?;
                if current.paused != desired.paused {
                    (RestoreCaptureStep::Configure, Command::SetPaused { publication_id: desired.id, paused: desired.paused })
                } else if current_screen.direct_limit != screen.direct_limit {
                    (RestoreCaptureStep::Configure, Command::SetScreenDirectLimit { publication_id: desired.id, limit: screen.direct_limit })
                } else if current_screen.title != screen.title {
                    (RestoreCaptureStep::Configure, Command::SetTitle { publication_id: desired.id, title: screen.title.clone() })
                } else {
                    let scope = CaptureScope { room_id: desired.room_id.clone(), binding_id: binding.unwrap(), publication_id: desired.id };
                    let retained = self.retained.clone();
                    if let Err(err) = live.await_peer(&self.pending_captures, socket, |peers| peers.attach_retained(retained, producer, scope)).await {
                        if matches!(err.to_string().as_str(), "capture_unavailable" | "publication_unavailable") {
                            self.retained.stop(producer);
                        } else {
                            return Err(err);
                        }
                    }
                    continue;
                }
            };
            let request_id = Uuid::new_v4().to_string();
            self.pending_captures.insert(request_id.clone(), PendingCapture::Restore {
                producer, publication: desired.id, room: desired.room_id, step,
            });
            write(socket, &command, Some(&request_id)).await?;
        }
        Ok(())
    }

    async fn retire_missing_hosts(
        &mut self,
        state: &Snapshot,
        socket: &mut Writer<'_>,
        mut retired: BTreeSet<(String, Uuid)>,
    ) -> Result<()> {
        let Some(live) = self.live.as_ref() else {
            return Ok(());
        };
        retired.extend(state
            .channel
            .rooms
            .iter()
            .filter_map(|room| {
                room.delivery
                    .as_ref()
                    .filter(|delivery| {
                        delivery.host_session_id == live.session
                            && !live.room.rooms.contains_key(&room.id)
                    })
                    .map(|delivery| (room.id.clone(), delivery.binding_id))
            }));
        for (room_id, binding_id) in retired {
            write(
                socket,
                &Command::HostStop {
                    room_id,
                    binding_id,
                },
                None,
            )
            .await?;
        }
        Ok(())
    }
}

fn service_hosts_rooms(service_admitted: bool, state: &Snapshot) -> bool {
    service_admitted && state.channel.hosting_mode == piik_core::wire::HostingMode::Hosted
}

struct WelcomeFiles {
    candidates: Vec<(RoomFile, Option<Uuid>)>,
    ambiguous: BTreeSet<String>,
}

fn welcome_files(
    mut files: Vec<RoomFile>,
    directory: Option<PathBuf>,
    owned: BTreeMap<PathBuf, String>,
    resumed: bool,
) -> Result<WelcomeFiles> {
    let mut policies = BTreeMap::new();
    let mut ambiguous = BTreeSet::new();
    if let Some(directory) = directory {
        std::fs::create_dir_all(&directory)
            .map_err(|error| file_failure("create-room-directory", error.into()))?;
        let catalog = discover_room_ids(
            &directory,
            |path| {
                if let Some(id) = owned.get(path) {
                    return Ok(Some(id.clone()));
                }
                let Some(policy) = stored_room_policy(path)? else {
                    return Ok(None);
                };
                if !resumed {
                    policies.insert(path.to_owned(), (policy.id.clone(), policy.creator_id));
                }
                Ok(Some(policy.id))
            },
            |_path, error| {
                piik_core::storage::report_storage_error("discover-room", "room-store", error.as_ref());
                Ok(())
            },
        ).map_err(|error| file_failure("read-room-directory", error))?;
        for (id, file) in catalog {
            if let Ok(file) = file {
                if !files.iter().any(|known| known.path == file.path) {
                    files.push(file);
                }
            } else {
                log::warn!(target: "piik.app", "Storage discover-room failed: room={id} code=ambiguous");
                ambiguous.insert(id);
            }
        }
    }
    let candidates = files
        .into_iter()
        .filter_map(|mut file| {
            if resumed {
                return Some((file, None));
            }
            let identity = if let Some(id) = policies.remove(&file.path) {
                Some(id)
            } else {
                match std::fs::metadata(&file.path) {
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
                    Err(e) => {
                        piik_core::storage::report_storage_error("open-room", "room-store", &e);
                        return None;
                    }
                    Ok(_) => match stored_room_policy(&file.path) {
                        Ok(Some(policy)) => Some((policy.id, policy.creator_id)),
                        Ok(None) => return None,
                        Err(e) => {
                            piik_core::storage::report_storage_error("open-room", "room-store", e.as_ref());
                            return None;
                        }
                    },
                }
            };
            let creator = identity.map(|(id, creator)| {
                file.id = id;
                creator
            });
            Some((file, creator))
        })
        .collect();
    Ok(WelcomeFiles {
        candidates,
        ambiguous,
    })
}

/// Physical names are local storage, not room identities. Imported named rooms
/// use random filenames; the durable policy remains their one identity owner.
type DiscoveredRooms = BTreeMap<String, Result<RoomFile, &'static str>>;

fn available_room_files(directory: &std::path::Path) -> Result<DiscoveredRooms> {
    discover_rooms(directory, |_path, error| {
        piik_core::storage::report_storage_error("discover-room", "room-store", error.as_ref());
        Ok(())
    })
}

fn effective_restore_summary(
    backup: &RoomState,
    current: Option<&RoomState>,
) -> Result<RoomSummary> {
    let mut merged = backup.clone();
    if let Some(existing) = current {
        merged
            .preserve_authority_from(existing)
            .map_err(anyhow::Error::msg)?;
    }
    Ok(RoomSummary::from_policy(&merged))
}

fn stored_rooms(directory: &std::path::Path) -> Result<DiscoveredRooms> {
    discover_rooms(directory, |_, error| {
        if room_data_unavailable(&error) { Ok(()) } else { Err(error) }
    })
}

fn discover_rooms(
    directory: &std::path::Path,
    on_file_error: impl FnMut(&std::path::Path, anyhow::Error) -> Result<()>,
) -> Result<DiscoveredRooms> {
    discover_room_ids(
        directory,
        |p| Ok(stored_room_policy(p)?.map(|policy| policy.id)),
        on_file_error,
    )
}
fn discover_room_ids(
    directory: &std::path::Path,
    mut identity: impl FnMut(&std::path::Path) -> Result<Option<String>>,
    mut on_file_error: impl FnMut(&std::path::Path, anyhow::Error) -> Result<()>,
) -> Result<DiscoveredRooms> {
    let mut paths = std::fs::read_dir(directory)?
        .map(|entry| entry.map(|entry| entry.path()))
        .collect::<std::io::Result<Vec<_>>>()?;
    paths.sort();
    let mut files = BTreeMap::new();
    for path in paths {
        if path.extension().and_then(|value| value.to_str()) != Some("sqlite") {
            if let Err(error) = crate::hosted_room::reclaim_room_install(&path) {
                piik_core::storage::report_storage_error("staging-cleanup", "room-staging", &error);
            }
            continue;
        }
        let id = match identity(&path) {
            Ok(Some(id)) => id,
            Ok(None) => continue,
            Err(error) => {
                on_file_error(&path, error)?;
                continue;
            }
        };
        files
            .entry(id.clone())
            .and_modify(|file| *file = Err("room_unavailable"))
            .or_insert_with(|| {
                Ok(RoomFile {
                    path,
                    id,
                    name: String::new(),
                    bootstrap: false,
                })
            });
    }
    Ok(files)
}

fn stored_room_policy(path: &std::path::Path) -> Result<Option<RoomState>> {
    let read = || -> piik_core::storage::StoreResult<Option<RoomState>> {
        match std::fs::metadata(path) {
            Ok(metadata) if !metadata.is_file() => return Ok(None),
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        }
        match piik_core::storage::Storage::load_policy_readonly(path) {
            Ok(policy) => Ok(policy),
            Err(_) if !path.try_exists()? => Ok(None),
            // A crashed WAL database without -shm requires writable recovery before reading.
            Err(error) if piik_core::storage::sqlite::is_readonly_recovery(error.as_ref()) => {
                let store = match piik_core::storage::Storage::open_existing(path) {
                    Ok(store) => store,
                    Err(_) if !path.try_exists()? => return Ok(None),
                    Err(error) => return Err(error),
                };
                store.load()
            }
            Err(error) => Err(error),
        }
    };
    read().map_err(storage_error)
}

fn room_data_unavailable(error: &anyhow::Error) -> bool {
    if !error.is::<piik_core::storage::StorageDataError>() {
        return false;
    }
    piik_core::storage::report_storage_error("discover-room", "room-store", error.as_ref());
    true
}

async fn recv_optional<T>(rx: Option<&mut mpsc::UnboundedReceiver<T>>) -> Option<T> {
    match rx {
        Some(rx) => rx.recv().await,
        None => std::future::pending().await,
    }
}
async fn next_host_command(hosting: &mut Option<Hosting>) -> Option<HostCommand> {
    match hosting {
        Some(hosting) => hosting.commands.recv().await,
        None => std::future::pending().await,
    }
}

// Normalize the browser RTCIceServer shape into Native's typed configuration.
pub fn ice_server(mut value: serde_json::Value) -> Result<crate::peer::IceServer> {
    let object = value
        .as_object_mut()
        .ok_or_else(|| anyhow!("invalid_ice_server"))?;
    if let Some(serde_json::Value::String(url)) = object.get("urls") {
        object.insert("urls".into(), serde_json::json!([url]));
    }
    object.entry("username").or_insert_with(|| "".into());
    object.entry("credential").or_insert_with(|| "".into());
    serde_json::from_value(value).map_err(|_| anyhow!("invalid_ice_server"))
}

fn current(pairs: &BTreeSet<Uuid>, command: &Command) -> bool {
    if matches!(command, Command::InputPresence { .. }) { return true; }
    let pair = match command {
        Command::Signal { pair_id, .. }
        | Command::LinkState { pair_id, .. }
        | Command::FlowState { pair_id, .. }
        | Command::RoomDataState { pair_id, .. } => pair_id,
        _ => return false,
    };
    pairs.contains(pair)
}

fn publish_relay_capacity(hosting: Option<&Hosting>, next: Option<RelayCapacityState>) {
    if let Some(tx) = hosting.and_then(|host| host.relay_capacity.as_ref()) {
        tx.send_if_modified(|current| {
            if *current == next { return false; }
            *current = next;
            true
        });
    }
}

impl Live {
    fn retained(&self) -> Option<&BTreeSet<piik_core::forwarding::SenderSlot>> {
        self.local_retained.as_ref().or(self.confirmed_retained.as_ref())
    }

    fn relay_capacity(&self, relay_override: Option<u32>, seq: u64, min_valid_seq: u64) -> RelayCapacityState {
        RelayCapacityState { session_id: self.session, relay_override, seq, min_valid_seq, retained: self.retained().cloned() }
    }

    async fn apply_forwarding(
        &mut self,
        mut state: Snapshot,
        local_app: &piik_core::forwarding::LocalAppForwarding,
        captures: &BTreeMap<String, PendingCapture>,
        socket: &mut Writer<'_>,
    ) -> Result<()> {
        anyhow::ensure!(state.sessions.iter().any(|session| session.id == self.session), "session_expired");
        let updates = self.forwarding_budget.capacity_updates(self.session, local_app.limit, &state);
        let commands = self.forwarding_budget.apply_linked(self.session, local_app.limit, Some(local_app), &mut state);
        let wanted = self.forwarding_budget.pending_screen_copy().map(ScreenCheck::Candidate)
            .or_else(|| self.forwarding_budget.pending_screen_reference().map(ScreenCheck::Reference));
        let replace_check = self.screen_copy.as_ref().map(|(pending, _)| *pending) != wanted;
        if replace_check {
            self.screen_copy = None;
        }
        self.events.set_pairs(&state);
        self.room.retire_orphan_publications(
            None, &mut self.events, &self.peers, captures, socket,
        ).await?;
        self.await_peer(captures, socket, |peers| {
            peers.update(state.pairs, state.publications, state.files, state.watch_bytes)
        }).await?;
        if replace_check {
            if let Some(reply) = self.await_peer(captures, socket, |peers| peers.check_screen_copy(wanted)).await? {
                self.screen_copy = wanted.map(|pending| (pending, reply));
            }
        }
        for update in updates {
            write(socket, &update.command, update.request_id.as_deref()).await?;
        }
        for command in commands {
            write(socket, &command, None).await?;
        }
        Ok(())
    }

    async fn resync(&mut self, pending: &BTreeMap<String, PendingCapture>, socket: &mut Writer<'_>) -> Result<()> {
        self.replay_ice(pending, socket, true).await
    }

    async fn replay_ice(&mut self, pending: &BTreeMap<String, PendingCapture>, socket: &mut Writer<'_>, resumed: bool) -> Result<()> {
        let submit = self.await_peer(pending, socket, NativePeers::reserve_resync).await?;
        // Before this point cancellation leaves the batch here. Afterwards the peer actor owns it.
        let done = submit(self.events.take_ready(), resumed);
        self.await_peer(pending, socket, |_| async { Ok(done.await?) }).await
    }

    // A peer turn may emit signaling before completing. Drain the same bounded output
    // while awaiting it so neither owner waits for the other's full queue.
    async fn await_peer<'a, T, F: Future<Output = Result<T>>>(
        &'a mut self,
        pending: &BTreeMap<String, PendingCapture>,
        socket: &mut Writer<'_>,
        turn: impl FnOnce(&'a NativePeers) -> F,
    ) -> Result<T> {
        self.drive_peer(pending, Some(socket), turn).await
    }

    async fn drive_peer<'a, T, F: Future<Output = Result<T>>>(
        &'a mut self,
        pending: &BTreeMap<String, PendingCapture>,
        mut socket: Option<&mut Writer<'_>>,
        turn: impl FnOnce(&'a NativePeers) -> F,
    ) -> Result<T> {
        let mut turn = std::pin::pin!(turn(&self.peers));
        loop {
            tokio::select! {
                result = &mut turn => return result,
                command = self.events.commands.recv() => {
                    let command = command.ok_or_else(|| anyhow!("native_peer_stopped"))?;
                    if let Some(socket) = socket.as_deref_mut() {
                        self.events.process(command, &self.room, &self.peers, pending, socket).await?;
                    } else {
                        self.events.collect(command, None).await?;
                    }
                },
            }
        }
    }
}

// Give already accepted frames bounded time to finish after their carrier closed.
async fn carrier_drain_deadline(mut carrier_end: watch::Receiver<Option<Instant>>) {
    let ended = carrier_end.wait_for(|end| end.is_some()).await;
    let at = ended.ok().and_then(|end| *end);
    if let Some(at) = at {
        time::sleep_until(at + CARRIER_DRAIN_TIMEOUT).await;
    }
}

async fn next_screen_copy(
    pending: Option<&mut Option<ScreenCopyReply>>,
) -> (ScreenCheck, ScreenAnswer) {
    let Some(pending) = pending else { return std::future::pending().await };
    let Some((request, reply)) = pending.as_mut() else { return std::future::pending().await };
    let request = *request;
    let fits = reply.await.unwrap_or(ScreenAnswer::Unavailable);
    *pending = None;
    (request, fits)
}

async fn next_peer_event(rx: Option<&mut mpsc::Receiver<NativeEvent>>) -> Option<NativeEvent> {
    match rx {
        Some(rx) => rx.recv().await,
        None => std::future::pending().await,
    }
}

async fn write(socket: &mut Writer<'_>, command: &Command, request_id: Option<&str>) -> Result<()> {
    write_frame(socket, command_frame(command, request_id)?).await
}

fn command_frame(command: &Command, request_id: Option<&str>) -> Result<Message> {
    let mut value = serde_json::to_value(command)?;
    if let Some(id) = request_id {
        value
            .as_object_mut()
            .unwrap()
            .insert("requestId".into(), id.into());
    }
    let frame = value.to_string();
    if matches!(command, Command::Conversation { .. } | Command::ConversationFanout { .. })
        && frame.len() > conversation::CONVERSATION_FRAME_BYTES
    {
        bail!("control_frame_too_large");
    }
    Ok(Message::Text(frame.into()))
}

async fn write_frame(socket: &mut Writer<'_>, frame: Message) -> Result<()> {
    time::timeout(piik_core::wire::WS_WRITE_TIMEOUT, socket.send(frame))
        .await
        .map_err(|_| {
            tokio_tungstenite::tungstenite::Error::Io(std::io::ErrorKind::TimedOut.into())
        })??;
    Ok(())
}

// The acknowledged Leave retires domain resources before dropping a socket that
// may still contain unread state. Otherwise a TCP reset can overtake that command.
async fn leave<S>(socket: &mut WebSocketStream<S>)
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Send + Unpin,
{
    let _ = time::timeout(Duration::from_secs(5), async {
        write(socket, &Command::Leave, Some("native-leave")).await?;
        while let Some(message) = socket.next().await {
            match message? {
                Message::Text(text) => {
                    if let Ok(Event::Reply { request_id, room_id: None, result }) = serde_json::from_str(&text) {
                        if request_id == "native-leave" {
                            if !matches!(result, ReplyResult::Done) {
                                log::warn!("Native leave was not confirmed");
                            }
                            break;
                        }
                    }
                },
                Message::Ping(bytes) => write_frame(socket, Message::Pong(bytes)).await?,
                Message::Close(_) => break,
                _ => {},
            }
        }
        socket.close(None).await?;
        Ok::<_, anyhow::Error>(())
    }).await;
}
