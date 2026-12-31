import { isDocumentActive } from "../ui/document-active";
import type { RemoteInputEvent } from "./input-session";
import type { RemoteGamepadReport } from "./protocol";

// Standard Gamepad layout. Platform backends own native device formats.
// https://www.w3.org/TR/gamepad/#remapping
function gamepadReport(pad: Pick<Gamepad, "buttons" | "axes">): RemoteGamepadReport {
  let buttons = 0;
  for (let index = 0; index < 17; index++) {
    if (pad.buttons[index]?.pressed) buttons |= 1 << index;
  }
  const axis = (index: number) => {
    const value = Math.max(-1, Math.min(1, pad.axes[index] ?? 0));
    return Math.round(value * (value < 0 ? 32768 : 32767));
  };
  const trigger = (index: number) => Math.round(Math.max(0, Math.min(1, pad.buttons[index]?.value ?? 0)) * 255);
  return {
    buttons,
    leftTrigger: trigger(6), rightTrigger: trigger(7),
    leftX: axis(0), leftY: axis(1), rightX: axis(2), rightY: axis(3),
  };
}

/** The on-screen controller. A press shorter than the time between two reports stays in `tapped` until one carries it. */
type TouchGamepad = { held: number; tapped: number; axes: [number, number, number, number] };

function touchReport({ held, tapped, axes }: TouchGamepad): RemoteGamepadReport {
  const buttons = held | tapped;
  return gamepadReport({ axes, buttons: Array.from({ length: 17 }, (_, index) => {
    const pressed = (buttons & 1 << index) !== 0;
    return { pressed, touched: pressed, value: pressed ? 1 : 0 };
  }) });
}

/** One player's physical and on-screen controllers act as one. */
function combined(a: RemoteGamepadReport, b: RemoteGamepadReport): RemoteGamepadReport {
  const farther = (x: number, y: number) => Math.abs(x) >= Math.abs(y) ? x : y;
  return {
    buttons: a.buttons | b.buttons,
    leftTrigger: Math.max(a.leftTrigger, b.leftTrigger), rightTrigger: Math.max(a.rightTrigger, b.rightTrigger),
    leftX: farther(a.leftX, b.leftX), leftY: farther(a.leftY, b.leftY),
    rightX: farther(a.rightX, b.rightX), rightY: farther(a.rightY, b.rightY),
  };
}

const ACTIVE_INTERVAL_MS = 1000 / 60;
const IDLE_REPEAT_MS = 250;

function sameGamepadReport(a: RemoteGamepadReport | null, b: RemoteGamepadReport): boolean {
  return a !== null
    && a.buttons === b.buttons
    && a.leftTrigger === b.leftTrigger
    && a.rightTrigger === b.rightTrigger
    && a.leftX === b.leftX
    && a.leftY === b.leftY
    && a.rightX === b.rightX
    && a.rightY === b.rightY;
}

// One collector belongs to one active grant. Focus/visibility release the current
// report, while disposing the grant also retires its animation frame and listeners.
export class RemoteGamepad {
  private frame: number | null = null;
  private nextReport = 0;
  private nextKeepalive = 0;
  private lastReport: RemoteGamepadReport | null = null;
  private index: number | null = null;
  private connected = false;
  private touch: TouchGamepad | null = null;
  private disposed = false;
  private suspended = false;

  constructor(private readonly input: (event: RemoteInputEvent) => void,
    private readonly changed: (connected: boolean) => void,
    private readonly owner: Window = window,
    private readonly page: Document = document,
    private physicalInput = true) {
    owner.addEventListener("piik-window-activity", this.visibility);
    owner.addEventListener("blur", this.pause);
    owner.addEventListener("focus", this.resume);
    owner.addEventListener("gamepaddisconnected", this.disconnected);
    page.addEventListener("visibilitychange", this.visibility);
    this.resume();
  }

  // A suspended grant retains the native player slot and still observes unplug.
  setCapture(active: boolean, physicalInput: boolean): void {
    this.suspended = !active;
    if (!active) this.pause();
    if (!physicalInput) this.setPhysical(null);
    this.physicalInput = physicalInput;
    if (active) this.resume();
  }

  /** Plugs the on-screen controller in or out. It reports at rest too, so a game finds it before the first press. */
  setTouch(shown: boolean): void {
    if (this.disposed || shown === (this.touch !== null)) return;
    this.touch = shown ? { held: 0, tapped: 0, axes: [0, 0, 0, 0] } : null;
    if (!shown && this.index === null) {
      this.lastReport = null;
      this.nextKeepalive = 0;
      this.input({ type: "gamepad-stop" });
    }
  }

  setStick(axis: 0 | 2, x: number, y: number): void {
    if (!this.touch || !this.takesInput()) return;
    this.touch.axes[axis] = x;
    this.touch.axes[axis + 1] = y;
  }

  setButton(index: number, down: boolean): void {
    if (!this.touch || !this.takesInput()) return;
    const bit = 1 << index;
    if (down) {
      this.touch.held |= bit;
      this.touch.tapped |= bit;
    } else this.touch.held &= ~bit;
  }

  private takesInput(): boolean {
    return !this.disposed && !this.suspended && isDocumentActive(this.page);
  }

  /** Lets go of everything held on screen, and of a press not reported yet. */
  clearTouch(): void {
    if (this.touch) this.touch = { held: 0, tapped: 0, axes: [0, 0, 0, 0] };
  }

  private setConnected(value: boolean): void {
    if (this.connected !== value) { this.connected = value; this.changed(value); }
  }
  private readonly pause = (): void => {
    if (this.frame !== null) this.owner.cancelAnimationFrame(this.frame);
    this.frame = null; this.nextReport = 0; this.nextKeepalive = 0; this.lastReport = null;
    this.clearTouch();
    this.input({ type: "gamepad-reset" }); this.setConnected(false);
  };
  private readonly resume = (): void => {
    if (!this.disposed && !this.suspended && isDocumentActive(this.page) && this.frame === null)
      this.frame = this.owner.requestAnimationFrame(this.poll);
  };
  private readonly visibility = (): void => { if (!isDocumentActive(this.page)) this.pause(); else this.resume(); };
  // Both input sources share one player slot. Only the last source disconnects it.
  private setPhysical(index: number | null): void {
    if (this.index !== null && this.index !== index) {
      this.lastReport = null;
      this.nextReport = 0;
      if (!this.touch) this.input({ type: "gamepad-stop" });
    }
    this.index = index;
    this.setConnected(index !== null);
  }
  private readonly disconnected = (event: GamepadEvent): void => {
    if (event.gamepad.index === this.index) this.setPhysical(null);
  };
  private readonly poll = (time: number): void => {
    this.frame = null;
    if (this.disposed || !isDocumentActive(this.page)) { this.pause(); return; }
    let pad: Gamepad | undefined;
    if (this.physicalInput) {
      try {
        pad = Array.from(this.owner.navigator.getGamepads?.() ?? [])
          .find(value => value?.connected && value.mapping === "standard") ?? undefined;
      } catch { /* Browser permissions can deny controller access. */ }
    }
    this.setPhysical(pad?.index ?? null);
    if (time >= this.nextReport) {
      const physical = pad && gamepadReport(pad), touch = this.touch && touchReport(this.touch);
      const report = physical && touch ? combined(physical, touch) : physical ?? touch;
      if (this.touch) this.touch.tapped = 0;
      if (report) {
        const changed = !sameGamepadReport(this.lastReport, report);
        if (changed || time >= this.nextKeepalive) {
          this.nextReport = this.nextReport > 0 && time - this.nextReport < ACTIVE_INTERVAL_MS * 4
            ? time + ACTIVE_INTERVAL_MS - ((time - this.nextReport) % ACTIVE_INTERVAL_MS)
            : time + ACTIVE_INTERVAL_MS;
          this.lastReport = report;
          this.nextKeepalive = time + IDLE_REPEAT_MS;
          // Send changes immediately up to 60 Hz, and repeat steady state at 4 Hz
          // so the native driver can enumerate a newly attached virtual device
          // without flooding the ordered input channel when idle.
          this.input({ type: "gamepad", gamepad: report });
        }
      }
    }
    this.resume();
  };

  dispose(): void {
    this.disposed = true; this.pause();
    this.input({ type: "gamepad-stop" }); this.index = null;
    this.owner.removeEventListener("piik-window-activity", this.visibility);
    this.owner.removeEventListener("blur", this.pause);
    this.owner.removeEventListener("focus", this.resume);
    this.owner.removeEventListener("gamepaddisconnected", this.disconnected);
    this.page.removeEventListener("visibilitychange", this.visibility);
  }
}
