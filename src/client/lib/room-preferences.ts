import { z } from "zod";
import { U32_MAX } from "../../shared/core-limits";
import { remoteControlModeSchema, remoteShortcutKeySchema } from "../remote-control/protocol";
import { feedbackClipSchema } from "../channel/feedback-clip";
import { voiceShortcutBindingSchema } from "../channel/voice-shortcut-binding";
import { SCREEN_BUFFER_TARGET_MAX_MS } from "../media/viewer-playback";
import { microphoneModes, SPEAKING_LEVEL_DBFS, VOICE_ACTIVATION_RANGE_DBFS } from "../media/voice-gate";

const STORAGE_KEY = "piik:room-preferences:v1";
export const CHAT_OVERLAY_LIMITS = { scale: [.8, 1.3], opacity: [.4, 1], speed: [.5, 1.5] } as const;
export const CHAT_OVERLAY_DEFAULTS = { scale: 1, opacity: 1, speed: 1, colorBySender: false };
export const REMOTE_KEYBOARD_PAGES = ["letters", "symbols", "functions", "text"] as const;
const roomLayoutSchema = z.enum(["full", "minimal"]);
export type RoomLayout = z.infer<typeof roomLayoutSchema>;
/** The layout of a site with no saved choice; the first-use chooser marks it. */
export const DEFAULT_ROOM_LAYOUT: RoomLayout = "full";
const unitCoordinate = z.number().min(0).max(1);
const stickPosition = z.object({ x: unitCoordinate, y: unitCoordinate });

const storedVoiceShortcut = voiceShortcutBindingSchema.nullable().catch(null).optional();

const roomPreferencesSchema = z.object({
  feedbackSound: z.object({ enabled: z.boolean(), volume: z.number().min(0).max(1),
    muted: z.object({
      message: z.boolean().optional(),
      reaction: z.boolean().optional(),
      throw: z.boolean().optional(),
      voice: z.boolean().optional(),
    }).optional(),
    clips: z.object({
      message: feedbackClipSchema.optional(),
      reaction: feedbackClipSchema.optional(),
      throw: feedbackClipSchema.optional(),
      voice: feedbackClipSchema.optional(),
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
  voiceInput: z.object({ deviceId: z.string(), volume: z.number().min(0).max(2), voiceProcessing: z.boolean(), strongerSuppression: z.boolean().optional() })
    .default({ deviceId: "", volume: 1, voiceProcessing: true }),
  voiceListeningVolume: z.number().min(0).max(2).default(1),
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
  remoteControlMode: remoteControlModeSchema.exclude(["off"]).default("ask"),
  couchJumpBest: z.number().int().min(0).default(0),
});
export type RoomPreferences = z.infer<typeof roomPreferencesSchema>;

export function readLastRoom(channelId?: string, memberId?: string): string | undefined {
  if (!channelId || !memberId) return undefined;
  return storedRoomPreferences().lastRoomByIdentity[JSON.stringify([channelId, memberId])];
}

let cached: { stored: string; preferences: RoomPreferences } | undefined;

// Personal choices belong to this Browser origin, never to a room grant or
// held input. Other preference owners (quality, language, theme) stay separate.
function storedRoomPreferences(): RoomPreferences {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (cached && cached.stored === stored) return cached.preferences;
    cached = undefined;
    const raw = stored ? JSON.parse(stored) : {};
    let result = roomPreferencesSchema.safeParse(raw);
    if (!result.success && raw && typeof raw === "object" && !Array.isArray(raw)) {
      for (const issue of result.error.issues) delete raw[String(issue.path[0])];
      result = roomPreferencesSchema.safeParse(raw);
    }
    if (result.success) {
      if (stored) {
        cached = { stored, preferences: result.data };
      }
      return result.data;
    }
  } catch {
    // Room tools remain usable when optional Browser storage is unavailable.
  }
  return roomPreferencesSchema.parse({});
}

export function readRoomPreferences(): RoomPreferences;
export function readRoomPreferences<K extends keyof RoomPreferences>(key: K): RoomPreferences[K];
export function readRoomPreferences(key?: keyof RoomPreferences) {
  const preferences = storedRoomPreferences();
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

export function saveRoomPreferences(patch: Partial<RoomPreferences> | ((current: RoomPreferences) => Partial<RoomPreferences>)): boolean {
  const current = typeof patch === "function" ? readRoomPreferences() : storedRoomPreferences();
  const changes = typeof patch === "function" ? patch(current) : patch;
  const result = roomPreferencesSchema.safeParse({ ...current, ...changes });
  if (!result.success) return false;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(result.data));
    return true;
  } catch {
    // Ordinary preferences may remain usable in memory; persistent imports check this result.
    return false;
  }
}
