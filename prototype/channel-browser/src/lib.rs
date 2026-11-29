use piik_channel_core::{
    backup::PersistedMessage,
    conversation::{
        self, ConversationAddress, ConversationReply, SessionSigner as SharedSigner, SignedPacket,
    },
    history::{
        ConfirmationInput, HistoryRequest, HistoryResult, MessageDraft, HISTORY_PAGE,
    },
    host::{HostInput, NewRoom, RoomHost as SharedRoomHost},
    wire::Command,
    RoomState,
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;
use wasm_bindgen::prelude::*;

fn error(message: &str) -> JsValue {
    JsValue::from_str(message)
}
fn parse<T: serde::de::DeserializeOwned>(value: &str) -> Result<T, JsValue> {
    serde_json::from_str(value).map_err(|_| error("invalid_request"))
}
fn encode(value: &impl Serialize) -> Result<String, JsValue> {
    serde_json::to_string(value).map_err(|_| error("invalid_response"))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BrowserNewRoom {
    creator_id: Uuid,
    #[serde(flatten)]
    room: NewRoom,
}

#[wasm_bindgen]
pub fn create_room_policy(input: &str) -> Result<String, JsValue> {
    let input: BrowserNewRoom = parse(input)?;
    encode(&input.room.into_policy(input.creator_id).map_err(error)?)
}

#[wasm_bindgen]
pub fn backup_metadata(input: &str) -> Result<String, JsValue> {
    let metadata = parse_backup::<piik_channel_core::backup::Metadata>(input)?;
    metadata.validate().map_err(error)?;
    encode(&metadata)
}

#[wasm_bindgen]
pub struct DomainArchiveCheck(piik_channel_core::backup::DomainArchiveCheck);

#[wasm_bindgen]
impl DomainArchiveCheck {
    #[wasm_bindgen(constructor)]
    pub fn new(metadata: &str) -> Result<Self, JsValue> {
        let piik_channel_core::backup::Metadata::Domain(metadata) = parse_backup(metadata)? else {
            return Err(error("invalid_backup_kind"));
        };
        Ok(Self(
            piik_channel_core::backup::DomainArchiveCheck::new(&metadata).map_err(error)?,
        ))
    }
    pub fn accept(&mut self, input: &str) -> Result<(), JsValue> {
        let user = parse_backup::<piik_channel_core::backup::StoredUser>(input)?;
        self.0.accept(&user).map_err(error)
    }
    pub fn finish(&self) -> Result<(), JsValue> {
        self.0.finish().map_err(error)
    }
}

fn hydrate_reply(row: &mut piik_channel_core::history::StoredMessage, target: Option<&str>) -> Result<(), JsValue> {
    if let Some(reply) = &mut row.message.reply {
        let original = target.map(parse::<PersistedMessage>).transpose()?;
        reply.hydrate(original.as_ref().map(|target| &target.0.message));
    }
    Ok(())
}

#[wasm_bindgen]
pub fn project_message(row: &str, target: Option<String>) -> Result<String, JsValue> {
    let mut row = parse::<PersistedMessage>(row)?.0;
    hydrate_reply(&mut row, target.as_deref())?;
    encode(&row)
}

#[wasm_bindgen]
pub struct BackupHistoryImport(piik_channel_core::backup::HistoryImport);

#[wasm_bindgen]
impl BackupHistoryImport {
    #[wasm_bindgen(constructor)]
    pub fn new(metadata: &str) -> Result<Self, JsValue> {
        use piik_channel_core::backup::{HistoryImport, Metadata};
        let history = match parse_backup(metadata)? {
            Metadata::Room(metadata) => HistoryImport::new(&metadata),
            Metadata::RoomCopy(metadata) => HistoryImport::copy(&metadata),
            Metadata::Domain(_) => return Err(error("invalid_backup_kind")),
        };
        Ok(Self(history.map_err(error)?))
    }

    pub fn accept(&mut self, input: &str) -> Result<String, JsValue> {
        let row = parse_backup::<piik_channel_core::backup::HistoryRow>(input)?;
        self.0.accept(&row).map_err(error)?;
        encode(&row)
    }

    pub fn finish(&self) -> Result<(), JsValue> {
        self.0.finish().map_err(error)
    }
}

#[wasm_bindgen]
pub struct CopyHistoryImport(piik_channel_core::backup::CopyHistoryImport);

#[wasm_bindgen]
impl CopyHistoryImport {
    #[wasm_bindgen(constructor)]
    pub fn new(metadata: &str) -> Result<Self, JsValue> {
        let piik_channel_core::backup::Metadata::RoomCopy(metadata) = parse_backup(metadata)?
        else {
            return Err(error("invalid_backup_kind"));
        };
        Ok(Self(
            piik_channel_core::backup::CopyHistoryImport::new(metadata).map_err(error)?,
        ))
    }

    pub fn accept(&mut self, input: &str) -> Result<String, JsValue> {
        let row = self.0.accept(parse_backup(input)?).map_err(error)?;
        encode(&row)
    }

    pub fn finish(&self) -> Result<(), JsValue> {
        self.0.finish().map_err(error)
    }
}

#[wasm_bindgen]
pub fn message_retry_key(user: &str, nonce: &str) -> Result<String, JsValue> {
    let user_id = Uuid::parse_str(user).map_err(|_| error("invalid_request"))?;
    Ok(piik_channel_core::history::retry_key(user_id, nonce))
}

#[wasm_bindgen]
pub fn backup_record_bytes() -> usize {
    piik_channel_core::backup::RECORD_BYTES
}

#[wasm_bindgen]
pub fn message_mention_limit() -> usize {
    piik_channel_core::history::MESSAGE_MENTION_LIMIT
}

fn parse_backup<T: serde::de::DeserializeOwned>(input: &str) -> Result<T, JsValue> {
    if input.len() > piik_channel_core::backup::RECORD_BYTES {
        return Err(error("backup_record_too_large"));
    }
    parse(input)
}

#[wasm_bindgen]
pub fn prepare_confirmation(draft: &str, input: &str) -> Result<String, JsValue> {
    let draft = parse::<MessageDraft>(draft)?;
    let confirmation = MessageDraft::new(
        draft.user_id,
        draft.nonce,
        draft.text,
        draft.attachments,
        draft.inline_images,
        draft.mentions,
        draft.reply,
        draft.time,
    )
    .map_err(error)?
    .prepare_confirmation(parse::<ConfirmationInput>(input)?)
    .map_err(error)?;
    encode(&HistoryResult::Sent(confirmation))
}

#[wasm_bindgen]
pub fn history_page_size() -> usize {
    HISTORY_PAGE
}

#[wasm_bindgen]
pub struct HistoryPage(piik_channel_core::history::HistoryPage);

#[wasm_bindgen]
impl HistoryPage {
    #[wasm_bindgen(constructor)]
    pub fn new(inline_images: bool) -> Self {
        Self(piik_channel_core::history::HistoryPage::new(inline_images))
    }

    pub fn push(&mut self, row: &str, target: Option<String>) -> Result<bool, JsValue> {
        let mut row = parse::<PersistedMessage>(row)?.0;
        hydrate_reply(&mut row, target.as_deref())?;
        self.0.push(row).map_err(error)
    }

    pub fn finish(self, oldest_seq: Option<u64>, before: Option<u64>) -> Result<String, JsValue> {
        encode(&self.0.finish(oldest_seq, before))
    }
}

#[wasm_bindgen]
pub fn attachment_result(request: &str, message: &str) -> Result<String, JsValue> {
    let result = parse::<HistoryRequest>(request)?
        .attachment_result(parse::<Option<PersistedMessage>>(message)?.map(|row| row.0))
        .map_err(error)?;
    encode(&result)
}

#[wasm_bindgen]
pub fn edit_result(request: &str, message: &str) -> Result<String, JsValue> {
    let HistoryRequest::EditMessage { message_id, message_seq, author_id, text, mentions, now, .. } =
        parse(request)? else { return Err(error("invalid_request")) };
    let mut row = parse::<Option<PersistedMessage>>(message)?
        .map(|row| row.0)
        .filter(|row| row.message.id == message_id && row.message.seq == message_seq)
        .ok_or_else(|| error("message_unavailable"))?;
    let edited_at = row.edit_text(author_id, text, mentions, now).map_err(error)?;
    encode(&HistoryResult::MessageEdited(piik_channel_core::history::MessageEdit {
        message_id, message_seq, text: row.message.text, mentions: row.message.mentions, edited_at,
    }))
}

#[wasm_bindgen]
pub fn reaction_result(request: &str, message: &str) -> Result<String, JsValue> {
    let confirmation = parse::<HistoryRequest>(request)?
        .reaction_result(parse::<Option<PersistedMessage>>(message)?.map(|row| row.0))
        .map_err(error)?;
    encode(&HistoryResult::Reacted(confirmation))
}

#[wasm_bindgen]
pub struct SessionSigner(SharedSigner);

#[wasm_bindgen]
impl SessionSigner {
    #[wasm_bindgen(constructor)]
    pub fn new(seed: &[u8]) -> Result<Self, JsValue> {
        Ok(Self(SharedSigner::from_seed(
            seed.try_into().map_err(|_| error("invalid_request"))?,
        )))
    }
    pub fn signing_key(&self) -> Vec<u8> {
        self.0.signing_key().to_vec()
    }
    pub fn sign(&self, sender: &str, payload: &str) -> Result<String, JsValue> {
        let sender = Uuid::parse_str(sender).map_err(|_| error("invalid_request"))?;
        encode(
            &self
                .0
                .sign(sender, &parse::<serde_json::Value>(payload)?)
                .map_err(error)?,
        )
    }
}

#[wasm_bindgen]
pub fn verify_conversation(packet: &str, local: &str, state: &str) -> Result<String, JsValue> {
    let packet = parse::<SignedPacket>(packet)?;
    let local = Uuid::parse_str(local).map_err(|_| error("invalid_request"))?;
    let view: conversation::ConversationView = parse(state)?;
    encode(&view.verify(&packet, local).map_err(error)?)
}

#[wasm_bindgen]
pub fn route_input(
    frame: &str,
    local: &str,
    state: &str,
    from: Option<String>,
    binding: Option<String>,
) -> Result<String, JsValue> {
    let mut frame = parse::<piik_channel_core::input::InputFrame>(frame)?;
    let local = Uuid::parse_str(local).map_err(|_| error("invalid_request"))?;
    let from = from
        .map(|id| Uuid::parse_str(&id))
        .transpose()
        .map_err(|_| error("invalid_request"))?;
    let binding = binding
        .map(|value| parse::<piik_channel_core::input::InputBinding>(&value))
        .transpose()?;
    let route =
        piik_channel_core::input::route(&mut frame, local, &parse(state)?, from, binding.as_ref())
            .map_err(error)?;
    encode(&serde_json::json!({ "frame": frame, "route": route }))
}

#[wasm_bindgen]
pub fn input_binding_current(binding: &str, local: &str, state: &str) -> bool {
    let Ok(binding) = parse::<piik_channel_core::input::InputBinding>(binding) else {
        return false;
    };
    let Ok(local) = Uuid::parse_str(local) else {
        return false;
    };
    let Ok(state) = parse(state) else {
        return false;
    };
    binding.current(local, &state)
}

#[wasm_bindgen]
pub fn encode_control(frame: &str) -> Result<Vec<u8>, JsValue> {
    conversation::encode_control(&parse(frame)?).map_err(error)
}

#[wasm_bindgen]
pub fn decode_control(bytes: &[u8]) -> Result<String, JsValue> {
    encode(&conversation::decode_control(bytes).map_err(error)?)
}

/// Browser bindings for the shared room dispatch; the core owns its pending turn.
#[wasm_bindgen]
pub struct RoomHost {
    room: SharedRoomHost,
}

#[wasm_bindgen]
impl RoomHost {
    #[wasm_bindgen(constructor)]
    pub fn new(policy: &str) -> Result<RoomHost, JsValue> {
        let policy: RoomState = parse(policy)?;
        policy.validate().map_err(error)?;
        Ok(Self {
            room: SharedRoomHost::new(policy),
        })
    }
    pub fn room_id(&self) -> String {
        self.room.policy().id.clone()
    }
    pub fn seed_history(&mut self, history_lineage: &str, last_seq: u64) -> Result<(), JsValue> {
        let lineage = Uuid::parse_str(history_lineage).map_err(|_| error("invalid_history_seed"))?;
        self.room.seed_history(lineage, last_seq).map_err(error)
    }
    pub fn policy(&self) -> Result<String, JsValue> {
        encode(self.room.policy())
    }
    pub fn summary(&self) -> Result<String, JsValue> {
        encode(&self.room.summary())
    }
    pub fn prepare_peer(&mut self, packet: &str, now: u64) -> Result<String, JsValue> {
        encode(
            &self
                .room
                .prepare_peer(&parse::<SignedPacket>(packet)?, now)
                .map_err(error)?,
        )
    }
    pub fn finish_peer(&mut self, address: &str, result: &str) -> Result<String, JsValue> {
        let address: ConversationAddress = parse(address)?;
        let result: Result<piik_channel_core::conversation::ConversationResult, String> =
            parse(result)?;
        let (replies, broadcast, projection_update) = match result {
            Ok(result) => {
                let mut outcome = self.room.finish_peer(address, Ok(result)).map_err(error)?;
                let projection_update = outcome.projection_update.take();
                let (replies, broadcast) = outcome.delivery().map_err(error)?;
                (replies, broadcast, projection_update)
            }
            Err(code) => (address.replies(Err(&code)).map_err(error)?, None, None),
        };
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct PeerOutput {
            replies: Vec<ConversationReply>,
            broadcast: Option<ConversationReply>,
            projection_update: Option<piik_channel_core::host::HostOutput>,
        }
        encode(&PeerOutput {
            replies,
            broadcast,
            projection_update,
        })
    }
    pub fn media_clear_request(&self) -> Result<String, JsValue> {
        encode(&self.room.media_clear_request())
    }
    pub fn media_clear_replies(&self, through_seq: u64) -> Result<String, JsValue> {
        encode(&self.room.media_clear_replies(through_seq))
    }
    pub fn broadcast_recipients(&self, requester: &str) -> Result<String, JsValue> {
        let requester =
            Uuid::parse_str(requester).map_err(|_| error("invalid_conversation_recipient"))?;
        encode(
            &conversation::other_readers(requester, self.room.current_readers())
                .collect::<Vec<_>>(),
        )
    }
    pub fn dispatch(&mut self, input: &str) -> Result<String, JsValue> {
        let input: HostInput = parse(input)?;
        if input.action.is_unsupported() {
            return encode(&Command::HostUnsupported {
                room_id: self.room_id(),
                binding_id: input.binding_id,
                revision: input.revision,
            });
        }
        encode(&self.room.dispatch(input).map_err(error)?)
    }
    /// Called only after requested storage completes; this binding sends no network ack.
    pub fn finish(&mut self, history: Option<String>) -> Result<String, JsValue> {
        let result = history
            .map(|value| parse::<HistoryResult>(&value))
            .transpose()?;
        encode(&self.room.finish(result).map_err(error)?)
    }
    pub fn abort(&mut self, code: String) -> Result<String, JsValue> {
        encode(&self.room.abort(code).map_err(error)?)
    }
}

#[wasm_bindgen]
pub struct AttachmentHash(piik_channel_core::attachment::AttachmentHash);
#[wasm_bindgen]
impl AttachmentHash {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self(Default::default())
    }
    pub fn update(&mut self, bytes: &[u8]) {
        self.0.update(bytes);
    }
    pub fn finish(self) -> String {
        self.0.finish()
    }
}
#[wasm_bindgen]
pub fn attachment_media_type(bytes: &[u8]) -> String {
    piik_channel_core::attachment::sniff_media_type(bytes).into()
}
/// Static Browser and Node schemas are constructed before the WASM runtime starts.
/// Besides the product version, each key names its copy in src/shared/core-limits.ts.
#[wasm_bindgen]
pub fn channel_wire_limits() -> Result<String, JsValue> {
    use piik_channel_core::{attachment, conversation, history, input, wire};
    use piik_channel_core::{MAX_ROOMS, MAX_SESSIONS, PRODUCT_VERSION, PROFILE_PAGE_SIZE};
    encode(&serde_json::json!({
        "major": PRODUCT_VERSION.major,
        "minor": PRODUCT_VERSION.minor,
        "CHANNEL_SESSION_LIMIT": MAX_SESSIONS,
        "CHANNEL_ROOM_LIMIT": MAX_ROOMS,
        "PROFILE_PAGE_SIZE": PROFILE_PAGE_SIZE,
        "CHANNEL_EVENT_BYTES": wire::CHANNEL_MESSAGE_BYTES,
        "MAX_ID_BYTES": wire::ID_BYTES,
        "MAX_NAME_UNITS": wire::NAME_UTF16_LIMIT,
        "MAX_SHORT_KEY_BYTES": wire::SHORT_KEY_BYTES,
        "IDENTITY_IMAGE_URL_BYTES": wire::IDENTITY_IMAGE_URL_BYTES,
        "MAX_ROOM_PASSWORD_UNITS": piik_channel_core::PASSWORD_UTF16_LIMIT,
        "MAX_USER_NAME_UNITS": piik_channel_core::MEMBER_NAME_UTF16_LIMIT,
        "DEFAULT_ROOM_VOICE_BITRATE": piik_channel_core::DEFAULT_VOICE_BITRATE,
        "MIN_AUDIO_BITRATE": piik_channel_core::MIN_AUDIO_SEND_BITRATE,
        "MAX_AUDIO_SEND_BITRATE": piik_channel_core::MAX_AUDIO_SEND_BITRATE,
        "DEFAULT_RELAY_CAPACITY": piik_channel_core::DEFAULT_RELAY_CAPACITY,
        "MAX_RELAY_CAPACITY": piik_channel_core::MAX_RELAY_CAPACITY,
        "MAX_ATTACHMENT_NAME_CODE_POINTS": attachment::ATTACHMENT_NAME_CHARS,
        "MAX_MESSAGE_CODE_POINTS": history::MESSAGE_TEXT_CHARS,
        "MAX_REPLY_TEXT_UNITS": history::REPLY_TEXT_UTF16_LIMIT,
        "MAX_WATCH_URL_BYTES": wire::WATCH_URL_BYTES,
        "MAX_WATCH_RATE": wire::WATCH_RATE_LIMIT,
        "MAX_SIGNAL_SDP_BYTES": wire::SIGNAL_SDP_BYTES,
        "MAX_SIGNAL_CANDIDATE_BYTES": wire::SIGNAL_CANDIDATE_BYTES,
        "INTERACTION_INTERVAL_MS": conversation::INTERACTION_INTERVAL_MS,
        "INPUT_FRAME_BYTES": input::INPUT_FRAME_BYTES,
        "REMOTE_INPUT_COMMAND_BYTES": input::INPUT_COMMAND_BYTES,
        "REMOTE_TEXT_BYTES": input::INPUT_TEXT_BYTES,
    }))
}

#[wasm_bindgen]
pub fn session_recovery_ms() -> f64 {
    piik_channel_core::RECOVERY_MS as f64
}

#[wasm_bindgen]
pub fn data_frame_bytes(bulk: bool) -> usize {
    if bulk {
        piik_channel_core::file_delivery::FILE_FRAME_BYTES
    } else {
        conversation::CONTROL_FRAME_BYTES
    }
}

#[wasm_bindgen]
pub fn is_watch_frame(first: Option<u8>, second: Option<u8>) -> bool {
    // The bulk header is two bytes. Pass them by value to keep the payload in JS.
    first.zip(second).is_some_and(|(a, b)| {
        piik_channel_core::watch_delivery::is_watch_frame(&[a, b])
    })
}

#[wasm_bindgen]
pub fn data_queue_frames(bulk: bool) -> usize {
    piik_channel_core::conversation::data_queue_frames(bulk)
}

#[wasm_bindgen]
pub fn file_availability_limit() -> usize {
    piik_channel_core::wire::FILE_AVAILABILITY_LIMIT
}

#[wasm_bindgen]
pub fn attachment_limits() -> Result<String, JsValue> {
    encode(&piik_channel_core::ATTACHMENT_LIMITS)
}

#[wasm_bindgen]
pub struct FileDelivery(piik_channel_core::file_delivery::FileDelivery);

#[wasm_bindgen]
#[derive(Default)]
pub struct ForwardingBudget(piik_channel_core::forwarding::ForwardingBudget);

#[wasm_bindgen]
impl ForwardingBudget {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    pub fn capacity_reply(&mut self, request_id: &str) {
        self.0.capacity_reply(request_id);
    }

    pub fn reconnected(&mut self) {
        self.0.reconnected();
    }

    pub fn apply(
        &mut self,
        limit: Option<u8>,
        session_id: &str,
        user_id: &str,
        snapshot: &str,
    ) -> Result<String, JsValue> {
        let mut snapshot = parse(snapshot)?;
        let capacity = self.0.capacity_updates(
            Uuid::parse_str(session_id).map_err(|_| error("invalid_session"))?, limit, &snapshot,
        );
        let commands = self.0.apply(
            limit,
            Uuid::parse_str(user_id).map_err(|_| error("invalid_user"))?,
            &mut snapshot,
        );
        encode(&serde_json::json!({
            "snapshot": {
                "pairs": snapshot.pairs,
                "files": snapshot.files,
                "watchBytes": snapshot.watch_bytes,
            },
            "commands": commands,
            "capacity": capacity,
        }))
    }
}

#[wasm_bindgen(module = "/src/delivery-effects.js")]
extern "C" {
    #[wasm_bindgen(js_name = deliveryEffect)]
    fn delivery_effect(metadata: &str, payload: Option<Vec<u8>>) -> JsValue;
}

fn watch_effects(effects: Vec<piik_channel_core::watch_delivery::WatchEffect>) -> Result<Vec<JsValue>, JsValue> {
    use piik_channel_core::watch_delivery::WatchEffect;
    effects.into_iter().map(|mut effect| {
        let payload = match &mut effect {
            WatchEffect::SendChunk { frame, .. } => Some(std::mem::take(frame)),
            WatchEffect::Received { result, .. } => Some(std::mem::take(&mut result.bytes)),
            _ => None,
        };
        Ok(delivery_effect(&encode(&effect)?, payload))
    }).collect()
}

fn file_effects(effects: Vec<piik_channel_core::file_delivery::FileEffect>) -> Result<Vec<JsValue>, JsValue> {
    use piik_channel_core::file_delivery::FileEffect;
    effects.into_iter().map(|mut effect| {
        let payload = match &mut effect {
            FileEffect::SendChunk { frame, .. } | FileEffect::Write { bytes: frame, .. } => Some(std::mem::take(frame)),
            _ => None,
        };
        Ok(delivery_effect(&encode(&effect)?, payload))
    }).collect()
}
#[wasm_bindgen]
pub struct WatchDelivery(piik_channel_core::watch_delivery::WatchDelivery);
#[wasm_bindgen]
impl WatchDelivery {
    #[wasm_bindgen(constructor)]
    pub fn new(session_id: &str) -> Result<Self, JsValue> {
        Ok(Self(piik_channel_core::watch_delivery::WatchDelivery::new(
            Uuid::parse_str(session_id).map_err(|_| error("invalid_session"))?,
        )))
    }
    pub fn update(&mut self, plans: &str, room_peers: &str) -> Result<Vec<JsValue>, JsValue> {
        watch_effects(self.0.update(parse(plans)?, parse(room_peers)?))
    }
    pub fn read(
        &mut self,
        key: &str,
        request_id: &str,
        offset: u64,
        length: usize,
    ) -> Result<Vec<JsValue>, JsValue> {
        watch_effects(self.0.read(
            parse(key)?,
            Uuid::parse_str(request_id).map_err(|_| error("invalid_request"))?,
            offset,
            length,
        ))
    }
    pub fn cancel(&mut self, request_id: &str) -> Result<Vec<JsValue>, JsValue> {
        watch_effects(
            self
                .0
                .cancel(Uuid::parse_str(request_id).map_err(|_| error("invalid_request"))?),
        )
    }
    pub fn control(&mut self, peer: &str, control: &str) -> Result<Vec<JsValue>, JsValue> {
        watch_effects(self.0.control(
            Uuid::parse_str(peer).map_err(|_| error("invalid_peer"))?,
            parse(control)?,
        ))
    }
    pub fn chunk(&mut self, peer: &str, bytes: &[u8]) -> Result<Vec<JsValue>, JsValue> {
        watch_effects(
            self
                .0
                .chunk(
                    Uuid::parse_str(peer).map_err(|_| error("invalid_peer"))?,
                    bytes,
                )
                .map_err(error)?,
        )
    }
    pub fn peer_closed(&mut self, peer: &str) -> Result<Vec<JsValue>, JsValue> {
        watch_effects(
            self
                .0
                .peer_closed(Uuid::parse_str(peer).map_err(|_| error("invalid_peer"))?),
        )
    }
    pub fn read_failed(&mut self, request_id: &str, code: &str) -> Result<Vec<JsValue>, JsValue> {
        watch_effects(self.0.read_result(
            Uuid::parse_str(request_id).map_err(|_| error("invalid_request"))?,
            Err(code.into()),
        ))
    }
    pub fn read_result(&mut self, request_id: &str, result: &str) -> Result<Vec<JsValue>, JsValue> {
        watch_effects(self.0.read_result(
            Uuid::parse_str(request_id).map_err(|_| error("invalid_request"))?,
            Ok(parse(result)?),
        ))
    }
    pub fn request_failed(&mut self, request_id: &str, code: &str) -> Result<Vec<JsValue>, JsValue> {
        watch_effects(self.0.request_failed(
            Uuid::parse_str(request_id).map_err(|_| error("invalid_request"))?,
            code,
        ))
    }
}
#[wasm_bindgen]
impl FileDelivery {
    #[wasm_bindgen(constructor)]
    pub fn new(session_id: &str) -> Result<Self, JsValue> {
        Ok(Self(piik_channel_core::file_delivery::FileDelivery::new(
            Uuid::parse_str(session_id).map_err(|_| error("invalid_session"))?,
        )))
    }
    pub fn update(&mut self, plans: &str, room_peers: &str, now: u64) -> Result<Vec<JsValue>, JsValue> {
        file_effects(self.0.update(parse(plans)?, parse(room_peers)?, now))
    }
    pub fn start(&mut self, key: &str) -> Result<Vec<JsValue>, JsValue> {
        file_effects(self.0.start(parse(key)?))
    }
    pub fn cancel(&mut self, key: &str) -> Result<Vec<JsValue>, JsValue> {
        file_effects(self.0.cancel(&parse(key)?))
    }
    pub fn control(&mut self, peer: &str, control: &str, now: u64) -> Result<Vec<JsValue>, JsValue> {
        file_effects(self.0.control(
            Uuid::parse_str(peer).map_err(|_| error("invalid_peer"))?,
            parse(control)?,
            now,
        ))
    }
    pub fn next_deadline(&self) -> Option<u64> {
        self.0.next_deadline()
    }
    pub fn expire(&mut self, now: u64) -> Result<Vec<JsValue>, JsValue> {
        file_effects(self.0.expire(now))
    }
    pub fn chunk(&mut self, peer: &str, bytes: &[u8]) -> Result<Vec<JsValue>, JsValue> {
        file_effects(
            self
                .0
                .chunk(
                    Uuid::parse_str(peer).map_err(|_| error("invalid_peer"))?,
                    bytes,
                )
                .map_err(error)?,
        )
    }
    pub fn read_result(
        &mut self,
        key: &str,
        offset: u64,
        request_id: &str,
        bytes: Vec<u8>,
    ) -> Result<Vec<JsValue>, JsValue> {
        file_effects(self.0.read_result(
            &parse(key)?,
            offset,
            Uuid::parse_str(request_id).map_err(|_| error("invalid_request"))?,
            bytes,
        ))
    }
    pub fn written(&mut self, key: &str, offset: u64, length: usize) -> Result<Vec<JsValue>, JsValue> {
        file_effects(self.0.written(&parse(key)?, offset, length))
    }
    pub fn peer_failed(
        &mut self,
        key: &str,
        peer: &str,
        request_id: &str,
        code: &str,
    ) -> Result<Vec<JsValue>, JsValue> {
        file_effects(self.0.peer_failed(
            &parse(key)?,
            Uuid::parse_str(peer).map_err(|_| error("invalid_peer"))?,
            Uuid::parse_str(request_id).map_err(|_| error("invalid_request"))?,
            code,
        ))
    }
    pub fn request_failed(
        &mut self,
        key: &str,
        request_id: &str,
        code: &str,
    ) -> Result<Vec<JsValue>, JsValue> {
        file_effects(self.0.request_failed(
            &parse(key)?,
            Uuid::parse_str(request_id).map_err(|_| error("invalid_request"))?,
            code,
        ))
    }
    pub fn peer_closed(&mut self, key: &str, peer: &str, code: &str) -> Result<Vec<JsValue>, JsValue> {
        file_effects(self.0.peer_closed(
            &parse(key)?,
            Uuid::parse_str(peer).map_err(|_| error("invalid_peer"))?,
            code,
        ))
    }
    pub fn peer_unavailable(&mut self, peer: &str) -> Result<Vec<JsValue>, JsValue> {
        file_effects(
            self
                .0
                .peer_unavailable(Uuid::parse_str(peer).map_err(|_| error("invalid_peer"))?),
        )
    }
}

#[wasm_bindgen]
pub fn watch_media_fragment_bytes() -> usize {
    piik_channel_core::watch_delivery::WATCH_MEDIA_FRAGMENT_BYTES
}
#[wasm_bindgen]
pub fn watch_media_manifest_bytes() -> usize {
    piik_channel_core::watch_delivery::WATCH_MEDIA_MANIFEST_BYTES
}
