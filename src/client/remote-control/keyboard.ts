import type { RemoteInputEvent } from "./input-session";

// Virtual keys share the physical-key path. Each contact owns its chord until
// release; the session combines keys held by different contacts and devices.
export class RemoteKeyboardPresses {
  private held = new Map<number, { codes: readonly string[]; source: symbol; timer?: ReturnType<typeof setTimeout> }>();

  constructor(private readonly input: (event: RemoteInputEvent) => void) {}

  down(id: number, codes: readonly string[], repeating = true): void {
    this.up(id);
    const source = Symbol();
    const repeat = () => {
      const press = this.held.get(id);
      if (!press) return;
      this.input({ type: "key", code: codes[codes.length - 1], down: true, source, repeat: true });
      press.timer = setTimeout(repeat, 50);
    };
    this.held.set(id, { codes, source, timer: repeating ? setTimeout(repeat, 400) : undefined });
    for (const code of codes) this.input({ type: "key", code, down: true, source });
  }

  up(id: number): void {
    const press = this.held.get(id);
    if (!press) return;
    clearTimeout(press.timer);
    this.held.delete(id);
    for (const code of [...press.codes].reverse()) {
      this.input({ type: "key", code, down: false, source: press.source });
    }
  }

  tap(codes: readonly string[]): void {
    this.down(-1, codes); this.up(-1);
  }

  reset(): void {
    for (const id of this.held.keys()) this.up(id);
  }
}

type Direction = "up" | "down" | "left" | "right";
// Ignore small thumb movements within the central quarter of the radius.
const DIRECTION_DEAD_ZONE = .25;

/** The directions a thumb holds. Eight equal sectors overlap neighbouring directions on the diagonals. */
export function heldDirections(x: number, y: number): Direction[] {
  if (Math.hypot(x, y) <= DIRECTION_DEAD_ZONE) return [];
  const threshold = Math.max(Math.abs(x), Math.abs(y)) * Math.tan(Math.PI / 8);
  const held: Direction[] = [];
  if (Math.abs(x) > threshold) held.push(x < 0 ? "left" : "right");
  if (Math.abs(y) > threshold) held.push(y < 0 ? "up" : "down");
  return held;
}

/** Holds the four keys of one direction control. */
export class RemoteDirectionKeys {
  private held: string[] = [];
  private readonly source = Symbol();

  constructor(private readonly input: (event: RemoteInputEvent) => void, private readonly keys: Record<Direction, string>) {}

  direction(x: number, y: number): void {
    const next = heldDirections(x, y).map(direction => this.keys[direction]);
    for (const code of this.held) if (!next.includes(code)) this.input({ type: "key", code, down: false, source: this.source });
    for (const code of next) if (!this.held.includes(code)) this.input({ type: "key", code, down: true, source: this.source });
    this.held = next;
  }
}
