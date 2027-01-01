import { expect, it } from "vitest";
import {
  freePadPlace, joinPadKeys, movePadControl, PAD_DEFAULTS, padUnit, remotePadSchema, REMOTE_PAD_DEFAULTS, type PadLayoutKey,
} from "../src/client/remote-control/pad-layout";

const screens = { wide: [{ width: 852, height: 344 }, { width: 667, height: 300 }, { width: 1180, height: 760 }],
  tall: [{ width: 393, height: 754 }, { width: 360, height: 560 }, { width: 820, height: 1100 }] };

it.each(Object.keys(PAD_DEFAULTS) as PadLayoutKey[])("fits the default %s layout on every screen without overlap", key => {
  const controls = PAD_DEFAULTS[key];
  expect(remotePadSchema.safeParse({ ...REMOTE_PAD_DEFAULTS, layouts: { [key]: controls } }).success).toBe(true);
  for (const view of screens[key.endsWith("tall") ? "tall" : "wide"]) {
    const unit = padUnit(view), width = view.width / unit, height = view.height / unit;
    const placed = controls.map(control => ({ ...control, x: control.side === "left" ? control.x : width - control.x }));
    for (const [index, a] of placed.entries()) {
      expect(a.x - a.size / 2, `${a.id} on ${view.width}`).toBeGreaterThanOrEqual(0);
      expect(a.x + a.size / 2, `${a.id} on ${view.width}`).toBeLessThanOrEqual(width);
      expect(a.y - a.size / 2, a.id).toBeGreaterThanOrEqual(0);
      expect(a.y + a.size / 2, `${a.id} on ${view.height}`).toBeLessThanOrEqual(height + .1);
      for (const b of placed.slice(index + 1)) {
        expect(Math.hypot(a.x - b.x, a.y - b.y), `${a.id} and ${b.id} on ${view.width}`).toBeGreaterThanOrEqual((a.size + b.size) / 2 - .01);
      }
    }
  }
});

it("keeps a moved control whole inside the pad and under the thumb of the side it reaches", () => {
  const pad = { width: 18, height: 8 }, control = { id: "KeyE", side: "left" as const, x: 2, y: 4, size: 1.2 };
  expect(movePadControl(control, -5, 9, pad)).toEqual({ ...control, x: .6, y: 7.4 });
  expect(movePadControl(control, 12, 0, pad)).toEqual({ ...control, side: "right", x: 4 });
  expect(movePadControl({ ...control, side: "right" }, -12, 0, pad)).toEqual({ ...control, x: 4 });
});

it("presses the modifiers of a combination first", () => {
  expect(joinPadKeys(["KeyC", "ShiftLeft", "ControlLeft"])).toBe("ShiftLeft+ControlLeft+KeyC");
});

it("puts a new control where nothing stands", () => {
  const pad = { width: 18, height: 8.7 }, controls = [...PAD_DEFAULTS["keyboard-wide"]];
  for (const id of ["KeyG", "KeyH", "KeyV", "ControlLeft+KeyC", "arrows"]) controls.push(freePadPlace(controls, id, pad));
  const placed = controls.map(control => ({ ...control, x: control.side === "left" ? control.x : pad.width - control.x }));
  for (const [index, a] of placed.entries()) for (const b of placed.slice(index + 1)) {
    expect(Math.hypot(a.x - b.x, a.y - b.y), `${a.id} and ${b.id}`).toBeGreaterThanOrEqual((a.size + b.size) / 2 - .01);
  }
});
