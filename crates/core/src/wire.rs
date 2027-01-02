use base64ct::{Base64, Encoding};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::time::Duration;
use uuid::Uuid;

use crate::{ProductVersion, PRODUCT_VERSION};

pub const CHANNEL_MESSAGE_BYTES: usize = 4 * 1024 * 1024;
pub const WS_PING_INTERVAL: Duration = Duration::from_secs(5);
// Must accommodate a valid CHANNEL_MESSAGE_BYTES (4 MiB) frame over residential/mobile uplinks (~2.2 Mbps).
pub const WS_WRITE_TIMEOUT: Duration = Duration::from_secs(16);
const WS_PONG_GRACE: Duration = Duration::from_secs(5);
// Derived from ping interval + worst-case max-frame write + pong RTT grace so a valid slow 4 MiB
// write never leaves zero margin before the peer's Pong can arrive.
pub const WS_READ_TIMEOUT: Duration = Duration::from_secs(
    WS_PING_INTERVAL.as_secs() + WS_WRITE_TIMEOUT.as_secs() + WS_PONG_GRACE.as_secs(),
);
pub const ID_BYTES: usize = 128;
/// Channel, room and screen source names and publication titles.
pub const NAME_UTF16_LIMIT: usize = 64;
pub const SHORT_KEY_BYTES: usize = 64;
pub const WATCH_URL_BYTES: usize = 4096;
pub const WATCH_RATE_LIMIT: f64 = 16.0;
// Source-admission bounds for an encoded media fragment and an in-memory manifest.
pub const WATCH_MEDIA_FRAGMENT_BYTES: usize = 60_000_000;
pub const WATCH_MEDIA_MANIFEST_BYTES: usize = 1024 * 1024;

#[derive(Clone, Deserialize, Serialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum Command {
    Join {
        #[serde(default, skip_serializing_if = "SnapshotForm::is_full")]
        snapshot_form: SnapshotForm,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        can_patch_state: bool,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        can_page_room_removals: bool,
        #[serde(flatten)]
        version: ProductVersion,
        name: String,
        #[serde(default, deserialize_with = "avatar", skip_serializing_if = "Option::is_none")]
        avatar: Option<String>,
        credential: Option<String>,
        owner_key: Option<String>,
        session_id: Option<String>,
        #[serde(default)]
        can_use_peer_transport: bool,
        #[serde(default)]
        can_prepare_udp: bool,
        #[serde(default)]
        can_receive_video_layers: bool,
        /// This endpoint preserves a screen's declared codec family when forwarding.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        can_forward_strict_video: bool,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        can_receive_large_h264: bool,
        #[serde(default, deserialize_with = "nullable_patch", skip_serializing_if = "Option::is_none")]
        app_forwarding_limit: Option<Option<u32>>,
        #[serde(default, skip_serializing_if = "is_zero_u64")]
        app_forwarding_seq: u64,
    },
    SetAppForwardingLimit {
        limit: Option<u32>,
        #[serde(default)]
        seq: u64,
    },
    SetProfile {
        #[serde(skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        #[serde(
            default,
            deserialize_with = "picture_patch",
            skip_serializing_if = "Option::is_none"
        )]
        avatar: Option<Option<String>>,
    },
    RemovableRooms { after: Option<String> },
    Profiles {
        ids: Option<Vec<Uuid>>,
        after: Option<Uuid>,
        query: Option<String>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        omit_avatars: bool,
    },
    HideOfflineMember {
        user_id: Uuid,
    },
    UpdateDomain {
        #[serde(skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        icon: Option<IdentityIcon>,
        #[serde(skip_serializing_if = "Option::is_none")]
        ask_unnamed_member_name: Option<bool>,
    },
    SetRoomCreationPolicy {
        policy: RoomCreationPolicy,
    },
    SetHostingMode {
        mode: HostingMode,
    },
    Conversation {
        packet: crate::conversation::ConversationPacket,
    },
    ConversationFanout {
        packet: crate::conversation::ConversationPacket,
        recipients: Vec<Uuid>,
    },
    Browse {
        room_id: String,
        active: bool,
    },
    FileOffer {
        room_id: String,
        message_seq: u64,
        attachment_id: Uuid,
        sha256: String,
        available: bool,
    },
    ByteBranchRefused {
        room_id: String,
        #[serde(deserialize_with = "ByteBranchTarget::read")]
        target: ByteBranchTarget,
        downstream_id: Uuid,
    },
    ForwardingAvailable {
        room_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        kind: Option<crate::forwarding::ForwardingKind>,
    },
    FileReceive {
        room_id: String,
        message_seq: u64,
        attachment_id: Uuid,
        enabled: bool,
    },
    ObserveFiles {
        room_id: String,
        observation_id: Uuid,
        keys: Vec<(u64, Uuid)>,
    },
    AcceptRoomInstallation { room_id: String, installation: Uuid },
    HostRegister {
        installation: Uuid,
        room: crate::host::RoomSummary,
        resume_binding: Option<Uuid>,
    },
    CancelRoomCreation {
        room_id: String,
    },
    CreateRoom {
        room: crate::host::RoomCreationSettings,
        /// The caller chose where to store the new room before sending its settings.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        hosting_mode: Option<HostingMode>,
        #[serde(default)]
        has_password: bool,
        #[serde(
            default,
            deserialize_with = "avatar",
            skip_serializing_if = "Option::is_none"
        )]
        picture: Option<String>,
        password: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        allow_service_relay: Option<bool>,
    },
    AdmitRoom {
        room: crate::host::RoomSummary,
    },
    RevokeRoomRestore { room_id: String },
    DeleteRoom {
        room_id: String,
        delete_data: bool,
    },
    HostUnsupported { room_id: String, binding_id: Uuid, revision: u64 },
    HostOutput {
        room_id: String,
        output: crate::host::HostOutput,
    },
    HostStop {
        room_id: String,
        binding_id: Uuid,
    },
    UpdateRoom {
        room_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        icon: Option<RoomIcon>,
        #[serde(
            default,
            deserialize_with = "picture_patch",
            skip_serializing_if = "Option::is_none"
        )]
        picture: Option<Option<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        access: Option<RoomAccess>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        hidden: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        voice_bitrate: Option<u32>,
        #[serde(default, deserialize_with = "nullable_patch", skip_serializing_if = "Option::is_none")]
        relay_capacity: Option<Option<u32>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        allow_service_relay: Option<bool>,
        #[serde(
            default,
            deserialize_with = "nullable_patch",
            skip_serializing_if = "Option::is_none"
        )]
        password: Option<Option<String>>,
    },
    EnterRoom {
        room_id: String,
        password: Option<String>,
        invite_key: Option<String>,
    },
    EnterRoomCode {
        code: String,
        password: Option<String>,
    },
    IssueRoomCode {
        room_id: String,
        require_password: bool,
    },
    RelayCapacity {
        room_id: String,
        capacity: Option<u32>,
    },
    RoomInvite {
        room_id: String,
    },
    GetRoomInvite {
        room_id: String,
    },
    RoomTopology {
        room_id: String,
        publication_id: Option<Uuid>,
    },
    RevokeRoomAccess {
        room_id: String,
        user_id: Uuid,
    },
    StartWatch {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        previous_id: Option<Uuid>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        replace_id: Option<Uuid>,
        room_id: String,
        id: Uuid,
        source: WatchSource,
        playback: WatchPlayback,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        byte_source: Option<WatchByteSource>,
    },
    UpdateWatch {
        room_id: String,
        id: Uuid,
        playback: WatchPlayback,
    },
    SetWatchByteSource {
        room_id: String,
        id: Uuid,
        byte_source: Option<WatchByteSource>,
    },
    ReportWatchViewing {
        room_id: String,
        id: Uuid,
        mode: WatchMode,
        state: WatchViewingState,
    },
    JoinWatch {
        room_id: String,
        id: Uuid,
        mode: Option<WatchMode>,
    },
    StopWatch {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        successor_screen_id: Option<Uuid>,
        room_id: String,
        id: Uuid,
    },
    Publish {
        publication: PublicationInput,
    },
    Unpublish {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        successor_watch_id: Option<Uuid>,
        publication_id: Uuid,
    },
    ReconcileScreen {
        publication_id: Uuid,
        binding_id: Uuid,
        expected: ScreenDescription,
        restore: ScreenDescription,
    },
    SetScreenDirectLimit {
        publication_id: Uuid,
        limit: Option<u32>,
    },
    SetTitle {
        publication_id: Uuid,
        title: Option<String>,
    },
    SetPaused {
        publication_id: Uuid,
        paused: bool,
    },
    TransferSource {
        publication_id: Uuid,
        to_session_id: Uuid,
    },
    SetHelper {
        helper_session_id: Option<Uuid>,
    },
    Subscribe {
        publication_id: Uuid,
        enabled: bool,
    },
    InputRegister {
        publication_id: Uuid,
        flow_id: Uuid,
        secret: [u8; 32],
    },
    InputPresence {
        publication_id: Uuid,
        controllers: Vec<crate::input::InputParticipant>,
    },
    Voice {
        room_id: String,
        joined: bool,
        muted: bool,
        deafened: bool,
    },
    Signal {
        pair_id: Uuid,
        payload: Signal,
    },
    LinkState {
        pair_id: Uuid,
        state: LinkState,
    },
    ScreenCopyChecked {
        check_id: Uuid,
        answer: ScreenCopyAnswer,
    },
    FlowState {
        flow_id: Uuid,
        pair_id: Uuid,
        state: FlowState,
    },
    RoomDataState {
        room_id: String,
        pair_id: Uuid,
        ready: bool,
    },
    Leave,
    #[serde(other, skip_serializing)]
    Unknown,
}

impl Command {
    fn unknown_transport_report(&self) -> bool {
        matches!(self, Self::LinkState { state: LinkState::Unknown, .. }
            | Self::FlowState { state: FlowState::Unknown, .. })
    }

    pub(crate) fn is_unsupported(&self) -> bool {
        self.unknown_transport_report() || matches!(self, Self::Unknown
            | Self::ReportWatchViewing { state: WatchViewingState::Other(_), .. }
            | Self::ScreenCopyChecked { answer: ScreenCopyAnswer::Unknown, .. }
            | Self::Signal { payload: Signal { picture: Some(PictureSignal { state: PictureState::Unknown, .. }), .. }, .. }
            | Self::ByteBranchRefused { target: ByteBranchTarget::Unknown, .. })
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    #[serde(flatten)]
    pub command: Command,
}

impl Request {
    pub(crate) fn unknown_transport_notice(&self) -> bool {
        self.request_id.is_none() && self.command.unknown_transport_report()
    }

    pub fn parse(text: &str) -> Result<Self, (Option<String>, &'static str)> {
        let input = serde_json::from_str(text).map_err(|_| (None, "invalid_request"))?;
        let request = Self::from_value(input, text.len())?;
        if request.unknown_transport_notice() {
            return Ok(request);
        }
        request.supported()
    }

    /// Check the Join header before decoding fields owned by its major version.
    pub fn parse_first(text: &str) -> Result<Self, Box<Event>> {
        fn error((id, code): (Option<String>, &'static str)) -> Box<Event> {
            Box::new(Event::completion(id, None, ReplyResult::Error { code: code.into() }))
        }
        let input: Value = serde_json::from_str(text).map_err(|_| error((None, "invalid_request")))?;
        if input["type"] == "join"
            && ProductVersion::deserialize(&input).is_ok_and(|version| !version.is_compatible())
        {
            return Err(Box::new(Event::IncompatibleVersion { version: PRODUCT_VERSION }));
        }
        Self::from_value(input, text.len()).and_then(Self::supported).map_err(error)
    }

    fn supported(self) -> Result<Self, (Option<String>, &'static str)> {
        if self.command.is_unsupported() { return Err((self.request_id, "unsupported")); }
        Ok(self)
    }

    fn from_value(mut input: Value, frame_bytes: usize) -> Result<Self, (Option<String>, &'static str)> {
        let object = input.as_object_mut().ok_or((None, "invalid_request"))?;
        let request_id = match object.remove("requestId") {
            Some(Value::String(id)) if valid_id(&id) => Some(id),
            None => None,
            _ => return Err((None, "invalid_request_id")),
        };
        let limit = match object.get("type").and_then(Value::as_str) {
            Some("conversation" | "conversation_fanout") => Some(crate::conversation::CONVERSATION_FRAME_BYTES),
            Some("observe_files") => Some(CHANNEL_MESSAGE_BYTES),
            _ => None,
        };
        if limit.is_some_and(|limit| frame_bytes > limit) {
            return Err((request_id, "control_frame_too_large"));
        }
        let command: Command =
            serde_json::from_value(input).map_err(|_| (request_id.clone(), "invalid_request"))?;
        Ok(Self {
            request_id,
            command,
        })
    }
}

fn picture_patch<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<Option<String>>, D::Error> {
    avatar(d).map(Some)
}

pub(crate) fn nullable_patch<'de, T: Deserialize<'de>, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<Option<T>>, D::Error> {
    Option::<T>::deserialize(d).map(Some)
}

#[derive(Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RoomAccess {
    Public,
    Private,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RoomCreationPolicy {
    #[default]
    Ordinary,
    InviteOnly,
    OwnerOnly,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum HostingMode {
    #[default]
    Lightweight,
    Hosted,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum HostingModeChange {
    Available,
    WriterOffline,
    RoomBusy,
    RoomStorage,
    RoomPresence,
    #[serde(other, skip_serializing)]
    Unknown,
}

pub fn valid_id(value: &str) -> bool {
    !value.is_empty() && value.len() <= ID_BYTES
}

pub(crate) fn title(value: &str) -> Option<String> {
    let value = value.trim();
    (!value.is_empty() && value.encode_utf16().count() <= NAME_UTF16_LIMIT)
        .then(|| value.to_owned())
}

pub const IDENTITY_IMAGE_URL_BYTES: usize = 24 * 1024;

pub fn valid_identity_image(value: &str) -> bool {
    identity_image(value)
}

pub fn valid_member_name(name: &str) -> bool {
    crate::identity::valid_member_name(name)
}

pub(crate) fn identity_image(value: &str) -> bool {
    value.len() <= IDENTITY_IMAGE_URL_BYTES && raster_image(value)
}

fn raster_image(value: &str) -> bool {
    let Some((media_type, encoded)) = value
        .strip_prefix("data:")
        .and_then(|data| data.split_once(";base64,"))
        .filter(|(media_type, _)| matches!(*media_type, "image/png" | "image/webp"))
    else {
        return false;
    };
    Base64::decode_vec(encoded)
        .is_ok_and(|bytes| crate::attachment::sniff_media_type(&bytes) == media_type)
}

/// Nullable, but present: omission must not silently clear an existing profile.
pub(crate) fn avatar<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    read_picture(deserializer, identity_image)
}

pub(crate) fn projected_picture<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    read_picture(deserializer, raster_image)
}

fn read_picture<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
    valid: fn(&str) -> bool,
) -> Result<Option<String>, D::Error> {
    let picture = Option::<String>::deserialize(deserializer)?;
    if picture.as_deref().is_some_and(|value| !valid(value)) {
        return Err(serde::de::Error::custom("invalid_identity_image"));
    }
    Ok(picture)
}

fn short_wire_key(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= SHORT_KEY_BYTES
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

/// A decorative key that can be published in a channel's room directory.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(try_from = "String")]
pub struct RoomIcon(String);

impl Default for RoomIcon {
    fn default() -> Self {
        Self("couch".into())
    }
}

impl TryFrom<String> for RoomIcon {
    type Error = &'static str;
    fn try_from(value: String) -> Result<Self, Self::Error> {
        if short_wire_key(&value) {
            Ok(Self(value))
        } else {
            Err("invalid_room_icon")
        }
    }
}

/// A decorative key or a small retained raster, carried by its identity owner.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(try_from = "String")]
pub struct IdentityIcon(String);

impl Default for IdentityIcon {
    fn default() -> Self {
        Self("couch".into())
    }
}

impl TryFrom<String> for IdentityIcon {
    type Error = &'static str;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        if !short_wire_key(&value) && !identity_image(&value) {
            return Err("invalid_identity_icon");
        }
        Ok(Self(value))
    }
}

impl From<IdentityIcon> for String {
    fn from(icon: IdentityIcon) -> Self {
        icon.0
    }
}

fn projected_icon<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<String, D::Error> {
    let icon = String::deserialize(deserializer)?;
    if !short_wire_key(&icon) && !raster_image(&icon) {
        return Err(serde::de::Error::custom("invalid_identity_icon"));
    }
    Ok(icon)
}

#[derive(Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Screen,
    Voice,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicationInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_id: Option<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<ScreenSource>,
    pub id: Uuid,
    pub room_id: String,
    pub kind: Kind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub video_settings: Option<VideoSettings>,
}

#[derive(Clone, Copy, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoResolution {
    pub width: u32,
    pub height: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoCeiling {
    pub resolution: VideoResolution,
    pub max_framerate: f64,
    pub max_bitrate: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum DegradationPreference {
    MaintainResolution,
    Balanced,
    MaintainFramerate,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum StrictCodec {
    H264,
    Vp8,
    Av1,
    H265,
}

fn optional_strict_codec<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<StrictCodec>, D::Error> {
    // An unfamiliar codec must not invalidate the enclosing publication or snapshot.
    Ok(match Value::deserialize(d)? {
        value @ Value::String(_) => StrictCodec::deserialize(value).ok(),
        _ => None,
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoSettings {
    pub ceiling: VideoCeiling,
    pub degradation_preference: DegradationPreference,
    #[serde(default, deserialize_with = "optional_strict_codec", skip_serializing_if = "Option::is_none")]
    pub strict_codec: Option<StrictCodec>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenDescription {
    pub source: ScreenSource,
    #[serde(deserialize_with = "reconcile_settings")]
    pub video_settings: VideoSettings,
}

// A snapshot may ignore an unfamiliar codec. A conditional write cannot compare it as Auto.
fn reconcile_settings<'de, D: serde::Deserializer<'de>>(d: D) -> Result<VideoSettings, D::Error> {
    let value = Value::deserialize(d)?;
    let settings = VideoSettings::deserialize(&value).map_err(serde::de::Error::custom)?;
    if value.get("strictCodec").is_some() && settings.strict_codec.is_none() {
        return Err(serde::de::Error::custom("invalid_strict_codec"));
    }
    Ok(settings)
}

pub fn validate_video_settings(
    kind: Kind,
    settings: Option<VideoSettings>,
) -> Result<(), &'static str> {
    match (kind, settings.map(|settings| settings.ceiling)) {
        (Kind::Voice | Kind::Screen, None) => Ok(()),
        (Kind::Screen, Some(value))
            if value.resolution.width > 0
                && value.resolution.height > 0
                && value.max_bitrate > 0
                && value.max_framerate.is_finite()
                && value.max_framerate > 0.0
                && value.max_framerate <= 9_007_199_254_740_991.0 =>
        {
            Ok(())
        }
        _ => Err("invalid_video_settings"),
    }
}

#[cfg(test)]
#[test]
fn strict_codec_round_trips_known_names_and_ignores_unknown_publication_values() {
    let mut input = serde_json::json!({
        "type": "publish",
        "publication": {
            "id": Uuid::new_v4(), "roomId": "room", "kind": "screen",
            "videoSettings": {
                "ceiling": {
                    "resolution": { "width": 1280, "height": 720 },
                    "maxFramerate": 29.97, "maxBitrate": 2_500_000
                },
                "degradationPreference": "balanced"
            }
        }
    });
    for (token, expected) in [
        (Value::from("h264"), Some(StrictCodec::H264)),
        (Value::from("vp8"), Some(StrictCodec::Vp8)),
        (Value::from("av1"), Some(StrictCodec::Av1)),
        (Value::from("h265"), Some(StrictCodec::H265)),
        (Value::from("future"), None),
        (Value::Null, None),
        (serde_json::json!({"h264": null}), None),
    ] {
        input["publication"]["videoSettings"]["strictCodec"] = token.clone();
        let request = Request::parse(&input.to_string()).unwrap();
        let Command::Publish { publication } = request.command else { panic!("expected publish") };
        let settings = publication.video_settings.unwrap();
        assert_eq!(settings.strict_codec, expected);
        assert_eq!(settings.ceiling.max_framerate, 29.97);
        let output = serde_json::to_value(publication).unwrap();
        assert_eq!(output["videoSettings"].get("strictCodec"), expected.map(|_| &token));
    }
}

#[cfg(test)]
#[test]
fn video_settings_preserves_fractional_fps_and_rejects_invalid_source_facts() {
    let valid = VideoCeiling {
        resolution: VideoResolution {
            width: 1280,
            height: 720,
        },
        max_framerate: 29.97,
        max_bitrate: 2_500_000,
    };
    let settings = |ceiling| VideoSettings {
        ceiling,
        strict_codec: None,
        degradation_preference: DegradationPreference::Balanced,
    };
    assert_eq!(
        validate_video_settings(Kind::Screen, Some(settings(valid))),
        Ok(())
    );
    assert_eq!(validate_video_settings(Kind::Voice, None), Ok(()));
    for fps in [0.0, -1.0, f64::NAN, f64::INFINITY, 9_007_199_254_740_992.0] {
        assert!(validate_video_settings(
            Kind::Screen,
            Some(settings(VideoCeiling {
                max_framerate: fps,
                ..valid
            }))
        )
        .is_err());
    }
    for invalid in [
        VideoCeiling {
            max_bitrate: 0,
            ..valid
        },
        VideoCeiling {
            resolution: VideoResolution {
                width: 0,
                height: 720,
            },
            ..valid
        },
        VideoCeiling {
            resolution: VideoResolution {
                width: 1280,
                height: 0,
            },
            ..valid
        },
    ] {
        assert!(validate_video_settings(Kind::Screen, Some(settings(invalid))).is_err());
    }
    assert_eq!(validate_video_settings(Kind::Screen, None), Ok(()));
    assert!(validate_video_settings(Kind::Voice, Some(settings(valid))).is_err());
    let input = PublicationInput {
        previous_id: None,
        source: None,
        id: Uuid::new_v4(),
        room_id: "room".into(),
        kind: Kind::Voice,
        video_settings: None,
    };
    assert!(serde_json::to_value(input)
        .unwrap()
        .get("videoSettings")
        .is_none());
    let serialized = serde_json::to_value(valid).unwrap();
    assert_eq!(serialized["maxFramerate"], 29.97);
    assert_eq!(
        serde_json::from_value::<VideoCeiling>(serialized).unwrap(),
        valid
    );
    let mut aggregate = serde_json::to_value(settings(valid)).unwrap();
    assert_eq!(aggregate["ceiling"]["maxFramerate"], 29.97);
    assert_eq!(aggregate["degradationPreference"], "balanced");
    assert!(aggregate.get("strictCodec").is_none());
    assert_eq!(
        serde_json::from_value::<VideoSettings>(aggregate.clone()).unwrap(),
        settings(valid)
    );
    aggregate
        .as_object_mut()
        .unwrap()
        .remove("degradationPreference");
    assert!(serde_json::from_value::<VideoSettings>(aggregate).is_err());
    let publication: PublicationInput = serde_json::from_value(serde_json::json!({
        "id": Uuid::new_v4(), "roomId": "room", "kind": "screen", "videoCeiling": valid
    })).unwrap();
    assert!(publication.video_settings.is_none());
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(from = "String", rename_all = "snake_case")]
pub enum LinkState {
    Disconnected,
    Connected,
    Failed,
    #[serde(skip_serializing)]
    Unknown,
}

impl From<String> for LinkState {
    fn from(value: String) -> Self {
        match value.as_str() {
            "disconnected" => Self::Disconnected,
            "connected" => Self::Connected,
            "failed" => Self::Failed,
            _ => Self::Unknown,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PictureSignal {
    pub flow_id: Uuid,
    pub stream_id: String,
    pub exchange_id: Uuid,
    pub state: PictureState,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PictureState {
    Offered, Accepted, Presented, Failed,
    #[serde(other, skip_serializing)]
    Unknown,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Signal {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub picture: Option<PictureSignal>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub udp: Option<UdpSignal>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resync: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exchange_id: Option<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<Description>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub candidate: Option<Candidate>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tracks: Option<Vec<Track>>,
}

impl Signal {
    pub fn valid(&self) -> bool {
        if let Some(picture) = &self.picture {
            if !valid_id(&picture.stream_id) || self.udp.is_some() || self.resync.is_some() || self.candidate.is_some() {
                return false;
            }
            let matches = match picture.state {
                PictureState::Offered => Some("offer"),
                PictureState::Accepted => Some("answer"),
                PictureState::Presented | PictureState::Failed => None,
                PictureState::Unknown => return false,
            };
            if self.description.as_ref().map(|d| d.kind.as_str()) != matches ||
                matches.is_some() && self.exchange_id != Some(picture.exchange_id) ||
                matches.is_none() && (self.exchange_id.is_some() || self.tracks.is_some()) {
                return false;
            }
        }
        if let Some(udp) = &self.udp {
            return self.resync.is_none()
                && self.exchange_id.is_some()
                && self.description.is_none()
                && self.candidate.is_none()
                && self.tracks.is_none()
                && match udp {
                    UdpSignal::Offer { observation, .. } | UdpSignal::Answer { observation } => {
                        matches!(observation, UdpObservation::Unknown) || observation.valid()
                    }
                    UdpSignal::Begin {} | UdpSignal::Ready {} | UdpSignal::Unavailable {} | UdpSignal::Complete | UdpSignal::Unknown => true,
                };
        }
        self.description.is_some() == self.exchange_id.is_some()
            && self.description.as_ref().is_none_or(|description| {
                ["offer", "answer"].contains(&description.kind.as_str())
            })
            && self.candidate.as_ref().is_none_or(|candidate| {
                candidate.origin.is_none()
                        || (candidate
                            .candidate
                            .as_ref()
                            .is_some_and(|value| !value.trim().is_empty())
                            && candidate
                                .username_fragment
                                .as_ref()
                                .is_some_and(|value| !value.trim().is_empty()))
            })
            && self.tracks.as_ref().is_none_or(|tracks| {
                tracks.iter().all(|track| {
                    valid_id(&track.stream_id)
                        && track.family.as_deref().is_none_or(short_wire_key)
                })
            })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(transparent)]
pub struct UdpPreparation(pub Uuid);

fn optional_udp_preparation<'de, D: serde::Deserializer<'de>>(
    value: D,
) -> Result<Option<UdpPreparation>, D::Error> {
    match Option::<String>::deserialize(value)?.as_deref() {
        Some(key) if short_wire_key(key) => Ok(Uuid::parse_str(key).ok().map(UdpPreparation)),
        Some(_) => Err(serde::de::Error::custom("invalid_udp_preparation")),
        _ => Ok(None),
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum UdpSignal {
    /// The sender's runtime has given this pair its turn to make mappings. The lower id says it
    /// first, and the higher id answers when it has its own.
    Begin {},
    Offer {
        secret: [u8; 32],
        observation: UdpObservation,
    },
    Answer {
        observation: UdpObservation,
    },
    Ready {},
    Unavailable {},
    Complete,
    #[serde(other, skip_serializing)]
    Unknown,
}

impl UdpSignal {
    pub fn unsupported(&self) -> bool {
        match self {
            Self::Unknown => true,
            Self::Offer { observation, .. } | Self::Answer { observation } => {
                matches!(observation, UdpObservation::Unknown)
            }
            Self::Begin {} | Self::Ready {} | Self::Unavailable {} | Self::Complete => false,
        }
    }
}

/// `count` ports of one address from `first` on, `step` apart.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct UdpWindow {
    pub first: u16,
    pub step: i16,
    pub count: u16,
}

/// A search-only estimate from cross-address mapping observations.
#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
pub struct UdpPortBlock {
    pub low: u16,
    pub observed_low: u16,
    pub observed_high: u16,
    pub high: u16,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum UdpObservation {
    /// Actual mappings of the original survey socket when one address cannot describe the survey.
    MultipleAddresses { endpoints: Vec<std::net::SocketAddrV4> },
    Observed {
        address: std::net::Ipv4Addr,
        port: u16,
    },
    Stable {
        address: std::net::Ipv4Addr,
        port: u16,
    },
    /// A new socket takes a port that can be named: where a peer with one port searches first,
    /// and the one port to meet on when the peer has none to give either.
    Named {
        address: std::net::Ipv4Addr,
        observed_ports: Vec<u16>,
        windows: Vec<UdpWindow>,
        meet: u16,
    },
    Irregular {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        block: Option<UdpPortBlock>,
        address: std::net::Ipv4Addr,
        observed_ports: Vec<u16>,
    },
    #[serde(other, skip_serializing)]
    Unknown,
}
impl UdpObservation {
    /// Number of distinct observer destinations queried from each survey socket.
    pub const SURVEY_DESTINATIONS: usize = 3;
    pub const NAMED_WINDOWS: usize = 8;
    pub const NAMED_PORTS: usize = 256;

    fn valid_step(step: i32) -> bool {
        step != 0 && (-16..=16).contains(&step)
    }

    pub fn sequential_step(first: u16, middle: u16, last: u16) -> Option<i16> {
        let step = i32::from(middle) - i32::from(first);
        (Self::valid_step(step) && i32::from(last) - i32::from(middle) == step)
            .then_some(step as i16)
    }

    pub fn address(&self) -> Option<std::net::Ipv4Addr> {
        match *self {
            Self::Observed { address, .. }
            | Self::Stable { address, .. }
            | Self::Named { address, .. }
            | Self::Irregular { address, .. } => Some(address),
            Self::MultipleAddresses { .. } | Self::Unknown => None,
        }
    }
    pub fn valid(&self) -> bool {
        if let Self::MultipleAddresses { endpoints } = self {
            return !endpoints.is_empty() && endpoints.len() <= Self::SURVEY_DESTINATIONS
                && endpoints.iter().enumerate().all(|(i, endpoint)| Self::valid_address(*endpoint.ip())
                    && endpoint.port() >= 1024 && !endpoints[..i].contains(endpoint));
        }
        let Some(address) = self.address() else { return false };
        if !Self::valid_address(address) { return false; }
        if let Self::Named { observed_ports, .. } | Self::Irregular { observed_ports, .. } = self {
            if !(1..=Self::SURVEY_DESTINATIONS).contains(&observed_ports.len()) ||
                observed_ports.iter().enumerate().any(|(i, port)| *port < 1024 || observed_ports[..i].contains(port))
            {
                return false;
            }
        }
        match *self {
            Self::Observed { port, .. } | Self::Stable { port, .. } => port >= 1024,
            Self::Named { ref windows, meet, .. } => {
                meet >= 1024
                    && (1..=Self::NAMED_WINDOWS).contains(&windows.len())
                    && windows.iter().map(|window| usize::from(window.count)).sum::<usize>() <= Self::NAMED_PORTS
                    && windows.iter().all(|window| {
                        let last = i32::from(window.first) + i32::from(window.step) * (i32::from(window.count) - 1);
                        window.count > 0
                            && window.first >= 1024
                            && Self::valid_step(i32::from(window.step))
                            && (1024..=65535).contains(&last)
                    })
            }
            Self::Irregular { block, .. } => block.is_none_or(|b| b.low >= 1024 && b.low <= b.observed_low
                && b.observed_low <= b.observed_high && b.observed_high <= b.high),
            Self::MultipleAddresses { .. } | Self::Unknown => false,
        }
    }
    pub fn valid_address(address: std::net::Ipv4Addr) -> bool {
        !(address.is_private() || address.is_loopback() || address.is_link_local()
            || address.is_unspecified() || address.is_multicast() || address.is_broadcast())
    }

    pub fn observed_endpoints(&self) -> Vec<std::net::SocketAddrV4> {
        match self {
            Self::MultipleAddresses { endpoints } => endpoints.clone(),
            Self::Named { address, observed_ports, .. } | Self::Irregular { address, observed_ports, .. } => {
                observed_ports.iter().map(|port| std::net::SocketAddrV4::new(*address, *port)).collect()
            }
            Self::Observed { address, port } | Self::Stable { address, port } => vec![std::net::SocketAddrV4::new(*address, *port)],
            Self::Unknown => Vec::new(),
        }
    }

    pub fn target(&self) -> Option<std::net::SocketAddrV4> {
        if !self.valid() {
            return None;
        }
        let port = match *self {
            Self::Observed { port, .. } | Self::Stable { port, .. } => port,
            Self::Named { meet, .. } => meet,
            Self::MultipleAddresses { .. } | Self::Irregular { .. } | Self::Unknown => return None,
        };
        Some(std::net::SocketAddrV4::new(self.address()?, port))
    }
}

#[derive(Clone, Deserialize, Serialize)]
pub struct Description {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sdp: Option<String>,
}

#[derive(Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<CandidateOrigin>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub candidate: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sdp_mid: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sdp_m_line_index: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub username_fragment: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(try_from = "String", rename_all = "snake_case")]
pub enum CandidateOrigin {
    Linear,
    #[serde(untagged)]
    Other(String),
}

impl TryFrom<String> for CandidateOrigin {
    type Error = &'static str;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        match value.as_str() {
            "linear" => Ok(Self::Linear),
            key if short_wire_key(key) => Ok(Self::Other(value)),
            _ => Err("invalid_candidate_origin"),
        }
    }
}

fn optional_short_wire_key<'de, D: serde::Deserializer<'de>>(
    value: D,
) -> Result<Option<String>, D::Error> {
    let key = Option::<String>::deserialize(value)?;
    if key.as_deref().is_some_and(|key| !short_wire_key(key)) {
        return Err(serde::de::Error::custom("invalid_wire_key"));
    }
    Ok(key)
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Track {
    pub flow_id: Uuid,
    pub stream_id: String,
    /// Codec family fixed for a carrier supply declaration, including while paused.
    /// Changing the family requires a new stream declaration.
    #[serde(
        default,
        deserialize_with = "optional_short_wire_key",
        skip_serializing_if = "Option::is_none"
    )]
    pub family: Option<String>,
}

impl Track {
    pub fn carrier_family(&self) -> Option<CarrierFamily> {
        match self.family.as_deref() {
            Some("av1") => Some(CarrierFamily::Av1),
            Some("h265") => Some(CarrierFamily::H265),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum CarrierFamily {
    Av1,
    H265,
}

impl CarrierFamily {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Av1 => "av1",
            Self::H265 => "h265",
        }
    }
}

#[cfg(test)]
#[test]
fn carrier_supply_family_round_trips_on_track_bindings() {
    let flow = Uuid::from_u128(1);
    let ordinary = serde_json::json!({"flowId": flow, "streamId": "ordinary"});
    let track: Track = serde_json::from_value(ordinary.clone()).unwrap();
    assert_eq!(track.family, None);
    assert_eq!(track.carrier_family(), None);
    assert_eq!(serde_json::to_value(track).unwrap(), ordinary);

    for (name, family) in [("av1", CarrierFamily::Av1), ("h265", CarrierFamily::H265)] {
        let declared = serde_json::json!({"flowId": flow, "streamId": "supply", "family": name});
        let track: Track = serde_json::from_value(declared.clone()).unwrap();
        assert_eq!(track.family.as_deref(), Some(name));
        assert_eq!(track.carrier_family(), Some(family));
        assert_eq!(serde_json::to_value(track).unwrap(), declared);
    }

    for unfamiliar in ["vp9", "av2", "h264"] {
        let declared =
            serde_json::json!({"flowId": flow, "streamId": "supply", "family": unfamiliar});
        let track: Track = serde_json::from_value(declared.clone()).unwrap();
        assert_eq!(track.family.as_deref(), Some(unfamiliar));
        assert_eq!(track.carrier_family(), None);
        assert_eq!(serde_json::to_value(&track).unwrap(), declared);
        let signal = Signal {
            picture: None,
            udp: None,
            resync: None,
            exchange_id: None,
            description: None,
            candidate: None,
            tracks: Some(vec![track]),
        };
        assert!(signal.valid());
    }

    for malformed in ["", "bad key", &"a".repeat(SHORT_KEY_BYTES + 1)] {
        let invalid = serde_json::json!({"flowId": flow, "streamId": "supply", "family": malformed});
        assert!(serde_json::from_value::<Track>(invalid).is_err());
        let signal = Signal {
            picture: None,
            udp: None,
            resync: None,
            exchange_id: None,
            description: None,
            candidate: None,
            tracks: Some(vec![Track {
                flow_id: flow,
                stream_id: "supply".into(),
                family: Some(malformed.into()),
            }]),
        };
        assert!(!signal.valid());
    }
}

/// An operation a person may ask for, named by the authority that decides it:
/// a room's writer for reading, managing, moderating and leaving, the site for the rest. A reader
/// ignores a name it does not know, so a later rule changes no reader.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(try_from = "String", rename_all = "snake_case")]
pub enum Permission {
    Read,
    Manage,
    Moderate,
    Leave,
    Remove,
    CreateRoom,
    ManageSite,
    #[serde(untagged)]
    Other(String),
}

impl Permission {
    /// The names whose condition holds, in the order written.
    pub(crate) fn held<const N: usize>(names: [(Self, bool); N]) -> Vec<Self> {
        names
            .into_iter()
            .filter_map(|(permission, held)| held.then_some(permission))
            .collect()
    }
}

impl TryFrom<String> for Permission {
    type Error = &'static str;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        match value.as_str() {
            "read" => Ok(Self::Read),
            "manage" => Ok(Self::Manage),
            "moderate" => Ok(Self::Moderate),
            "leave" => Ok(Self::Leave),
            "remove" => Ok(Self::Remove),
            "create_room" => Ok(Self::CreateRoom),
            "manage_site" => Ok(Self::ManageSite),
            key if short_wire_key(key) => Ok(Self::Other(value)),
            _ => Err("invalid_permission"),
        }
    }
}

/// Evidence from this channel lifetime. An unknown reason cannot authorize recovery.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum OfflineReason {
    /// The writer can still resume its current binding.
    Disconnected,
    /// The channel has retired the writer after its recovery window.
    Expired,
    Stopped,
    Paused,
    Replaced,
    #[default]
    #[serde(other)]
    Unknown,
}

impl OfflineReason {
    fn is_unknown(&self) -> bool { *self == Self::Unknown }
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Room {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub history_lineage: Option<Uuid>,
    /// A visible directory summary is waiting for the writer's first view of this session.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unanswered: bool,
    pub last_message_seq: u64,
    pub id: String,
    pub name: String,
    pub icon: RoomIcon,
    #[serde(
        default,
        deserialize_with = "projected_picture",
        skip_serializing_if = "Option::is_none"
    )]
    pub picture: Option<String>,
    pub creator_id: Uuid,
    pub access: RoomAccess,
    pub hidden: bool,
    pub has_password: bool,
    pub voice_bitrate: u32,
    #[serde(deserialize_with = "Option::deserialize")]
    pub relay_capacity: Option<u32>,
    pub relay_override: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service_relay: Option<ServiceRelay>,
    /// What this viewer may ask for here: its writer's names, then the site's.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub can: Vec<Permission>,
    pub available: bool,
    #[serde(default, skip_serializing_if = "OfflineReason::is_unknown")]
    pub offline_reason: OfflineReason,
    pub reading: bool,
    pub participant_session_ids: Vec<Uuid>,
    pub file_activity: Vec<FileActivity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_availability: Option<FileAvailability>,
    pub capabilities: RoomCapabilities,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delivery: Option<RoomDelivery>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub members: Option<Vec<Uuid>>,
}

impl Room {
    pub(crate) fn shows_picture(&self) -> bool {
        self.available && self.reads() && self.reading
    }

    pub fn reads(&self) -> bool {
        self.can.contains(&Permission::Read)
    }

    pub fn manages(&self) -> bool {
        self.can.contains(&Permission::Manage)
    }
}

/// A room the site lets this viewer remove and that has no row for them:
/// enough to recognise it, and nothing about who is in it or how it is entered.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemovableRoom {
    pub id: String,
    /// Absent where the site keeps only the identifier.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<RoomIcon>,
}

/// What participants need to know, independent of the writer's route strategy.
#[derive(Clone, Deserialize, Serialize, PartialEq)]
pub struct ServiceRelay {
    #[serde(deserialize_with = "required_payloads")]
    pub required: Vec<String>,
    pub enabled: bool,
    pub available: bool,
}

fn required_payloads<'de, D: serde::Deserializer<'de>>(value: D) -> Result<Vec<String>, D::Error> {
    let kinds = Vec::<String>::deserialize(value)?;
    if !kinds.iter().all(|kind| short_wire_key(kind)) {
        return Err(serde::de::Error::custom("invalid_relay_payload"));
    }
    Ok(kinds)
}

#[test]
fn a_new_relay_description_is_not_a_new_routing_instruction() {
    let state = serde_json::json!({
        "enabled": false, "available": true, "required": ["screen", "whiteboard"]
    });
    let relay: ServiceRelay = serde_json::from_value(state).unwrap();
    assert!(!relay.enabled && relay.available);
    assert_eq!(relay.required, ["screen", "whiteboard"]);
    let instruction = serde_json::json!({"screen": "regional", "voice": "off", "files": "auto"});
    assert!(serde_json::from_value::<crate::host::TransitPolicy>(instruction).is_err());
}

/// Send and receive roles in current room file transfers, including forwarding.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileActivity {
    pub session_id: Uuid,
    pub sending: bool,
    pub receiving: bool,
}

/// The current room writer binding for commands and confirmed conversation.
#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RoomDelivery {
    pub host_session_id: Uuid,
    pub binding_id: Uuid,
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RoomCapabilities {
    pub attachments: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub invite_code: bool,
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileAvailability {
    pub observation_id: Uuid,
    pub available: Vec<bool>,
}

#[cfg(test)]
#[test]
fn conversation_fanout_uses_the_complete_conversation_frame_budget() {
    use crate::conversation::CONVERSATION_FRAME_BYTES;
    let other = Uuid::new_v4();
    let mut frame = serde_json::json!({
        "type":"conversation_fanout","requestId":"outer","recipients":[other],
        "packet":{"roomId":"room\u{754c}","bindingId":Uuid::new_v4(),"sender":Uuid::new_v4(),
            "recipient":Uuid::new_v4(),"requestId":"inner","notice":{"type":"message_deleted","messageSeq":1}}
    }).to_string();
    frame.push_str(&" ".repeat(CONVERSATION_FRAME_BYTES - frame.len()));
    assert!(matches!(Request::parse(&frame).unwrap().command,
        Command::ConversationFanout { recipients, .. } if recipients == [other]));
    assert!(Request::parse_first(&frame).is_ok());
    frame.push(' ');
    assert_eq!(Request::parse(&frame).err(), Some((Some("outer".into()), "control_frame_too_large")));
    assert!(matches!(*Request::parse_first(&frame).err().expect("oversized fanout"),
        Event::Reply { request_id, result: ReplyResult::Error { code }, .. }
            if request_id == "outer" && code == "control_frame_too_large"));
}

#[cfg(test)]
#[test]
fn conversation_fanout_is_absent_on_older_channels() {
    let old = serde_json::json!({
        "hostingMode":"lightweight","roomCreationPolicy":"ordinary","askUnnamedMemberName":false,
        "userCount":1,"historyWindow":20,"id":Uuid::new_v4(),"name":"Room","icon":"room","rooms":[]
    });
    let mut channel: ChannelInfo = serde_json::from_value(old).unwrap();
    assert!(!channel.conversation_fanout);
    assert!(serde_json::to_value(&channel).unwrap().get("conversationFanout").is_none());
    channel.conversation_fanout = true;
    let current = serde_json::to_value(&channel).unwrap();
    assert_eq!(current["conversationFanout"], true);
    assert!(serde_json::from_value::<ChannelInfo>(current).unwrap().conversation_fanout);
}

#[cfg(test)]
#[test]
fn oversized_file_observation_fails_before_dispatch() {
    let id = Uuid::from_u128(1);
    let mut frame = serde_json::json!({"type":"observe_files","roomId":"r","requestId":"r","observationId":id,"keys":[[1,id]]}).to_string();
    frame.push_str(&" ".repeat(CHANNEL_MESSAGE_BYTES - frame.len()));
    assert!(Request::parse(&frame).is_ok());
    frame.push(' ');
    assert_eq!(Request::parse(&frame).err(), Some((Some("r".into()), "control_frame_too_large")));
}

#[cfg(test)]
#[test]
fn file_availability_wire_is_additive() {
    let observation_id = Uuid::from_u128(1);
    let attachment_id = Uuid::from_u128(2);
    let command = serde_json::json!({
        "type": "observe_files",
        "roomId": "room",
        "observationId": observation_id,
        "keys": [[7, attachment_id]]
    });
    let decoded: Command = serde_json::from_value(command.clone()).unwrap();
    assert!(
        matches!(&decoded, Command::ObserveFiles { keys, .. } if keys == &[(7, attachment_id)])
    );
    assert_eq!(serde_json::to_value(decoded).unwrap(), command);

    let policy = crate::RoomState::new(
        "room".into(),
        "Room".into(),
        Default::default(),
        observation_id,
        RoomAccess::Private,
        false,
        None,
    )
    .unwrap();
    let member = crate::identity::Member {
        user_id: observation_id,
    };
    let mut room = crate::RoomRuntime::new(policy)
        .snapshot(member, observation_id)
        .unwrap()
        .room;
    let legacy = serde_json::to_value(&room).unwrap();
    assert!(legacy.get("fileAvailability").is_none());
    let decoded: Room = serde_json::from_value(legacy).unwrap();
    assert!(decoded.file_availability.is_none());

    room.file_availability = Some(FileAvailability {
        observation_id,
        available: vec![true, false],
    });
    let encoded = serde_json::to_value(room).unwrap();
    assert_eq!(
        encoded["fileAvailability"],
        serde_json::json!({ "observationId": observation_id, "available": [true, false] })
    );
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(try_from = "Value", tag = "state", rename_all = "snake_case")]
pub enum RoomInvitation {
    Missing,
    Available { key: String },
    #[serde(skip_serializing)]
    Unknown,
}

impl TryFrom<Value> for RoomInvitation {
    type Error = &'static str;

    fn try_from(mut value: Value) -> Result<Self, Self::Error> {
        match value["state"].as_str().ok_or("invalid_invitation_state")? {
            "missing" => Ok(Self::Missing),
            "available" => match value["key"].take() {
                Value::String(key) => Ok(Self::Available { key }),
                _ => Err("invalid_invitation_key"),
            },
            _ => Ok(Self::Unknown),
        }
    }
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PublicationInfo {
    #[serde(flatten)]
    pub screen: Option<ScreenInfo>,
    pub id: Uuid,
    pub room_id: String,
    pub session_id: Uuid,
    pub user_id: Uuid,
    pub kind: Kind,
    pub paused: bool,
    pub audience: Vec<PublicationAudience>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub video_settings: Option<VideoSettings>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicationAudience {
    pub session_id: Uuid,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub controlling: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub helper_session_id: Option<Uuid>,
    pub state: AudienceState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waiting_reason: Option<WaitingReason>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(try_from = "String", rename_all = "snake_case")]
pub enum WaitingReason {
    Capacity,
    #[serde(untagged)]
    Other(String),
}

impl TryFrom<String> for WaitingReason {
    type Error = &'static str;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        match value.as_str() {
            "capacity" => Ok(Self::Capacity),
            key if short_wire_key(key) => Ok(Self::Other(value)),
            _ => Err("invalid_waiting_reason"),
        }
    }
}

/// A viewer's observed delivery state, published alongside the subscription.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(try_from = "String", rename_all = "snake_case")]
pub enum AudienceState {
    Preparing,
    Active,
    Failed,
    #[serde(untagged)]
    Other(String),
}

impl TryFrom<String> for AudienceState {
    type Error = &'static str;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        match value.as_str() {
            "preparing" => Ok(Self::Preparing),
            "active" => Ok(Self::Active),
            "failed" => Ok(Self::Failed),
            key if short_wire_key(key) => Ok(Self::Other(value)),
            _ => Err("invalid_audience_state"),
        }
    }
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VoiceInfo {
    pub session_id: Uuid,
    pub room_id: String,
    pub muted: bool,
    pub deafened: bool,
}

#[derive(Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    pub id: Uuid,
    pub user_id: Uuid,
    pub online: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub helper_session_id: Option<Uuid>,
    #[serde(flatten)]
    pub version: ProductVersion,
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PairInfo {
    pub id: Uuid,
    // Core authorizes bounded UDP preparation on this pair's existing RTC.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "optional_udp_preparation")]
    pub udp_preparation: Option<UdpPreparation>,
    pub peer_id: Uuid,
    pub can_receive_video_layers: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub can_receive_large_h264: bool,
    pub rooms: Vec<String>,
    pub outgoing: Vec<FlowBinding>,
    pub incoming: Vec<FlowBinding>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FlowBinding {
    pub id: Uuid,
    pub publication_id: Uuid,
    pub input_flow_id: Option<Uuid>,
    pub selected: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub presentation: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(from = "String", rename_all = "snake_case")]
pub enum FlowState {
    Failed,
    /// An explicit video result on this copy, independent of the underlying link.
    CodecUnsupportedAv1,
    CodecUnsupportedHevc,
    CodecUnsupportedH264,
    CodecUnsupportedVp8,
    VideoUnavailable,
    CapacityUnavailable,
    /// The network toward this receiver holds the copy below what its sender has to send.
    Limited,
    /// It no longer does.
    Clear,
    Forwardable,
    Decoded,
    SwitchReady,
    #[serde(skip_serializing)]
    Unknown,
}

impl From<String> for FlowState {
    fn from(value: String) -> Self {
        match value.as_str() {
            "failed" => Self::Failed,
            "capacity_unavailable" => Self::CapacityUnavailable,
            "limited" => Self::Limited,
            "clear" => Self::Clear,
            "forwardable" => Self::Forwardable,
            "decoded" => Self::Decoded,
            "switch_ready" => Self::SwitchReady,
            _ => Self::VIDEO_FAILURES.iter().find(|(_, key, _)| value == *key)
                .map_or(Self::Unknown, |(state, ..)| *state),
        }
    }
}

impl FlowState {
    pub(crate) const VIDEO_UNAVAILABLE: &'static str = "video_unavailable";
    const VIDEO_FAILURES: [(Self, &'static str, Option<StrictCodec>); 5] = [
        (Self::CodecUnsupportedAv1, "codec_unsupported_av1", Some(StrictCodec::Av1)),
        (Self::CodecUnsupportedHevc, "codec_unsupported_hevc", Some(StrictCodec::H265)),
        (Self::CodecUnsupportedH264, "codec_unsupported_h264", Some(StrictCodec::H264)),
        (Self::CodecUnsupportedVp8, "codec_unsupported_vp8", Some(StrictCodec::Vp8)),
        (Self::VideoUnavailable, Self::VIDEO_UNAVAILABLE, None),
    ];

    pub(crate) fn video_failure(self) -> Option<(&'static str, Option<StrictCodec>)> {
        Self::VIDEO_FAILURES.iter().find_map(|&(state, key, codec)| (state == self).then_some((key, codec)))
    }

    pub(crate) fn permits_report(self, reporter: Uuid, sender: Uuid, receiver: Uuid) -> bool {
        match self {
            Self::CapacityUnavailable | Self::Limited | Self::Clear => reporter == sender,
            Self::Failed => reporter == sender || reporter == receiver,
            _ => reporter == receiver || reporter == sender && self.video_failure().is_some(),
        }
    }

    pub(crate) fn read_proof<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Self>, D::Error> {
        Ok(Option::<Self>::deserialize(d)?.filter(|state| *state != Self::Unknown && state.video_failure().is_none()))
    }
}

#[test]
fn explicit_video_results_are_optional_endpoint_reports_and_never_readiness_proofs() {
    let [sender, receiver, other] = [1, 2, 3].map(Uuid::from_u128);
    for (state, key, _) in FlowState::VIDEO_FAILURES {
        let value = serde_json::to_value(state).unwrap();
        assert_eq!(value, key);
        assert_eq!(serde_json::from_value::<FlowState>(value.clone()).unwrap(), state);
        assert_eq!(serde_json::from_value::<WaitingReason>(value).unwrap(), WaitingReason::Other(key.into()));
        assert!(state.permits_report(sender, sender, receiver));
        assert!(state.permits_report(receiver, sender, receiver));
        assert!(!state.permits_report(other, sender, receiver));
    }
    let future = serde_json::json!({"type":"flow_state", "flowId":sender, "pairId":receiver, "state":"future_codec"});
    assert!(Request::parse(&future.to_string()).unwrap().unknown_transport_notice());
}

#[derive(Clone, Deserialize, Serialize)]
pub struct UserInfo {
    pub id: Uuid,
    pub name: String,
    #[serde(deserialize_with = "projected_picture")]
    pub avatar: Option<String>,
    pub version: String,
}

#[derive(Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct UserSummary {
    pub id: Uuid,
    pub name: String,
    pub version: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unlisted: bool,
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChannelInfo {
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub room_invite_codes: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub conversation_fanout: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hosting_mode_change: Option<HostingModeChange>,
    pub hosting_mode: HostingMode,
    pub room_creation_policy: RoomCreationPolicy,
    pub ask_unnamed_member_name: bool,
    /// Binding inventory for the operator. Native uses it to reconcile hosted rooms.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub managed_room_ids: Vec<String>,
    /// What this viewer may ask of the site itself.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub can: Vec<Permission>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub removable_rooms: Vec<RemovableRoom>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub removable_room_count: Option<usize>,
    pub user_count: usize,
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub directory_version: u64,
    pub history_window: usize,
    pub id: Uuid,
    pub name: String,
    #[serde(deserialize_with = "projected_icon")]
    pub icon: String,
    pub owner_id: Option<Uuid>,
    pub rooms: Vec<Room>,
}

/// Accounting for this recipient's assigned outputs between approved linked endpoints
/// and the outward copies of its linked source. The flow and byte plans own delivery.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LinkedOutputs {
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub local_media: BTreeSet<Uuid>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub source_media: BTreeSet<Uuid>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub bytes: BTreeSet<(String, ByteBranchTarget, Uuid)>,
}

impl LinkedOutputs {
    fn is_empty(&self) -> bool {
        self.local_media.is_empty() && self.source_media.is_empty() && self.bytes.is_empty()
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkedForwarding {
    pub app_session_id: Uuid,
    #[serde(default)]
    pub limit_seq: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub screen: Option<LinkedScreenAdmission>,
    pub limit: Option<u32>,
    pub admitted: BTreeSet<(crate::forwarding::ForwardingKind, Uuid)>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub group_admitted: BTreeSet<crate::forwarding::SenderSlot>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub group_selected: BTreeSet<(crate::forwarding::ForwardingKind, Uuid)>,
    pub wake: BTreeMap<crate::forwarding::ForwardingKind, u64>,
}

fn is_zero_u64(value: &u64) -> bool {
    *value == 0
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkedScreenAdmission {
    pub granted: BTreeSet<Uuid>,
    pub checking: Option<ScreenCopyCheck>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(tag = "role", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum ScreenCopyCheck {
    Candidate { flow_id: Uuid, check_id: Uuid },
    Reference { check_id: Uuid, cost_bps: u64 },
    #[serde(other, skip_serializing)]
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum ScreenCopyAnswer {
    Candidate { pair_id: Uuid, flow_id: Uuid, fits: bool },
    NeedsReference { pair_id: Uuid, flow_id: Uuid, cost_bps: u64 },
    Unavailable { pair_id: Uuid, flow_id: Uuid },
    Reference { fits: Option<bool> },
    #[serde(other, skip_serializing)]
    Unknown,
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    /// Site-approved quota owners of visible recipients whose physical IDs differ.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub recipient_owners: BTreeMap<Uuid, Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub linked_forwarding: Option<LinkedForwarding>,
    #[serde(default, skip_serializing_if = "LinkedOutputs::is_empty")]
    pub linked_outputs: LinkedOutputs,
    pub watch_activities: Vec<WatchActivity>,
    pub watch_subscriptions: Vec<WatchSubscription>,
    pub watch_bytes: Vec<WatchBytePlan>,
    pub files: Vec<crate::file_room::FilePlan>,
    pub channel: ChannelInfo,
    pub users: Vec<UserSummary>,
    pub sessions: Vec<SessionInfo>,
    pub publications: Vec<PublicationInfo>,
    pub voice: Vec<VoiceInfo>,
    pub subscriptions: Vec<Uuid>,
    pub pairs: Vec<PairInfo>,
    pub ice_servers: Vec<Value>,
    /// Where a person outside this site is invited to. Whoever runs the site adds it to what the
    /// Core made. Absent while the site has no such address, which a reader must not replace
    /// with its own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub invitation_origin: Option<String>,
    /// Additional information when a temporary address has not been published.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub invitation_status: Option<String>,
}

#[derive(Clone, Copy, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", from = "String")]
pub enum SnapshotForm {
    Conversation,
    #[default]
    Full,
}

impl From<String> for SnapshotForm {
    fn from(form: String) -> Self {
        if form == "conversation" {
            Self::Conversation
        } else {
            Self::Full
        }
    }
}
impl SnapshotForm {
    fn is_full(&self) -> bool {
        matches!(self, Self::Full)
    }
}

#[derive(Clone, Serialize)]
pub struct ConversationSnapshot {
    pub channel: ConversationChannelInfo,
    pub sessions: Vec<ConversationSession>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationChannelInfo {
    pub hosting_mode: HostingMode,
    pub rooms: Vec<ConversationRoomInfo>,
}

#[derive(Clone, Serialize)]
pub struct ConversationRoomInfo {
    pub id: String,
    /// The same names the full row carries.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub can: Vec<Permission>,
    pub available: bool,
    pub reading: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delivery: Option<RoomDelivery>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationSession {
    pub id: Uuid,
    #[serde(flatten)]
    pub version: ProductVersion,
}

#[derive(Clone, Serialize)]
pub struct ProfileId {
    pub id: Uuid,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessage {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edited_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mentions: Vec<crate::history::Mention>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply: Option<crate::history::MessageReply>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub inline_images: BTreeMap<Uuid, crate::attachment::ImageRendition>,
    pub seq: u64,
    pub attachments: Vec<crate::attachment::AttachmentDescriptor>,
    pub id: Uuid,
    pub user_id: Uuid,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived_author_name: Option<String>,
    pub text: String,
    pub time: u64,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum Event {
    InputState {
        registrations: Vec<crate::input::InputRegistration>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        rerouting: Vec<crate::input::InputReroute>,
    },
    Reply {
        #[serde(deserialize_with = "reply_id")]
        request_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "reply_room")]
        room_id: Option<String>,
        #[serde(deserialize_with = "ReplyResult::read")]
        result: ReplyResult,
    },
    /// An ID-less successful operation may still require a hosted storage commit.
    #[serde(skip)]
    Deferred {
        room_id: Option<String>,
        result: ReplyResult,
    },
    HostBound {
        room_id: String,
        binding_id: Uuid,
    },
    HostInput {
        room_id: String,
        input: crate::host::HostInput,
    },
    IncompatibleVersion {
        #[serde(flatten)]
        version: ProductVersion,
    },
    Welcome {
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        answers_every_request: bool,
        #[serde(flatten)]
        version: ProductVersion,
        credential: String,
        self_profile: UserInfo,
        session_id: Uuid,
        connection_id: Uuid,
        state: Snapshot,
    },
    State {
        state: Snapshot,
    },
    #[serde(rename(serialize = "welcome"), skip_deserializing)]
    ConversationWelcome {
        #[serde(flatten)]
        version: ProductVersion,
        credential: String,
        self_profile: ProfileId,
        session_id: Uuid,
        connection_id: Uuid,
        state: ConversationSnapshot,
    },
    #[serde(rename(serialize = "state"), skip_deserializing)]
    ConversationState {
        state: ConversationSnapshot,
    },
    Conversation {
        packet: crate::conversation::ConversationPacket,
    },
    Signal {
        pair_id: Uuid,
        payload: Signal,
    },
    Error {
        code: String,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "reply_room")]
        room_id: Option<String>,
    },
    #[serde(other, skip_serializing)]
    Unknown,
}

fn reply_id<'de, D: serde::Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let id = String::deserialize(d)?;
    if valid_id(&id) {
        Ok(id)
    } else {
        Err(serde::de::Error::custom("invalid_reply_id"))
    }
}

fn reply_room<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    reply_id(d).map(Some)
}

impl Event {
    pub fn completion(request_id: Option<String>, room_id: Option<String>, result: ReplyResult) -> Self {
        match (request_id, result) {
            (Some(request_id), result) => Self::Reply { request_id, room_id, result },
            (None, ReplyResult::Error { code }) => Self::Error { code, room_id },
            (None, result) => Self::Deferred { room_id, result },
        }
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum ReplyResult {
    RemovableRooms {
        rooms: Vec<RemovableRoom>,
        next_cursor: Option<String>,
    },
    Profiles {
        profiles: Vec<UserInfo>,
        total: usize,
        next_cursor: Option<Uuid>,
        /// These rows have a picture at the returned version. Their null is not a deletion.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        omitted_avatars: Vec<Uuid>,
    },
    RoomCreated { room: crate::host::RoomSummary },
    WatchReady { server_time: u64 },
    Done,
    Deleted { data_removed: bool },
    Topology { topology: crate::topology::RoomTopology },
    Invite { key: String },
    RoomCode { code: String },
    InviteState { invitation: RoomInvitation },
    Error { code: String },
    #[serde(other, rename = "unknown_outcome")]
    Unknown,
}

impl ReplyResult {
    fn read<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        Ok(match Self::deserialize(d)? {
            Self::InviteState { invitation: RoomInvitation::Unknown } => Self::Unknown,
            result => result,
        })
    }
}

impl From<crate::host::RoomResult> for ReplyResult {
    fn from(result: crate::host::RoomResult) -> Self {
        use crate::host::RoomResult;
        match result {
            RoomResult::WatchReady { server_time } => Self::WatchReady { server_time },
            RoomResult::Done => Self::Done,
            RoomResult::Deleted { data_removed } => Self::Deleted { data_removed },
            RoomResult::Invite { key } => Self::Invite { key },
            RoomResult::InviteState { invitation } => Self::InviteState { invitation },
            RoomResult::Error { code } => Self::Error { code },
            RoomResult::Unknown => Self::Unknown,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(tag = "kind", content = "id", rename_all = "snake_case")]
pub enum ViewSource {
    Screen(Uuid),
    Watch(Uuid),
}

#[derive(Deserialize)]
#[serde(try_from = "Value")]
pub(crate) struct ViewSourceHint(pub Option<ViewSource>);

impl TryFrom<Value> for ViewSourceHint {
    type Error = serde_json::Error;

    fn try_from(value: Value) -> Result<Self, Self::Error> {
        match value["kind"].as_str() {
            Some("screen" | "watch") => ViewSource::deserialize(value).map(|source| Self(Some(source))),
            Some(_) => Ok(Self(None)),
            None => Err(serde::de::Error::custom("invalid_view_source_kind")),
        }
    }
}

fn read_predecessor<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<ViewSource>, D::Error> {
    Ok(Option::<ViewSourceHint>::deserialize(d)?.and_then(|hint| hint.0))
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenInfo {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "read_predecessor")]
    pub predecessor: Option<ViewSource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub direct_limit: Option<u32>,
    pub source: ScreenSource,
    pub title: Option<String>,
}
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenSource {
    pub kind: ScreenSourceKind,
    pub name: Option<String>,
}
/// Capture origin carried as descriptive metadata of a screen publication.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(try_from = "String")]
pub struct ScreenSourceKind(String);

impl ScreenSourceKind {
    pub fn screen() -> Self {
        Self("screen".into())
    }
}

impl Default for ScreenSourceKind {
    fn default() -> Self {
        Self::screen()
    }
}

impl TryFrom<String> for ScreenSourceKind {
    type Error = &'static str;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        if short_wire_key(&value) {
            Ok(Self(value))
        } else {
            Err("invalid_screen_source_kind")
        }
    }
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchPlayback {
    pub timeline: WatchTimeline,
    pub position: f64,
    pub paused: bool,
    /// The sharer is waiting for media. Only `paused` controls the room clock.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub buffering: bool,
    pub rate: f64,
    pub anchor_time: u64,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum WatchTimeline {
    Media,
    Program,
}
impl WatchPlayback {
    pub(crate) fn validate(&self) -> Result<(), &'static str> {
        if self.rate > WATCH_RATE_LIMIT {
            return Err("invalid_watch_playback");
        }
        self.validate_clock()
    }

    pub(crate) fn validate_clock(&self) -> Result<(), &'static str> {
        if (self.buffering && !self.paused)
            || !self.position.is_finite()
            || self.position < 0.0
            || !self.rate.is_finite()
            || self.rate <= 0.0
        {
            return Err("invalid_watch_playback");
        }
        Ok(())
    }
}
#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WatchActivity {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "read_predecessor")]
    pub predecessor: Option<ViewSource>,
    pub id: Uuid,
    pub room_id: String,
    pub user_id: Uuid,
    pub session_id: Uuid,
    pub source: WatchSource,
    pub playback: WatchPlayback,
    pub viewers: Vec<WatchViewer>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub byte_source: Option<WatchByteSource>,
}
/// A watch viewer's observed playback state, projected alongside the activity.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(try_from = "String", rename_all = "snake_case")]
pub enum WatchViewingState {
    Joined,
    Preparing,
    Active,
    Failed,
    #[serde(untagged)]
    Other(String),
}

impl TryFrom<String> for WatchViewingState {
    type Error = &'static str;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        match value.as_str() {
            "joined" => Ok(Self::Joined),
            "preparing" => Ok(Self::Preparing),
            "active" => Ok(Self::Active),
            "failed" => Ok(Self::Failed),
            key if short_wire_key(key) => Ok(Self::Other(value)),
            _ => Err("invalid_watch_viewing"),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchViewer {
    pub session_id: Uuid,
    pub state: WatchViewingState,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
/// Direct URL playback or authorized peer-byte delivery; new modes need a requested state form.
pub enum WatchMode {
    Direct,
    Peer,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchSubscription {
    pub id: Uuid,
    pub mode: WatchMode,
}
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase", rename_all_fields = "camelCase")]
pub enum ByteBranchTarget {
    File { message_seq: u64, attachment_id: Uuid, source_id: Uuid },
    Watch { activity_id: Uuid, source: WatchByteSource },
    #[serde(other, skip_serializing)]
    Unknown,
}

impl ByteBranchTarget {
    fn read<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let value = Value::deserialize(d)?;
        if !value["kind"].is_string() {
            return Err(serde::de::Error::custom("invalid_branch_kind"));
        }
        Self::deserialize(value).map_err(serde::de::Error::custom)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum WatchFormat {
    File,
    Hls,
    Dash,
}
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchByteSource {
    pub session_id: Uuid,
    pub resource_id: Uuid,
    pub format: WatchFormat,
}
/// One session's place in the delivery of a watch activity's bytes.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchBytePlan {
    pub room_id: String,
    pub activity_id: Uuid,
    pub source: WatchByteSource,
    pub upstream: Option<Uuid>,
    pub downstream: Vec<Uuid>,
    pub receiving: bool,
}
/// One resource of a watch activity's byte source.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchKey {
    pub room_id: String,
    pub activity_id: Uuid,
    pub resource_id: Uuid,
}
#[cfg(test)]
#[test]
fn watch_formats_keep_the_opaque_source_contract() {
    let session_id = Uuid::from_u128(1);
    let resource_id = Uuid::from_u128(2);
    for (format, name) in [
        (WatchFormat::File, "file"),
        (WatchFormat::Hls, "hls"),
        (WatchFormat::Dash, "dash"),
    ] {
        let source = WatchByteSource {
            session_id,
            resource_id,
            format,
        };
        let wire = serde_json::to_value(&source).unwrap();
        assert_eq!(
            wire,
            serde_json::json!({"sessionId":session_id,"resourceId":resource_id,"format":name})
        );
        assert_eq!(
            serde_json::from_value::<WatchByteSource>(wire.clone()).unwrap(),
            source
        );
        let mut expanded = wire;
        expanded["url"] = serde_json::json!("https://owned.test/private");
        assert_eq!(serde_json::from_value::<WatchByteSource>(expanded).unwrap(), source);
    }
    assert!(serde_json::from_str::<WatchFormat>("\"future\"").is_err());
}
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum WatchSource {
    Media {
        url: String,
    },
    Website {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        url: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        media_url: Option<String>,
    },
}
impl WatchSource {
    pub(crate) fn validate(&self) -> Result<(), &'static str> {
        if self.urls().any(|url| url.len() > WATCH_URL_BYTES) {
            return Err("invalid_watch_url");
        }
        self.validate_urls()
    }

    pub(crate) fn validate_urls(&self) -> Result<(), &'static str> {
        self.urls().try_for_each(validate_watch_url)
    }

    fn urls(&self) -> impl Iterator<Item = &str> {
        let (first, second) = match self {
            Self::Media { url } => (Some(url.as_str()), None),
            Self::Website { url, media_url } => (url.as_deref(), media_url.as_deref()),
        };
        first.into_iter().chain(second)
    }
}
fn validate_watch_url(value: &str) -> Result<(), &'static str> {
    if value.trim() != value {
        return Err("invalid_watch_url");
    }
    let url = url::Url::parse(value).map_err(|_| "invalid_watch_url")?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("invalid_watch_url");
    }
    Ok(())
}
