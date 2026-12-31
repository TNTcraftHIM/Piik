//! Live room conversation routed by the authenticated site session.
use crate::{
    attachment::AttachmentDescriptor,
    history::{HistoryRequest, HistoryResult, MessageReactionSnapshot, MessageReactions, StoredMessage},
    wire::ChatMessage,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use uuid::Uuid;

pub const CONVERSATION_FRAME_BYTES: usize = 1024 * 1024;
pub const INTERACTION_INTERVAL_MS: u64 = 800;
pub const INTERACTION_REACTIONS: &[&str] = &[
    "thumbsup",
    "thumbsdown",
    "laugh",
    "clown",
    "eyeroll",
    "eyes",
    "wow",
    "wave",
    "heart",
    "clap",
    "party",
    "fire",
    "star",
    "sleep",
    "tomato",
    "poop",
];

#[derive(Clone, Deserialize, Serialize)]
pub struct ConversationPacket {
    #[serde(flatten)]
    pub address: ConversationAddress,
    #[serde(flatten)]
    // A live notice has a distinct envelope on each socket but a single immutable body.
    body: std::sync::Arc<Map<String, Value>>,
}

impl ConversationPacket {
    pub fn from_message(message: &impl Serialize) -> Result<Self, &'static str> {
        serde_json::to_value(message)
            .and_then(serde_json::from_value)
            .map_err(|_| "invalid_conversation")
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationAddress {
    pub room_id: String,
    pub binding_id: Uuid,
    pub sender: Uuid,
    pub recipient: Uuid,
    pub request_id: String,
}
/// Only the authenticated domain facts used to verify conversation delivery.
/// Extra activity descriptions are unrelated; required authority fields have no defaults.
#[derive(Deserialize)]
pub struct ConversationView {
    channel: ConversationChannel,
    sessions: Vec<ConversationSession>,
}
#[derive(Deserialize)]
struct ConversationChannel {
    rooms: Vec<ConversationRoom>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConversationSession {
    id: Uuid,
}
#[derive(Deserialize)]
struct ConversationRoom {
    id: String,
    #[serde(flatten)]
    scope: ConversationScope,
}
#[derive(Clone, Copy, Deserialize)]
struct ConversationScope {
    // The row's names; a row without them permits nothing.
    #[serde(rename = "can", default, deserialize_with = "reads")]
    reads: bool,
    available: bool,
    delivery: Option<ConversationHost>,
}
#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConversationHost {
    host_session_id: Uuid,
    binding_id: Uuid,
}

/// Validates the packet role against the current writer.
pub struct ConversationBody<'a> {
    pub role: ConversationRole,
    pub raw: &'a Value,
    pub kind: String,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum ConversationRole {
    Command,
    Record,
    Notice,
}

impl<'a> ConversationBody<'a> {
    pub fn read(
        packet: &'a ConversationPacket,
        address: &ConversationAddress,
        writer: Uuid,
    ) -> Result<Self, &'static str> {
        let body = &packet.body;
        let (role, raw) = match (body.get("command"), body.get("record"), body.get("notice")) {
            (Some(raw), None, None) => (ConversationRole::Command, raw),
            (None, Some(raw), None) => (ConversationRole::Record, raw),
            (None, None, Some(raw)) => (ConversationRole::Notice, raw),
            _ => return Err("invalid_conversation"),
        };
        let expected_writer = if role == ConversationRole::Command {
            address.recipient
        } else {
            address.sender
        };
        if expected_writer != writer {
            return Err("invalid_conversation_sender");
        }
        let kind = raw.get("type").and_then(Value::as_str).ok_or("invalid_conversation")?.to_owned();
        Ok(Self { role, raw, kind })
    }
}

#[derive(Serialize)]
#[serde(tag = "role", rename_all = "snake_case")]
pub enum ReceivedConversation {
    Command(ConversationAddress),
    Record {
        #[serde(flatten)]
        address: ConversationAddress,
        record: ConversationRecord,
    },
    Notice {
        #[serde(flatten)]
        address: ConversationAddress,
        notice: ConversationRecord,
    },
    UnknownRecord(ConversationAddress),
    Ignored,
}

impl ConversationView {
    pub fn verify(
        &self,
        packet: &ConversationPacket,
        local: Uuid,
    ) -> Result<ReceivedConversation, &'static str> {
        let address = packet.address.clone();
        if !self.sessions.iter().any(|session| session.id == address.sender) {
            return Err("session_expired");
        }
        let scope = self
            .channel
            .rooms
            .iter()
            .find(|room| room.id == address.room_id)
            .map(|room| room.scope)
            .filter(|scope| scope.reads && scope.available)
            .ok_or("room_unavailable")?;
        let delivery = scope.delivery.ok_or("room_host_offline")?;
        if address.recipient != local
            || address.binding_id != delivery.binding_id
            || !crate::wire::valid_id(&address.request_id)
            || (address.sender != delivery.host_session_id
                && address.recipient != delivery.host_session_id)
        {
            return Err("invalid_conversation_scope");
        }
        let body = ConversationBody::read(packet, &address, delivery.host_session_id)?;
        match body.role {
            ConversationRole::Command => Ok(ReceivedConversation::Command(address)),
            ConversationRole::Record | ConversationRole::Notice => {
                let record = match serde::Deserialize::deserialize(body.raw) {
                    Ok(record) => record,
                    Err(_) if body.kind == "reaction" && unfamiliar_reaction_choice(body.raw) => {
                        ConversationRecord::Unknown
                    }
                    Err(_) => return Err("invalid_conversation"),
                };
                Ok(match (body.role, record) {
                    (ConversationRole::Record, ConversationRecord::Unknown) => {
                        ReceivedConversation::UnknownRecord(address)
                    }
                    (ConversationRole::Notice, ConversationRecord::Unknown) => {
                        ReceivedConversation::Ignored
                    }
                    (ConversationRole::Record, record) => {
                        ReceivedConversation::Record { address, record }
                    }
                    (_, notice) => ReceivedConversation::Notice { address, notice },
                })
            }
        }
    }
}

// Classify failed wire reads without relaxing stored reaction validation.
fn unfamiliar_view_source(kind: Option<&str>) -> bool {
    kind.is_some_and(|kind| !kind.is_empty() && !matches!(kind, "screen" | "watch"))
}

pub(crate) fn unfamiliar_reaction_target(target: &Value) -> bool {
    match target["type"].as_str() {
        Some("source") => unfamiliar_view_source(target["source"]["kind"].as_str()),
        Some("person" | "message" | "") | None => false,
        Some(_) => true,
    }
}

fn unfamiliar_reaction_choice(record: &Value) -> bool {
    let snapshot = record.pointer("/snapshot/type").and_then(Value::as_str);
    let snapshot_source = record.pointer("/snapshot/source/kind").and_then(Value::as_str);
    unfamiliar_reaction_target(&record["event"]["target"])
        || snapshot.is_some_and(|kind| !matches!(kind, "message" | "source"))
        || (snapshot == Some("source") && unfamiliar_view_source(snapshot_source))
}

fn reads<'de, D: serde::Deserializer<'de>>(names: D) -> Result<bool, D::Error> {
    Ok(Vec::<crate::wire::Permission>::deserialize(names)?.contains(&crate::wire::Permission::Read))
}

impl ConversationAddress {
    pub fn reply(&self) -> Self {
        Self {
            sender: self.recipient,
            recipient: self.sender,
            ..self.clone()
        }
    }
}
pub const HISTORY_INLINE_IMAGES: &str = "inlineImages";
/// Each row's thumbnails by media type and size, without their bytes.
pub const HISTORY_INLINE_IMAGE_INFO: &str = "inlineImageInfo";

#[derive(Clone, Deserialize, Serialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ConversationCommand {
    EditMessage { message_seq: u64, message_id: Uuid, text: String, #[serde(default)] mentions: Vec<crate::history::Mention> },
    DeleteMessage {
        message_seq: u64,
        message_id: Uuid,
    },
    ClearHistory {
        through_seq: u64,
    },
    InteractionReady,
    React {
        nonce: u64,
        target: ReactionTarget,
        reaction: String,
    },
    Chat {
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        mentions: Vec<crate::history::Mention>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reply: Option<crate::history::ReplyTarget>,
        #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
        inline_images: std::collections::BTreeMap<Uuid, crate::attachment::ImageRendition>,
        text: String,
        nonce: String,
        attachments: Vec<AttachmentDescriptor>,
    },
    History {
        before: Option<u64>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        parts: Vec<String>,
    },
    HistorySeek {
        after: u64,
    },
    #[serde(other, skip_serializing)]
    Unknown,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ReactionTarget {
    Message { message_seq: u64, message_id: Uuid },
    Source { source: crate::wire::ViewSource },
    Person { user_id: Uuid },
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReactionEvent {
    pub id: Uuid,
    pub occurred_at: u64,
    pub sender_user_id: Uuid,
    pub target: ReactionTarget,
    pub reaction: String,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceReactions {
    pub source: crate::wire::ViewSource,
    #[serde(flatten)]
    pub reactions: MessageReactions,
}

fn read_source_reactions<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Vec<SourceReactions>, D::Error> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct SourceReactionsHint {
        source: crate::wire::ViewSourceHint,
        #[serde(flatten)]
        reactions: MessageReactions,
    }

    Ok(Vec::<SourceReactionsHint>::deserialize(d)?
        .into_iter()
        .filter_map(|hint| {
            Some(SourceReactions {
                source: hint.source.0?,
                reactions: hint.reactions,
            })
        })
        .collect())
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ReactionSnapshot {
    Message(MessageReactionSnapshot),
    Source(SourceReactions),
}
#[derive(Clone, Deserialize, Serialize)]
pub struct ConversationRequest {
    #[serde(flatten)]
    pub address: ConversationAddress,
    pub command: ConversationCommand,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ConversationRecord {
    RoomMediaCleared {
        through_seq: u64,
    },
    MessageEdited(crate::history::MessageEdit),
    MessageDeleted {
        message_seq: u64,
    },
    HistoryCleared {
        through_seq: u64,
    },
    Reaction {
        nonce: u64,
        event: Option<ReactionEvent>,
        snapshot: Option<ReactionSnapshot>,
    },
    InteractionReady {
        server_time: u64,
        reaction_ids: Vec<String>,
        #[serde(deserialize_with = "read_source_reactions")]
        source_reactions: Vec<SourceReactions>,
    },
    Confirmed {
        message: StoredMessage,
        inserted: bool,
    },
    HistorySeekResult {
        after: u64,
        seq: Option<u64>,
    },
    HistoryPage {
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        parts: Vec<String>,
        #[serde(deserialize_with = "history_messages")]
        messages: Vec<StoredMessage>,
        has_more: bool,
        oldest_seq: Option<u64>,
        before: Option<u64>,
    },
    LiveMessage {
        message: ChatMessage,
    },
    Error {
        code: String,
    },
    #[serde(other, skip_serializing)]
    Unknown,
}

impl ConversationRecord {
    fn is_live_notice(&self) -> bool {
        matches!(self, Self::LiveMessage { .. } | Self::Reaction { event: Some(_), .. })
    }

    /// Only new confirmed changes and live interactions fan out to other readers.
    pub fn broadcast(&self) -> Option<Self> {
        match self {
            Self::Confirmed {
                message,
                inserted: true,
            } => Some(Self::LiveMessage {
                message: message.message.clone(),
            }),
            Self::Reaction { event: Some(_), .. } => Some(self.clone()),
            _ => None,
        }
    }
}

fn history_messages<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Vec<StoredMessage>, D::Error> {
    let messages = Vec::<StoredMessage>::deserialize(deserializer)?;
    if messages.len() > crate::history::HISTORY_PAGE
        || messages
            .iter()
            .map(|message| message.message.seq)
            .collect::<std::collections::BTreeSet<_>>()
            .len()
            != messages.len()
    {
        return Err(serde::de::Error::custom("invalid history page"));
    }
    Ok(messages)
}

#[derive(Clone, Deserialize, Serialize)]
pub struct ConversationReply {
    #[serde(flatten)]
    pub address: ConversationAddress,
    #[serde(flatten)]
    pub body: WriterBody,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum WriterBody {
    Record(ConversationRecord),
    Notice(ConversationRecord),
}
impl ConversationReply {
    pub fn content(&self) -> &ConversationRecord {
        match &self.body {
            WriterBody::Record(record) | WriterBody::Notice(record) => record,
        }
    }

}
#[derive(Serialize)]
pub struct PreparedConversation {
    pub address: ConversationAddress,
    pub work: Result<ConversationWork, &'static str>,
}
#[derive(Serialize)]
#[serde(tag = "type", content = "value", rename_all = "snake_case")]
pub enum ConversationWork {
    History(HistoryRequest),
    Immediate(ConversationRecord),
}
#[derive(Deserialize, Serialize)]
#[serde(tag = "type", content = "value", rename_all = "snake_case")]
pub enum ConversationResult {
    History(HistoryResult),
    Immediate(ConversationRecord),
}
#[derive(Serialize)]
pub struct ConversationOutcome {
    /// Captured at commit while the retiring file registrations are still known.
    #[serde(skip)]
    pub(crate) notice_recipients: Vec<Uuid>,
    #[serde(rename = "projectionUpdate", skip_serializing_if = "Option::is_none")]
    pub projection_update: Option<crate::host::HostOutput>,
    pub address: ConversationAddress,
    pub result: Result<ConversationResult, &'static str>,
}
impl ConversationOutcome {
    pub fn delivery(
        self,
    ) -> Result<(Vec<ConversationReply>, Option<ConversationReply>), &'static str> {
        let replies = self.replies()?;
        let broadcast = replies.iter().find_map(|reply| {
            reply.content().broadcast().map(|record| ConversationReply {
                address: reply.address.clone(),
                body: WriterBody::Notice(record),
            })
        });
        Ok((replies, broadcast))
    }

    pub fn replies(self) -> Result<Vec<ConversationReply>, &'static str> {
        let mut replies = self.address.replies(self.result)?;
        if !self.notice_recipients.is_empty() {
            let confirmation = replies[0].clone();
            replies.extend(
                other_readers(confirmation.address.recipient, self.notice_recipients).map(
                    |recipient| ConversationReply {
                        address: ConversationAddress {
                            recipient,
                            ..confirmation.address.clone()
                        },
                        body: WriterBody::Notice(confirmation.content().clone()),
                    },
                ),
            );
        }
        Ok(replies)
    }
}
// The requester's direct reply already carries the outcome.
pub fn other_readers(requester: Uuid, readers: Vec<Uuid>) -> impl Iterator<Item = Uuid> {
    readers
        .into_iter()
        .filter(move |reader| *reader != requester)
}

/// Count the compact UTF-8 wire representation once. Expanding a single upload
/// must fit one channel message's worth of ordinary per-reader frames.
pub(crate) fn notice_batch_limit(packet: &ConversationPacket) -> Result<usize, &'static str> {
    struct Size(usize);
    impl std::io::Write for Size {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0 += bytes.len();
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> { Ok(()) }
    }
    let mut size = Size(0);
    serde_json::to_writer(&mut size, packet).map_err(|_| "invalid_conversation")?;
    // Replace {} with the packet. Each canonical UUID costs two quotes and
    // 36 ASCII bytes; the first needs no preceding comma.
    let single = size.0 + br#"{"type":"conversation","packet":{}}"#.len() - 2;
    let empty = size.0 + br#"{"type":"conversation_fanout","packet":{},"recipients":[]}"#.len() - 2;
    let by_upload = (CONVERSATION_FRAME_BYTES + 1).saturating_sub(empty) / 39;
    Ok(by_upload.min(crate::wire::CHANNEL_MESSAGE_BYTES / single))
}

/// The writer has already excluded the requester and any local delivery.
pub fn notice_commands(
    notice: &ConversationReply, recipients: Vec<Uuid>, fanout: bool,
) -> Result<Vec<crate::wire::Command>, &'static str> {
    use crate::wire::Command;
    if recipients.is_empty() { return Ok(Vec::new()); }
    let WriterBody::Notice(body) = &notice.body else { return Err("invalid_conversation") };
    let packet = ConversationPacket::from_message(notice)?;
    let limit = if fanout && recipients.len() > 1 && body.is_live_notice() {
        notice_batch_limit(&packet)?.max(1)
    } else { 1 };
    if recipients.len() > 1 && recipients.len() <= limit {
        return Ok(vec![Command::ConversationFanout { packet, recipients }]);
    }
    let command = |mut packet: ConversationPacket, readers: &[Uuid]| match readers {
        [recipient] => {
            packet.address.recipient = *recipient;
            Command::Conversation { packet }
        }
        _ => Command::ConversationFanout { packet, recipients: readers.to_vec() },
    };
    let mut batches = recipients.chunks(limit);
    let last = batches.next_back().unwrap();
    let mut commands = Vec::with_capacity(batches.len() + 1);
    commands.extend(batches.map(|batch| command(packet.clone(), batch)));
    commands.push(command(packet, last));
    Ok(commands)
}

/// The original recipient already received a direct reply. Validate the whole
/// list before addressing any copies, including when two UUID spellings agree.
pub(crate) fn validate_fanout(
    packet: &ConversationPacket, recipients: &[Uuid], writer: Uuid,
) -> Result<(), &'static str> {
    let body = ConversationBody::read(packet, &packet.address, writer)?;
    if body.role != ConversationRole::Notice {
        return Err("invalid_conversation");
    }
    // As in single-recipient delivery, the final reader interprets the body.
    // A newer reaction target still travels unchanged to readers that know it.
    let live = match body.kind.as_str() {
        "live_message" => body.raw["message"].is_object(),
        "reaction" => body.raw["event"].is_object(),
        _ => false,
    };
    if !live || recipients.len() < 2 {
        return Err("invalid_conversation");
    }
    if recipients.len() > notice_batch_limit(packet)? {
        return Err("control_frame_too_large");
    }
    let mut seen = std::collections::BTreeSet::from([packet.address.recipient]);
    if !recipients.iter().all(|&id| seen.insert(id)) {
        return Err("invalid_conversation_scope");
    }
    Ok(())
}

impl ConversationAddress {
    pub fn replies(
        &self,
        result: Result<ConversationResult, &str>,
    ) -> Result<Vec<ConversationReply>, &'static str> {
        let records = match result {
            Err(code) => vec![ConversationRecord::Error { code: code.into() }],
            Ok(ConversationResult::Immediate(record)) => vec![record],
            Ok(ConversationResult::History(HistoryResult::MessageEdited(edit))) => vec![ConversationRecord::MessageEdited(edit)],
            Ok(ConversationResult::History(HistoryResult::MessageDeleted { message_seq })) => {
                vec![ConversationRecord::MessageDeleted { message_seq }]
            }
            Ok(ConversationResult::History(HistoryResult::HistoryCleared { through_seq })) => {
                vec![ConversationRecord::HistoryCleared { through_seq }]
            }
            Ok(ConversationResult::History(HistoryResult::Sent(confirmation))) => {
                vec![ConversationRecord::Confirmed {
                    message: confirmation.message,
                    inserted: confirmation.inserted,
                }]
            }
            Ok(ConversationResult::History(HistoryResult::Reacted(confirmation))) => {
                vec![ConversationRecord::Reaction {
                    nonce: confirmation.nonce,
                    snapshot: Some(ReactionSnapshot::Message(confirmation.snapshot)),
                    event: confirmation.event,
                }]
            }
            Ok(ConversationResult::History(HistoryResult::Seek { after, seq })) => {
                vec![ConversationRecord::HistorySeekResult { after, seq }]
            }
            Ok(ConversationResult::History(HistoryResult::Page {
                inline_images,
                messages,
                has_more,
                oldest_seq,
                before,
            })) => {
                vec![ConversationRecord::HistoryPage {
                    parts: inline_images.parts(),
                    messages,
                    has_more,
                    oldest_seq,
                    before,
                }]
            }
            Ok(ConversationResult::History(HistoryResult::MediaCleared { through_seq })) => {
                vec![ConversationRecord::RoomMediaCleared { through_seq }]
            }
            Ok(ConversationResult::History(HistoryResult::Attachment { .. })) => {
                return Err("invalid_conversation_result")
            }
        };
        Ok(records
            .into_iter()
            .map(|record| ConversationReply {
                address: self.reply(),
                body: WriterBody::Record(record),
            })
            .collect())
    }
}

/// A confirmed row must remain readable after allowed edits, reactions and room copies.
/// Size the actual one-row history envelope, including its two levels of request IDs.
pub(crate) fn admit_history_message(stored: &StoredMessage) -> Result<(), &'static str> {
    use crate::history::{Mention, MESSAGE_MENTION_LIMIT, MESSAGE_TEXT_CHARS};
    use crate::wire::{Command, Request, ID_BYTES};

    let mut row = stored.clone();
    let id = Uuid::from_u128(1);
    // NUL has a six-byte JSON escape. Each legal mention needs at least two
    // text units, with the latest possible offsets giving the longest integers.
    let prefix = MESSAGE_TEXT_CHARS - 2 * MESSAGE_MENTION_LIMIT;
    row.message.text = "\0".repeat(prefix) + &"@\0".repeat(MESSAGE_MENTION_LIMIT);
    row.message.mentions = (0..MESSAGE_MENTION_LIMIT).map(|i| {
        let start = prefix + 2 * i;
        Mention { user_id: id, start, end: start + 2 }
    }).collect();
    row.message.edited_at = Some(u64::MAX);
    row.message.archived_author_name = Some("\0".repeat(crate::MEMBER_NAME_UTF16_LIMIT));
    if let Some(reply) = &mut row.message.reply {
        // Stored references are hydrated from the current target on each read.
        *reply = crate::history::MessageReply::from_original(
            reply.seq, id, &row.message.text, row.message.archived_author_name.clone(), false,
        );
        reply.edited_at = Some(u64::MAX);
    }
    row.reactions.revision = u64::MAX;
    row.reactions.counts = INTERACTION_REACTIONS.iter().map(|key| ((*key).into(), u64::MAX)).collect();

    let longest_id = "\0".repeat(ID_BYTES);
    let reply = ConversationReply {
        address: ConversationAddress {
            room_id: longest_id.clone(), binding_id: id, sender: id, recipient: id,
            request_id: longest_id.clone(),
        },
        body: WriterBody::Record(ConversationRecord::HistoryPage {
            parts: vec![HISTORY_INLINE_IMAGES.into()], messages: vec![row],
            has_more: false, oldest_seq: Some(u64::MAX), before: Some(u64::MAX),
        }),
    };
    let packet = ConversationPacket::from_message(&reply)?;
    let frame = Request { request_id: Some(longest_id), command: Command::Conversation { packet } };
    let bytes = serde_json::to_vec(&frame).map_err(|_| "invalid_conversation")?;
    if bytes.len() > CONVERSATION_FRAME_BYTES { return Err("control_frame_too_large"); }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn request() -> ConversationRequest {
        ConversationRequest {
            address: ConversationAddress {
                room_id: "room".into(),
                binding_id: Uuid::new_v4(),
                sender: Uuid::new_v4(),
                recipient: Uuid::new_v4(),
                request_id: "request".into(),
            },
            command: ConversationCommand::History { before: None, parts: vec!["inlineImages".into()] },
        }
    }
    fn live_notice() -> ConversationReply {
        let mut address = request().address;
        address.room_id = "频道".into();
        address.request_id = "a\"\\\n🙂".into();
        ConversationReply {
            address,
            body: WriterBody::Notice(ConversationRecord::LiveMessage {
                message: ChatMessage {
                    seq: 1, id: Uuid::new_v4(), user_id: Uuid::new_v4(), time: 1, text: "聊天".into(),
                    mentions: vec![], reply: None, edited_at: None, archived_author_name: None,
                    attachments: vec![], inline_images: Default::default(),
                },
            }),
        }
    }

    #[test]
    fn notice_batches_respect_both_wire_limits_and_keep_the_requester() {
        use crate::wire::{Command, CHANNEL_MESSAGE_BYTES};
        // Synthetic padding exercises wire boundaries independently of message admission.
        let readers: Vec<_> = (0..9).map(|_| Uuid::new_v4()).collect();
        let packet = |notice: &ConversationReply| ConversationPacket::from_message(notice).unwrap();
        let size = |command: Command| serde_json::to_vec(&command).unwrap().len();
        let single = size(Command::Conversation { packet: packet(&live_notice()) });
        let three = size(Command::ConversationFanout {
            packet: packet(&live_notice()), recipients: readers[..3].to_vec(),
        });
        for (boundary, limit) in [
            (CONVERSATION_FRAME_BYTES - three, 3),
            (CONVERSATION_FRAME_BYTES - three + 1, 2),
            (CONVERSATION_FRAME_BYTES - three + 40, 1),
            (CONVERSATION_FRAME_BYTES - single, 0),
            (CHANNEL_MESSAGE_BYTES / 8 - single, 8),
            (CHANNEL_MESSAGE_BYTES / 8 - single + 1, 7),
        ] {
            let mut notice = live_notice();
            let WriterBody::Notice(ConversationRecord::LiveMessage { message }) = &mut notice.body else { unreachable!() };
            message.text.push_str(&"x".repeat(boundary));
            assert_eq!(notice_batch_limit(&packet(&notice)).unwrap(), limit);
            let commands = notice_commands(&notice, readers.clone(), true).unwrap();
            assert_eq!(commands.len(), readers.len().div_ceil(limit.max(1)));
            let mut delivered = Vec::new();
            for command in commands {
                assert!(serde_json::to_vec(&command).unwrap().len() <= CONVERSATION_FRAME_BYTES);
                match command {
                    Command::ConversationFanout { packet, recipients } => {
                        assert_eq!(packet.address, notice.address);
                        assert!(recipients.len() >= 2);
                        assert!(size(Command::Conversation { packet }) * recipients.len() <= CHANNEL_MESSAGE_BYTES);
                        delivered.extend(recipients);
                    }
                    Command::Conversation { packet } => delivered.push(packet.address.recipient),
                    _ => unreachable!(),
                }
            }
            assert_eq!(delivered, readers);
        }
    }

    #[test]
    fn only_new_chat_and_live_reactions_use_a_negotiated_batch() {
        use crate::wire::Command;
        let readers = vec![Uuid::new_v4(), Uuid::new_v4()];
        let mut notice = live_notice();
        assert!(notice_commands(&notice, vec![], true).unwrap().is_empty());
        let ordinary = |notice: &ConversationReply, ids: &[Uuid], enabled| {
            let commands = notice_commands(notice, ids.to_vec(), enabled).unwrap();
            assert_eq!(commands.len(), ids.len());
            for (command, id) in commands.iter().zip(ids) {
                assert!(matches!(command, Command::Conversation { packet } if packet.address.recipient == *id));
            }
        };
        ordinary(&notice, &readers, false);
        ordinary(&notice, &readers[..1], true);
        notice.body = WriterBody::Notice(ConversationRecord::MessageDeleted { message_seq: 1 });
        ordinary(&notice, &readers, true);
        notice.body = WriterBody::Notice(ConversationRecord::Reaction { nonce: 1, event: None, snapshot: None });
        ordinary(&notice, &readers, true);
        notice.body = WriterBody::Notice(ConversationRecord::Reaction {
            nonce: 2, snapshot: None, event: Some(ReactionEvent {
                id: Uuid::new_v4(), occurred_at: 1, sender_user_id: Uuid::new_v4(),
                target: ReactionTarget::Person { user_id: Uuid::new_v4() }, reaction: "heart".into(),
            }),
        });
        let commands = notice_commands(&notice, readers.clone(), true).unwrap();
        assert!(matches!(commands.as_slice(), [Command::ConversationFanout { packet, recipients }]
            if packet.address == notice.address && recipients == &readers));
    }

    #[test]
    fn conversation_round_trips_and_control_frames_remain_bounded() {

        let request = request();
        let packet = ConversationPacket::from_message(&request).unwrap();
        let parsed: ConversationRequest = serde_json::from_value(serde_json::to_value(&packet).unwrap()).unwrap();
        assert_eq!(parsed.address, request.address);
        let bytes = serde_json::to_vec(&crate::wire::Command::Conversation { packet }).unwrap();
        assert!(matches!(
            serde_json::from_slice::<crate::wire::Command>(&bytes).unwrap(),
            crate::wire::Command::Conversation { .. }
        ));
    }
    #[test]
    fn attachment_request_that_fits_must_still_allow_history_after_edits() {
        use crate::history::{ConfirmationInput, MessageDraft};
        let mut request = request();
        let mut attachments = Vec::new();
        let descriptor = AttachmentDescriptor {
            id: Uuid::new_v4(), name: "a".repeat(crate::attachment::ATTACHMENT_NAME_CHARS),
            size: 1, media_type: "application/octet-stream".into(), sha256: "a".repeat(64),
        };
        let encoded = |request: &ConversationRequest| {
            let packet = ConversationPacket::from_message(request).unwrap();
            serde_json::to_vec(&crate::wire::Command::Conversation { packet }).unwrap().len()
        };
        request.command = ConversationCommand::Chat {
            nonce: "send".into(), text: String::new(), attachments: vec![],
            mentions: vec![], reply: None, inline_images: Default::default(),
        };
        let empty = encoded(&request);
        let each = serde_json::to_vec(&descriptor).unwrap().len() + 1; // array separator
        for _ in 0..(CONVERSATION_FRAME_BYTES - empty) / each {
            attachments.push(AttachmentDescriptor { id: Uuid::new_v4(), ..descriptor.clone() });
        }
        let ConversationCommand::Chat { attachments: sent, .. } = &mut request.command else { unreachable!() };
        sent.clone_from(&attachments);
        assert!(encoded(&request) <= CONVERSATION_FRAME_BYTES);
        let draft = MessageDraft::new(Uuid::new_v4(), "send".into(), String::new(), attachments,
            Default::default(), vec![], None, 1).unwrap();
        assert!(matches!(draft.prepare_confirmation(ConfirmationInput::New { last_seq: 0, reply: None }),
            Err("control_frame_too_large")));

        // Find the largest prefix admitted without a reply. Its unhydrated
        // reference is tiny on disk, but the target may later be edited/copied.
        let mut row = crate::backup::LiveHistoryRow {
            nonce: "archive".into(),
            message: StoredMessage {
                message: ChatMessage {
                    seq: 2, id: Uuid::new_v4(), user_id: draft.user_id, time: 1,
                    text: String::new(), mentions: vec![], reply: None, edited_at: None,
                    archived_author_name: None, attachments: draft.attachments, inline_images: Default::default(),
                },
                reactions: MessageReactions::default(),
            },
        };
        let descriptors = std::mem::take(&mut row.message.message.attachments);
        let (mut fits, mut exceeds) = (0, descriptors.len());
        while exceeds - fits > 1 {
            let count = (fits + exceeds) / 2;
            row.message.message.attachments = descriptors[..count].to_vec();
            if admit_history_message(&row.message).is_ok() { fits = count; } else { exceeds = count; }
        }
        row.message.message.attachments = descriptors[..fits].to_vec();
        assert!(row.validate().is_ok());
        row.message.message.reply = Some(crate::history::MessageReply::reference(1, false));
        assert_eq!(row.validate(), Err("control_frame_too_large"));

    }

    #[test]
    fn worst_legal_message_reactions_and_history_fit_actual_conversation_frames() {
        use crate::history::{MESSAGE_MENTION_LIMIT, MESSAGE_TEXT_CHARS, REPLY_TEXT_UTF16_LIMIT};
        use crate::wire::ID_BYTES;

        let mut request = request();
        request.address.room_id = "\0".repeat(ID_BYTES);
        request.address.request_id = "\0".repeat(ID_BYTES);
        use base64ct::{Base64, Encoding};
        let mut image = vec![0; crate::ATTACHMENT_LIMITS.max_inline_image_bytes / 9];
        image[..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
        let attachments: Vec<_> = (0..9)
            .map(|_| AttachmentDescriptor {
                id: Uuid::new_v4(),
                name: "\u{10ffff}".repeat(crate::attachment::ATTACHMENT_NAME_CHARS),
                size: image.len() as u64,
                media_type: "image/png".into(),
                sha256: "a".repeat(64),
            })
            .collect();
        let inline_images = attachments
            .iter()
            .map(|a| {
                (
                    a.id,
                    crate::attachment::ImageRendition {
                        data: Base64::encode_string(&image),
                        media_type: a.media_type.clone(),
                        width: 640,
                        height: 640,
                    },
                )
            })
            .collect();
        let original_id = Uuid::new_v4();
        let draft = crate::history::MessageDraft::new(
            Uuid::new_v4(),
            "\0".repeat(ID_BYTES),
            "@x".repeat(MESSAGE_MENTION_LIMIT)
                + &"\0".repeat(MESSAGE_TEXT_CHARS - 2 * MESSAGE_MENTION_LIMIT),
            attachments,
            inline_images,
            (0..MESSAGE_MENTION_LIMIT)
                .map(|i| crate::history::Mention {
                    user_id: Uuid::new_v4(),
                    start: i * 2,
                    end: i * 2 + 2,
                })
                .collect(),
            Some(crate::history::ReplyTarget {
                seq: 1,
                message_id: original_id,
                notify: true,
            }),
            1,
        )
        .unwrap();
        request.command = ConversationCommand::Chat {
            mentions: draft.mentions.clone(),
            reply: draft.reply.clone(),
            inline_images: draft.inline_images.clone(),
            text: draft.text.clone(),
            nonce: draft.nonce.clone(),
            attachments: draft.attachments.clone(),
        };
        let packet = ConversationPacket::from_message(&request).unwrap();
        let bytes = serde_json::to_vec(&crate::wire::Command::Conversation { packet }).unwrap();
        assert!(bytes.len() <= CONVERSATION_FRAME_BYTES);
        let mut message = draft
            .prepare_confirmation(crate::history::ConfirmationInput::New {
                last_seq: 1,
                reply: Some(ChatMessage {
                    edited_at: None,
                    seq: 1,
                    id: original_id,
                    user_id: Uuid::new_v4(),
                    archived_author_name: Some("x".repeat(crate::MEMBER_NAME_UTF16_LIMIT)),
                    text: "\0".repeat(REPLY_TEXT_UTF16_LIMIT),
                    time: 0,
                    attachments: vec![],
                    inline_images: Default::default(),
                    mentions: vec![],
                    reply: None,
                }),
            })
            .unwrap()
            .message;
        message.reactions.counts = INTERACTION_REACTIONS
            .iter()
            .map(|reaction| ((*reaction).to_owned(), u64::MAX))
            .collect();
        message.reactions.revision = u64::MAX;
        let confirmations = request
            .address
            .replies(Ok(ConversationResult::History(HistoryResult::Sent(
                crate::history::MessageConfirmation { message: message.clone(), inserted: false },
            ))))
            .unwrap();
        assert_eq!(confirmations.len(), 1);
        let receipt = &confirmations[0];
        let packet = ConversationPacket::from_message(receipt).unwrap();
        let bytes = serde_json::to_vec(&crate::wire::Command::Conversation { packet: packet.clone() }).unwrap();
        assert!(bytes.len() <= CONVERSATION_FRAME_BYTES);
        let verified: ConversationReply = serde_json::from_value(serde_json::to_value(&packet).unwrap()).unwrap();
        assert!(
            matches!(verified.content(), ConversationRecord::Confirmed { message: stored, inserted: false }
            if stored.reactions == message.reactions)
        );

        let confirmation_bytes = bytes.len();
        let live = ConversationReply {
            address: receipt.address.clone(),
            body: WriterBody::Notice(ConversationRecord::LiveMessage { message: message.message.clone() }),
        };
        let packet = ConversationPacket::from_message(&live).unwrap();
        let live_bytes = serde_json::to_vec(&crate::wire::Command::Conversation { packet }).unwrap().len();

        // Read through the byte-bounded page owner, including an oversized
        // first row. It keeps the accepted large message reachable on its own page.
        let mut page = crate::history::HistoryPage::new(crate::history::InlineImages::Full);
        assert!(!page.push(message.clone()));
        let replies = request.address.replies(Ok(ConversationResult::History(
            page.finish(Some(1), Some(101)),
        ))).unwrap();
        assert_eq!(replies.len(), 1);
        assert!(
            matches!(replies[0].content(), ConversationRecord::HistoryPage { messages, .. }
            if messages.len() == 1)
        );
        let invalid = serde_json::json!({"type":"history_page","messages":vec![message.clone(); 51],"hasMore":false,"oldestSeq":null,"before":null});
        assert!(serde_json::from_value::<ConversationRecord>(invalid).is_err());
        let duplicate = serde_json::json!({"type":"history_page","messages":[message.clone(), message],"hasMore":false,"oldestSeq":null,"before":null});
        assert!(serde_json::from_value::<ConversationRecord>(duplicate).is_err());
        for reply in replies {
            let packet = ConversationPacket::from_message(&reply).unwrap();
            let bytes = serde_json::to_vec(&crate::wire::Command::Conversation { packet }).unwrap();
            assert!(bytes.len() >= confirmation_bytes && bytes.len() >= live_bytes);
            assert!(bytes.len() <= CONVERSATION_FRAME_BYTES);
        }
    }
}

#[cfg(all(test, feature = "sqlite"))]
mod room_tests {
    use super::*;
    use crate::{
        host::{HostAction, HostInput, RequestContext},
        wire::RoomAccess,
        Endpoint, Member, RoomState, StoredRoomHost,
    };
    use std::{collections::BTreeMap, path::Path};
    #[test]
    fn peer_history_uses_current_domain_authority_and_the_same_persistent_nonce() {


        let owner = Member {
            user_id: Uuid::new_v4(),
        };
        let actor = Member {
            user_id: Uuid::new_v4(),
            ..owner
        };
        let host_session = Uuid::new_v4();
        let sender = Uuid::new_v4();
        let binding_id = Uuid::new_v4();
        let mut policy = RoomState::new(
            "room".into(),
            "Room".into(),
            Default::default(),
            owner.user_id,
            RoomAccess::Private,
            false,
            None,
        )
        .unwrap();
        policy.grants.insert(actor.user_id);
        let mut host = StoredRoomHost::create(Path::new(":memory:"), policy).unwrap();
        let endpoints = BTreeMap::from([
            (
                host_session,
                Endpoint {
                    helper_session_id: None,
                    linked_forwarding_limit: None,
                    member: owner,
                    can_use_peer_transport: true,
                    can_forward_strict_video: false,
                    connected: true,
                },
            ),
            (
                sender,
                Endpoint {
                    helper_session_id: None,
                    linked_forwarding_limit: None,
                    member: actor,
                    can_use_peer_transport: true,
                    can_forward_strict_video: false,
                    connected: true,
                },
            ),
        ]);
        let input = |action, binding_id| HostInput {
            hosting_mode: Default::default(),
            channel_owner_id: Uuid::nil(),
            service_endpoint: None,
            transit_policy: Default::default(),
            now: 0,
            binding_id,
            host_session_id: host_session,
            revision: 1,
            confirmed_pairs: Default::default(),
            disconnected_pairs: Default::default(),
            failed_pairs: Vec::new(),
            endpoints: endpoints.clone(),
            action,
        };
        host.dispatch(input(HostAction::Sync, binding_id)).unwrap();
        host.dispatch(input(
            HostAction::Command {
                context: RequestContext {
                    connection: Uuid::new_v4(),
                    session_id: sender,
                    request_id: None,
                    now: 1,
                },
                command: crate::wire::Command::Browse {
                    room_id: "room".into(),
                    active: true,
                },
            },
            binding_id,
        ))
        .unwrap();
        assert_eq!(host.current_readers(), vec![sender]);
        let address = ConversationAddress {
            room_id: "room".into(),
            binding_id,
            sender,
            recipient: host_session,
            request_id: "request".into(),
        };
        let mut malformed = serde_json::to_value(&address).unwrap();
        malformed["command"] = serde_json::json!({
            "type": "delete_message", "messageSeq": 1, "messageId": ""
        });
        let malformed_packet = ConversationPacket::from_message(&malformed).unwrap();
        let outcome = host.dispatch_peer(&malformed_packet, 1).unwrap();
        assert!(outcome.projection_update.is_none());
        let replies = outcome.replies().unwrap();
        assert_eq!(replies.len(), 1);
        assert_eq!(replies[0].address, address.reply());
        assert!(matches!(
            replies[0].content(),
            ConversationRecord::Error { code } if code == "invalid_conversation"
        ));
        assert!(replies[0].content().broadcast().is_none());
        malformed["bindingId"] = serde_json::json!(Uuid::new_v4());
        assert!(matches!(
            host.dispatch_peer(&ConversationPacket::from_message(&malformed).unwrap(), 1),
            Err("invalid_conversation_scope")
        ));
        let mut request = ConversationRequest {
            address: address.clone(),
            command: ConversationCommand::Chat {
                mentions: vec![],
                reply: None,
                inline_images: Default::default(),
                text: "Original".into(),
                nonce: "same-send".into(),
                attachments: vec![],
            },
        };
        let packet = ConversationPacket::from_message(&request).unwrap();
        let first = host.dispatch_peer(&packet, 10).unwrap();
        let ConversationResult::History(HistoryResult::Sent(confirmation)) =
            first.result.as_ref().unwrap()
        else {
            panic!("send expected")
        };
        let original = serde_json::to_value(&confirmation.message).unwrap();
        assert_eq!(confirmation.message.message.user_id, actor.user_id);
        assert_eq!(confirmation.message.message.time, 10);
        let reply = first.replies().unwrap().remove(0);
        let Some(ConversationRecord::LiveMessage { message }) = reply.content().broadcast() else {
            panic!("new confirmed chat must broadcast");
        };
        assert_eq!(message.text, "Original");
        assert_eq!(message.user_id, actor.user_id);
        let packet = ConversationPacket::from_message(&reply).unwrap();
        assert_eq!(
            serde_json::from_value::<ConversationReply>(serde_json::to_value(&packet).unwrap())
                .unwrap()
                .address,
            address.reply()
        );
        request.command = ConversationCommand::Chat {
            mentions: vec![],
            reply: None,
            inline_images: Default::default(),
            text: "Changed retransmission".into(),
            nonce: "same-send".into(),
            attachments: vec![],
        };
        let packet = ConversationPacket::from_message(&request).unwrap();
        let retry = host.dispatch_peer(&packet, 20).unwrap();
        let ConversationResult::History(HistoryResult::Sent(confirmation)) =
            retry.result.as_ref().unwrap()
        else {
            panic!("retry expected")
        };
        let message_id = confirmation.message.message.id;
        assert!(!confirmation.inserted);
        assert_eq!(
            serde_json::to_value(&confirmation.message).unwrap(),
            original
        );
        assert!(retry
            .replies()
            .unwrap()
            .iter()
            .all(|reply| reply.content().broadcast().is_none()));
        for (nonce, now, changed) in [
            (1, 1000, true),
            (1, 1001, false),
            (2, 1800, true),
            (1, 1801, false),
        ] {
            let request = ConversationRequest {
                address: address.clone(),
                command: ConversationCommand::React {
                    nonce,
                    target: ReactionTarget::Message {
                        message_seq: 1,
                        message_id,
                    },
                    reaction: "heart".into(),
                },
            };
            let packet = ConversationPacket::from_message(&request).unwrap();
            let replies = host.dispatch_peer(&packet, now).unwrap().replies().unwrap();
            assert!(matches!(replies[0].content(),
                ConversationRecord::Reaction { event, .. } if event.is_some() == changed));
            assert_eq!(replies[0].content().broadcast().is_some(), changed);
            if let Some(ConversationRecord::Reaction {
                snapshot: Some(ReactionSnapshot::Message(snapshot)),
                ..
            }) = replies[0].content().broadcast()
            {
                assert_eq!(snapshot.message_seq, 1);
                assert_eq!(snapshot.reactions.counts["heart"], nonce);
            }
        }
        for command in [
            ConversationCommand::InteractionReady,
            ConversationCommand::React {
                nonce: 3,
                reaction: "wave".into(),
                target: ReactionTarget::Person {
                    user_id: actor.user_id,
                },
            },
            ConversationCommand::History { before: None, parts: vec!["inlineImages".into()] },
        ] {
            let request = ConversationRequest {
                address: address.clone(),
                command,
            };
            let packet = ConversationPacket::from_message(&request).unwrap();
            let replies = host
                .dispatch_peer(&packet, 2600)
                .unwrap()
                .replies()
                .unwrap();
            for reply in replies {
                let broadcast = reply.content().broadcast();
                if matches!(reply.content(), ConversationRecord::Reaction { .. }) {
                    assert_eq!(
                        serde_json::to_value(broadcast.unwrap()).unwrap(),
                        serde_json::to_value(reply.content()).unwrap()
                    );
                } else {
                    assert!(broadcast.is_none());
                }
            }
        }
        let seek = |after| {
            ConversationPacket::from_message(&ConversationRequest {
                address: address.clone(),
                command: ConversationCommand::HistorySeek { after },
            }).unwrap()
        };
        let seek_packet = seek(0);
        let outcome = host.dispatch_peer(&seek_packet, 29).unwrap();
        assert!(outcome.projection_update.is_none());
        let replies = outcome.replies().unwrap();
        assert_eq!(replies.len(), 1);
        let reply = &replies[0];
        assert_eq!(reply.address, address.reply());
        assert!(reply.content().broadcast().is_none());
        assert_eq!(
            serde_json::to_value(reply.content()).unwrap(),
            serde_json::json!({"type":"history_seek_result","after":0,"seq":null}),
            "seek excludes the authenticated reader's own message"
        );
        let invalid = host.dispatch_peer(&seek(1u64 << f64::MANTISSA_DIGITS), 29).unwrap();
        assert!(matches!(invalid.result, Err("invalid_history_cursor")));

        let context = RequestContext {
            connection: Uuid::new_v4(),
            session_id: host_session,
            request_id: None,
            now: 30,
        };
        host.dispatch(input(
            HostAction::Revoke {
                context,
                target: actor,
            },
            binding_id,
        ))
        .unwrap();
        assert!(host.current_readers().is_empty());
        let denied_seek = host.dispatch_peer(&seek_packet, 31).unwrap();
        assert!(matches!(denied_seek.result, Err("room_access_required")));
        let denied = host.dispatch_peer(&packet, 31).unwrap();
        assert!(
            denied.result.is_err(),
            "revoked room permission blocks delivery"
        );
        let denied_reply = denied.replies().unwrap().remove(0);
        assert!(matches!(
            denied_reply.content(),
            ConversationRecord::Error { .. }
        ));
        assert!(denied_reply.content().broadcast().is_none());
        host.dispatch(input(HostAction::Sync, Uuid::new_v4()))
            .unwrap();
        assert!(matches!(
            host.dispatch_peer(&packet, 40),
            Err("invalid_conversation_scope")
        ));

    }
}
