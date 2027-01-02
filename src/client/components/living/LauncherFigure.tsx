import { useId, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent, type RefObject } from "react";
import { replaySvgAnimations } from "../../ui/animation";
import { BrandMark } from "./BrandMark";
import { MASCOT, MASCOT_STROKE } from "./mascot";
import { ANTENNA, FEET, FIGURE, FRAME_FROM_SOCKET, GUIDE, HATCH, PENCIL } from "./launcher-sketch";
import "./launcher-figure.css";

/** This device's channel: not running, on its way, just ready, or running. */
export type LauncherStage = "off" | "starting" | "done" | "ready";

/** Where the page put the figure and the start, in pixels of the hero the drawing covers. */
type Place = {
  width: number; height: number;
  /** Where the upright guides begin: at the page's edge, or below a headline that stands over the figure. */
  top: number;
  /** One of the mascot's 32 units, and the corner of its square. */
  unit: number; x: number; y: number;
  /** Whether the figure stands over the start instead of beside it. */
  above: boolean;
  /** Where the plug goes into the start, and its size against the full one. */
  socket: { x: number; y: number; scale: number };
  /** The end and the foot of the words over the start, which the cable's loop keeps clear of. */
  words: { x: number; y: number };
};

/** The plug beside a full-size start, from the tips of its prongs. Its body is the half circle the start ends without;
    in, the two make the whole capsule. It stands off while it is out and leans closer when the start is reached for. */
const PLUG = { body: 18, back: 60, out: 16, near: 6, in: -18 };
const PLUG_TRAVEL = { "--plug-out": `${PLUG.out}px`, "--plug-near": `${PLUG.near}px`, "--plug-in": `${PLUG.in}px` } as CSSProperties;
/** The start's height the plug is drawn for, and the loop its cable makes there. */
const FULL_START = 84, FULL_LOOP = 48;

function measure(hero: HTMLElement, words: HTMLElement, start: HTMLElement, figure: HTMLElement): Place | undefined {
  const page = hero.getBoundingClientRect(), from = start.getBoundingClientRect(), to = figure.getBoundingClientRect();
  const stand = figure.parentElement!.getBoundingClientRect(), text = words.getBoundingClientRect();
  if (!to.width) return undefined;
  const unit = to.width / 32, above = from.top - page.top > to.bottom - page.top - 3 * unit;
  return { width: page.width, height: page.height, top: above ? stand.top - page.top : 0, unit, x: to.left - page.left, y: to.top - page.top, above,
    words: { x: text.right - page.left, y: text.bottom - page.top },
    socket: { x: from.right - page.left, y: from.top - page.top + from.height / 2, scale: from.height / FULL_START } };
}

/** The start's other half. It is part of the start, so whatever moves the start moves it too; its box begins at the
    start's edge, where what goes in disappears. */
export function LauncherPlug() {
  const width = PLUG.back + PLUG.out;
  return <svg className="lr-launcher-plug" viewBox={`0 ${-FULL_START / 2} ${width} ${FULL_START}`} aria-hidden="true" focusable="false">
    <g style={PLUG_TRAVEL}>
      <path strokeWidth={7} d="M0 -16H18M0 16H18" />
      <path className="is-body" strokeWidth={2.4} d={`M${PLUG.body} -40.8A40.8 40.8 0 0 1 ${PLUG.body} 40.8Z`} />
    </g>
  </svg>;
}

/** The cable from the plug's back, where it is in, to the frame's side: the near side of a figure beside the start, the
    far side of one above it. It begins straight, so the plug slides along it. A page too small to show the plug
    standing off the start goes without. */
function cable({ width, unit, x, y, above, socket, words }: Place): string | undefined {
  const { scale } = socket, endY = y + FIGURE.socket * unit;
  const start = `M${socket.x + (PLUG.body + PLUG.out + 3) * scale} ${socket.y}`, lead = socket.x + (PLUG.out + PLUG.back + 6) * scale;
  if (above) {
    // It hangs from the frame and turns under into the plug: two curves that meet on one straight line, so it bends one
    // way, then the other, without a corner.
    const endX = x + FIGURE.right * unit - 1, drop = socket.y - endY, turn = lead + Math.min(drop * .42, (width - 10 - lead) / .72);
    if (turn < Math.max(lead, endX) + 14) return undefined;
    const hang = endX + Math.min(drop * .28, (turn - endX) * .6), middle = [(turn + hang) / 2, (socket.y + endY) / 2] as const;
    const toward = (px: number, py: number, by: number) => `${(middle[0] + (px - middle[0]) * by).toFixed(1)} ${(middle[1] + (py - middle[1]) * by).toFixed(1)}`;
    return `${start}H${lead}C${turn.toFixed(1)} ${socket.y} ${toward(turn, socket.y, .46)} ${toward(turn, socket.y, 0)}`
      + `C${toward(hang, endY, .5)} ${hang.toFixed(1)} ${endY} ${endX} ${endY}`;
  }
  const endX = x + FIGURE.left * unit + 1, span = endX - lead;
  if (span < 24) return undefined;
  const cx = lead + span * .385, free = Math.min(scale, span / 270);
  const loop = words.x < cx - 60 * free ? free : Math.min(free, (socket.y - words.y) / 104);
  const cy = socket.y - FULL_LOOP * loop;
  const at = (dx: number, dy: number) => `${(cx + dx * loop).toFixed(1)} ${(cy + dy * loop).toFixed(1)}`;
  const out = cx + 43 * loop, rest = endX - out;
  return `${start}H${lead}C${lead + (cx - 47 * loop - lead) * .39} ${socket.y} ${at(-47, 105)} ${at(17, 57)}`
    + `C${at(65, 19)} ${at(47, -55)} ${at(-1, -51)}C${at(-53, -47)} ${at(-47, 51)} ${at(43, 51)}`
    + `C${(out + rest * .47).toFixed(1)} ${(cy + 51 * loop).toFixed(1)} ${(endX - rest * .635).toFixed(1)} ${endY} ${endX} ${endY}`;
}

/** The frame is symmetrical, so turning it over moves only the point it is drawn from to its other side. */
const TURNED = "matrix(-1 0 0 1 32 0)";

/** The mascot's strokes, each in the class that says when it is drawn. */
function Limbs({ turned }: { turned: boolean }) {
  return <>
    <path className="is-frame" pathLength={1} transform={turned ? TURNED : undefined} d={FRAME_FROM_SOCKET} />
    {ANTENNA.map(d => <path key={d} className="is-antenna" pathLength={1} d={d} />)}
    {FEET.map(d => <path key={d} className="is-feet" pathLength={1} d={d} />)}
  </>;
}

/**
 * Piika as the launcher draws it. Opening the page makes the construction drawing, up to the last step. Reaching for the
 * start shades it. The start plugs it in, and the current inks it while the channel is prepared; a wink says it is ready.
 * One SVG lies over the hero and is drawn again only when the page moves it: every movement is a CSS animation that the
 * stage sets off, and none runs while the page is at rest.
 */
export function LauncherFigure({ stage, start, words }: {
  stage: LauncherStage;
  /** The start's place in the hero and the words over it. Both stand before the figure, so they are there to be measured. */
  start: RefObject<HTMLElement | null>;
  words: RefObject<HTMLElement | null>;
}) {
  const figure = useRef<HTMLDivElement>(null), sketch = useRef<SVGGElement>(null);
  const [place, setPlace] = useState<Place>();
  // A running channel is drawn whole when the page opens, and again when the pointer reaches it.
  const [gesture, setGesture] = useState(stage === "ready");
  if (gesture && stage !== "ready") setGesture(false);
  const maskId = useId();
  useLayoutEffect(() => {
    const from = start.current, to = figure.current, text = words.current, hero = from?.parentElement, view = from?.ownerDocument.defaultView;
    if (!from || !to || !text || !hero || !view) return;
    const update = () => setPlace(previous => {
      const next = measure(hero, text, from, to);
      return JSON.stringify(next) === JSON.stringify(previous) ? previous : next;
    });
    update();
    const observer = new view.ResizeObserver(update);
    for (const part of [hero, text, from, to]) observer.observe(part);
    return () => observer.disconnect();
  }, [start, words]);
  function drawAgain(event: PointerEvent) {
    if (event.pointerType === "touch") return;
    if (stage === "off" && sketch.current) replaySvgAnimations(sketch.current);
    else if (stage === "ready") setGesture(true);
  }
  return <>
    {place && <LauncherDrawing place={place} maskId={maskId} sketch={sketch} />}
    <div className="lr-launcher-stand" aria-hidden="true">
      <div ref={figure} className="lr-launcher-figure" data-turned={place?.above || undefined} onPointerEnter={drawAgain}>
        <BrandMark size={32} motion={gesture ? "once" : "static"} />
      </div>
    </div>
  </>;
}

function LauncherDrawing({ place, maskId, sketch }: { place: Place; maskId: string; sketch: RefObject<SVGGElement | null> }) {
  const { width, height, top, unit, x, y, above, socket } = place;
  // Lines keep a drawn weight: thinner on a small figure, never below what a screen shows evenly.
  const outline = Math.min(2.3, Math.max(1.5, unit * .096)) / unit, pencil = Math.min(1.7, Math.max(1.1, unit * .071)) / unit;
  const floor = Math.round(y + FIGURE.foot * unit) - .5;
  const column = (n: number) => Math.round(x + n * unit) + .5, row = (n: number) => Math.round(y + n * unit) + .5;
  const first = column(FIGURE.left);
  const cord = cable(place);
  const hollow = MASCOT_STROKE - 2 * outline;
  const piika = `translate(${x} ${y}) scale(${unit})`;
  return <svg className="lr-launcher-drawing" width={width} height={height} viewBox={`0 0 ${width} ${height}`}
    fill="none" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    <path className="lr-launcher-floor" d={`M0 ${floor}H${width}`} />
    <g className="lr-launcher-guides">
      {GUIDE.columns.map((n, i) => <path key={n} className="is-column" style={{ animationDelay: `${i * 50}ms`, transformOrigin: `0 ${top}px` }}
        strokeDasharray={i % 2 ? "7 6" : undefined} d={`M${column(n)} ${top}V${floor}`} />)}
      {/* Each row starts a little further out than the one above, as rulings do. */}
      {GUIDE.rows.map((n, i) => {
        const from = Math.max(0, first - 2.5 * unit * i);
        return <path key={n} className="is-row" style={{ animationDelay: `${i * 60}ms`, transformOrigin: `${from}px 0` }} d={`M${from} ${row(n)}H${width}`} />;
      })}
      {GUIDE.circles.map(([cx, cy, r], i) => <circle key={i} className="is-round" pathLength={1} style={{ animationDelay: `${200 + i * 50}ms` }}
        cx={x + cx * unit} cy={y + cy * unit} r={r * unit} />)}
      {GUIDE.diagonals.map(([dx, dy], i) => <path key={i} className="is-diagonal" pathLength={1}
        d={`M${x + 16 * unit} ${y + MASCOT.frame.y * unit}l${dx * unit} ${dy * unit}`} />)}
      {GUIDE.marks.map(([cx, cy], i) => <path key={i} className="is-mark" d={`M${column(cx) - 4.5} ${row(cy)}h9m-4.5 -4.5v9`} />)}
    </g>
    {cord && <g className="lr-launcher-cable" strokeWidth={Math.max(2, 3 * socket.scale)}>
      <path className="is-cord" pathLength={1} d={cord} />
      <path className="is-lit" pathLength={1} d={cord} />
      <path className="is-pulse" pathLength={1} d={cord} strokeWidth={Math.max(5, 7 * socket.scale)} />
    </g>}
    <g ref={sketch} className="lr-launcher-sketch" transform={piika}>
      <mask id={maskId} maskUnits="userSpaceOnUse" x={0} y={0} width={32} height={32}>
        <g className="lr-launcher-line" stroke="#fff" strokeWidth={hollow}><Limbs turned={above} /></g>
      </mask>
      <g className="lr-launcher-pencil">
        {PENCIL.map(({ d, begin, weight }) => <path key={d} pathLength={1} d={d} strokeWidth={weight * pencil} strokeOpacity={.35 + .4 * weight}
          style={{ animationDelay: `${Math.round(begin * 1000)}ms` }} />)}
      </g>
      {/* The outline is the mascot's own stroke with paper laid inside it. */}
      <g className="lr-launcher-line is-edge" strokeWidth={MASCOT_STROKE}><Limbs turned={above} /></g>
      <g className="lr-launcher-line is-paper" strokeWidth={hollow}><Limbs turned={above} /></g>
      <path className="lr-launcher-hatch" pathLength={1} mask={`url(#${maskId})`} strokeWidth={pencil * .88} d={HATCH} />
      <g className="lr-launcher-eyes" strokeWidth={MASCOT_STROKE - outline}>
        {[MASCOT.leftEye, MASCOT.rightEye].map(eye => <circle key={eye.cx} {...eye} r={eye.r - outline / 2} strokeWidth={outline} />)}
      </g>
    </g>
    <path className="lr-launcher-current" pathLength={1} transform={above ? `${piika} ${TURNED}` : piika} strokeWidth={MASCOT_STROKE} d={FRAME_FROM_SOCKET} />
  </svg>;
}
