use super::{encode, error, parse};
use piik_core::{
    backup::{Metadata, PersistedMessage},
    conversation::{self, ConversationAddress, ConversationPacket, ConversationReply},
    history::{ConfirmationInput, HistoryRequest, HistoryResult, MessageDraft, HISTORY_PAGE},
    host::{HostInput, NewRoom, RoomHost as SharedRoomHost},
    RoomState,
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;
use wasm_bindgen::prelude::*;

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
        let Metadata::Domain(metadata) = Metadata::parse(metadata.as_bytes()).map_err(error)?
        else {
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

fn hydrate_reply(
    row: &mut piik_core::history::StoredMessage,
    target: Option<&str>,
) -> Result<(), JsValue> {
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
        Ok(Self(piik_core::history::HistoryPage::new(parse(
            inline_images,
        )?)))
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
    let HistoryRequest::EditMessage {
        message_id,
        message_seq,
        author_id,
        text,
        mentions,
        now,
        ..
    } = parse(request)?
    else {
        return Err(error("invalid_request"));
    };
    let mut row = parse::<Option<PersistedMessage>>(message)?
        .map(|row| row.0)
        .filter(|row| row.message.id == message_id)
        .ok_or_else(|| error("message_unavailable"))?;
    let edited_at = row
        .edit_text(author_id, text, mentions, now)
        .map_err(error)?;
    encode(&HistoryResult::MessageEdited(
        piik_core::history::MessageEdit {
            message_id,
            message_seq,
            text: row.message.text,
            mentions: row.message.mentions,
            edited_at,
        },
    ))
}

#[wasm_bindgen]
pub fn reaction_result(request: &str, message: &str) -> Result<String, JsValue> {
    let confirmation = parse::<HistoryRequest>(request)?
        .reaction_result(parse::<Option<PersistedMessage>>(message)?.map(|row| row.0))
        .map_err(error)?;
    encode(&HistoryResult::Reacted(confirmation))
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
        let lineage =
            Uuid::parse_str(history_lineage).map_err(|_| error("invalid_history_seed"))?;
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
        let result: Result<piik_core::conversation::ConversationResult, String> = parse(result)?;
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
