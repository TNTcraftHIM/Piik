use piik_core::{
    backup::{Metadata, PersistedMessage},
    byte_delivery::{self, ByteEffect, BytePlan, ByteReply},
    conversation::{
        self, ConversationAddress, ConversationReply, ConversationPacket,
    },
    history::{
        ConfirmationInput, HistoryRequest, HistoryResult, MessageDraft, HISTORY_PAGE,
    },
    input::{InputBinding, InputFrame},
    host::{HostInput, NewRoom, RoomHost as SharedRoomHost},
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
pub fn merge_restored_room_policy(incoming: &str, current: &str) -> Result<String, JsValue> {
    let mut incoming: RoomState = parse(incoming)?;
    let current: RoomState = parse(current)?;
    incoming.preserve_authority_from(&current).map_err(error)?;
    encode(&incoming)
}

#[wasm_bindgen]
pub fn backup_metadata(input: &str) -> Result<String, JsValue> {
    let metadata = Metadata::parse(input.as_bytes()).map_err(error)?;
    encode(&metadata)
}

#[wasm_bindgen]
pub struct DomainArchiveCheck(piik_core::backup::DomainArchiveCheck);

#[wasm_bindgen]
impl DomainArchiveCheck {
    #[wasm_bindgen(constructor)]
    pub fn new(metadata: &str) -> Result<Self, JsValue> {
        let Metadata::Domain(metadata) = Metadata::parse(metadata.as_bytes()).map_err(error)? else {
            return Err(error("invalid_backup_kind"));
        };
        Ok(Self(
            piik_core::backup::DomainArchiveCheck::new(&metadata).map_err(error)?,
        ))
    }
    pub fn accept(&mut self, input: &str) -> Result<(), JsValue> {
        let user = parse_backup::<piik_core::backup::StoredUser>(input)?;
        self.0.accept(&user).map_err(error)
    }
    pub fn finish(&self) -> Result<(), JsValue> {
        self.0.finish().map_err(error)
    }
}

fn hydrate_reply(row: &mut piik_core::history::StoredMessage, target: Option<&str>) -> Result<(), JsValue> {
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
pub struct BackupHistoryImport(piik_core::backup::HistoryImport);

#[wasm_bindgen]
impl BackupHistoryImport {
    #[wasm_bindgen(constructor)]
    pub fn new(metadata: &str) -> Result<Self, JsValue> {
        use piik_core::backup::HistoryImport;
        let history = match Metadata::parse(metadata.as_bytes()).map_err(error)? {
            Metadata::Room(metadata) => HistoryImport::new(&metadata),
            Metadata::RoomCopy(metadata) => HistoryImport::copy(&metadata),
            Metadata::Domain(_) => return Err(error("invalid_backup_kind")),
        };
        Ok(Self(history.map_err(error)?))
    }

    pub fn accept(&mut self, input: &str) -> Result<String, JsValue> {
        let row = parse_backup::<piik_core::backup::HistoryRow>(input)?;
        self.0.accept(&row).map_err(error)?;
        encode(&row)
    }

    pub fn finish(&self) -> Result<(), JsValue> {
        self.0.finish().map_err(error)
    }
}

#[wasm_bindgen]
pub struct CopyHistoryImport(piik_core::backup::CopyHistoryImport);

#[wasm_bindgen]
impl CopyHistoryImport {
    #[wasm_bindgen(constructor)]
    pub fn new(metadata: &str) -> Result<Self, JsValue> {
        let Metadata::RoomCopy(metadata) = Metadata::parse(metadata.as_bytes()).map_err(error)?
        else {
            return Err(error("invalid_backup_kind"));
        };
        Ok(Self(
            piik_core::backup::CopyHistoryImport::new(metadata).map_err(error)?,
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
    Ok(piik_core::history::retry_key(user_id, nonce))
}

#[wasm_bindgen]
pub fn backup_record_bytes() -> usize {
    piik_core::backup::RECORD_BYTES
}

fn parse_backup<T: serde::de::DeserializeOwned>(input: &str) -> Result<T, JsValue> {
    if input.len() > piik_core::backup::RECORD_BYTES {
        return Err(error("backup_record_too_large"));
    }
    parse(input)
}

#[wasm_bindgen]
pub fn prepare_confirmation(draft: &str, input: &str) -> Result<String, JsValue> {
    let confirmation = parse::<MessageDraft>(draft)?
        .prepare_confirmation(parse::<ConfirmationInput>(input)?)
        .map_err(error)?;
    encode(&HistoryResult::Sent(confirmation))
}

#[wasm_bindgen]
pub fn history_page_size() -> usize {
    HISTORY_PAGE
}

#[wasm_bindgen]
pub struct HistoryPage(piik_core::history::HistoryPage);

#[wasm_bindgen]
impl HistoryPage {
    #[wasm_bindgen(constructor)]
    pub fn new(inline_images: &str) -> Result<Self, JsValue> {
        Ok(Self(piik_core::history::HistoryPage::new(parse(inline_images)?)))
    }

    pub fn push(&mut self, row: &str, target: Option<String>) -> Result<bool, JsValue> {
        let mut row = parse::<PersistedMessage>(row)?.0;
        hydrate_reply(&mut row, target.as_deref())?;
        Ok(self.0.push(row))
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
        .filter(|row| row.message.id == message_id)
        .ok_or_else(|| error("message_unavailable"))?;
    let edited_at = row.edit_text(author_id, text, mentions, now).map_err(error)?;
    encode(&HistoryResult::MessageEdited(piik_core::history::MessageEdit {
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
pub fn verify_conversation(packet: &str, local: &str, state: &str) -> Result<String, JsValue> {
    let packet = parse::<ConversationPacket>(packet)?;
    let local = Uuid::parse_str(local).map_err(|_| error("invalid_request"))?;
    let view: conversation::ConversationView = parse(state)?;
    encode(&view.verify(&packet, local).map_err(error)?)
}

#[wasm_bindgen]
pub struct InputRouting {
    local: Uuid,
    state: piik_core::wire::Snapshot,
}

#[wasm_bindgen]
impl InputRouting {
    pub fn from_snapshot(local: &str, state: &str) -> Option<InputRouting> {
        Some(Self {
            local: Uuid::parse_str(local).ok()?,
            state: parse(state).ok()?,
        })
    }

    pub fn route(
        &self,
        frame: &str,
        from: Option<String>,
        binding: Option<String>,
    ) -> Result<String, JsValue> {
        let mut frame = parse::<InputFrame>(frame)?;
        let from = from
            .as_deref()
            .map(Uuid::parse_str)
            .transpose()
            .map_err(|_| error("invalid_request"))?;
        let binding = binding.as_deref().map(parse::<InputBinding>).transpose()?;
        let route = piik_core::input::route(&mut frame, self.local, &self.state, from, binding.as_ref())
            .map_err(error)?;
        encode(&serde_json::json!({ "frame": frame, "route": route }))
    }

    pub fn binding_current(&self, binding: &str) -> bool {
        parse::<InputBinding>(binding).is_ok_and(|binding| binding.current(self.local, &self.state))
    }
}

#[wasm_bindgen]
pub fn encode_control(frame: &str) -> Result<Vec<u8>, JsValue> {
    byte_delivery::encode_control(&parse(frame)?).map_err(error)
}

#[wasm_bindgen]
pub fn decode_control(bytes: &[u8]) -> Result<String, JsValue> {
    encode(&byte_delivery::decode_control(bytes).map_err(error)?)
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
                .prepare_peer(&parse::<ConversationPacket>(packet)?, now)
                .map_err(error)?,
        )
    }
    pub fn finish_peer(&mut self, address: &str, result: &str) -> Result<String, JsValue> {
        let address: ConversationAddress = parse(address)?;
        let result: Result<piik_core::conversation::ConversationResult, String> =
            parse(result)?;
        let (replies, broadcast, projection_update) = match result {
            Ok(result) => {
                let mut outcome = self.room.finish_peer(address, Ok(result));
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
            projection_update: Option<piik_core::host::HostOutput>,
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
        if let Some(command) = input.unsupported_rejection(&self.room.policy().id) {
            return encode(&command);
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
pub struct AttachmentHash(piik_core::attachment::AttachmentHash);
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
    piik_core::attachment::sniff_media_type(bytes).into()
}
/// Static Browser and Node schemas are constructed before the WASM runtime starts.
/// Besides the product version, each key names its copy in src/shared/core-limits.ts.
#[wasm_bindgen]
pub fn channel_wire_limits() -> Result<String, JsValue> {
    use piik_core::{attachment, conversation, history, input, wire};
    use piik_core::{PRODUCT_VERSION, PROFILE_PAGE_SIZE};
    encode(&serde_json::json!({
        "major": PRODUCT_VERSION.major,
        "minor": PRODUCT_VERSION.minor,
        "PROFILE_PAGE_SIZE": PROFILE_PAGE_SIZE,
        "CHANNEL_EVENT_BYTES": wire::CHANNEL_MESSAGE_BYTES,
        "CONVERSATION_FRAME_BYTES": conversation::CONVERSATION_FRAME_BYTES,
        "MAX_NAME_UNITS": wire::NAME_UTF16_LIMIT,
        "MAX_SHORT_KEY_BYTES": wire::SHORT_KEY_BYTES,
        "IDENTITY_IMAGE_URL_BYTES": wire::IDENTITY_IMAGE_URL_BYTES,
        "MAX_ROOM_PASSWORD_UNITS": piik_core::PASSWORD_UTF16_LIMIT,
        "ACCESS_RETRY_MS": piik_core::ACCESS_RETRY_MS,
        "MAX_USER_NAME_UNITS": piik_core::MEMBER_NAME_UTF16_LIMIT,
        "DEFAULT_ROOM_VOICE_BITRATE": piik_core::DEFAULT_VOICE_BITRATE,
        "MIN_AUDIO_BITRATE": piik_core::MIN_AUDIO_SEND_BITRATE,
        "MAX_AUDIO_SEND_BITRATE": piik_core::MAX_AUDIO_SEND_BITRATE,
        "DEFAULT_RELAY_CAPACITY": piik_core::DEFAULT_RELAY_CAPACITY,
        "U32_MAX": u32::MAX,
        "MAX_ATTACHMENT_NAME_CODE_POINTS": attachment::ATTACHMENT_NAME_CHARS,
        "MAX_MESSAGE_CODE_POINTS": history::MESSAGE_TEXT_CHARS,
        "MAX_REPLY_TEXT_UNITS": history::REPLY_TEXT_UTF16_LIMIT,
        "MESSAGE_MENTION_LIMIT": history::MESSAGE_MENTION_LIMIT,
        "MAX_WATCH_URL_BYTES": wire::WATCH_URL_BYTES,
        "MAX_WATCH_RATE": wire::WATCH_RATE_LIMIT,
        "INTERACTION_INTERVAL_MS": conversation::INTERACTION_INTERVAL_MS,
        "RECOVERY_MS": piik_core::RECOVERY_MS,
        "SCREEN_PREPARE_MS": piik_core::SCREEN_PREPARE_MS,
        "QUALITY_EVIDENCE_MS": piik_core::QUALITY_EVIDENCE_MS,
        "INPUT_FRAME_BYTES": input::INPUT_FRAME_BYTES,
        "REMOTE_INPUT_COMMAND_BYTES": input::INPUT_COMMAND_BYTES,
        "REMOTE_TEXT_BYTES": input::INPUT_TEXT_BYTES,
        "INPUT_ROUTE_RESUME_MS": input::INPUT_ROUTE_RESUME_MS,
        "INTERACTION_REACTIONS": conversation::INTERACTION_REACTIONS,
        "HISTORY_INLINE_IMAGES": conversation::HISTORY_INLINE_IMAGES,
        "HISTORY_INLINE_IMAGE_INFO": conversation::HISTORY_INLINE_IMAGE_INFO,
    }))
}

#[wasm_bindgen]
pub fn range_bytes() -> usize {
    byte_delivery::RANGE_BYTES
}

#[wasm_bindgen]
pub fn data_frame_bytes(bulk: bool) -> usize {
    if bulk {
        byte_delivery::FRAME_BYTES
    } else {
        byte_delivery::CONTROL_FRAME_BYTES
    }
}

/// The reads one reader keeps out at once, for the page's players and media worker.
#[wasm_bindgen]
pub fn read_window() -> usize {
    byte_delivery::READ_WINDOW
}

#[wasm_bindgen]
pub fn control_queue_frames(cancel: bool) -> usize {
    byte_delivery::control_queue_frames(cancel)
}

#[wasm_bindgen]
pub fn attachment_limits() -> Result<String, JsValue> {
    encode(&piik_core::ATTACHMENT_LIMITS)
}

#[wasm_bindgen]
#[derive(Default)]
pub struct ForwardingBudget(piik_core::forwarding::ForwardingBudget);

fn screen_copy_cost(bits_per_second: f64) -> Result<u64, JsValue> {
    // JSON and JavaScript must represent the offered integer exactly.
    const JS_MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
    if !(1.0..=JS_MAX_SAFE_INTEGER).contains(&bits_per_second) || bits_per_second.fract() != 0.0 {
        return Err(error("invalid_screen_copy_cost"));
    }
    Ok(bits_per_second as u64)
}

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

    pub fn screen_copy_decision(&self, snapshot: &str, rates: &str, pending: &str) -> Result<String, JsValue> {
        let snapshot = parse(snapshot)?;
        let rates: piik_core::forwarding::SenderRates = parse(rates)?;
        let pending: piik_core::forwarding::PendingScreenCopy = parse(pending)?;
        let reference = self.0.granted_screen_reference(&snapshot, &rates, Some(pending.publication_id));
        let Some(pair) = reference else {
            let cost = rates.delegated_copy_cost(&snapshot, pending);
            return encode(&serde_json::json!({ "fits": null, "costBps": cost }));
        };
        let (cost, fits) = rates.screen_copy_assessment(&snapshot, pending, pair);
        let path = rates.paths.get(&pair);
        encode(&serde_json::json!({
            "fits": fits, "costBps": null, "referenceCostBps": cost,
            "availableBps": path.and_then(|p| p.available_bps),
            "sentBps": path.and_then(|p| p.sent_bps),
        }))
    }

    pub fn screen_reference_fits(&self, snapshot: &str, rates: &str, cost_bps: f64) -> Result<String, JsValue> {
        let snapshot = parse(snapshot)?;
        let rates: piik_core::forwarding::SenderRates = parse(rates)?;
        let cost = screen_copy_cost(cost_bps)?;
        let reference = self.0.granted_screen_reference(&snapshot, &rates, None);
        encode(&reference.and_then(|pair| rates.screen_reference_fits(&snapshot, pair, cost)))
    }

    pub fn resolve_screen_copy_without_reference(&mut self, pending: &str, cost_bps: Option<f64>) -> Result<bool, JsValue> {
        Ok(self.0.resolve_screen_copy_without_reference(parse(pending)?, cost_bps.map(screen_copy_cost).transpose()?))
    }

    pub fn resolve_screen_reference(&mut self, pending: &str, fits: Option<bool>) -> Result<bool, JsValue> {
        Ok(self.0.resolve_screen_reference(parse(pending)?, fits))
    }

    pub fn resolve_screen_copy(&mut self, pending: &str, fits: bool) -> Result<bool, JsValue> {
        Ok(self.0.resolve_screen_copy(parse(pending)?, fits))
    }

    pub fn apply(
        &mut self,
        limit: Option<u32>,
        session_id: &str,
        snapshot: &str,
        connected: bool,
        local_app: Option<String>,
    ) -> Result<String, JsValue> {
        let mut snapshot = parse(snapshot)?;
        let local_app = local_app
            .as_deref()
            .map(parse::<piik_core::forwarding::LocalAppForwarding>)
            .transpose()?;
        let session = Uuid::parse_str(session_id).map_err(|_| error("invalid_session"))?;
        let (capacity, commands) = if connected {
            (
                self.0.capacity_updates(session, limit, &snapshot),
                self.0.apply_linked(session, limit, local_app.as_ref(), &mut snapshot),
            )
        } else {
            self.0.apply_linked_retained(session, limit, local_app.as_ref(), &mut snapshot);
            (Vec::new(), Vec::new())
        };
        encode(&serde_json::json!({
            "snapshot": {
                "pairs": snapshot.pairs,
                "files": snapshot.files,
                "watchBytes": snapshot.watch_bytes,
            },
            "commands": commands,
            "capacity": capacity,
            "pending": self.0.pending_screen_copy(),
            "pendingReference": self.0.pending_screen_reference(),
        }))
    }
}

/// The sending page's run rule for limited screen copies.
#[wasm_bindgen]
#[derive(Default)]
pub struct LimitedCopies(piik_core::forwarding::LimitedCopies);

#[wasm_bindgen]
impl LimitedCopies {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    pub fn forget(&mut self, pair: &str, flow: &str) -> Result<(), JsValue> {
        let pair = Uuid::parse_str(pair).map_err(|_| error("invalid_pair"))?;
        let flow = Uuid::parse_str(flow).map_err(|_| error("invalid_flow"))?;
        self.0.forget(pair, flow);
        Ok(())
    }

    /// `copies` is every selected screen copy the page sends: `[pairId, flowId, window]`. A window is
    /// `[from, to, limited]` in whole milliseconds on the page's clock, or `null` where the page can
    /// vouch for none. Returns the reports to send.
    pub fn observe(&mut self, copies: &str) -> Result<String, JsValue> {
        let copies: Vec<(Uuid, Uuid, Option<(u64, u64, bool)>)> = parse(copies)?;
        let copies = copies
            .into_iter()
            .map(|(pair, flow, window)| {
                let window = window.map(|(from, to, limited)| piik_core::forwarding::Window { from, to, limited });
                ((pair, flow), window)
            })
            .collect();
        encode(&self.0.observe(&copies))
    }
}

#[wasm_bindgen(module = "/src/delivery-effects.js")]
extern "C" {
    #[wasm_bindgen(js_name = deliveryEffect)]
    fn delivery_effect(metadata: &str, payload: Option<Vec<u8>>) -> JsValue;
    #[wasm_bindgen(js_name = deliveryReply)]
    fn delivery_reply(metadata: &str, frames: OutgoingFrames) -> JsValue;
}

#[wasm_bindgen]
pub struct OutgoingFrames(byte_delivery::ReplyFrames);

#[wasm_bindgen]
impl OutgoingFrames {
    pub fn next_frame(&mut self) -> Option<Vec<u8>> { self.0.next() }
    pub fn finished(&self) -> bool { self.0.finished() }
}

/// Byte payloads cross as typed arrays; the rest of an effect as JSON.
fn effects(effects: Vec<ByteEffect>) -> Result<Vec<JsValue>, JsValue> {
    effects
        .into_iter()
        .map(|mut effect| {
            let payload = match &mut effect {
                ByteEffect::Write { bytes, .. }
                | ByteEffect::Received {
                    result: ByteReply { bytes, .. },
                    ..
                } => Some(std::mem::take(bytes)),
                _ => None,
            };
            let metadata = encode(&effect)?;
            Ok(match effect {
                ByteEffect::SendReply { frames, .. } => delivery_reply(&metadata, OutgoingFrames(frames)),
                _ => delivery_effect(&metadata, payload),
            })
        })
        .collect()
}

fn uuid(value: &str, code: &str) -> Result<Uuid, JsValue> {
    Uuid::parse_str(value).map_err(|_| error(code))
}

/// The session's one engine for file and watch bytes. Plans are converted here with the
/// session id it was made for.
#[wasm_bindgen]
pub struct ByteDelivery {
    core: byte_delivery::ByteDelivery,
    session: Uuid,
}

#[wasm_bindgen]
impl ByteDelivery {
    #[wasm_bindgen(constructor)]
    pub fn new(session_id: &str) -> Result<ByteDelivery, JsValue> {
        Ok(Self {
            core: byte_delivery::ByteDelivery::new(),
            session: uuid(session_id, "invalid_session")?,
        })
    }
    /// The snapshot's `files` and `watchBytes` plans and `[peer, rooms]` of each pair.
    pub fn update(&mut self, files: &str, watch_bytes: &str, room_peers: &str, retiring: Option<String>) -> Result<Vec<JsValue>, JsValue> {
        let files: Vec<piik_core::file_room::FilePlan> = parse(files)?;
        let watch: Vec<piik_core::wire::WatchBytePlan> = parse(watch_bytes)?;
        let plans = files
            .iter()
            .map(|plan| BytePlan::file(plan, self.session))
            .chain(watch.iter().map(|plan| BytePlan::watch(plan, self.session)))
            .collect();
        let retiring = retiring.as_deref().map(parse).transpose()?.unwrap_or_default();
        effects(self.core.update_retiring(plans, parse(room_peers)?, retiring))
    }
    /// A message from the peer's control lane, as it arrived.
    pub fn control(&mut self, peer: &str, frame: &str) -> Result<Vec<JsValue>, JsValue> {
        let frame = byte_delivery::decode_control(frame.as_bytes()).map_err(error)?;
        effects(self.core.control(uuid(peer, "invalid_peer")?, frame))
    }
    /// A message from the peer's bulk lane. An error is a malformed frame.
    pub fn chunk(&mut self, peer: &str, frame: &[u8]) -> Result<Vec<JsValue>, JsValue> {
        effects(self.core.chunk(uuid(peer, "invalid_peer")?, frame).map_err(error)?)
    }
    pub fn read(&mut self, key: &str, request_id: &str, offset: u64, length: Option<f64>) -> Result<Vec<JsValue>, JsValue> {
        let key = parse(key)?;
        let request_id = uuid(request_id, "invalid_request")?;
        // Preserve the JS number until it can be checked against this WASM target's usize.
        let length = match length {
            Some(n) if n as usize as f64 != n => {
                return effects(vec![ByteEffect::Failed { request_id, code: "invalid_range".into() }]);
            }
            length => length.map(|n| n as usize),
        };
        effects(self.core.read(key, request_id, offset, length))
    }
    pub fn cancel(&mut self, request_id: &str) -> Result<Vec<JsValue>, JsValue> {
        effects(self.core.cancel(uuid(request_id, "invalid_request")?))
    }
    /// The answer to a `read` effect: its bytes, and for a watch source the JSON of
    /// `mediaType`, `totalSize` and `eof`.
    pub fn read_result(&mut self, request_id: &str, bytes: Vec<u8>, described: Option<String>) -> Result<Vec<JsValue>, JsValue> {
        #[derive(Default, Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Described {
            media_type: Option<String>,
            total_size: Option<u64>,
            #[serde(default)]
            eof: bool,
        }
        let Described { media_type, total_size, eof } =
            described.as_deref().map(parse).transpose()?.unwrap_or_default();
        let reply = ByteReply { media_type, total_size, bytes, eof };
        effects(self.core.read_result(uuid(request_id, "invalid_request")?, reply))
    }
    pub fn read_failed(&mut self, request_id: &str, code: &str) -> Result<Vec<JsValue>, JsValue> {
        effects(self.core.read_failed(uuid(request_id, "invalid_request")?, code))
    }
    pub fn send_failed(&mut self, peer: &str, key: &str, request_id: &str, code: &str) -> Result<Vec<JsValue>, JsValue> {
        effects(self.core.send_failed(
            uuid(peer, "invalid_peer")?,
            &parse(key)?,
            uuid(request_id, "invalid_request")?,
            code,
        ))
    }
    pub fn peer_lost(&mut self, peer: &str) -> Result<Vec<JsValue>, JsValue> {
        effects(self.core.peer_lost(uuid(peer, "invalid_peer")?))
    }
    pub fn bulk_lost(&mut self, peer: &str) -> Result<Vec<JsValue>, JsValue> {
        effects(self.core.bulk_lost(uuid(peer, "invalid_peer")?))
    }
    pub fn peer_ready(&mut self, peer: &str) -> Result<Vec<JsValue>, JsValue> {
        effects(self.core.peer_ready(uuid(peer, "invalid_peer")?))
    }
    pub fn start_download(&mut self, key: &str) -> Result<Vec<JsValue>, JsValue> {
        effects(self.core.start_download(parse(key)?))
    }
    pub fn cancel_download(&mut self, key: &str) -> Result<Vec<JsValue>, JsValue> {
        effects(self.core.cancel_download(&parse(key)?))
    }
    pub fn written(&mut self, key: &str, offset: u64, length: usize) -> Result<Vec<JsValue>, JsValue> {
        effects(self.core.written(&parse(key)?, offset, length))
    }
}

#[wasm_bindgen]
pub fn watch_media_fragment_bytes() -> usize {
    piik_core::wire::WATCH_MEDIA_FRAGMENT_BYTES
}
#[wasm_bindgen]
pub fn watch_media_manifest_bytes() -> usize {
    piik_core::wire::WATCH_MEDIA_MANIFEST_BYTES
}
