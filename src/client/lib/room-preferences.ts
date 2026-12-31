import { z } from "zod";
import { U32_MAX } from "../../shared/core-limits";
import { remoteShortcutKeySchema } from "../remote-control/protocol";
import { feedbackClipSchema } from "../channel/feedback-clip";
import { voiceShortcutBindingSchema } from "../channel/voice-shortcut-binding";
import { voiceProcessingModes } from "../media/audio-capture";
import { SCREEN_BUFFER_TARGET_MAX_MS } from "../media/viewer-playback";
import { microphoneModes, SPEAKING_LEVEL_DBFS, VOICE_ACTIVATION_RANGE_DBFS } from "../media/voice-gate";

const STORAGE_KEY = "piik:room-preferences:v1";
export const CHAT_OVERLAY_LIMITS = { scale: [.8, 1.3], opacity: [.4, 1], speed: [.5, 1.5] } as const;
const CHAT_OVERLAY_DEFAULTS = { scale: 1, opacity: 1, speed: 1, colorBySender: false };
export const REMOTE_KEYBOARD_PAGES = ["letters", "symbols", "functions", "text"] as const;
const roomLayoutSchema = z.enum(["full", "minimal"]);
export type RoomLayout = z.infer<typeof roomLayoutSchema>;
/** The layout of a site with no saved choice. */
export const DEFAULT_ROOM_LAYOUT: RoomLayout = "minimal";
const unitCoordinate = z.number().min(0).max(1);
const stickPosition = z.object({ x: unitCoordinate, y: unitCoordinate });

const storedVoiceShortcut = voiceShortcutBindingSchema.nullable().catch(null).optional();

// Up to 3.3 two switches held the processing, and the second did nothing without the first.
const voiceInputSchema = z.object({
  deviceId: z.string(), volume: z.number().min(0).max(2), processing: z.enum(voiceProcessingModes).optional(),
  voiceProcessing: z.boolean().optional(), strongerSuppression: z.boolean().optional(),
}).transform(({ processing, voiceProcessing, strongerSuppression, ...input }) => ({ ...input,
  processing: processing ?? (voiceProcessing === false ? "off" : strongerSuppression ? "enhanced" : "standard") }));

const roomPreferencesSchema = z.object({
  feedbackSound: z.object({ enabled: z.boolean(), volume: z.number().min(0).max(1),
    muted: z.object({
      message: z.boolean().optional(),
      reaction: z.boolean().optional(),
      throw: z.boolean().optional(),
      voice: z.boolean().optional(),
      remote: z.boolean().optional(),
    }).optional(),
    clips: z.object({
      message: feedbackClipSchema.optional(),
      reaction: feedbackClipSchema.optional(),
      throw: feedbackClipSchema.optional(),
      voice: feedbackClipSchema.optional(),
      remote: feedbackClipSchema.optional(),
    }).optional(),
  }).default({ enabled: true, volume: 0.7 }),
  roomListFolded: z.boolean().default(false),
  roomLayout: roomLayoutSchema.optional(),
  screenBufferTargetMs: z.number().min(0).max(SCREEN_BUFFER_TARGET_MAX_MS).nullable().default(null),
  pictureFit: z.enum(["contain", "cover", "fill"]).default("contain"),
  previewAutoPause: z.boolean().default(true),
  nicknamePromptDismissedByIdentity: z.record(z.string(), z.literal(true)).default({}),
  forwardingLimitByIdentity: z.record(z.string(), z.number().int().min(-1).max(U32_MAX)).default({}),
  lastRoomByIdentity: z.record(z.string(), z.string().min(1)).default({}),
  overlayEnabled: z.boolean().default(false),
  overlayAppearance: z.object({
    scale: z.number().min(CHAT_OVERLAY_LIMITS.scale[0]).max(CHAT_OVERLAY_LIMITS.scale[1]),
    opacity: z.number().min(CHAT_OVERLAY_LIMITS.opacity[0]).max(CHAT_OVERLAY_LIMITS.opacity[1]),
    speed: z.number().min(CHAT_OVERLAY_LIMITS.speed[0]).max(CHAT_OVERLAY_LIMITS.speed[1]).default(CHAT_OVERLAY_DEFAULTS.speed),
    colorBySender: z.boolean().default(CHAT_OVERLAY_DEFAULTS.colorBySender),
  }).default(CHAT_OVERLAY_DEFAULTS),
  voiceInput: voiceInputSchema.default({ deviceId: "", volume: 1, processing: "standard" }),
  playbackDeviceId: z.string().default(""),
  roomWindowTransparent: z.boolean().default(true),
  voiceListeningVolume: z.number().min(0).max(2).default(1),
  voicePlaybackByIdentity: z.record(z.string(), z.record(z.string(), z.object({
    volume: z.number().min(0).max(2), muted: z.boolean(),
  }))).default({}),
  backgroundVoiceShortcuts: z.boolean().default(false),
  voiceTransmission: z.object({
    mode: z.enum(microphoneModes),
    activationThreshold: z.number().min(VOICE_ACTIVATION_RANGE_DBFS[0]).max(VOICE_ACTIVATION_RANGE_DBFS[1]),
  }).catch({ mode: "open", activationThreshold: SPEAKING_LEVEL_DBFS }),
  voiceShortcuts: z.object({
    microphone: storedVoiceShortcut,
    listening: storedVoiceShortcut,
    talk: storedVoiceShortcut,
  }).catch({}).default({}),
  keyboardPage: z.enum(REMOTE_KEYBOARD_PAGES).default("letters"),
  combineKeys: z.boolean().default(false),
  remoteReleaseKey: remoteShortcutKeySchema.default(10),
  remoteStopKey: remoteShortcutKeySchema.default(10),
  virtualSticksEnabled: z.boolean().default(true),
  stickPositions: z.object({ left: stickPosition.optional(), right: stickPosition.optional() }).default({}),
  touchOnlySticks: z.boolean().default(false),
  remoteTouchMode: z.enum(["direct", "trackpad"]).default("direct"),
  couchJumpBest: z.number().int().min(0).default(0),
});
export type RoomPreferences = z.infer<typeof roomPreferencesSchema>;

export function readLastRoom(channelId?: string, memberId?: string): string | undefined {
  if (!channelId || !memberId) return undefined;
  return storedRoomPreferences().preferences.lastRoomByIdentity[JSON.stringify([channelId, memberId])];
}

type StoredPreferences = { preferences: RoomPreferences; chosen: readonly string[] };
let cached: StoredPreferences & { stored: string } | undefined;

// Personal choices belong to this Browser origin, never to a room grant or
// held input. Other preference owners (quality, language, theme) stay separate.
function storedRoomPreferences(): StoredPreferences {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (cached && cached.stored === stored) return cached;
    cached = undefined;
    const raw = stored ? JSON.parse(stored) : {};
    let result = roomPreferencesSchema.safeParse(raw);
    if (!result.success && raw && typeof raw === "object" && !Array.isArray(raw)) {
      for (const issue of result.error.issues) delete raw[String(issue.path[0])];
      result = roomPreferencesSchema.safeParse(raw);
    }
    if (result.success) {
      const read = { preferences: result.data, chosen: Object.keys(raw) };
      if (stored) cached = { stored, ...read };
      return read;
    }
  } catch {
    // Room tools remain usable when optional Browser storage is unavailable.
  }
  return { preferences: roomPreferencesSchema.parse({}), chosen: [] };
}

export function readRoomPreferences(): RoomPreferences;
export function readRoomPreferences<K extends keyof RoomPreferences>(key: K): RoomPreferences[K];
export function readRoomPreferences(key?: keyof RoomPreferences) {
  const { preferences } = storedRoomPreferences();
  const value = key === undefined ? preferences : preferences[key];
  if (preferences === cached?.preferences && value !== null && typeof value === "object") return structuredClone(value);
  return value;
}

export function subscribeRoomPreferences(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.storageArea === window.localStorage && (event.key === STORAGE_KEY || event.key === null)) listener();
  };
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
}

/** Writes what this person has chosen. A default nobody chose stays out, so a later default still reaches this Browser. */
export function saveRoomPreferences(patch: Partial<RoomPreferences> | ((current: RoomPreferences) => Partial<RoomPreferences>)): boolean {
  const { preferences, chosen } = storedRoomPreferences();
  const changes = typeof patch === "function" ? patch(readRoomPreferences()) : patch;
  const result = roomPreferencesSchema.safeParse({ ...preferences, ...changes });
  if (!result.success) return false;
  const kept = Object.entries(result.data).filter(([key]) => key in changes || chosen.includes(key));
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(kept)));
    return true;
  } catch {
    // Ordinary preferences may remain usable in memory; persistent imports check this result.
    return false;
  }
}
