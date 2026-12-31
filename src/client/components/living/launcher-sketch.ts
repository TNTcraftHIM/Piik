import { MASCOT } from "./BrandMark";

/** The construction drawing under the launcher's Piika, on the mascot's own 32-unit square. */
type Point = readonly [x: number, y: number];
export type PencilStroke = { d: string; begin: number; weight: number };

/** The mascot's stroke, whose two edges the drawing outlines. */
export const MASCOT_STROKE = 2.45;
const HALF = MASCOT_STROKE / 2;
const { frame } = MASCOT;
const LEFT = frame.x, RIGHT = frame.x + frame.width, TOP = frame.y, BOTTOM = frame.y + frame.height, CORNER = frame.rx;
/** The outer edges: the frame's sides, and the feet's ends, which stand on the page's rule. */
export const FIGURE = { left: LEFT - HALF, right: RIGHT + HALF, foot: 29.2 + HALF, socket: (TOP + BOTTOM) / 2 };

/** The frame as one stroke from where the cable enters it, so the current that arrives there draws it. */
export const FRAME_FROM_SOCKET = `M${LEFT} ${FIGURE.socket}V${TOP + CORNER}A${CORNER} ${CORNER} 0 0 1 ${LEFT + CORNER} ${TOP}H${RIGHT - CORNER}A${CORNER} ${CORNER} 0 0 1 ${RIGHT} ${TOP + CORNER}V${BOTTOM - CORNER}A${CORNER} ${CORNER} 0 0 1 ${RIGHT - CORNER} ${BOTTOM}H${LEFT + CORNER}A${CORNER} ${CORNER} 0 0 1 ${LEFT} ${BOTTOM - CORNER}Z`;
/** Antenna and feet grow out of the frame. */
export const ANTENNA = ["M15.9 7.73 10.4 3.6", "M16.1 7.73 21.6 3.6"] as const;
export const FEET = ["M11.8 26.29 9.8 29.2", "M20.2 26.29 22.2 29.2"] as const;

const line = (x1: number, y1: number, x2: number, y2: number, parts = 14): Point[] =>
  Array.from({ length: parts + 1 }, (_, i) => [x1 + (x2 - x1) * i / parts, y1 + (y2 - y1) * i / parts]);
const arc = (cx: number, cy: number, radius: number, from: number, to: number, parts = 18): Point[] =>
  Array.from({ length: parts + 1 }, (_, i) => {
    const angle = (from + (to - from) * i / parts) * Math.PI / 180;
    return [cx + radius * Math.cos(angle), cy + radius * Math.sin(angle)];
  });

/** A stroke as a hand draws it: it wavers across its own direction, the same way every time for the same seed. */
function byHand(points: Point[], seed: number): string {
  let state = seed * 9301 + 49297;
  const random = () => (state = (state * 9301 + 49297) % 233280) / 233280;
  const [first, last] = [points[0]!, points.at(-1)!];
  const sway = .075 * Math.min(1, .3 + Math.hypot(last[0] - first[0], last[1] - first[1]) / 18);
  const slow = (2 + random() * 2.5) * 3.1, quick = (6 + random() * 4) * 3.1;
  const slowStart = random() * 6.3, quickStart = random() * 6.3, off = (random() - .5) * sway * 1.6;
  return points.map(([x, y], i) => {
    const before = points[Math.max(0, i - 1)]!, after = points[Math.min(points.length - 1, i + 1)]!;
    const dx = after[0] - before[0], dy = after[1] - before[1], length = Math.hypot(dx, dy) || 1;
    const at = i / (points.length - 1);
    const across = off + sway * (Math.sin(slow * at + slowStart) + .35 * Math.sin(quick * at + quickStart));
    return `${i ? "L" : "M"}${(x - dy / length * across).toFixed(2)} ${(y + dx / length * across).toFixed(2)}`;
  }).join("");
}

/** The search lines, in the order a hand makes them. `begin` is in seconds after the page opens. */
export const PENCIL: readonly PencilStroke[] = (() => {
  const strokes: { points: Point[]; begin: number; weight: number }[] = [];
  const add = (points: Point[], begin: number, weight: number) => strokes.push({ points, begin, weight });
  // One edge of the frame: four sides that run past the corners, then the corners.
  const box = (outset: number, over: number, weight: number, begin: number) => {
    const x0 = LEFT - outset, x1 = RIGHT + outset, y0 = TOP - outset, y1 = BOTTOM + outset, r = CORNER + outset;
    [line(x0 + r - over, y0, x1 - r + over, y0), line(x1, y0 + r - over, x1, y1 - r + over),
      line(x1 - r + over, y1, x0 + r - over, y1), line(x0, y1 - r + over, x0, y0 + r - over)]
      .forEach((side, i) => add(side, begin + i * .07, weight));
    [arc(x0 + r, y0 + r, r, 172, 278), arc(x1 - r, y0 + r, r, 262, 368), arc(x1 - r, y1 - r, r, -8, 98), arc(x0 + r, y1 - r, r, 82, 188)]
      .forEach((corner, i) => add(corner, begin + .18 + i * .06, weight));
  };
  box(HALF, 3.6, 1, .35);
  box(HALF + .06, 2.2, .7, .62);
  box(-HALF, 2.6, .9, .55);
  box(-HALF + .05, 1.4, .6, .8);
  // An antenna or a foot: its two edges, its round end and its axis.
  const limb = (x1: number, y1: number, x2: number, y2: number, begin: number) => {
    const length = Math.hypot(x2 - x1, y2 - y1), ux = (x2 - x1) / length, uy = (y2 - y1) / length;
    const nx = -uy * HALF, ny = ux * HALF, ex = ux * .8, ey = uy * .8, angle = Math.atan2(uy, ux) * 180 / Math.PI;
    add(line(x1 + nx - ex, y1 + ny - ey, x2 + nx + ex, y2 + ny + ey, 8), begin, .9);
    add(line(x1 - nx - ex, y1 - ny - ey, x2 - nx + ex, y2 - ny + ey, 8), begin + .05, .9);
    add(arc(x2, y2, HALF, angle - 110, angle + 110), begin + .1, .9);
    add(line(x1, y1, x2 + ex, y2 + ey, 6), begin + .02, .5);
  };
  limb(16, 7.8, 10.4, 3.6, .95);
  limb(16, 7.8, 21.6, 3.6, 1);
  limb(12, 26, 9.8, 29.2, 1.05);
  limb(20, 26, 22.2, 29.2, 1.1);
  // Each open eye, twice around.
  add(arc(11.4, 17.5, 1.85, -100, 275), 1.15, 1);
  add(arc(11.45, 17.45, 1.95, 40, 420), 1.25, .7);
  add(arc(20.6, 17.5, 1.85, -80, 295), 1.22, 1);
  add(arc(20.55, 17.45, 1.95, 60, 440), 1.32, .7);
  // The hand works a little faster than the page's guides.
  return strokes.map(({ points, begin, weight }, i) => ({ d: byHand(points, i * 7 + 3), begin: begin / 1.3, weight }));
})();

/** The shading, one zigzag from left to right as a hand hatches. Its turns fall outside the figure. */
export const HATCH = (() => {
  const foot = 31, top = 1.5, lean = (foot - top) * .62;
  let d = "";
  for (let i = 0; i < 74; i++) {
    const x = -8 + i * .6 + Math.sin(i * 12.9) * .12;
    const ends = [`${x.toFixed(2)} ${foot}`, `${(x + lean).toFixed(2)} ${top}`];
    if (i % 2) ends.reverse();
    d += `${i ? "L" : "M"}${ends[0]}L${ends[1]}`;
  }
  return d;
})();

/** The construction lines the figure is measured with: the stroke's edges, the corners' centres and the axes. */
export const GUIDE = {
  columns: [FIGURE.left, LEFT + CORNER, 16, RIGHT - CORNER, FIGURE.right],
  rows: [TOP - HALF, MASCOT.leftEye.cy, BOTTOM + HALF],
  circles: [
    ...[LEFT + CORNER, RIGHT - CORNER].flatMap(x => [TOP + CORNER, BOTTOM - CORNER].map(y => [x, y, CORNER + HALF] as const)),
    [16, FIGURE.socket, frame.height / 2 + HALF] as const,
  ],
  /** The antenna's line, carried on through the frame. */
  diagonals: [[-11, -8.25], [11, -8.25], [8, 6], [-8, 6]] as const,
  marks: [[16, TOP], [16, FIGURE.socket], [MASCOT.leftEye.cx, MASCOT.leftEye.cy], [20.8, MASCOT.rightEye.cy]] as const,
} as const;
