import type { RemoteInputEvent } from "./input-session";
import type { RemoteGamepad } from "./gamepad";
import { heldDirections, RemoteDirectionKeys, RemoteKeyboardPresses } from "./keyboard";
import { StickMouse } from "./stick-mouse";
import { isModifierKey, isPadKeys, padKeys } from "./pad-layout";

const DPAD = { up: 12, down: 13, left: 14, right: 15 } as const;

/** What the pad's controls do on the sharing computer. Each contact owns what it holds until it ends. */
export class PadOutput {
  private readonly contacts = new Map<number, { id: string; source: symbol }>();
  private readonly keys: RemoteKeyboardPresses;
  private readonly wasd: RemoteDirectionKeys;
  private readonly arrows: RemoteDirectionKeys;
  private readonly mouse: StickMouse;

  constructor(private readonly input: (event: RemoteInputEvent) => void,
    private readonly gamepad: () => RemoteGamepad | null,
    moveMouse: (dx: number, dy: number) => void, clock?: ConstructorParameters<typeof StickMouse>[1]) {
    this.keys = new RemoteKeyboardPresses(input);
    this.wasd = new RemoteDirectionKeys(input, { up: "KeyW", down: "KeyS", left: "KeyA", right: "KeyD" });
    this.arrows = new RemoteDirectionKeys(input, { up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight" });
    this.mouse = new StickMouse(moveMouse, clock);
  }

  /** Follows a thumb from -1 to 1 on both axes, down and right positive. */
  direct(id: string, x: number, y: number): void {
    switch (id) {
      case "left-stick": this.gamepad()?.setStick(0, x, y); break;
      case "right-stick": this.gamepad()?.setStick(2, x, y); break;
      case "dpad": {
        const held = heldDirections(x, y);
        for (const direction of ["up", "down", "left", "right"] as const) this.gamepad()?.setButton(DPAD[direction], held.includes(direction));
        break;
      }
      case "wasd": this.wasd.direction(x, y); break;
      case "arrows": this.arrows.direction(x, y); break;
      case "mouse-stick": this.mouse.set(x, y);
    }
  }

  press(contact: number, id: string): void {
    this.release(contact);
    const source = Symbol();
    this.contacts.set(contact, { id, source });
    if (isPadKeys(id)) {
      const codes = padKeys(id);
      this.keys.down(contact, codes, !isModifierKey(codes.at(-1)!));
    } else this.hold(id, true, source);
  }

  release(contact: number): void {
    const held = this.contacts.get(contact);
    if (!held) return;
    this.contacts.delete(contact);
    if (isPadKeys(held.id)) this.keys.up(contact);
    else this.hold(held.id, false, held.source);
  }

  private hold(id: string, down: boolean, source: symbol): void {
    const [kind, value] = id.split(":"), button = Number(value);
    // The input session combines the holders of a mouse button; a controller's report has one state for each.
    if (kind === "mouse") this.input({ type: "button", button, down, source });
    else if (down || !this.held.includes(id)) this.gamepad()?.setButton(button, down);
  }

  get held(): string[] { return [...this.contacts.values()].map(contact => contact.id); }

  reset(): void {
    for (const contact of [...this.contacts.keys()]) this.release(contact);
    for (const id of ["wasd", "arrows", "mouse-stick"]) this.direct(id, 0, 0);
    this.gamepad()?.clearTouch();
  }
}
