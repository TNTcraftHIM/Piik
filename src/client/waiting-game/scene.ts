import { MASCOT, MASCOT_STROKE } from "../components/living/mascot";
import { CHARGE, EDGE, LAYER, type Climb, type Slider } from "./climb";

/** The drawing of a round. One unit is a CSS pixel at full size, and up is negative. The ground is the line on which the
 *  resting figure stood, so a round starts where that figure is. */

/** The couch's seat over the ground, and what the picture shows under the ground for the couch's feet. */
const SEAT = 36;
export const UNDER = 12;
/** The least height over the ground that holds a whole jump from the couch, and how much of a tower shows before the
 *  picture follows it up. */
export const LEAST = SEAT + 158;
const SHOWN = 70;
/** Half the width of the picture: the field, and a margin in which things fade in and out. */
export const HALF_WIDTH = EDGE + 20;

const COLOURS = ["#4f83e8", "#f0a24a", "#3fb58a", "#e77fa5", "#8a78e0", "#54b7d3"];
const GOLD = "#f4c14d", COUCH = "#e9ad63", COUCH_SHADE = "#cd8845", FRAME = "#283445";
/** What the climb passes: the layer, its place beside the tower, and the drawing. */
const SIGHTS: readonly (readonly [layer: number, x: number, art: string])[] = [
  [5, -112, "M-13 12h26L7-9H-7ZM0 12v22"],
  [11, 108, "M-21-16h42v32h-42ZM-15 10l9-11 7 8 5-5 9 8M10-8h.1"],
  [16, -106, "M-20-25h40v50h-40ZM0-25v50M-20 0h40M9-15a5 5 0 1 0 3 8 6 6 0 0 1-3-8Z"],
  [23, 110, "M0 20V-16M-16-16h32M-12-9h24M-7-2H7"],
  [31, -100, "M-22 9h42a10 10 0 0 0 1-20 15 15 0 0 0-28-4 12 12 0 0 0-15 24Z"],
  [39, 108, "M-17 2q8-10 17 0 9-10 17 0M8-15q5-6 10 0 5-6 10 0"],
  [48, -104, "M0 2C-14-4-15-26 0-26S14-4 0 2ZM-5 1-3 12H3L5 1M-4 12h8v6h-8Z"],
  [58, 104, "M8-21a21 21 0 1 0 13 29A17 17 0 0 1 8-21Z"],
  [70, -106, "M0-8 2-2 8 0 2 2 0 8-2 2-8 0-2-2ZM-26 14h.1M20-22h.1M-16-20h.1M24 18h.1"],
  [84, 100, "M-7-11H7v22H-7ZM-7 0h-5m0-9h-19v18h19ZM7 0h5m0-9h19v18H12ZM0-11v-7M14-26a14 14 0 0 1 10 10M19-35a23 23 0 0 1 14 14"],
  [100, -100, "M15 0A15 15 0 1 1-15 0 15 15 0 1 1 15 0ZM-27 8C-10 9 18 2 27-8 24-14 14-12 13-11"],
  [120, 104, "M-26 4q26 12 52 0-6-9-14-9-12-15-24 0-8 0-14 9ZM-12-5q12 6 24 0M-14 15l-3 7M0 17v7M14 15l3 7"],
];
const SPARK = "M0-7 1.9-1.9 7 0 1.9 1.9 0 7-1.9 1.9-7 0-1.9-1.9Z";
const DIZZY = "m9.6 15.7 3.6 3.6m0-3.6-3.6 3.6m9.2-3.6 3.6 3.6m0-3.6-3.6 3.6";
const cushion = (half: number) => `M${7 - half}-19Q0-22.5 ${half - 7}-19 ${half + 3}-20 ${half}-10 ${half + 3} 0 ${half - 7}-1 0 2 ${7 - half}-1 ${-half - 3} 0 ${-half}-10 ${-half - 3}-20 ${7 - half}-19Z`;

interface Cushion { half: number; colour: string; star?: boolean; /** In the tower: its place, and how it settles there. */ x: number; slip: number; press: number; grown: number }
interface Bit { x: number; y: number; vx: number; vy: number; life: number; size: number; dust?: boolean }

export class Scene {
  readonly canvas: HTMLCanvasElement;
  #pen: CanvasRenderingContext2D;
  /** The palette of the place the game is in, which may change theme under it. */
  #palette: CSSStyleDeclaration;
  #calm: boolean;
  #shapes = new Map<string, Path2D>();

  #height = 0;
  #shown = SHOWN;
  #camera = 0;
  #best = 0;
  #tower: Cushion[] = [];
  #movers = new Map<Slider, Cushion[]>();
  #bits: Bit[] = [];
  #colour = 0;
  /** How far the couch is on its way in under the figure. */
  #entered = 0;
  /** The spring that flattens and stretches the figure, the swing of its antenna, its wobble, and what is left of a wink. */
  #squash = 0;
  #swing = 0;
  #lean = 0;
  #wink = 0;
  #feet = 0;
  #fall?: { x: number; vx: number; vy: number; turn: number; time: number; home: boolean };

  constructor(host: HTMLElement, calm: boolean) {
    const doc = host.ownerDocument;
    this.canvas = doc.createElement("canvas");
    this.#pen = this.canvas.getContext("2d")!;
    this.#palette = doc.defaultView!.getComputedStyle(host);
    this.#calm = calm;
  }

  /** The picture's size on the page, and its height in its own units. A low one shows less of the tower. */
  resize(width: number, height: number, units: number): void {
    const { canvas } = this, density = canvas.ownerDocument.defaultView!.devicePixelRatio;
    const wide = Math.round(width * density), high = Math.round(height * density);
    if (canvas.width !== wide || canvas.height !== high) Object.assign(canvas, { width: wide, height: high });
    Object.assign(canvas.style, { width: `${width}px`, height: `${height}px` });
    this.#height = units;
    this.#shown = Math.min(SHOWN, units - UNDER - LEAST);
  }

  /** A new round. The first one brings the couch in under the figure; the next ones start on it. */
  reset(best: number, seated: boolean): void {
    this.#tower = [];
    this.#movers.clear();
    this.#bits = [];
    this.#fall = undefined;
    this.#entered = +seated;
    this.#best = best;
  }

  /** Whether the tower goes on under the picture. */
  get high(): boolean { return this.#camera > LAYER; }

  jump(): void {
    this.#squash = -.22;
    this.#swing = 1;
    for (const side of [-1, 1]) for (let i = 0; i < 3; i++) {
      this.#fling({ x: side * (5 + i * 4), y: this.#feet - 3, vx: side * (46 + i * 26), vy: -26 - i * 8, life: .34, size: 3, dust: true });
    }
  }

  /** It stands again. Cushions it landed on join the tower as far off the middle as they were. */
  land(on: Slider | undefined, off: number, exact: boolean): void {
    this.#squash = .26;
    this.#swing = .8;
    if (!on) return;
    for (const item of this.#movers.get(on)!) this.#stand(item, exact ? 0 : off, off);
    this.#movers.delete(on);
    this.#lean = exact ? 0 : Math.sign(off) * Math.max(0, Math.abs(off) - 20) * .5;
    if (!exact) return;
    this.#tower.at(-1)!.star = true;
    this.#wink = .5;
    this.#sparkle(5);
  }

  /** One more cushion slips under the figure that was thrown up. */
  stack(): void {
    this.#stand(this.#cushion(43), 0, 0, 0);
    this.#sparkle(3);
  }

  hit(by: Slider): void {
    this.#lean = 0;
    this.#fall = { x: 0, vx: -by.side * 150, vy: -330, turn: 0, time: 0, home: false };
  }

  #cushion(half: number): Cushion {
    return { half, colour: COLOURS[this.#colour++ % COLOURS.length]!, x: 0, slip: 0, press: 1, grown: 1 };
  }

  #stand(item: Cushion, x: number, from: number, grown = 1): void {
    this.#tower.push(Object.assign(item, { x, slip: from - x, grown }));
  }

  #sparkle(many: number): void {
    for (let i = 0; i < many; i++) {
      const angle = Math.PI * (.15 + .7 * i / (many - 1)), speed = 110 + Math.random() * 70;
      this.#fling({ x: 0, y: this.#feet, vx: Math.cos(angle) * speed, vy: -Math.sin(angle) * speed, life: .55, size: .55 + Math.random() * .5 });
    }
  }

  #fling(bit: Bit): void { if (!this.#calm) this.#bits.push(bit); }

  draw(climb: Climb, now: number, dt: number): void {
    const pen = this.#pen, { canvas } = this, calm = this.#calm, scale = canvas.height / this.#height;
    const ink = this.#ink("--ink"), muted = this.#ink("--muted"), paper = this.#ink("--paper"), live = this.#ink("--live");
    const fade = (rate: number) => Math.exp(-rate * dt);
    this.#entered = Math.min(1, this.#entered + dt / .24);
    const entered = 1 - (1 - this.#entered) ** 3, { height, sliders } = climb, top = SEAT * entered + height * LAYER;
    this.#squash *= fade(13);
    this.#swing *= fade(5.5);
    this.#lean *= fade(5);
    this.#wink -= dt;
    if (this.#fall) this.#tumble(dt);
    else {
      this.#camera += (Math.max(0, height * LAYER - this.#shown) - this.#camera) * Math.min(1, dt * 7);
      this.#feet = -top - climb.lift;
    }

    pen.setTransform(scale, 0, 0, scale, canvas.width / 2, canvas.height - UNDER * scale);
    pen.clearRect(-HALF_WIDTH * 2, -this.#height, HALF_WIDTH * 4, this.#height + UNDER);
    pen.lineCap = pen.lineJoin = "round";
    pen.translate(0, this.#camera);
    for (const [layer, x, art] of SIGHTS) this.#at(x, -SEAT - layer * LAYER, () => this.#stroke(art, muted), { alpha: .36 });

    this.#at(0, (1 - entered) * 26, () => {
      this.#stroke("M-106 1v7m212-7v7", FRAME, 6);
      this.#box(-126, -52, 252, 52, 22, COUCH_SHADE);
      this.#box(-116, -60, 232, 50, 20, COUCH);
      this.#box(-116, -22, 232, 24, 10, COUCH);
      for (const x of [-130, 105]) this.#box(x, -34, 25, 36, 12, COUCH_SHADE);
      this.#stroke("M-39-19v17m78-17v17", COUCH_SHADE, 2);
    }, { alpha: entered });

    const sway = calm || climb.over ? 0 : Math.sin(now / 620) * Math.min(3.2, height * .09);
    this.#tower.forEach((item, at) => {
      item.press *= fade(11);
      item.slip *= fade(26);
      item.grown = Math.min(1, item.grown + dt * 9);
      const { press, grown } = item, bend = sway * Math.max(0, 1 - (height - at) / 14);
      // Only what the picture still holds.
      if (height - at < 20) this.#at(item.x + item.slip + bend, -SEAT - at * LAYER, () => this.#pillow(item), { wide: (1 + press * .05) * grown, high: (1 - press * .22) * grown });
    });
    if (this.#best > 3 && !climb.over) this.#at(0, -SEAT - this.#best * LAYER, () => {
      pen.setLineDash([4, 5]);
      this.#stroke("M-96 0H150", live, 1.5);
      pen.setLineDash([]);
      this.#stroke("M118 0V-22l20 6-20 7", live, 1.5, live);
    }, { alpha: entered });

    for (const slider of this.#movers.keys()) if (!sliders.includes(slider)) this.#movers.delete(slider);
    // What knocked the figure down goes with the fall.
    const alpha = Math.max(0, 1 - (this.#fall?.time ?? 0) * 2.5);
    for (const slider of sliders) {
      const { layers, side, stops } = slider;
      let pile = this.#movers.get(slider);
      if (!pile) this.#movers.set(slider, pile = Array.from({ length: layers }, () => this.#cushion(slider.half)));
      const waits = stops.length > 0 && slider.x * side <= stops[0]!.at, hop = calm ? 0 : Math.abs(Math.sin(now / 100)) * (waits ? 1.4 : 2.4);
      if (layers) this.#at(slider.x, -top - hop, () => pile.forEach((item, i) => this.#at(i % 2 * 2, -i * LAYER, () => this.#pillow(item))), { alpha, turn: waits ? 0 : -side * .026 });
      // Its way is drawn ahead of it: what stays under the line is safe.
      else this.#at(slider.x, -top - 76 - hop, () => {
        pen.setLineDash([1, 7]);
        this.#stroke("M22 0H340", muted, 1.6);
        pen.setLineDash([]);
        this.#stroke("M-17-2 17-9 5 9-2 3ZM-2 3 17-9", ink, 2.2, paper);
      }, { alpha, wide: -side });
    }

    const fall = this.#fall, flat = calm ? 0 : this.#squash, dizzy = !!fall && !(fall.home && fall.time > 1.3);
    this.#at(fall ? fall.x : climb.airborne ? 0 : sway, this.#feet + Math.max(0, flat) * 4, () => {
      // It tumbles around its middle and wobbles on its feet.
      const middle = fall && !fall.home ? 31 : 0;
      this.#at(0, -middle, () => {
        pen.translate(-32, middle - 61.4);
        pen.scale(2, 2);
        const { frame, antenna, feet, leftEye, rightEye, wink } = MASCOT, line = (art: string) => this.#stroke(art, ink, MASCOT_STROKE);
        line(feet);
        this.#box(frame.x, frame.y, frame.width, frame.height, frame.rx, paper);
        pen.stroke();
        this.#at(16, frame.y, () => { pen.translate(-16, -frame.y); line(antenna); }, { turn: calm ? 0 : this.#swing * Math.sin(now / 34) * .16 });
        if (dizzy) return line(DIZZY);
        const eye = ({ cx, cy, r }: { cx: number; cy: number; r: number }) => this.#box(cx - r, cy - r, 2 * r, 2 * r, r, ink);
        eye(leftEye);
        if (this.#wink > 0) line(wink); else eye(rightEye);
      }, { turn: fall ? fall.turn : this.#lean * Math.cos(now / 70) * .0175, wide: 1 + flat * .5, high: 1 - flat * .62 });
      // The antenna's charge.
      if (!fall) for (let i = 0; i < climb.charge % CHARGE; i++) this.#at(19 + i * 8, -51 + i * 14, () => this.#stroke(SPARK, "#d08a22", 1.6, GOLD), { wide: .8 - i * .2 });
    });

    this.#bits = this.#bits.filter(bit => (bit.life -= dt) > 0);
    for (const bit of this.#bits) {
      bit.vy += 420 * dt;
      bit.x += bit.vx * dt;
      bit.y += bit.vy * dt;
      const size = bit.size * Math.min(1, bit.life * 5);
      if (bit.dust) this.#box(bit.x - size, bit.y - size, 2 * size, 2 * size, size, muted);
      else this.#at(bit.x, bit.y, () => this.#fill(SPARK, GOLD), { turn: bit.life * 8, wide: size });
    }
  }

  /** It is knocked off the tower, leaves the picture, and drops onto the couch. */
  #tumble(dt: number): void {
    const fall = this.#fall!;
    fall.time += dt;
    fall.vy += 1_850 * dt;
    fall.x += fall.vx * dt;
    this.#feet += fall.vy * dt;
    fall.turn += Math.sign(fall.vx) * 9 * dt;
    if (fall.time < .55) return;
    this.#camera = Math.max(0, this.#camera - Math.max(900, this.#camera * 5) * dt);
    if (!fall.home) {
      // Out of the picture until it is back at the couch.
      if (this.#camera > 40) { this.#feet = 400; return; }
      this.#tower = [];
      this.#feet = -SEAT - 190;
      Object.assign(fall, { home: true, x: 0, vx: 0, vy: 240, turn: 0 });
    }
    if (this.#feet < -SEAT) return;
    this.#feet = -SEAT;
    if (fall.vy > 120) { fall.vy *= -.32; this.#squash = .3; this.#swing = 1; } else fall.vy = 0;
  }

  #pillow({ half, colour, star }: Cushion): void {
    this.#fill(cushion(half), colour);
    this.#pen.setLineDash([1, 7]);
    this.#stroke(`M${12 - half}-10H${half - 12}`, "#fff6", 2);
    this.#pen.setLineDash([]);
    if (star) this.#at(0, -LAYER / 2, () => this.#fill(SPARK, "#ffffffeb"));
  }

  #ink(name: string): string { return this.#palette.getPropertyValue(name); }

  #shape(art: string): Path2D {
    let shape = this.#shapes.get(art);
    if (!shape) this.#shapes.set(art, shape = new Path2D(art));
    return shape;
  }
  #fill(art: string, colour: string): void {
    this.#pen.fillStyle = colour;
    this.#pen.fill(this.#shape(art));
  }
  #stroke(art: string, colour: string, width = 2.2, fill = ""): void {
    if (fill) this.#fill(art, fill);
    this.#pen.strokeStyle = colour;
    this.#pen.lineWidth = width;
    this.#pen.stroke(this.#shape(art));
  }
  #box(x: number, y: number, width: number, height: number, radius: number, colour: string): void {
    const pen = this.#pen;
    pen.fillStyle = colour;
    pen.beginPath();
    pen.roundRect(x, y, width, height, radius);
    pen.fill();
  }

  #at(x: number, y: number, draw: () => void, { turn = 0, wide = 1, high = Math.abs(wide), alpha = 1 } = {}): void {
    const pen = this.#pen;
    pen.save();
    pen.globalAlpha *= alpha;
    pen.translate(x, y);
    pen.rotate(turn);
    pen.scale(wide, high);
    draw();
    pen.restore();
  }
}
