import { z } from "zod";
import { isComposingOrAltGraph } from "../ui/shortcut-key";
import { INPUT_FRAME_BYTES, REMOTE_INPUT_COMMAND_BYTES, REMOTE_TEXT_BYTES } from "../../shared/core-limits";

const encoder = new TextEncoder();
const exampleIntent = "0".repeat(32);

function inputCommandFits(command: object): boolean {
  return encoder.encode(JSON.stringify(command)).byteLength <= REMOTE_INPUT_COMMAND_BYTES;
}

export function controlRequest(intent: string, password?: string) {
  const command = { type: "request", intent, password };
  return inputCommandFits(command) ? command : null;
}

export function controlPasswordFits(password: string): boolean {
  return controlRequest(exampleIntent, password) !== null;
}

export function inputFrameFits(frame: string): boolean {
  return frame.length <= INPUT_FRAME_BYTES && encoder.encode(frame).byteLength <= INPUT_FRAME_BYTES;
}

// The editor can measure the command before sending. Every grant has the same hex length.
const exampleGrant = "0".repeat(64);
export function remoteTextFits(text: string): boolean {
  return text.length <= REMOTE_TEXT_BYTES && encoder.encode(text).byteLength <= REMOTE_TEXT_BYTES
    && inputCommandFits({ type: "text", text, grant: exampleGrant });
}

// F12 is reserved by Windows debuggers, including for global modified chords.
export const remoteShortcutKeySchema = z.number().int().min(1).max(11);
export const REMOTE_SHORTCUT_KEYS = Array.from({ length: 11 }, (_, index) => index + 1);

export function matchesRemoteShortcut(event: Pick<KeyboardEvent, "code" | "ctrlKey" | "altKey" | "shiftKey" | "metaKey"
  | "isComposing" | "keyCode" | "getModifierState">, key: number): boolean {
  return !isComposingOrAltGraph(event) && event.ctrlKey && event.altKey && !event.shiftKey && !event.metaKey && event.code === `F${key}`;
}

export const remoteControlModeSchema = z.enum(["off", "ask", "room", "password"]);
export type RemoteControlMode = z.infer<typeof remoteControlModeSchema>;
export const remoteInputPlatformSchema = z.enum(["windows", "darwin", "linux"]);
export type RemoteInputPlatform = z.infer<typeof remoteInputPlatformSchema>;

export const remoteInputStateSchema = z.object({
  state: z.enum(["ready", "unavailable", "pending", "active", "suspended", "failed"]),
  mode: remoteControlModeSchema,
  platform: z.string().min(1),
  grant: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  intent: z.string().regex(/^[0-9a-f]{32}$/).optional(),
  // A future diagnostic has no local copy, but differs from a reply with no reason.
  reason: z.enum(["password", "retry", "busy", "gamepad", "route"]).or(z.string().min(1).transform(() => null)).optional(),
  capabilities: z.array(z.string().min(1)).optional(),
  inputFailed: z.boolean().optional(),
});
export type RemoteInputState = z.infer<typeof remoteInputStateSchema>;

export function remoteTextAvailable(state: RemoteInputState): boolean {
  return state.capabilities?.includes("text") === true;
}

export function remoteGamepadAvailable(state: RemoteInputState): boolean {
  return state.capabilities?.includes("gamepad") === true;
}

export function remoteControlSupported(state: RemoteInputState): boolean {
  return state.capabilities?.includes("remoteControl") === true;
}

// Button bits follow W3C standard indices; sticks are signed 16-bit, Y down,
// and triggers are unsigned 8-bit. Native SDK layouts stay in Host adapters.
export interface RemoteGamepadReport {
  buttons: number;
  leftTrigger: number;
  rightTrigger: number;
  leftX: number;
  leftY: number;
  rightX: number;
  rightY: number;
}
