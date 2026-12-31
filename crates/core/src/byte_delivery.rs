//! One engine for byte delivery through a room. A file's ranges from a holder and a
//! watched video's ranges from the sharer's App are the same job: read an extent of a
//! keyed resource from the supplier the room planned. The room writer owns who supplies
//! whom; the engine owns the extents in flight at one endpoint; the file reader beside it
//! owns a download's position and hash; adapters own lanes, local reads and sinks.
//!
//! The engine has no clock. A read waits while its plan has no supplier or its supplier
//! has its fill of requests, and the reader that asked decides how long.
use crate::file_room::{FileKey, FilePlan};
use crate::wire::{WatchBytePlan, WatchByteSource, WatchKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Weak};
use uuid::Uuid;

/// The largest message this engine sends on a pair's bulk lane. RFC 8831 section 6.6:
/// "As long as message interleaving is not supported, the sender SHOULD limit the maximum
/// message size to 16 KB", so that one message cannot monopolize the association the
/// control lane shares. A receiver sets no size of its own.
pub const FRAME_BYTES: usize = 16 * 1024;
/// The range used by ordinary file and media reads.
pub const RANGE_BYTES: usize = 64 * 1024;
/// The extents a download keeps on request or received and not yet written. A data
/// channel gives a reader no way to slow its sender, so what a reader asks for is what it
/// may have to hold: sixteen extents is 1 MiB for one download at each endpoint on its
/// path, and the ceiling it leaves is 1 MiB per round trip.
pub const READ_WINDOW: usize = 16;
/// Per-peer request credit, independently in each direction; local source reads share
/// a separate supplier window. Connection flow control follows RFC 9000 section 4.1.
/// At the ordinary extent size this is 20 MiB of payload credit; retained reader bytes
/// and transport buffers are additional memory.
pub const MAX_RANGES: usize = 320;
/// Pending messages on the reliable control lane. Bulk writers keep reply cursors.
pub const CONTROL_QUEUE: usize = MAX_RANGES * 4;
/// Reserve one cancellation per outstanding pull within the same ordered queue.
/// All frames already queued, including earlier cancellations, count against this limit.
pub const fn control_queue_frames(cancel: bool) -> usize {
    if cancel { CONTROL_QUEUE } else { CONTROL_QUEUE - MAX_RANGES }
}
pub const CONTROL_FRAME_BYTES: usize = 32768;
/// The codes a read can end with, on the wire and at a local reader. Any other code a
/// peer or an adapter gives is reported as `source_failed`, so nothing private to a
/// source crosses a relay.
const CODES: [&str; 8] = [
    "unavailable",
    "forbidden",
    "busy",
    "invalid_range",
    "invalid_response",
    "source_failed",
    "unsupported",
    "unknown_outcome",
];

/// What a read names. The envelope's `kind` says which key a control carries.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ByteKey {
    File(FileKey),
    Watch(WatchKey),
}

/// What one plan covers: one file, or one watch activity with every resource of its source.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ByteScope {
    File(FileKey),
    Watch { room_id: String, activity_id: Uuid },
}

impl ByteKey {
    /// The scope whose plan admits and supplies reads of this key.
    pub fn scope(&self) -> ByteScope {
        match self {
            Self::File(key) => ByteScope::File(key.clone()),
            Self::Watch(key) => ByteScope::Watch {
                room_id: key.room_id.clone(),
                activity_id: key.activity_id,
            },
        }
    }
    fn room_id(&self) -> &str {
        match self {
            Self::File(key) => &key.room_id,
            Self::Watch(key) => &key.room_id,
        }
    }
}
impl ByteScope {
    fn room_id(&self) -> &str {
        match self {
            Self::File(key) => &key.room_id,
            Self::Watch { room_id, .. } => room_id,
        }
    }
}
impl From<FileKey> for ByteKey {
    fn from(key: FileKey) -> Self {
        Self::File(key)
    }
}
impl From<WatchKey> for ByteKey {
    fn from(key: WatchKey) -> Self {
        Self::Watch(key)
    }
}

#[derive(Clone, Debug, PartialEq)]
enum ByteContent {
    /// The plan has the size, so a reply is its bytes alone.
    Fixed { size: u64, sha256: String },
    /// A reply describes itself: media type, total size, end. Another source is
    /// another delivery.
    Live { source: WatchByteSource },
}

/// The room's plan for one scope as this session sees it. Made from a `FilePlan` or a
/// `WatchBytePlan` of the session's snapshot.
#[derive(Clone, Debug, PartialEq)]
pub struct BytePlan {
    scope: ByteScope,
    /// This session reads the origin: the held file, or the page's media.
    origin: bool,
    upstream: Option<Uuid>,
    downstream: Vec<Uuid>,
    /// This session's own reader may read.
    receiving: bool,
    content: ByteContent,
}

impl BytePlan {
    pub fn file(plan: &FilePlan, session: Uuid) -> Self {
        Self {
            scope: ByteScope::File(FileKey {
                room_id: plan.room_id.clone(),
                message_seq: plan.message_seq,
                attachment_id: plan.attachment.id,
            }),
            origin: plan.source_id == Some(session),
            upstream: plan.upstream,
            downstream: plan.downstream.clone(),
            receiving: plan.receiving,
            content: ByteContent::Fixed {
                size: plan.attachment.size,
                sha256: plan.attachment.sha256.to_ascii_lowercase(),
            },
        }
    }
    pub fn watch(plan: &WatchBytePlan, session: Uuid) -> Self {
        Self {
            scope: ByteScope::Watch {
                room_id: plan.room_id.clone(),
                activity_id: plan.activity_id,
            },
            origin: plan.source.session_id == session,
            upstream: plan.upstream,
            downstream: plan.downstream.clone(),
            receiving: plan.receiving,
            content: ByteContent::Live {
                source: plan.source.clone(),
            },
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ControlRole {
    Request,
    Reply,
    Notice,
}

fn known_role(operation: &str) -> Option<ControlRole> {
    match operation {
        "pull" => Some(ControlRole::Request),
        "error" => Some(ControlRole::Reply),
        "cancel" => Some(ControlRole::Notice),
        _ => None,
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnknownControl<K> {
    #[serde(rename = "type", deserialize_with = "unknown_operation")]
    operation: String,
    pub role: ControlRole,
    pub key: K,
    pub request_id: Uuid,
}

// The untagged fallback must never accept a malformed known operation.
fn unknown_operation<'de, D: serde::Deserializer<'de>>(input: D) -> Result<String, D::Error> {
    let name = String::deserialize(input)?;
    if known_role(&name).is_some() {
        return Err(serde::de::Error::custom("malformed known control"));
    }
    Ok(name)
}

/// The one request and reply form for both kinds, carried in `ControlFrame::File` and
/// `ControlFrame::Watch`.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ByteControl<K> {
    Pull {
        key: K,
        request_id: Uuid,
        offset: u64,
        #[serde(deserialize_with = "Deserialize::deserialize")]
        length: Option<usize>,
    },
    Cancel {
        key: K,
        request_id: Uuid,
    },
    Error {
        key: K,
        request_id: Uuid,
        code: String,
    },
    #[serde(untagged)]
    Unknown(UnknownControl<K>),
}

/// The envelope's `kind` says which key the body carries.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "kind", content = "body", rename_all = "snake_case")]
pub enum ControlFrame {
    File(ByteControl<FileKey>),
    Watch(ByteControl<WatchKey>),
}

pub fn encode_control(frame: &ControlFrame) -> Result<Vec<u8>, &'static str> {
    let mut frame = serde_json::to_value(frame).map_err(|_| "invalid_control_frame")?;
    let body = &mut frame["body"];
    if let Some(role) = body["type"].as_str().and_then(known_role) {
        body["role"] = serde_json::json!(role);
    }
    let bytes = serde_json::to_vec(&frame).map_err(|_| "invalid_control_frame")?;
    if bytes.len() > CONTROL_FRAME_BYTES {
        return Err("control_frame_too_large");
    }
    Ok(bytes)
}

pub fn decode_control(bytes: &[u8]) -> Result<ControlFrame, &'static str> {
    if bytes.len() > CONTROL_FRAME_BYTES {
        return Err("control_frame_too_large");
    }
    #[derive(Deserialize)]
    struct Envelope {
        body: Header,
    }
    #[derive(Deserialize)]
    struct Header {
        #[serde(rename = "type")]
        operation: String,
        role: ControlRole,
    }
    let Envelope { body } = serde_json::from_slice(bytes).map_err(|_| "invalid_control_frame")?;
    if known_role(&body.operation).is_some_and(|expected| expected != body.role) {
        return Err("invalid_control_frame");
    }
    serde_json::from_slice(bytes).map_err(|_| "invalid_control_frame")
}

/// A whole reply: what a local read returns to the engine and what a reader receives.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ByteReply {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_size: Option<u64>,
    pub bytes: Vec<u8>,
    /// The reply reaches the end of the resource. The engine sets it for fixed content.
    #[serde(default)]
    pub eof: bool,
}

#[derive(Debug, Serialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ByteEffect {
    /// Send on the peer's control lane.
    SendControl {
        peer: Uuid,
        control: ControlFrame,
    },
    /// The bulk writer owns the reply until it is sent or retired.
    SendReply {
        peer: Uuid,
        key: ByteKey,
        request_id: Uuid,
        #[serde(skip)]
        frames: ReplyFrames,
    },
    /// The peer left the scope's downstream: drop its queued frames of that scope.
    DropScope {
        peer: Uuid,
        scope: ByteScope,
    },
    /// The peer cancelled a request: drop its queued frames of that request.
    DropRequest {
        peer: Uuid,
        request_id: Uuid,
    },
    /// Read the origin and answer with `read_result` or `read_failed`. For a file,
    /// `length` is exactly what the file holds at `offset`.
    Read {
        key: ByteKey,
        request_id: Uuid,
        offset: u64,
        length: Option<usize>,
    },
    /// Nobody wants this origin read any more. Its late answer is ignored.
    CancelRead {
        request_id: Uuid,
    },
    /// A read of `read` completed.
    Received {
        request_id: Uuid,
        result: ByteReply,
    },
    /// A read of `read` ended with one of the codes.
    Failed {
        request_id: Uuid,
        code: String,
    },
    /// Write to the download's sink and answer with `written`.
    Write {
        key: FileKey,
        offset: u64,
        bytes: Vec<u8>,
    },
    Complete {
        key: FileKey,
    },
    /// The download ended: a code, `interrupted`, or `hash_mismatch`.
    DownloadFailed {
        key: FileKey,
        code: String,
    },
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Header {
    request_id: Uuid,
    /// This frame's position in the resource.
    offset: u64,
    /// The whole reply's size, which may be zero.
    length: usize,
    eof: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    media_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    total_size: Option<u64>,
}

/// One consumer's reply. Fanout shares the immutable bytes; each writer has its own cursor.
#[derive(Debug)]
struct OutgoingReply {
    request_id: Uuid,
    offset: u64,
    reply: Arc<ByteReply>,
}

#[derive(Clone, Debug)]
pub struct ReplyFrames {
    data: Arc<OutgoingReply>,
    position: Option<usize>,
}
impl ReplyFrames {
    pub fn new(request_id: Uuid, offset: u64, reply: Arc<ByteReply>) -> Option<Self> {
        let length = reply.bytes.len();
        let data = Arc::new(OutgoingReply { request_id, offset, reply });
        let frames = Self { data, position: Some(0) };
        // The largest offset has the longest header. It must leave room for payload.
        let last = offset.checked_add(length.saturating_sub(1) as u64)?;
        let minimum_payload = usize::from(length != 0);
        (2 + frames.header(last).len() + minimum_payload <= FRAME_BYTES).then_some(frames)
    }
    fn header(&self, offset: u64) -> Vec<u8> {
        let reply = &self.data.reply;
        serde_json::to_vec(&Header {
            request_id: self.data.request_id, offset, length: reply.bytes.len(),
            eof: reply.eof, media_type: reply.media_type.clone(), total_size: reply.total_size,
        }).expect("a byte header contains only JSON scalars")
    }
    pub fn finished(&self) -> bool { self.position.is_none() }
}
impl Iterator for ReplyFrames {
    type Item = Vec<u8>;
    fn next(&mut self) -> Option<Self::Item> {
        let position = self.position?;
        let bytes = &self.data.reply.bytes;
        let header = self.header(self.data.offset + position as u64);
        let end = bytes.len().min(position.saturating_add(FRAME_BYTES - 2 - header.len()));
        let mut frame = Vec::with_capacity(2 + header.len() + end - position);
        frame.extend_from_slice(&(header.len() as u16).to_be_bytes());
        frame.extend_from_slice(&header);
        frame.extend_from_slice(&bytes[position..end]);
        self.position = (end < bytes.len()).then_some(end);
        Some(frame)
    }
}

/// The transport bounds a message and rule 5 bounds its bytes: a frame is malformed
/// only when its header does not fit the message or does not parse.
fn decode_frame(frame: &[u8]) -> Result<(Header, &[u8]), &'static str> {
    let (length, rest) = frame.split_at_checked(2).ok_or("invalid_frame")?;
    let length = u16::from_be_bytes([length[0], length[1]]) as usize;
    let (header, bytes) = rest.split_at_checked(length).ok_or("invalid_frame")?;
    let header = serde_json::from_slice(header).map_err(|_| "invalid_frame")?;
    Ok((header, bytes))
}

fn known_code(code: &str) -> &'static str {
    CODES
        .into_iter()
        .find(|known| *known == code)
        .unwrap_or("source_failed")
}

/// A null length reads one complete Watch playlist. Ordinary reads have a positive length.
fn valid_extent(key: &ByteKey, offset: u64, length: Option<usize>) -> bool {
    match length {
        None => offset == 0 && matches!(key, ByteKey::Watch(_)),
        Some(length) => length > 0 && offset.checked_add(length as u64).is_some(),
    }
}

impl ByteContent {
    /// Fixed content is described by its plan, so its reply carries nothing else.
    fn strip(&self, reply: &mut ByteReply) {
        if matches!(self, Self::Fixed { .. }) {
            reply.media_type = None;
            reply.total_size = None;
        }
    }
    /// Rule 5 for a reply of `length` bytes to a read of `asked` bytes at `offset`.
    fn accepts(&self, offset: u64, asked: Option<usize>, length: usize, reply: &ByteReply) -> bool {
        let Some(asked) = asked else {
            return matches!(self, Self::Live { .. })
                && offset == 0 && reply.eof && reply.total_size == Some(length as u64)
                && reply.media_type.as_deref() == Some("application/vnd.apple.mpegurl");
        };
        let (total, described) = match self {
            Self::Fixed { size, .. } => (Some(*size), true),
            Self::Live { .. } => (
                reply.total_size,
                reply
                    .media_type
                    .as_ref()
                    .is_some_and(|media| !media.is_empty()),
            ),
        };
        let Some(end) = offset.checked_add(length as u64) else {
            return false;
        };
        described
            && length <= asked
            && (length > 0 || reply.eof)
            && total.is_none_or(|total| end <= total && reply.eof == (end == total))
    }
}

type RoomPeers = BTreeMap<Uuid, BTreeSet<String>>;
/// A key, an offset and a length: reads that agree on all three share one range.
type Extent = (ByteKey, u64, Option<usize>);

/// Rule 2. A consumer is a party and a request, so one party may ask twice.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Consumer {
    Local(Uuid),
    Peer(Uuid, Uuid),
}
/// A supplier request has its own id, so a late answer to a retired one matches nothing.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Supplier {
    Waiting,
    Local(Uuid),
    Peer(Uuid, Uuid),
}
struct Range {
    consumers: BTreeMap<Consumer, Option<Exact>>,
    supplier: Supplier,
    /// The reply received so far and the length its frames declare.
    partial: Option<(ByteReply, usize)>,
    /// Rule 10: ranges that wait for a supplier take their turn in the order they opened.
    opened: u64,
}
struct Exact {
    end: u64,
    bytes: Vec<u8>,
}
struct Held {
    arrival: u64,
    key: ByteKey,
    offset: u64,
    length: Option<usize>,
}

enum Incoming {
    Pull { offset: u64, length: Option<usize> },
    Cancel,
    Error(String),
    Unknown(ControlRole),
}
enum Outgoing {
    Pull { offset: u64, length: Option<usize> },
    Cancel,
    Error(&'static str),
}

fn incoming<K: Into<ByteKey>>(control: ByteControl<K>) -> (ByteKey, Uuid, Incoming) {
    match control {
        ByteControl::Pull {
            key,
            request_id,
            offset,
            length,
        } => (key.into(), request_id, Incoming::Pull { offset, length }),
        ByteControl::Cancel { key, request_id } => (key.into(), request_id, Incoming::Cancel),
        ByteControl::Error {
            key,
            request_id,
            code,
        } => (key.into(), request_id, Incoming::Error(code)),
        ByteControl::Unknown(control) => (
            control.key.into(),
            control.request_id,
            Incoming::Unknown(control.role),
        ),
    }
}

fn send(peer: Uuid, key: &ByteKey, request_id: Uuid, body: Outgoing) -> ByteEffect {
    fn control<K>(key: K, request_id: Uuid, body: Outgoing) -> ByteControl<K> {
        match body {
            Outgoing::Pull { offset, length } => ByteControl::Pull {
                key,
                request_id,
                offset,
                length,
            },
            Outgoing::Cancel => ByteControl::Cancel { key, request_id },
            Outgoing::Error(code) => ByteControl::Error {
                key,
                request_id,
                code: code.into(),
            },
        }
    }
    let control = match key {
        ByteKey::File(key) => ControlFrame::File(control(key.clone(), request_id, body)),
        ByteKey::Watch(key) => ControlFrame::Watch(control(key.clone(), request_id, body)),
    };
    ByteEffect::SendControl { peer, control }
}

fn granted(room_peers: &RoomPeers, peer: Uuid, room_id: &str) -> bool {
    room_peers
        .get(&peer)
        .is_some_and(|rooms| rooms.contains(room_id))
}

/// Ends a supplier request nobody waits for. An upstream that holds the pull, or reads
/// for it, stops on the cancel. One that lost the room's grant learns from its own plan.
fn release(room_peers: &RoomPeers, key: &ByteKey, supplier: Supplier) -> Option<ByteEffect> {
    match supplier {
        Supplier::Waiting => None,
        Supplier::Local(request_id) => Some(ByteEffect::CancelRead { request_id }),
        Supplier::Peer(peer, request_id) => granted(room_peers, peer, key.room_id())
            .then(|| send(peer, key, request_id, Outgoing::Cancel)),
    }
}

/// The ten rules. It knows no reader: a local read is a request for a result.
#[derive(Default)]
struct Engine {
    /// Each scope's plan, with peers that lack the room's grant removed.
    scopes: BTreeMap<ByteScope, BytePlan>,
    ranges: BTreeMap<Extent, Range>,
    /// Rule 4, by peer and request.
    held: BTreeMap<(Uuid, Uuid), Held>,
    room_peers: RoomPeers,
    // The pair writer owns these requests until its cursor is retired.
    sending: BTreeMap<(Uuid, Uuid), Weak<OutgoingReply>>,
    /// Paired peers whose lane closed and has not opened again. A plan cannot clear it:
    /// a pull sent to an upstream whose lane is closed is answered into that closed lane,
    /// and the range would then count as supplied and miss the lane's return.
    lost: BTreeSet<Uuid>,
    /// Relative order of arriving held pulls and newly opened ranges.
    sequence: u64,
}

impl Engine {
    /// Rule 1 for a peer. A plan lists only peers granted its room.
    fn admits(&self, peer: Uuid, key: &ByteKey) -> bool {
        self.scopes
            .get(&key.scope())
            .is_some_and(|plan| plan.downstream.contains(&peer))
    }

    /// Rule 10 for a peer: the requests it has open here, the ranges it consumes and
    /// its held pulls together.
    fn requests_of(&self, peer: Uuid) -> usize {
        let (first, last) = (Uuid::nil(), Uuid::max());
        let consumed = |range: &Range| {
            let requests = Consumer::Peer(peer, first)..=Consumer::Peer(peer, last);
            range.consumers.range(requests).count()
        };
        self.ranges.values().map(consumed).sum::<usize>()
            + self.held.range((peer, first)..=(peer, last)).count()
            + self.sending.range((peer, first)..=(peer, last)).count()
    }

    /// Rule 10 for a supplier: the requests out to each. `None` is the local origin.
    fn requests_out(&self) -> BTreeMap<Option<Uuid>, usize> {
        let mut out = BTreeMap::new();
        for range in self.ranges.values() {
            let supplier = match range.supplier {
                Supplier::Waiting => continue,
                Supplier::Local(_) => None,
                Supplier::Peer(peer, _) => Some(peer),
            };
            *out.entry(supplier).or_default() += 1;
        }
        out
    }

    /// Tells one consumer how its read ended. A peer without the room's grant is not told.
    fn answer(&self, key: &ByteKey, consumer: Consumer, code: &'static str) -> Option<ByteEffect> {
        match consumer {
            Consumer::Local(request_id) => Some(ByteEffect::Failed {
                request_id,
                code: code.into(),
            }),
            Consumer::Peer(peer, request_id) => granted(&self.room_peers, peer, key.room_id())
                .then(|| send(peer, key, request_id, Outgoing::Error(code))),
        }
    }

    fn update(
        &mut self,
        plans: Vec<BytePlan>,
        room_peers: Vec<(Uuid, Vec<String>)>,
        retired: &BTreeSet<Uuid>,
    ) -> Vec<ByteEffect> {
        let room_peers: RoomPeers = room_peers
            .into_iter()
            .map(|(peer, rooms)| (peer, rooms.into_iter().collect()))
            .collect();
        self.sending.retain(|_, reply| reply.strong_count() != 0);
        let before = std::mem::replace(&mut self.room_peers, room_peers);
        let peers = &self.room_peers;
        // Rule 4: a held pull leaves with its pair, and with a grant it had and lost.
        self.held.retain(|(peer, _), held| {
            let room_id = held.key.room_id();
            peers.contains_key(peer)
                && (granted(peers, *peer, room_id) || !granted(&before, *peer, room_id))
        });
        // A pair that returns with a closed lane is reported lost again by its failed send.
        self.lost.retain(|peer| peers.contains_key(peer));
        let plans = plans
            .into_iter()
            .map(|mut plan| {
                let room_id = plan.scope.room_id();
                plan.upstream = plan.upstream.filter(|peer| granted(peers, *peer, room_id));
                plan.downstream
                    .retain(|peer| granted(peers, *peer, room_id));
                (plan.scope.clone(), plan)
            })
            .collect();
        let previous = std::mem::replace(&mut self.scopes, plans);
        // Rule 9. Content that became another source is a withdrawn scope and a new one.
        let kept = |scope: &ByteScope| {
            let plan = self.scopes.get(scope)?;
            let same = previous
                .get(scope)
                .is_none_or(|old| old.content == plan.content);
            same.then_some(plan)
        };
        let mut effects = Vec::new();
        for (scope, old) in &previous {
            let plan = kept(scope);
            effects.extend(
                old.downstream
                    .iter()
                    .filter(|peer| !plan.is_some_and(|plan| plan.downstream.contains(peer)))
                    .map(|peer| ByteEffect::DropScope {
                        peer: *peer,
                        scope: scope.clone(),
                    }),
            );
        }
        self.ranges.retain(|(key, ..), range| {
            let scope = key.scope();
            let plan = kept(&scope);
            let planned = previous.contains_key(&scope);
            range.consumers.retain(|consumer, _| {
                if matches!(consumer, Consumer::Local(id) if retired.contains(id)) { return false; }
                let admitted = match consumer {
                    // A read before its plan waits for it.
                    Consumer::Local(_) => plan.map_or(!planned, |plan| plan.receiving),
                    Consumer::Peer(peer, _) => {
                        plan.is_some_and(|plan| plan.downstream.contains(peer))
                    }
                };
                // Peers are not told: each learns from its own plan in the same turn.
                if let (false, Consumer::Local(request_id)) = (admitted, consumer) {
                    effects.push(ByteEffect::Failed {
                        request_id: *request_id,
                        code: "unavailable".into(),
                    });
                }
                admitted
            });
            // Rule 8: a range whose supplier the plan no longer names waits again, and
            // the old upstream is told while it still has the room.
            let supplied = match range.supplier {
                Supplier::Waiting => true,
                Supplier::Local(_) => plan.is_some_and(|plan| plan.origin),
                Supplier::Peer(peer, _) => {
                    plan.is_some_and(|plan| !plan.origin && plan.upstream == Some(peer))
                }
            };
            if !supplied || range.consumers.is_empty() {
                effects.extend(release(peers, key, range.supplier));
                range.supplier = Supplier::Waiting;
                range.partial = None;
            }
            !range.consumers.is_empty()
        });
        // Rule 4: newly admitted pulls follow already open ranges in arrival order.
        // Random peer and request IDs must not reorder the reader's pending window.
        let mut admitted: Vec<_> = self
            .held
            .iter()
            .filter(|((peer, _), held)| self.admits(*peer, &held.key))
            .map(|(slot, held)| (held.arrival, *slot))
            .collect();
        admitted.sort_unstable();
        for (_, (peer, request_id)) in admitted {
            if let Some(held) = self.held.remove(&(peer, request_id)) {
                let consumer = Consumer::Peer(peer, request_id);
                self.queue_part(held.key, held.offset, held.length, consumer, None);
            }
        }
        effects.extend(self.dispatch_waiting());
        effects
    }

    fn control(&mut self, peer: Uuid, frame: ControlFrame) -> Vec<ByteEffect> {
        let (key, request_id, body) = match frame {
            ControlFrame::File(control) => incoming(control),
            ControlFrame::Watch(control) => incoming(control),
        };
        // Rule 4: a peer with no pair is dropped.
        if !self.room_peers.contains_key(&peer) {
            return Vec::new();
        }
        let granted = granted(&self.room_peers, peer, key.room_id());
        let consumer = Consumer::Peer(peer, request_id);
        match body {
            Incoming::Pull { offset, length } if !valid_extent(&key, offset, length) => self
                .answer(&key, consumer, "invalid_range")
                .into_iter()
                .collect(),
            Incoming::Pull { offset, length } => {
                let slot = (peer, request_id);
                let length = length.map(|n| n.min(RANGE_BYTES));
                let extent = (key, offset, length);
                let consumes = |range: &Range| range.consumers.contains_key(&consumer);
                self.sending.retain(|_, reply| reply.strong_count() != 0);
                if self.sending.contains_key(&slot) || self.held.contains_key(&slot) || self.ranges.get(&extent).is_some_and(consumes) {
                    return Vec::new();
                }
                let (key, ..) = extent;
                // No request count is negotiated; busy reports local admission pressure.
                if self.requests_of(peer) >= MAX_RANGES {
                    return self.answer(&key, consumer, "busy").into_iter().collect();
                }
                if self.admits(peer, &key) {
                    return self.open(key, offset, length, consumer);
                }
                // Rule 4: the plan reaches two endpoints at different moments. The pull
                // waits until a plan lists its peer, the peer cancels it, the peer's lane
                // closes, or the pair loses the room.
                self.sequence += 1;
                self.held.insert(
                    slot,
                    Held {
                        arrival: self.sequence,
                        key,
                        offset,
                        length,
                    },
                );
                Vec::new()
            }
            Incoming::Cancel => {
                let slot = (peer, request_id);
                if self.held.get(&slot).is_some_and(|held| held.key == key) {
                    self.held.remove(&slot);
                }
                if !granted {
                    return Vec::new();
                }
                let mut effects =
                    self.drop_consumers(|wanted, other| *wanted == key && *other == consumer);
                // The adapter owns the delivered reply. Its live cursor still counts toward
                // this peer's request limit.
                effects.push(ByteEffect::DropRequest { peer, request_id });
                effects
            }
            Incoming::Error(code) if granted => self.supplier_failed(peer, &key, request_id, &code),
            Incoming::Unknown(ControlRole::Request) if granted => self
                .answer(&key, consumer, "unsupported")
                .into_iter()
                .collect(),
            Incoming::Unknown(ControlRole::Reply) if granted => {
                self.supplier_failed(peer, &key, request_id, "unknown_outcome")
            }
            Incoming::Error(_) | Incoming::Unknown(_) => Vec::new(),
        }
    }

    fn supplier_failed(
        &mut self,
        peer: Uuid,
        key: &ByteKey,
        request_id: Uuid,
        code: &str,
    ) -> Vec<ByteEffect> {
        // A reply names the key of the request it answers.
        match self.end_supply(Supplier::Peer(peer, request_id), Some(key)) {
            Some(extent) => self.fail_range(&extent, code),
            None => Vec::new(),
        }
    }

    fn chunk(&mut self, peer: Uuid, frame: &[u8]) -> Result<Vec<ByteEffect>, &'static str> {
        let (header, bytes) = decode_frame(frame)?;
        // A frame is found by its request.
        let supplier = Supplier::Peer(peer, header.request_id);
        let Some((extent, range)) = self
            .ranges
            .iter_mut()
            .find(|(_, range)| range.supplier == supplier)
        else {
            return Ok(Vec::new());
        };
        let (key, offset, asked) = extent;
        let Some(plan) = self.scopes.get(&key.scope()) else {
            return Ok(Vec::new());
        };
        let mut described = ByteReply {
            media_type: header.media_type,
            total_size: header.total_size,
            bytes: Vec::new(),
            eof: header.eof,
        };
        plan.content.strip(&mut described);
        let received = range
            .partial
            .as_ref()
            .map_or(0, |(reply, _)| reply.bytes.len());
        let valid = plan
            .content
            .accepts(*offset, *asked, header.length, &described)
            && range.partial.as_ref().is_none_or(|(reply, length)| {
                *length == header.length
                    && reply.eof == described.eof
                    && reply.media_type == described.media_type
                    && reply.total_size == described.total_size
            })
            && header.offset == offset + received as u64
            && bytes.len() <= header.length - received;
        let extent = extent.clone();
        if !valid {
            return Ok(self.fail_range(&extent, "invalid_response"));
        }
        let (reply, _) = range.partial.get_or_insert((described, header.length));
        if reply.bytes.try_reserve(bytes.len()).is_err() {
            return Ok(self.fail_range(&extent, "source_failed"));
        }
        reply.bytes.extend_from_slice(bytes);
        if reply.bytes.len() < header.length {
            return Ok(Vec::new());
        }
        let reply = std::mem::take(reply);
        range.supplier = Supplier::Waiting;
        Ok(self.deliver(&extent, reply))
    }

    /// Rule 1 for the session's own reader.
    fn read(
        &mut self,
        key: ByteKey,
        request_id: Uuid,
        offset: u64,
        length: Option<usize>,
    ) -> Vec<ByteEffect> {
        let consumer = Consumer::Local(request_id);
        let refused = if !valid_extent(&key, offset, length) {
            Some("invalid_range")
        } else if self
            .scopes
            .get(&key.scope())
            .is_some_and(|plan| !plan.receiving)
        {
            Some("forbidden")
        } else {
            None
        };
        match refused {
            Some(code) => self.answer(&key, consumer, code).into_iter().collect(),
            // A read before its plan waits for it.
            None => self.open(key, offset, length, consumer),
        }
    }

    fn cancel(&mut self, request_id: Uuid) -> Vec<ByteEffect> {
        self.drop_consumers(|_, consumer| *consumer == Consumer::Local(request_id))
    }

    fn read_result(&mut self, request_id: Uuid, mut reply: ByteReply) -> Vec<ByteEffect> {
        let Some(extent) = self.end_supply(Supplier::Local(request_id), None) else {
            return Vec::new();
        };
        let (key, offset, asked) = &extent;
        let length = reply.bytes.len();
        let valid = self.scopes.get(&key.scope()).is_some_and(|plan| {
            plan.content.strip(&mut reply);
            if let ByteContent::Fixed { size, .. } = plan.content {
                reply.eof = offset.checked_add(length as u64) == Some(size);
            }
            plan.content.accepts(*offset, *asked, length, &reply)
        });
        if valid {
            self.deliver(&extent, reply)
        } else {
            self.fail_range(&extent, "invalid_response")
        }
    }

    fn read_failed(&mut self, request_id: Uuid, code: &str) -> Vec<ByteEffect> {
        match self.end_supply(Supplier::Local(request_id), None) {
            Some(extent) => self.fail_range(&extent, code),
            None => Vec::new(),
        }
    }

    /// One send failed while the lane stands. A pull that was not sent ends its range.
    /// A reply that was not sent has no range left to end, since delivery removed it:
    /// its consumer is told, so that its read does not wait for the rest.
    fn send_failed(
        &mut self,
        peer: Uuid,
        key: &ByteKey,
        request_id: Uuid,
        code: &str,
    ) -> Vec<ByteEffect> {
        if let Some(extent) = self.end_supply(Supplier::Peer(peer, request_id), Some(key)) {
            return self.fail_range(&extent, code);
        }
        self.answer(key, Consumer::Peer(peer, request_id), known_code(code))
            .into_iter()
            .collect()
    }

    /// A pull can still be in transit on the ordered control lane when the bulk lane closes.
    fn peer_lost(&mut self, peer: Uuid, control_open: bool) -> Vec<ByteEffect> {
        self.lost.insert(peer);
        self.held.retain(|(holder, _), _| *holder != peer);
        let mut effects = Vec::new();
        for ((key, ..), range) in &mut self.ranges {
            if matches!(range.supplier, Supplier::Peer(supplier, _) if supplier == peer) {
                if control_open {
                    effects.extend(release(&self.room_peers, key, range.supplier));
                }
                range.supplier = Supplier::Waiting;
                range.partial = None;
            }
        }
        effects.extend(self.drop_consumers(
            |_, consumer| matches!(consumer, Consumer::Peer(consumer, _) if *consumer == peer),
        ));
        effects
    }

    fn peer_ready(&mut self, peer: Uuid) -> Vec<ByteEffect> {
        self.lost.remove(&peer);
        self.dispatch_waiting()
    }

    /// Rule 2 for an admitted consumer.
    fn open(
        &mut self,
        key: ByteKey,
        offset: u64,
        length: Option<usize>,
        consumer: Consumer,
    ) -> Vec<ByteEffect> {
        let exact = match consumer {
            Consumer::Local(_) => length.map(|n| Exact { end: offset + n as u64, bytes: Vec::new() }),
            Consumer::Peer(..) => None,
        };
        let Some(extent) = self.queue_part(key, offset, length, consumer, exact) else {
            return Vec::new();
        };
        let mut out = self.requests_out();
        self.dispatch(&extent, &mut out)
    }

    fn queue_part(&mut self, key: ByteKey, offset: u64, length: Option<usize>,
        consumer: Consumer, exact: Option<Exact>) -> Option<Extent> {
        let length = length.map(|n| n.min(RANGE_BYTES));
        let extent = (key, offset, length);
        if let Some(range) = self.ranges.get_mut(&extent) {
            range.consumers.insert(consumer, exact);
            return None;
        }
        self.sequence += 1;
        let range = Range {
            consumers: BTreeMap::from([(consumer, exact)]),
            supplier: Supplier::Waiting,
            partial: None,
            opened: self.sequence,
        };
        self.ranges.insert(extent.clone(), range);
        Some(extent)
    }

    /// Rules 3 and 10 for one waiting range. `out` counts the requests out by supplier.
    fn dispatch(
        &mut self,
        extent: &Extent,
        out: &mut BTreeMap<Option<Uuid>, usize>,
    ) -> Vec<ByteEffect> {
        let (key, offset, length) = extent;
        let Some(plan) = self.scopes.get(&key.scope()) else {
            return Vec::new();
        };
        let mut read = *length;
        if let ByteContent::Fixed { size, .. } = plan.content {
            if *offset > size {
                return self.end_range(extent, "invalid_range");
            }
            read = read.map(|length| (size - offset).min(length as u64) as usize);
        }
        let supplier = if plan.origin {
            None
        } else if let Some(peer) = plan.upstream.filter(|peer| !self.lost.contains(peer)) {
            Some(peer)
        } else {
            return Vec::new();
        };
        let requests = out.entry(supplier).or_default();
        if *requests >= MAX_RANGES {
            return Vec::new();
        }
        *requests += 1;
        let request_id = Uuid::new_v4();
        let (supplier, effect) = match supplier {
            None => {
                let read = ByteEffect::Read {
                    key: key.clone(),
                    request_id,
                    offset: *offset,
                    length: read,
                };
                (Supplier::Local(request_id), read)
            }
            Some(peer) => {
                let pull = Outgoing::Pull {
                    offset: *offset,
                    length: *length,
                };
                let pull = send(peer, key, request_id, pull);
                (Supplier::Peer(peer, request_id), pull)
            }
        };
        let Some(range) = self.ranges.get_mut(extent) else {
            return Vec::new();
        };
        range.supplier = supplier;
        vec![effect]
    }

    /// Gives every waiting range its turn, in the order the ranges opened. It runs
    /// wherever a supplier request may have ended or a supplier may have appeared.
    fn dispatch_waiting(&mut self) -> Vec<ByteEffect> {
        let mut waiting: Vec<_> = self
            .ranges
            .iter()
            .filter(|(_, range)| range.supplier == Supplier::Waiting)
            .map(|(extent, range)| (range.opened, extent.clone()))
            .collect();
        waiting.sort_unstable_by_key(|(opened, _)| *opened);
        let mut out = self.requests_out();
        waiting
            .iter()
            .flat_map(|(_, extent)| self.dispatch(extent, &mut out))
            .collect()
    }

    /// The supplier request is over: answered, failed, or never sent.
    fn end_supply(&mut self, supplier: Supplier, key: Option<&ByteKey>) -> Option<Extent> {
        let (extent, range) = self.ranges.iter_mut().find(|((wanted, ..), range)| {
            range.supplier == supplier && key.is_none_or(|key| key == wanted)
        })?;
        range.supplier = Supplier::Waiting;
        Some(extent.clone())
    }

    /// Rule 6: a complete reply goes to every consumer, and the range is gone.
    fn deliver(&mut self, extent: &Extent, reply: ByteReply) -> Vec<ByteEffect> {
        let Some(range) = self.ranges.remove(extent) else {
            return Vec::new();
        };
        let (key, offset, _) = extent;
        if range.consumers.len() == 1 {
            if let Some((Consumer::Local(request_id), exact)) = range.consumers.first_key_value() {
                if exact.as_ref().is_none_or(|read| read.bytes.is_empty()
                    && (reply.eof || *offset + reply.bytes.len() as u64 == read.end)) {
                    let mut effects = vec![ByteEffect::Received { request_id: *request_id, result: reply }];
                    effects.extend(self.dispatch_waiting());
                    return effects;
                }
            }
        }
        let reply = Arc::new(reply);
        let mut effects = Vec::new();
        for (consumer, exact) in range.consumers {
            match consumer {
                Consumer::Local(request_id) => {
                    let bytes = if let Some(mut exact) = exact {
                        exact.bytes.extend_from_slice(&reply.bytes);
                        let next = *offset + reply.bytes.len() as u64;
                        if next < exact.end && !reply.eof {
                            let remaining = (exact.end - next) as usize;
                            self.queue_part(key.clone(), next, Some(remaining), consumer, Some(exact));
                            continue;
                        }
                        exact.bytes
                    } else {
                        reply.bytes.clone()
                    };
                    let result = ByteReply {
                        bytes,
                        media_type: reply.media_type.clone(),
                        total_size: reply.total_size,
                        eof: reply.eof,
                    };
                    effects.push(ByteEffect::Received { request_id, result });
                }
                Consumer::Peer(peer, request_id) => {
                    if let Some(frames) = ReplyFrames::new(request_id, *offset, reply.clone()) {
                        self.sending.insert((peer, request_id), Arc::downgrade(&frames.data));
                        effects.push(ByteEffect::SendReply { peer, key: key.clone(), request_id, frames });
                    } else {
                        effects.push(send(peer, key, request_id, Outgoing::Error("source_failed")));
                    }
                }
            }
        }
        effects.extend(self.dispatch_waiting());
        effects
    }

    /// Rule 7 for a range whose supplier request was out.
    fn fail_range(&mut self, extent: &Extent, code: &str) -> Vec<ByteEffect> {
        let mut effects = self.end_range(extent, code);
        effects.extend(self.dispatch_waiting());
        effects
    }

    /// Rule 7.
    fn end_range(&mut self, extent: &Extent, code: &str) -> Vec<ByteEffect> {
        let Some(range) = self.ranges.remove(extent) else {
            return Vec::new();
        };
        let code = known_code(code);
        let mut effects: Vec<_> = release(&self.room_peers, &extent.0, range.supplier)
            .into_iter()
            .collect();
        effects.extend(
            range
                .consumers
                .into_iter()
                .filter_map(|(consumer, _)| self.answer(&extent.0, consumer, code)),
        );
        effects
    }

    /// Removes the consumers chosen, then every range nobody wants (rule 8).
    fn drop_consumers(
        &mut self,
        mut gone: impl FnMut(&ByteKey, &Consumer) -> bool,
    ) -> Vec<ByteEffect> {
        let mut effects = Vec::new();
        let mut ended = false;
        let room_peers = &self.room_peers;
        self.ranges.retain(|(key, ..), range| {
            range.consumers.retain(|consumer, _| !gone(key, consumer));
            if !range.consumers.is_empty() {
                return true;
            }
            effects.extend(release(room_peers, key, range.supplier));
            ended |= range.supplier != Supplier::Waiting;
            false
        });
        if ended {
            effects.extend(self.dispatch_waiting());
        }
        effects
    }
}

#[derive(PartialEq, Eq)]
enum Slot {
    Requested(Uuid),
    Received(Vec<u8>),
}

enum Admission {
    Pending,
    Receiving,
    Suspended(ByteContent),
}

/// The file reader's state for one download. It keeps a window of extents on request
/// from its write position, holds a completed extent until every earlier one is written,
/// then hashes it and hands it to the sink: one write at a time, in file order.
struct Download {
    /// The write position: everything before it is written.
    offset: u64,
    hash: Sha256,
    /// The length of the extent at the sink.
    writing: Option<usize>,
    /// Extents after the one at the sink, by offset.
    extents: BTreeMap<u64, Slot>,
    admission: Admission,
}

/// The engine and the file reader of one session. Every method returns the effects the
/// adapter carries out, in order.
#[derive(Default)]
pub struct ByteDelivery {
    engine: Engine,
    downloads: BTreeMap<FileKey, Download>,
}

impl ByteDelivery {
    pub fn new() -> Self {
        Self::default()
    }

    /// The session's plans and the rooms each paired peer is granted, from one snapshot.
    pub fn update(
        &mut self,
        plans: Vec<BytePlan>,
        room_peers: Vec<(Uuid, Vec<String>)>,
    ) -> Vec<ByteEffect> {
        self.update_retiring(plans, room_peers, Vec::new())
    }

    /// Retire every affected reader before returning credit under the new plans.
    /// Each entry suspends the download when true and cancels it otherwise.
    /// The owner cancels on expiry or calls start_download after fresh admission.
    pub fn update_retiring(
        &mut self,
        plans: Vec<BytePlan>,
        room_peers: Vec<(Uuid, Vec<String>)>,
        retiring: Vec<(FileKey, bool)>,
    ) -> Vec<ByteEffect> {
        let mut retired = BTreeSet::new();
        for (key, suspend) in retiring {
            let extents = if suspend {
                self.suspend_reads(&key)
            } else {
                self.downloads.remove(&key).map(|download| download.extents)
            };
            if let Some(extents) = extents {
                retired.extend(Self::requested(extents));
            }
        }
        let effects = self.engine.update(plans, room_peers, &retired);
        let mut effects = self.settle(effects);
        effects.extend(self.advance_all());
        effects
    }

    /// A control frame from a peer's control lane.
    pub fn control(&mut self, peer: Uuid, frame: ControlFrame) -> Vec<ByteEffect> {
        let effects = self.engine.control(peer, frame);
        self.settle(effects)
    }

    /// A message from a peer's bulk lane. An error is a malformed frame.
    pub fn chunk(&mut self, peer: Uuid, frame: &[u8]) -> Result<Vec<ByteEffect>, &'static str> {
        let effects = self.engine.chunk(peer, frame)?;
        Ok(self.settle(effects))
    }

    /// A read of the session's own reader. It ends with `Received` or `Failed`, or with
    /// nothing after `cancel`. It waits while its plan has no supplier or its supplier
    /// has its fill of requests, and is never answered `busy` by this session: the
    /// reader's bound is its own. A finite local read joins the positive prefixes
    /// returned by peer pulls until it reaches the requested length or EOF.
    pub fn read(
        &mut self,
        key: ByteKey,
        request_id: Uuid,
        offset: u64,
        length: impl Into<Option<usize>>,
    ) -> Vec<ByteEffect> {
        self.engine.read(key, request_id, offset, length.into())
    }

    /// The reader no longer wants a read of `read`.
    pub fn cancel(&mut self, request_id: Uuid) -> Vec<ByteEffect> {
        self.engine.cancel(request_id)
    }

    /// The answer to a `Read` effect.
    pub fn read_result(&mut self, request_id: Uuid, reply: ByteReply) -> Vec<ByteEffect> {
        let effects = self.engine.read_result(request_id, reply);
        self.settle(effects)
    }

    /// A `Read` effect the adapter could not perform.
    pub fn read_failed(&mut self, request_id: Uuid, code: &str) -> Vec<ByteEffect> {
        let effects = self.engine.read_failed(request_id, code);
        self.settle(effects)
    }

    /// A `SendControl` pull or a `SendReply` could not be sent while the lane stands.
    /// A failed error or cancel is not reported.
    pub fn send_failed(
        &mut self,
        peer: Uuid,
        key: &ByteKey,
        request_id: Uuid,
        code: &str,
    ) -> Vec<ByteEffect> {
        let effects = self.engine.send_failed(peer, key, request_id, code);
        self.settle(effects)
    }

    /// The peer can no longer receive controls.
    pub fn peer_lost(&mut self, peer: Uuid) -> Vec<ByteEffect> {
        self.engine.peer_lost(peer, false)
    }

    /// Cancel outstanding pulls on the surviving control lane before retrying on a new bulk lane.
    pub fn bulk_lost(&mut self, peer: Uuid) -> Vec<ByteEffect> {
        self.engine.peer_lost(peer, true)
    }

    /// The lane to a peer opened.
    pub fn peer_ready(&mut self, peer: Uuid) -> Vec<ByteEffect> {
        self.engine.peer_ready(peer)
    }

    /// The sink exists before starting. Admission may arrive in the next snapshot.
    pub fn start_download(&mut self, key: FileKey) -> Vec<ByteEffect> {
        let download = self.downloads.entry(key.clone()).or_insert_with(|| Download {
            offset: 0,
            hash: Sha256::new(),
            writing: None,
            extents: BTreeMap::new(),
            admission: Admission::Pending,
        });
        if let Admission::Suspended(content) = &download.admission {
            let Some(plan) = self.engine.scopes.get(&ByteScope::File(key.clone())).filter(|p| p.receiving) else {
                return Vec::new();
            };
            if &plan.content != content {
                return self.fail_download(&key, "unavailable");
            }
            download.admission = Admission::Receiving;
        }
        self.advance(&key)
    }

    // A write already handed to the sink still owns its one acknowledgement.
    fn suspend_reads(&mut self, key: &FileKey) -> Option<BTreeMap<u64, Slot>> {
        let download = self.downloads.get_mut(key)?;
        if !matches!(download.admission, Admission::Receiving) { return None; }
        let plan = self.engine.scopes.get(&ByteScope::File(key.clone()))?;
        download.admission = Admission::Suspended(plan.content.clone());
        Some(std::mem::take(&mut download.extents))
    }

    /// The person or the sink ended the download. Nothing is reported for it.
    pub fn cancel_download(&mut self, key: &FileKey) -> Vec<ByteEffect> {
        match self.downloads.remove(key) {
            Some(download) => self.cancel_reads(download.extents),
            None => Vec::new(),
        }
    }

    /// The sink wrote a `Write` effect.
    pub fn written(&mut self, key: &FileKey, offset: u64, length: usize) -> Vec<ByteEffect> {
        match self.downloads.get_mut(key) {
            Some(download) if download.offset == offset && download.writing == Some(length) => {
                download.offset += length as u64;
                download.writing = None;
                self.advance(key)
            }
            _ => Vec::new(),
        }
    }

    fn requested(extents: BTreeMap<u64, Slot>) -> impl Iterator<Item = Uuid> {
        extents.into_values().filter_map(|slot| match slot {
            Slot::Requested(id) => Some(id),
            Slot::Received(_) => None,
        })
    }

    fn cancel_reads(&mut self, extents: BTreeMap<u64, Slot>) -> Vec<ByteEffect> {
        // Return credit once, after removing the entire window. Otherwise a
        // queued extent from this same window could be dispatched as we cancel.
        let requests: BTreeSet<_> = Self::requested(extents).map(Consumer::Local).collect();
        if requests.is_empty() { return Vec::new(); }
        self.engine.drop_consumers(|_, consumer| requests.contains(consumer))
    }

    /// Turns the engine's results for a download's read into the file reader's effects.
    fn settle(&mut self, effects: Vec<ByteEffect>) -> Vec<ByteEffect> {
        let mut settled = Vec::with_capacity(effects.len());
        // The reads of a download this batch has ended: its one report covers them.
        let mut ended = BTreeSet::new();
        for effect in effects {
            let request = match &effect {
                ByteEffect::Received { request_id, .. } | ByteEffect::Failed { request_id, .. } => {
                    Some(*request_id)
                }
                _ => None,
            };
            if request.is_some_and(|request| ended.contains(&request)) {
                continue;
            }
            let reader = request.and_then(|request| {
                let request = Slot::Requested(request);
                self.downloads.iter_mut().find_map(|(key, download)| {
                    let offset = download
                        .extents
                        .iter()
                        .find(|(_, slot)| **slot == request)?
                        .0;
                    Some((key.clone(), *offset, download))
                })
            });
            match (effect, reader) {
                (ByteEffect::Received { result, .. }, Some((key, offset, download))) => {
                    download
                        .extents
                        .insert(offset, Slot::Received(result.bytes));
                    settled.extend(self.advance(&key));
                }
                (ByteEffect::Failed { code, .. }, Some((key, _, download))) => {
                    ended.extend(download.extents.values().filter_map(|slot| match slot {
                        Slot::Requested(request_id) => Some(*request_id),
                        Slot::Received(_) => None,
                    }));
                    settled.extend(self.fail_download(&key, &code));
                }
                (effect, _) => settled.push(effect),
            }
        }
        settled
    }

    /// Any code on any extent ends the download. One that had written bytes reports
    /// the lost source as an interruption.
    fn fail_download(&mut self, key: &FileKey, code: &str) -> Vec<ByteEffect> {
        let Some(download) = self.downloads.remove(key) else {
            return Vec::new();
        };
        let code = if code == "unavailable" && download.offset > 0 {
            "interrupted"
        } else {
            code
        };
        let mut effects = self.cancel_reads(download.extents);
        effects.push(ByteEffect::DownloadFailed {
            key: key.clone(),
            code: code.into(),
        });
        effects
    }

    fn advance_all(&mut self) -> Vec<ByteEffect> {
        let keys: Vec<_> = self.downloads.keys().cloned().collect();
        keys.iter().flat_map(|key| self.advance(key)).collect()
    }

    /// Hands the next extent in file order to a free sink, completes the download at
    /// the file's size, and tops the window up.
    fn advance(&mut self, key: &FileKey) -> Vec<ByteEffect> {
        let Some(download) = self.downloads.get_mut(key) else {
            return Vec::new();
        };
        if matches!(download.admission, Admission::Suspended(_)) {
            return Vec::new();
        }
        let plan = self
            .engine
            .scopes
            .get(&ByteScope::File(key.clone()))
            .filter(|plan| plan.receiving);
        let Some(plan) = plan else {
            return if matches!(download.admission, Admission::Receiving) {
                self.fail_download(key, "unavailable")
            } else {
                Vec::new()
            };
        };
        download.admission = Admission::Receiving;
        let ByteContent::Fixed { size, sha256 } = &plan.content else {
            unreachable!("a file's plan has fixed content")
        };
        let mut effects = Vec::new();
        if download.writing.is_none() {
            let next = download.extents.first_key_value();
            if matches!(next, Some((offset, Slot::Received(_))) if *offset == download.offset) {
                if let Some((offset, Slot::Received(bytes))) = download.extents.pop_first() {
                    download.hash.update(&bytes);
                    download.writing = Some(bytes.len());
                    let key = key.clone();
                    effects.push(ByteEffect::Write { key, offset, bytes });
                }
            } else if download.offset == *size {
                let matches = self.downloads.remove(key).is_some_and(|download| {
                    format!("{:x}", download.hash.finalize()).eq_ignore_ascii_case(sha256)
                });
                let key = key.clone();
                return vec![if matches {
                    ByteEffect::Complete { key }
                } else {
                    let code = "hash_mismatch".into();
                    ByteEffect::DownloadFailed { key, code }
                }];
            }
        }
        // A read asked before its supplier can take it waits in the engine as a
        // descriptor, and the engine never refuses the session's own reader a place.
        let mut reads = Vec::new();
        let mut position = download.offset + download.writing.unwrap_or(0) as u64;
        let mut held = download.extents.len() + usize::from(download.writing.is_some());
        while held < READ_WINDOW && position < *size {
            let length = (size - position).min(RANGE_BYTES as u64) as usize;
            download.extents.entry(position).or_insert_with(|| {
                let request_id = Uuid::new_v4();
                reads.push((request_id, position, length));
                held += 1;
                Slot::Requested(request_id)
            });
            position += RANGE_BYTES as u64;
        }
        for (request_id, offset, length) in reads {
            let key = ByteKey::File(key.clone());
            effects.extend(self.engine.read(key, request_id, offset, Some(length)));
        }
        effects
    }
}

#[cfg(test)]
#[path = "byte_delivery_tests.rs"]
mod tests;
