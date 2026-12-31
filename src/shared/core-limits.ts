// Copies of the Core's limits for code that runs before WASM starts. The Core
// owns each value and tests/channel-wire-images.test.ts compares this whole
// module with what its WASM exports.
export const PROFILE_PAGE_SIZE = 32;
export const CONVERSATION_FRAME_BYTES = 1024 * 1024;
export const CHANNEL_EVENT_BYTES = 4 * 1024 * 1024;
/** Channel, room and screen source names and publication titles, in UTF-16 units. */
export const MAX_NAME_UNITS = 64;
export const MAX_SHORT_KEY_BYTES = 64;
export const IDENTITY_IMAGE_URL_BYTES = 24 * 1024;
export const MAX_ROOM_PASSWORD_UNITS = 128;
export const ACCESS_RETRY_MS = 2_000;
export const MAX_USER_NAME_UNITS = 40;
export const DEFAULT_ROOM_VOICE_BITRATE = 64_000;
export const MIN_AUDIO_BITRATE = 6_000;
export const MAX_AUDIO_SEND_BITRATE = 320_000;
export const DEFAULT_RELAY_CAPACITY = null;
export const U32_MAX = 0xffff_ffff;
export const MAX_ATTACHMENT_NAME_CODE_POINTS = 240;
export const MAX_MESSAGE_CODE_POINTS = 2000;
export const MAX_REPLY_TEXT_UNITS = 160;
export const MESSAGE_MENTION_LIMIT = 64;
export const MAX_WATCH_URL_BYTES = 4096;
export const MAX_WATCH_RATE = 16;
export const INTERACTION_INTERVAL_MS = 800;
/** Time allowed for a disconnected session or an interrupted room writer to return. */
export const RECOVERY_MS = 20_000;
/** How long a screen picture may take to be prepared and shown. */
export const SCREEN_PREPARE_MS = 20_000;
export const QUALITY_EVIDENCE_MS = 5_000;
export const INPUT_FRAME_BYTES = 8192;
export const REMOTE_INPUT_COMMAND_BYTES = 4096;
export const REMOTE_TEXT_BYTES = 2048;
export const INPUT_ROUTE_RESUME_MS = 30_000;
/** The largest frame on a peer connection's control lane and on its bulk lane. */
export const CONTROL_FRAME_BYTES = 32_768;
export const BULK_FRAME_BYTES = 16 * 1024;
/** Frames one control lane holds unsent: for any message, and for a cancellation, which may use the reserve. */
export const CONTROL_QUEUE_FRAMES = 960;
export const CANCEL_QUEUE_FRAMES = 1280;
/** One file or media read, and how many of them a reader keeps running. */
export const RANGE_BYTES = 64 * 1024;
export const READ_WINDOW = 16;
export const WATCH_MEDIA_FRAGMENT_BYTES = 60_000_000;
export const WATCH_MEDIA_MANIFEST_BYTES = 1024 * 1024;
