import { z } from "zod";

/** What the pad's controls act as on the sharing computer: a game controller, or its keyboard and mouse. */
export type PadMode = "gamepad" | "keyboard";

/** A control's place runs from its side's edge and from the bottom to its centre. Places and sizes count in pad units,
 *  so one layout keeps its reach on every screen. */
export interface PadControl { id: string; side: "left" | "right"; x: number; y: number; size: number }

/** The picture's box on this screen, in CSS pixels. */
export type PadView = { width: number; height: number };
export const isTallPad = ({ width, height }: PadView) => height > width;
/** Whether a whole pad has room for its thumbs in the picture's box. */
export const padFits = ({ width, height }: PadView) => Math.min(width, height) >= 300;

/** One pad unit: about a fingertip, less where the box is small. The default layouts are 8.7 units high beside a wide
 *  picture and as wide below a tall one, and their two halves take 12.8 of a wide one's width. */
export function padUnit(view: PadView): number {
  const room = isTallPad(view) ? view.width / 8.7 : Math.min(view.height / 8.7, view.width / 12.8);
  return Math.max(30, Math.min(52, room));
}

export const PAD_SIZE = [.8, 4] as const;
export const PAD_OPACITY = [.2, 1] as const;
const MAX_PLACE = 60;
const MAX_CONTROLS = 60;
export const MAX_COMBINED_KEYS = 4;

// W3C standard indices, which RemoteGamepadReport carries as bits.
// https://www.w3.org/TR/gamepad/#remapping
export const GAMEPAD_BUTTONS = { 0: "A", 1: "B", 2: "X", 3: "Y", 4: "LB", 5: "RB", 6: "LT", 7: "RT",
  8: "Back", 9: "Start", 10: "L3", 11: "R3", 16: "Guide" } as const;
export const GAMEPAD_CONTROLS = ["left-stick", "right-stick", "dpad",
  ...Object.keys(GAMEPAD_BUTTONS).map(index => `button:${index}`)];
export const POINTER_CONTROLS = ["wasd", "arrows", "mouse-stick", "mouse:0", "mouse:2", "mouse:1"];
const DIRECTIONAL = new Set(["left-stick", "right-stick", "dpad", "wasd", "arrows", "mouse-stick"]);

/** A control that follows the thumb in two dimensions. Every other one is held down or let go. */
export const isDirectional = (id: string) => DIRECTIONAL.has(id);
export const isPadKeys = (id: string) => !DIRECTIONAL.has(id) && !id.includes(":");
export const padKeys = (id: string) => id.split("+");
export const isModifierKey = (code: string) => /^(Control|Shift|Alt|Meta)/.test(code);
/** Keys pressed together as one control. Ctrl, Shift and the like go down first, in whatever order they were chosen. */
export const joinPadKeys = (codes: readonly string[]) =>
  [...codes].sort((a, b) => Number(isModifierKey(b)) - Number(isModifierKey(a))).join("+");
export const defaultPadSize = (id: string) => isDirectional(id) ? 2.6 : 1.2;

const place = z.number().min(0).max(MAX_PLACE);
const layoutSchema = z.array(z.object({
  id: z.string().min(1).max(80), side: z.enum(["left", "right"]), x: place, y: place,
  size: z.number().min(PAD_SIZE[0]).max(PAD_SIZE[1]),
})).max(MAX_CONTROLS).refine(controls => new Set(controls.map(control => control.id)).size === controls.length);

export const remotePadSchema = z.object({
  shown: z.boolean(), mode: z.enum(["gamepad", "keyboard"]),
  opacity: z.number().min(PAD_OPACITY[0]).max(PAD_OPACITY[1]),
  // Only a layout this person changed is kept, so the others follow later defaults.
  layouts: z.object({ "gamepad-wide": layoutSchema.optional(), "gamepad-tall": layoutSchema.optional(),
    "keyboard-wide": layoutSchema.optional(), "keyboard-tall": layoutSchema.optional() }),
});
export type RemotePadPreferences = z.infer<typeof remotePadSchema>;
export type PadLayoutKey = keyof RemotePadPreferences["layouts"];
export const REMOTE_PAD_DEFAULTS: RemotePadPreferences = { shown: false, mode: "gamepad", opacity: 1, layouts: {} };

type Placed = readonly [id: string, x: number, y: number, size: number];
const layout = (left: readonly Placed[], right: readonly Placed[]): readonly PadControl[] => [
  ...left.map(([id, x, y, size]): PadControl => ({ id, side: "left", x, y, size })),
  ...right.map(([id, x, y, size]): PadControl => ({ id, side: "right", x, y, size })),
];

// Movement and the main actions rest under the thumbs, menus and shoulders stand above them, and the centre stays clear:
// https://learn.microsoft.com/en-us/gaming/gdk/docs/features/common/game-streaming/building-touch-layouts/game-streaming-tak-designers-guide
export const PAD_DEFAULTS: Record<PadLayoutKey, readonly PadControl[]> = {
  "gamepad-wide": layout(
    [["button:6", 1.3, 7.7, 1.3], ["button:4", 3, 7.7, 1.3], ["button:8", 4.7, 7.8, 1],
      ["left-stick", 2.2, 4.4, 3], ["dpad", 5, 1.7, 2.6], ["button:10", 1, 1.5, 1]],
    [["button:7", 1.3, 7.7, 1.3], ["button:5", 3, 7.7, 1.3], ["button:9", 4.7, 7.8, 1],
      ["button:0", 2.4, 3.2, 1.2], ["button:1", 1.2, 4.4, 1.2], ["button:2", 3.6, 4.4, 1.2], ["button:3", 2.4, 5.6, 1.2],
      ["right-stick", 5, 1.7, 2.6], ["button:11", 1, 1.5, 1]]),
  "gamepad-tall": layout(
    [["button:6", .8, 6.5, 1.1], ["button:4", 2.1, 6.5, 1.1], ["button:8", 3.6, 5.6, 1],
      ["left-stick", 1.7, 4.2, 2.7], ["dpad", 1.6, 1.4, 2.3], ["button:10", 3.4, 2.9, 1]],
    [["button:7", .8, 6.5, 1.1], ["button:5", 2.1, 6.5, 1.1], ["button:9", 3.6, 5.6, 1],
      ["button:0", 1.9, 3.2, 1.1], ["button:1", .9, 4.2, 1.1], ["button:2", 2.9, 4.2, 1.1], ["button:3", 1.9, 5.2, 1.1],
      ["right-stick", 1.6, 1.4, 2.3], ["button:11", 3.4, 2.9, 1]]),
  "keyboard-wide": layout(
    [["Escape", 1.1, 7.7, 1.1], ["Tab", 2.6, 7.7, 1.1], ["wasd", 2.4, 4.4, 3.2],
      ["ShiftLeft", 1.1, 1.4, 1.2], ["ControlLeft", 2.7, 1.1, 1.2]],
    [["mouse:0", 2.4, 4.1, 1.7], ["mouse:2", 2.4, 6, 1.3], ["Space", 1.3, 2, 1.4],
      ["KeyF", 3, 2.2, 1.2], ["KeyE", 4.1, 3.5, 1.2], ["KeyR", 4, 5, 1.2], ["KeyQ", .9, 5.6, 1.2]]),
  "keyboard-tall": layout(
    [["Escape", .8, 6.5, 1.1], ["Tab", 2.1, 6.5, 1.1], ["wasd", 1.7, 4, 2.9],
      ["ShiftLeft", .9, 1.4, 1.2], ["ControlLeft", 2.4, 1.1, 1.2]],
    [["mouse:0", 2, 3.7, 1.6], ["mouse:2", 2.1, 5.5, 1.2], ["Space", 1.1, 1.6, 1.4],
      ["KeyF", 2.6, 1.8, 1.1], ["KeyE", 3.6, 3, 1.1], ["KeyR", 3.6, 4.6, 1.1], ["KeyQ", .8, 5.2, 1.1]]),
};

export const padLayoutKey = (mode: PadMode, tall: boolean): PadLayoutKey => `${mode}-${tall ? "tall" : "wide"}`;

type Size = { width: number; height: number };
/** Tenths of a unit, about four pixels, let neighbouring controls line up by hand. */
const tidy = (value: number) => Math.round(value * 10) / 10;
const within = (value: number, size: number, length: number) => tidy(Math.max(size / 2, Math.min(length - size / 2, value)));

/** A control moved by part of the pad, kept whole inside it. Past the middle it belongs to the other side, so it stays
 *  under the same thumb on a screen of another width. */
export function movePadControl(control: PadControl, dx: number, dy: number, pad: Size): PadControl {
  const inward = control.side === "left" ? dx : -dx;
  const x = within(control.x + inward, control.size, pad.width), y = within(control.y + dy, control.size, pad.height);
  return x <= pad.width / 2 ? { ...control, x, y }
    : { ...control, side: control.side === "left" ? "right" : "left", x: tidy(pad.width - x), y };
}

/** Room a new control leaves to the edge, for the ring that marks it as chosen. */
const EDGE = .2;
/** The first free place for a new control, looked for from the middle height of the pad outwards. */
export function freePadPlace(controls: readonly PadControl[], id: string, pad: Size): PadControl {
  const size = defaultPadSize(id);
  const free = (control: PadControl) => controls.every(other => {
    const across = other.side === control.side ? other.x - control.x : pad.width - other.x - control.x;
    return Math.hypot(across, other.y - control.y) >= (other.size + size) / 2;
  });
  const heights = Array.from({ length: Math.max(1, Math.floor(pad.height - size - EDGE)) }, (_, step) => size / 2 + EDGE + step)
    .sort((a, b) => Math.abs(a - pad.height / 2) - Math.abs(b - pad.height / 2));
  for (let x = size / 2 + EDGE; x <= pad.width / 2; x += .5) for (const y of heights) for (const side of ["right", "left"] as const) {
    const control = { id, side, x: tidy(x), y: tidy(y), size };
    if (free(control)) return control;
  }
  return { id, side: "right", x: tidy(pad.width / 2), y: tidy(pad.height / 2), size };
}
