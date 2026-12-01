// Copies of the Core's limits for schemas built before WASM starts. The Core
// owns each value; channel_wire_limits emits it under the same name and
// tests/channel-wire-images.test.ts compares this whole module with it.
export const CHANNEL_SESSION_LIMIT = 128;
export const CHANNEL_ROOM_LIMIT = 64;
export const PROFILE_PAGE_SIZE = 32;
export const CONVERSATION_FRAME_BYTES = 1024 * 1024;
export const CHANNEL_EVENT_BYTES = 4 * 1024 * 1024;
export const MAX_ID_BYTES = 128;
/** Channel, room and screen source names and publication titles, in UTF-16 units. */
export const MAX_NAME_UNITS = 64;
export const MAX_SHORT_KEY_BYTES = 64;
export const IDENTITY_IMAGE_URL_BYTES = 24 * 1024;
export const MAX_ROOM_PASSWORD_UNITS = 128;
export const MAX_USER_NAME_UNITS = 40;
export const DEFAULT_ROOM_VOICE_BITRATE = 64_000;
export const MIN_AUDIO_BITRATE = 6_000;
export const MAX_AUDIO_SEND_BITRATE = 320_000;
export const DEFAULT_RELAY_CAPACITY = 2;
export const MAX_RELAY_CAPACITY = 20;
export const MAX_ATTACHMENT_NAME_CODE_POINTS = 240;
export const MAX_MESSAGE_CODE_POINTS = 2000;
export const MAX_REPLY_TEXT_UNITS = 160;
export const MESSAGE_MENTION_LIMIT = 64;
export const MAX_WATCH_URL_BYTES = 4096;
export const MAX_WATCH_RATE = 16;
export const MAX_SIGNAL_SDP_BYTES = 150_000;
export const MAX_SIGNAL_CANDIDATE_BYTES = 4096;
export const INTERACTION_INTERVAL_MS = 800;
export const INPUT_FRAME_BYTES = 8192;
export const REMOTE_INPUT_COMMAND_BYTES = 4096;
export const REMOTE_TEXT_BYTES = 2048;
