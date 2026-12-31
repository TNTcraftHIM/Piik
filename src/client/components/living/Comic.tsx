// Single-stage looping pictorial state scenes on a compact 180x108 (5:3)
// postcard stage: varied living-room compositions, grounded contact shadows,
// anticipation/squash-and-stretch character motion, and continuous subject life
// that keeps settled verdicts legible.
// Each scene uses vls- prefixed keyframes; shared presentation owns tone,
// duration and repetition; reduced motion pins every scene to an explicit
// informative static pose. SSR-safe: pure static markup, no hooks.

import { memo, type CSSProperties, type ReactNode } from "react";
import { MASCOT } from "./BrandMark";
import { PersonShape } from "./Pawn";
import { comicStyle, getComicPresentation, type ComicMotion, type ComicTone } from "./comic-presentation";
import type { ComicKind, ComicTheme } from "../../ui/visual-kinds";

export type { ComicKind, ComicTheme };

/* ------------------------------------------------------------------ *
 * Cast + idiom helpers. Keep animated transform classes on an outer
 * wrapper so CSS motion cannot replace an inner positioning transform.
 * ------------------------------------------------------------------ */

/* Control hints reuse these scene objects and stable identity colours. */
export const YOU = "var(--you)";
export const LIVE = "var(--live)";
export const WARN = "var(--warn)";
export const DANGER = "var(--danger)";
export const INK_STAGE = "#dfe8f2";
export const MINT = "#9de8bf";
export const SKY = "#7ea4f5";
export const LINE = "#8ea3b8";
export const FAINT = "#7789a8";
export const TV_BODY = "#22303e";
export const TV_EDGE = "#57697f";
export const TV_SCREEN = "#16233c";
export const STAR_GOLD = "#efb23f";
export const COUCH = "var(--couch)";

export const r2 = (n: number) => Math.round(n * 100) / 100;

/** Soft 5:3 postcard stage (172x100 inside 180x108): avoids heavy double-boxed chrome while keeping semantic tone clear. */
export function Frame({ theme }: { theme: ComicTheme }) {
  const paper = theme === "paper";
  return (
    <rect
      x={4}
      y={4}
      width={172}
      height={100}
      rx={14}
      fill={paper ? "var(--wall)" : "#0d1526"}
      stroke="var(--comic-tone)"
      strokeWidth={paper ? 1.5 : 2}
    />
  );
}

/** Floor/horizon line characters stand on. */
export function Floor() {
  return (
    <path
      d="M18 88 H162"
      stroke="#48597a"
      strokeWidth={1.8}
      strokeLinecap="round"
      opacity={0.42}
    />
  );
}

/** Soft elliptical contact shadow under characters and hero props; shrinks when they hop. */
export function Shadow({
  cx,
  cy = 89,
  rx = 12,
  theme = "paper",
  className,
}: {
  cx: number;
  cy?: number;
  rx?: number;
  theme?: ComicTheme;
  className?: string;
}) {
  return (
    <ellipse
      cx={cx}
      cy={cy}
      rx={rx}
      ry={2.4}
      fill="#091120"
      opacity={theme === "stage" ? 0.42 : 0.11}
      className={className}
    />
  );
}

/** Mini participant, feet centered on (x, yb); s is the head diameter. */
export function Pawn({
  x,
  yb,
  s,
  color = YOU,
  eyes = false,
  host,
  gaze,
  eyeClassName,
  className,
}: {
  x: number;
  yb: number;
  s: number;
  color?: string;
  eyes?: boolean | "closed";
  host?: boolean;
  gaze?: number;
  eyeClassName?: string;
  className?: string;
}) {
  const scale = s / 16;
  const inner = <g transform={`translate(${r2(x - 24 * scale)} ${r2(yb - 50 * scale)}) scale(${scale})`} fill={color}
    style={{ "--comic-blink-delay": `${Math.round(x * .8)}ms` } as CSSProperties}>
    <PersonShape eyes={eyes} gaze={gaze} eyeClassName={eyeClassName} host={host} />
  </g>;
  return className ? <g className={className}>{inner}</g> : inner;
}

/** Shared or watched media: the same TV silhouette in every scene. */
export function MiniTv({ x, y, w, h }: { x: number; y: number; w: number; h: number }) {
  const antenna = Math.min(5, h * 0.16);
  const foot = Math.min(4, h * 0.12);
  return (
    <>
      <path
        d={`M${r2(x + w * 0.38)} ${r2(y - antenna)} L${r2(x + w * 0.5)} ${y} L${r2(x + w * 0.62)} ${r2(y - antenna)} M${r2(x + w * 0.25)} ${y + h} l${-foot} ${foot} M${r2(x + w * 0.75)} ${y + h} l${foot} ${foot}`}
        fill="none"
        stroke={TV_EDGE}
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <rect
        x={x}
        y={y}
        width={w}
        height={h}
        rx={Math.min(8, h * 0.2)}
        fill={TV_BODY}
        stroke={TV_EDGE}
        strokeWidth={2}
      />
      <rect
        x={r2(x + w * 0.07)}
        y={r2(y + h * 0.11)}
        width={r2(w * 0.86)}
        height={r2(h * 0.66)}
        rx={Math.min(4, h * 0.1)}
        fill={TV_SCREEN}
      />
    </>
  );
}

/** Browser UI, not the media itself; children use the scene's coordinates. */
export function BrowserWindow({ x, y, w, h, children }: {
  x: number; y: number; w: number; h: number; children?: ReactNode;
}) {
  const bar = Math.min(10, h * 0.2);
  return <>
    <rect x={x} y={y} width={w} height={h} rx={7} fill="var(--paper)" stroke="var(--ink)" strokeWidth={1.8} />
    <path d={`M${x} ${y + bar} H${x + w}`} stroke="var(--line)" strokeWidth={1.5} />
    <g fill={FAINT}>
      <circle cx={x + 6} cy={y + bar / 2} r={1.2} />
      <circle cx={x + 11} cy={y + bar / 2} r={1.2} />
      <rect x={x + w * 0.28} y={y + bar / 2 - 1} width={w * 0.44} height={2} rx={1} />
    </g>
    {children}
  </>;
}

/** Piik App in a scene: the mascot of its own button, feet centered on (x, yb). `away` leaves only its empty place. */
export function Piika({ x, yb, s, away = false, className, eyeClassName, winkClassName }: {
  x: number; yb: number; s: number; away?: boolean; className?: string; eyeClassName?: string; winkClassName?: string;
}) {
  const scale = s / 32;
  const stroke = away ? FAINT : "var(--ink)";
  const inner = <g transform={`translate(${r2(x - 16 * scale)} ${r2(yb - 30.2 * scale)}) scale(${r2(scale)})`}
    fill="none" stroke={stroke} strokeWidth={away ? 1.6 : 2.2} strokeLinecap="round" strokeLinejoin="round" strokeDasharray={away ? "2.6 2.8" : undefined}>
    <path d={MASCOT.antenna} />
    <path d={MASCOT.feet} />
    <rect {...MASCOT.frame} fill="var(--paper)" fillOpacity={away ? 0.45 : 1} />
    <g fill={stroke} stroke="none" className={eyeClassName} opacity={away ? 0 : undefined}>
      <circle {...MASCOT.leftEye} />
      {!winkClassName && <circle {...MASCOT.rightEye} />}
    </g>
    {winkClassName && <>
      <circle {...MASCOT.rightEye} fill={stroke} stroke="none" className={`${winkClassName}-open`} />
      <path d={MASCOT.wink} className={winkClassName} opacity={0} />
    </>}
  </g>;
  return className ? <g className={className}>{inner}</g> : inner;
}

/** The shared picture on its way: a small dark screen with a play mark, centered on (cx, cy). */
export function PictureCard({ cx, cy, w, h, className }: { cx: number; cy: number; w: number; h: number; className?: string }) {
  const arm = h * 0.24;
  return <g className={className}>
    <rect x={cx - w / 2} y={cy - h / 2} width={w} height={h} rx={Math.min(4.5, h * 0.2)} fill={TV_SCREEN} stroke={TV_EDGE} strokeWidth={1.6} />
    <path d={`M${r2(cx - arm * 0.8)} ${r2(cy - arm)} l${r2(arm * 1.9)} ${r2(arm)} l${r2(-arm * 1.9)} ${r2(arm)} Z`} fill={MINT} />
  </g>;
}

/** An open question beside whoever is looking. */
export function QuestionBubble({ cx, cy, className }: { cx: number; cy: number; className?: string }) {
  return <g className={className}>
    <circle cx={cx} cy={cy} r={10.5} fill="var(--paper)" stroke={WARN} strokeWidth={2.2} />
    <g transform={`translate(${cx} ${cy})`}>
      <path d="M-2.8-2.8a3 3 0 0 1 5.6.6c0 1.9-2.6 2.3-2.6 4" fill="none" stroke={WARN} strokeWidth={2.1} strokeLinecap="round" />
      <circle cx={0.2} cy={5.6} r={1.25} fill={WARN} />
    </g>
  </g>;
}

/** Crescent moon (host not live / room asleep). Static; safe to transform. */
export function Moon({
  x,
  y,
  k = 1,
}: {
  x: number;
  y: number;
  k?: number;
}) {
  return (
    <g transform={`translate(${r2(x)} ${r2(y)}) scale(${k})`}>
      <path
        d="M0 -8.5A8.5 8.5 0 1 0 0 8.5A6.2 8.5 0 0 1 0 -8.5Z"
        fill={STAR_GOLD}
      />
    </g>
  );
}

/** SFU relay server box; two slot lines light --live as the dot passes. */
export function ServerBox({
  x,
  y,
  w = 28,
  h = 18,
  slotsClass,
}: {
  x: number;
  y: number;
  w?: number;
  h?: number;
  slotsClass?: string;
}) {
  const inset = w * 0.17;
  const slots = (
    <>
      <path d={`M${r2(x + inset)} ${r2(y + h * 0.31)}h${r2(w - inset * 2)}`} />
      <path d={`M${r2(x + inset)} ${r2(y + h * 0.63)}h${r2(w - inset * 2)}`} />
    </>
  );
  return (
    <>
      <rect
        x={x}
        y={y}
        width={w}
        height={h}
        rx={4}
        fill="#0d1526"
        stroke={LINE}
        strokeWidth={2}
      />
      <g className={slotsClass} stroke={LIVE} strokeWidth={2} strokeLinecap="round">
        {slots}
      </g>
    </>
  );
}

/** Tiny spark at a route break: three rays. */
export function Spark({ x, y, className }: { x: number; y: number; className?: string }) {
  return (
    <g
      className={className}
      stroke={STAR_GOLD}
      strokeWidth={2}
      strokeLinecap="round"
      fill="none"
    >
      <path d={`M${x} ${y - 6}v-5 M${x - 10} ${y - 2}l-4 -3 M${x + 10} ${y - 2}l4 -3`} />
    </g>
  );
}

/** Four-point kirakira star; the containing scene owns its motion. */
export function Star({
  x,
  y,
  r = 6,
  className,
  baseOpacity,
}: {
  x: number;
  y: number;
  r?: number;
  className?: string;
  baseOpacity?: number;
}) {
  const a = r / 3;
  const d = `M${x} ${y - r} l${a} ${r - a} ${r - a} ${a} -${r - a} ${a} -${a} ${r - a} -${a} -${r - a} -${r - a} -${a} ${r - a} -${a} Z`;
  return <path className={className} opacity={baseOpacity} d={d} fill={STAR_GOLD} />;
}

/** Unavailable verdict mark; keep it readable while the subject moves. */
export function RedX({
  cx,
  cy,
  arm = 6,
}: {
  cx: number;
  cy: number;
  arm?: number;
}) {
  return (
    <path
      d={`M${cx - arm} ${cy - arm} L${cx + arm} ${cy + arm} M${cx + arm} ${cy - arm} L${cx - arm} ${cy + arm}`}
      stroke={`var(--comic-tone, ${DANGER})`}
      strokeWidth={3}
      strokeLinecap="round"
      fill="none"
    />
  );
}

/** Power plug, prongs pointing down, cord trailing up-right. */
export function Plug({ x, y, className }: { x: number; y: number; className?: string }) {
  const inner = (
    <>
      <path
        d={`M${x} ${y} c0-7 5-9 10-11`}
        stroke={TV_EDGE}
        strokeWidth={2.4}
        fill="none"
        strokeLinecap="round"
      />
      <rect x={x - 12} y={y} width={24} height={13} rx={4} fill={TV_BODY} stroke={TV_EDGE} strokeWidth={2} />
      <path
        d={`M${x - 4} ${y + 13}v5 M${x + 4} ${y + 13}v5`}
        stroke={LINE}
        strokeWidth={2.4}
        strokeLinecap="round"
      />
    </>
  );
  return className ? <g className={className}>{inner}</g> : inner;
}

/** Wall socket the plug seats into. */
export function Socket({ x, y }: { x: number; y: number }) {
  return (
    <>
      <rect x={x} y={y} width={18} height={14} rx={3} fill={TV_BODY} stroke={TV_EDGE} strokeWidth={2} />
      <path
        d={`M${x + 5.5} ${y + 4.5}v5 M${x + 12.5} ${y + 4.5}v5`}
        stroke="#101a2c"
        strokeWidth={2}
        strokeLinecap="round"
      />
    </>
  );
}

/** TV-static speckles; positions hand-scattered inside the given screen. */
export function Static({
  pts,
  cls,
}: {
  pts: ReadonlyArray<readonly [number, number]>;
  cls: string;
}) {
  return (
    <g className={cls} fill="#7d92a8">
      {pts.map(([px, py], i) => (
        <rect key={i} x={px} y={py} width={2.5} height={2.5} rx={0.5} />
      ))}
    </g>
  );
}

/** Hold operation results in settled scenes; decorative subject motion may opt
 * out. System and preview reduced motion always use the explicit final pose. */
export function rmBlock(kills: string[], pins: Array<readonly [string, string]>, holdOnStill = true): string {
  const rules = [...kills.map((c) => [`.${c}`, "animation:none"] as const), ...pins];
  const block = (scope: string) => rules.map(([selectors, styles]) =>
    `${selectors.split(",").map((selector) => scope + selector.trim()).join(",")}{${styles}}`,
  ).join("");
  return `${holdOnStill ? block('svg[data-comic-motion="still"] ') : ""}${block('html[data-reduced-motion] ')}@media (prefers-reduced-motion:reduce){${block("")}}`;
}

/* ------------------------------ 5:3 postcard scenes ------------------------------ */

/** connecting-p2p: eager Pawn launches twin glowing beads across an arched direct bridge, waking the TV. */
function SceneConnectingP2p({ theme }: { theme: ComicTheme }) {
  return (
    <>
      <style>{`
.vls-cn-pawn{transform-box:fill-box;transform-origin:50% 100%;animation:vlsCnPawn var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-cn-eyes{transform-box:fill-box;transform-origin:center;animation:vlsCnBlink var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-cn-line{animation:vlsCnMarch var(--comic-duration,3.2s) linear var(--comic-repeat,1) both}
.vls-cn-dot1{transform-box:fill-box;transform-origin:center;animation:vlsCnDot var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-cn-dot2{transform-box:fill-box;transform-origin:center;animation:vlsCnDot var(--comic-duration,3.2s) ease-in-out -.85s var(--comic-repeat,1) both}
.vls-cn-tv{transform-box:fill-box;transform-origin:50% 90%;animation:vlsCnTv var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-cn-warm{animation:vlsCnWarm var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-cn-led{animation:vlsCnLed var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
@keyframes vlsCnPawn{0%,100%{transform:none}18%{transform:scale(1.04,.96) rotate(4deg)}34%{transform:translateY(-2px) rotate(2deg)}60%{transform:none}}
@keyframes vlsCnBlink{0%,66%,74%,100%{transform:scaleY(1)}70%{transform:scaleY(.1)}}
@keyframes vlsCnMarch{to{stroke-dashoffset:-18}}
@keyframes vlsCnDot{0%{transform:translate(0,0) scale(.6);opacity:0}12%{opacity:1;transform:translate(10px,-8px) scale(1.05)}40%{transform:translate(32px,-12px) scale(1);opacity:1}68%{transform:translate(56px,-2px) scale(.9);opacity:1}80%,100%{transform:translate(58px,-2px) scale(.5);opacity:0}}
@keyframes vlsCnTv{0%,56%,100%{transform:none}66%{transform:scale(1.03,.97)}74%{transform:scale(.99,1.02)}}
@keyframes vlsCnWarm{0%,48%,100%{opacity:.08}66%{opacity:.34}78%{opacity:.18}}
@keyframes vlsCnLed{0%,100%{opacity:1}50%{opacity:.3}}
${rmBlock(
  ["vls-cn-pawn", "vls-cn-eyes", "vls-cn-line", "vls-cn-dot1", "vls-cn-dot2", "vls-cn-tv", "vls-cn-warm", "vls-cn-led"],
  [
    [".vls-cn-pawn,.vls-cn-eyes,.vls-cn-tv", "transform:none"],
    [".vls-cn-dot1", "opacity:1;transform:translate(28px,-11px)"],
    [".vls-cn-dot2", "opacity:0"],
    [".vls-cn-warm", "opacity:.24"],
    [".vls-cn-led", "opacity:1"],
  ],
)}
`}</style>
      <Frame theme={theme} />
      <Floor />
      <Shadow cx={34} theme={theme} rx={12} />
      <Shadow cx={136} theme={theme} rx={22} />
      <Pawn x={34} yb={88} s={15} eyes gaze={2} eyeClassName="vls-cn-eyes" className="vls-cn-pawn" />
      <path
        className="vls-cn-line"
        d="M52 62 Q80 42 108 58"
        stroke={LINE}
        strokeWidth={2.4}
        strokeLinecap="round"
        fill="none"
        strokeDasharray="4 5"
      />
      <circle className="vls-cn-dot1" cx={52} cy={62} r={4} fill={MINT} />
      <circle className="vls-cn-dot2" cx={52} cy={62} r={3.2} fill={SKY} />
      <g className="vls-cn-tv">
        <MiniTv x={109} y={38} w={54} h={36} />
        <rect className="vls-cn-warm" x={114} y={43} width={44} height={22} rx={3.5} fill={SKY} opacity={0.1} />
        <circle className="vls-cn-led" cx={136} cy={80} r={3} fill="var(--comic-tone, #4a84f2)" />
      </g>
    </>
  );
}

/** connecting-friend: the sharer tosses a bead to the friend in the middle, who catches it and hops it on to the TV. */
function SceneConnectingFriend({ theme }: { theme: ComicTheme }) {
  return (
    <>
      <style>{`
.vls-cf-from{transform-box:fill-box;transform-origin:50% 100%;animation:vlsCfFrom var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-cf-friend{transform-box:fill-box;transform-origin:50% 100%;animation:vlsCfFriend var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-cf-shadow{transform-box:fill-box;transform-origin:center;animation:vlsCfShadow var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-cf-eyes{transform-box:fill-box;transform-origin:center;animation:vlsCfBlink var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-cf-line{animation:vlsCfMarch var(--comic-duration,3.2s) linear var(--comic-repeat,1) both}
.vls-cf-dot{transform-box:fill-box;transform-origin:center;animation:vlsCfDot var(--comic-duration,3.2s) linear var(--comic-repeat,1) both}
.vls-cf-tv{transform-box:fill-box;transform-origin:50% 90%;animation:vlsCfTv var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-cf-warm{animation:vlsCfWarm var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-cf-led{animation:vlsCfLed var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
@keyframes vlsCfFrom{0%,22%,100%{transform:none}5%{transform:scale(1.07,.92)}12%{transform:translateY(-3px) scale(.96,1.05) rotate(5deg)}}
@keyframes vlsCfFriend{0%,30%,66%,100%{transform:none}37%{transform:scale(1.1,.88)}47%{transform:translateY(-8px) scale(.94,1.08) rotate(5deg)}58%{transform:translateY(.5px) scale(1.05,.94)}}
@keyframes vlsCfShadow{0%,30%,66%,100%{transform:none}47%{transform:scaleX(.62)}}
@keyframes vlsCfBlink{0%,80%,88%,100%{transform:scaleY(1)}84%{transform:scaleY(.1)}}
@keyframes vlsCfMarch{to{stroke-dashoffset:-18}}
@keyframes vlsCfDot{0%,6%{transform:translate(0,4px) scale(.5);opacity:0}11%{transform:translate(4px,-7px) scale(1);opacity:1}18%{transform:translate(18px,-23px)}25%{transform:translate(32px,-29px)}32%{transform:translate(43px,-26px)}37%{transform:translate(46px,-20px) scale(1.12,.86)}47%{transform:translate(47px,-33px)}54%{transform:translate(64px,-36px)}62%{transform:translate(82px,-26px)}69%{transform:translate(96px,-9px) scale(.95);opacity:1}76%,100%{transform:translate(99px,-6px) scale(.4);opacity:0}}
@keyframes vlsCfTv{0%,66%,86%,100%{transform:none}72%{transform:scale(1.04,.96)}79%{transform:scale(.98,1.03)}}
@keyframes vlsCfWarm{0%,64%,100%{opacity:.08}74%{opacity:.4}88%{opacity:.2}}
@keyframes vlsCfLed{0%,100%{opacity:1}50%{opacity:.3}}
${rmBlock(
  ["vls-cf-from", "vls-cf-friend", "vls-cf-shadow", "vls-cf-eyes", "vls-cf-line", "vls-cf-dot", "vls-cf-tv", "vls-cf-warm", "vls-cf-led"],
  [
    [".vls-cf-from,.vls-cf-friend,.vls-cf-shadow,.vls-cf-eyes,.vls-cf-tv", "transform:none"],
    [".vls-cf-dot", "opacity:1;transform:translate(47px,-27px)"],
    [".vls-cf-warm", "opacity:.24"],
    [".vls-cf-led", "opacity:1"],
  ],
)}
`}</style>
      <Frame theme={theme} />
      <Floor />
      <Shadow cx={27} theme={theme} rx={10} />
      <Shadow cx={83} theme={theme} rx={12} className="vls-cf-shadow" />
      <Shadow cx={143} theme={theme} rx={19} />
      <g stroke={LINE} strokeWidth={2.3} strokeLinecap="round" fill="none" strokeDasharray="4 5">
        <path className="vls-cf-line" d="M37 56 Q56 28 74 38" />
        <path className="vls-cf-line" d="M93 38 Q112 24 129 41" />
      </g>
      <Pawn x={27} yb={88} s={13} eyes gaze={2} eyeClassName="vls-cf-eyes" className="vls-cf-from" />
      <Pawn x={83} yb={88} s={15} color={SKY} eyes gaze={1} eyeClassName="vls-cf-eyes" className="vls-cf-friend" />
      <g className="vls-cf-tv">
        <MiniTv x={119} y={44} w={48} h={32} />
        <rect className="vls-cf-warm" x={123.5} y={48.5} width={39} height={19} rx={3} fill={SKY} opacity={0.1} />
        <circle className="vls-cf-led" cx={143} cy={82} r={2.8} fill="var(--comic-tone, #4a84f2)" />
      </g>
      <circle className="vls-cf-dot" cx={36} cy={62} r={4.8} fill={MINT} />
    </>
  );
}

/** connecting-sfu: elevated relay tower bounces glowing signal up from Pawn and down into warming TV. */
function SceneConnectingSfu({ theme }: { theme: ComicTheme }) {
  return (
    <>
      <style>{`
.vls-cs-pawn{transform-box:fill-box;transform-origin:50% 100%;animation:vlsCsPawn var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-cs-eyes{transform-box:fill-box;transform-origin:center;animation:vlsCsBlink var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-cs-line{animation:vlsCsMarch var(--comic-duration,3.2s) linear var(--comic-repeat,1) both}
.vls-cs-dot{transform-box:fill-box;transform-origin:center;animation:vlsCsDot var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-cs-hub{transform-box:fill-box;transform-origin:center;animation:vlsCsHub var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-cs-slots{animation:vlsCsSlots var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-cs-warm{animation:vlsCsWarm var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-cs-led{animation:vlsCsLed var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
@keyframes vlsCsPawn{0%,100%{transform:none}14%{transform:rotate(-4deg) translateY(-1px)}30%{transform:none}}
@keyframes vlsCsBlink{0%,70%,78%,100%{transform:scaleY(1)}74%{transform:scaleY(.1)}}
@keyframes vlsCsMarch{to{stroke-dashoffset:-16}}
@keyframes vlsCsDot{0%{transform:translate(0,0) scale(.6);opacity:0}10%{opacity:1;transform:translate(6px,-10px) scale(1)}34%{transform:translate(36px,-38px) scale(1.05);opacity:1}48%{transform:translate(50px,-38px) scale(.95);opacity:1}72%{transform:translate(72px,-8px) scale(1);opacity:1}84%,100%{transform:translate(74px,-6px) scale(.5);opacity:0}}
@keyframes vlsCsHub{0%,30%,54%,100%{transform:none}40%{transform:scale(1.07,.95) translateY(-1px)}}
@keyframes vlsCsSlots{0%,28%{opacity:.25}36%,64%{opacity:1}76%,100%{opacity:.25}}
@keyframes vlsCsWarm{0%,56%,100%{opacity:.08}72%{opacity:.34}84%{opacity:.16}}
@keyframes vlsCsLed{0%,100%{opacity:1}50%{opacity:.3}}
${rmBlock(
  ["vls-cs-pawn", "vls-cs-eyes", "vls-cs-line", "vls-cs-dot", "vls-cs-hub", "vls-cs-slots", "vls-cs-warm", "vls-cs-led"],
  [
    [".vls-cs-pawn,.vls-cs-eyes,.vls-cs-hub", "transform:none"],
    [".vls-cs-dot", "opacity:0"],
    [".vls-cs-slots", "opacity:1"],
    [".vls-cs-warm", "opacity:.24"],
    [".vls-cs-led", "opacity:1"],
  ],
)}
`}</style>
      <Frame theme={theme} />
      <Floor />
      <Shadow cx={30} theme={theme} rx={11} />
      <Shadow cx={140} theme={theme} rx={20} />
      <Pawn x={30} yb={88} s={14} eyes gaze={2} eyeClassName="vls-cs-eyes" className="vls-cs-pawn" />
      <g stroke={LINE} strokeWidth={2.3} strokeLinecap="round" fill="none" strokeDasharray="4 4">
        <path className="vls-cs-line" d="M44 64 Q54 28 72 26" />
        <path className="vls-cs-line" d="M110 26 Q124 30 128 46" />
      </g>
      <g className="vls-cs-hub">
        <ServerBox x={72} y={14} w={36} h={22} slotsClass="vls-cs-slots" />
      </g>
      <circle className="vls-cs-dot" cx={45} cy={64} r={4} fill={MINT} />
      <MiniTv x={114} y={44} w={50} h={32} />
      <rect className="vls-cs-warm" x={119} y={49} width={40} height={19} rx={3} fill={SKY} opacity={0.1} />
      <circle className="vls-cs-led" cx={139} cy={82} r={2.8} fill="var(--comic-tone, #4a84f2)" />
    </>
  );
}

/** signal-connecting: Pawn launches a banking paper-plane postcard into a welcoming channel hub. */
function SceneSignalConnecting({ theme }: { theme: ComicTheme }) {
  const color = "var(--comic-tone, var(--ink))";
  return (
    <>
      <style>{`
.vls-sc-pawn{transform-box:fill-box;transform-origin:50% 100%;animation:vlsScPawn var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-sc-eyes{transform-box:fill-box;transform-origin:center;animation:vlsScBlink var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-sc-plane{transform-box:fill-box;transform-origin:center;animation:vlsScPlane var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-sc-ring{transform-box:fill-box;transform-origin:center;animation:vlsScRing var(--comic-duration,3.2s) ease-out var(--comic-repeat,1) both}
@keyframes vlsScPawn{0%,100%{transform:none}10%{transform:scale(1.06,.93)}22%{transform:translateY(-4px) scale(.96,1.05) rotate(5deg)}34%{transform:none}}
@keyframes vlsScBlink{0%,64%,72%,100%{transform:scaleY(1)}68%{transform:scaleY(.1)}}
@keyframes vlsScPlane{0%{transform:translate(0,4px) rotate(-18deg) scale(.8);opacity:0}8%{opacity:1;transform:translate(10px,-14px) rotate(-15deg) scale(1)}46%{transform:translate(40px,-22px) rotate(5deg) scale(1.06);opacity:1}82%{transform:translate(66px,-4px) rotate(18deg) scale(.92);opacity:1}94%,100%{transform:translate(70px,0) rotate(22deg) scale(.6);opacity:0}}
@keyframes vlsScRing{0%,54%{opacity:0;transform:scale(.5)}66%{opacity:.85;transform:scale(1.1)}86%,100%{opacity:0;transform:scale(1.55)}}
${rmBlock(
  ["vls-sc-pawn", "vls-sc-eyes", "vls-sc-plane", "vls-sc-ring"],
  [
    [".vls-sc-pawn,.vls-sc-eyes", "transform:none"],
    [".vls-sc-plane", "opacity:1;transform:translate(36px,-20px) rotate(4deg)"],
    [".vls-sc-ring", "opacity:.55;transform:none"],
  ],
)}
`}</style>
      <Frame theme={theme} />
      <Floor />
      <Shadow cx={34} theme={theme} rx={12} />
      <Shadow cx={142} theme={theme} rx={17} />
      <Pawn x={34} yb={88} s={15} eyes gaze={2} eyeClassName="vls-sc-eyes" className="vls-sc-pawn" />
      <path d="M52 58 Q88 20 124 52" stroke={color} strokeWidth={2} strokeDasharray="3.5 4.5" strokeLinecap="round" fill="none" opacity={0.55} />
      <g className="vls-sc-plane">
        <path d="M50 56 L70 48 L60 62 L57 57 Z" fill="var(--paper)" stroke={color} strokeWidth={2} strokeLinejoin="round" />
        <path d="M57 57 L70 48" stroke={color} strokeWidth={1.5} strokeLinecap="round" />
      </g>
      <g className="vls-sc-ring" fill="none" stroke={color} strokeWidth={2} strokeLinecap="round" opacity={0}>
        <path d="M134 35a10 10 0 0 1 16 0" />
        <path d="M130 30a15 15 0 0 1 24 0" />
      </g>
      <ServerBox x={124} y={40} w={36} h={38} />
    </>
  );
}

/** signal-failed: drooping unplugged cord sways gently beneath a steady RedX while Pawn tilts sympathetically. */
function SceneSignalFailed({ theme }: { theme: ComicTheme }) {
  return (
    <>
      <style>{`
.vls-sf-pawn{transform-box:fill-box;transform-origin:50% 100%;animation:vlsSfPawn var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-sf-eyes{transform-box:fill-box;transform-origin:center;animation:vlsSfBlink var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-sf-cord{transform-box:fill-box;transform-origin:0% 0%;animation:vlsSfCord var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-sf-sweat{animation:vlsSfSweat var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
@keyframes vlsSfPawn{0%,100%{transform:none}34%{transform:rotate(-5deg)}68%{transform:rotate(2deg)}}
@keyframes vlsSfBlink{0%,44%,52%,100%{transform:scaleY(1)}48%{transform:scaleY(.1)}}
@keyframes vlsSfCord{0%,100%{transform:rotate(0)}32%{transform:rotate(6deg)}66%{transform:rotate(-4deg)}}
@keyframes vlsSfSweat{0%,100%{opacity:.4;transform:translateY(0)}42%{opacity:1;transform:translateY(4.5px)}78%{opacity:.4;transform:translateY(0)}}
${rmBlock(
  ["vls-sf-pawn", "vls-sf-eyes", "vls-sf-cord", "vls-sf-sweat"],
  [
    [".vls-sf-pawn,.vls-sf-eyes,.vls-sf-cord", "transform:none"],
    [".vls-sf-sweat", "opacity:.75;transform:none"],
  ],
  false,
)}
`}</style>
      <Frame theme={theme} />
      <Floor />
      <Shadow cx={36} theme={theme} rx={12} />
      <Shadow cx={140} theme={theme} rx={17} />
      <Pawn x={36} yb={88} s={15} eyes gaze={2} eyeClassName="vls-sf-eyes" className="vls-sf-pawn" />
      <path className="vls-sf-sweat" d="M52 53 c2 3 2 5 0 6 c-2 -1 -2 -3 0 -6 Z" fill={SKY} />
      <path className="vls-sf-cord" d="M54 62 Q66 64 74 74" stroke={LINE} strokeWidth={2.5} strokeLinecap="round" fill="none" />
      <path d="M122 62 Q112 64 106 72" stroke={LINE} strokeWidth={2.5} strokeLinecap="round" fill="none" opacity={0.7} />
      <RedX cx={91} cy={54} arm={8.5} />
      <ServerBox x={122} y={40} w={36} h={38} />
      <circle cx={148} cy={70} r={2.8} fill={DANGER} />
    </>
  );
}

/** signal-offline: Pawn naps beside a cozy cushion under a rocking crescent moon with drifting Zzz. */
function SceneSignalOffline({ theme }: { theme: ComicTheme }) {
  return (
    <>
      <style>{`
.vls-so-pawn{transform-box:fill-box;transform-origin:50% 100%;animation:vlsSoBreathe var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-so-moon{transform-box:fill-box;transform-origin:center;animation:vlsSoMoon var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-so-star{transform-box:fill-box;transform-origin:center;animation:vlsSoStar var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-so-z1{animation:vlsSoZ var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-so-z2{animation:vlsSoZ2 var(--comic-duration,3.2s) ease-in-out -1.4s var(--comic-repeat,1) both}
@keyframes vlsSoBreathe{0%,100%{transform:scale(1,1)}50%{transform:scale(1.04,.95)}}
@keyframes vlsSoMoon{0%,100%{transform:rotate(-5deg)}50%{transform:rotate(6deg)}}
@keyframes vlsSoStar{0%,100%{opacity:.4;transform:scale(.8)}50%{opacity:1;transform:scale(1.18)}}
@keyframes vlsSoZ{0%{opacity:.25;transform:translate(0,4px) scale(.88)}32%{opacity:1}76%{opacity:.9;transform:translate(5px,-6px) scale(1.05)}100%{opacity:.25;transform:translate(7px,-9px) scale(1.06)}}
@keyframes vlsSoZ2{0%{opacity:.25;transform:translate(0,4px) scale(.88)}32%{opacity:1}76%{opacity:.9;transform:translate(1px,-3px) scale(1.01)}100%{opacity:.25;transform:translate(1px,-5px) scale(1.02)}}
${rmBlock(
  ["vls-so-pawn", "vls-so-moon", "vls-so-star", "vls-so-z1", "vls-so-z2"],
  [
    [".vls-so-pawn,.vls-so-moon", "transform:none"],
    [".vls-so-star", "opacity:.9;transform:none"],
    [".vls-so-z1,.vls-so-z2", "opacity:.8;transform:none"],
  ],
  false,
)}
`}</style>
      <Frame theme={theme} />
      <Floor />
      <Shadow cx={68} theme={theme} rx={24} />
      <rect x={40} y={77} width={56} height={11} rx={5.5} fill={COUCH} opacity={0.85} />
      <Pawn x={66} yb={84} s={15.5} eyes="closed" className="vls-so-pawn" />
      <g className="vls-so-moon"><Moon x={136} y={32} k={1.35} /></g>
      <Star x={152} y={22} r={3.6} className="vls-so-star" />
      <path className="vls-so-z1" d="M88 49h8.5l-8.5 8.5h8.5" fill="none" stroke={SKY} strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" />
      <path className="vls-so-z2" d="M103 34h10.5l-10.5 10.5h10.5" fill="none" stroke={SKY} strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" />
    </>
  );
}

/** host-paused: cozy postcard — Host takes a tea break with twin curling steam wisps beside a paused TV. */
function ScenePaused({ theme }: { theme: ComicTheme }) {
  return (
    <>
      <style>{`
.vls-hp-led{animation:vlsHpLed var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-hp-pawn{transform-box:fill-box;transform-origin:50% 100%;animation:vlsHpSway var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-hp-eyes{transform-box:fill-box;transform-origin:center;animation:vlsHpBlink var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-hp-steam1{animation:vlsHpSteam var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-hp-steam2{animation:vlsHpSteam var(--comic-duration,3.2s) ease-in-out -1.5s var(--comic-repeat,1) both}
@keyframes vlsHpLed{0%,100%{opacity:1}50%{opacity:.35}}
@keyframes vlsHpSway{0%,100%{transform:none}50%{transform:rotate(-2.5deg) scale(1.02,.98)}}
@keyframes vlsHpBlink{0%,42%,50%,100%{transform:scaleY(1)}46%{transform:scaleY(.1)}}
@keyframes vlsHpSteam{0%{transform:translateY(4px);opacity:0}26%{opacity:.85}72%{opacity:.75;transform:translateY(-5px)}100%{transform:translateY(-8px);opacity:0}}
${rmBlock(
  ["vls-hp-led", "vls-hp-pawn", "vls-hp-eyes", "vls-hp-steam1", "vls-hp-steam2"],
  [
    [".vls-hp-led", "opacity:1"],
    [".vls-hp-pawn,.vls-hp-eyes", "transform:none"],
    [".vls-hp-steam1", "opacity:.65;transform:translateY(-2px)"],
    [".vls-hp-steam2", "opacity:.4;transform:translateY(-4px)"],
  ],
  false,
)}
`}</style>
      <Frame theme={theme} />
      <Floor />
      <Shadow cx={55} theme={theme} rx={28} />
      <Shadow cx={120} theme={theme} rx={12} />
      <MiniTv x={19} y={32} w={72} h={46} />
      <rect x={24} y={37} width={62} height={31} rx={3.5} fill="#0a101c" opacity={0.44} />
      <g fill={INK_STAGE}>
        <rect x={46} y={42} width={7} height={20} rx={3} />
        <rect x={58} y={42} width={7} height={20} rx={3} />
      </g>
      <circle className="vls-hp-led" cx={55} cy={83} r={3} fill={WARN} />
      <Pawn x={120} yb={88} s={15} eyes host gaze={-2} eyeClassName="vls-hp-eyes" className="vls-hp-pawn" />
      <rect x={144} y={74} width={13} height={13} rx={3.5} fill="#e4572e" />
      <path d="M157 77.5 a5 5 0 0 1 0 6.5" stroke="#e4572e" strokeWidth={2.4} fill="none" />
      <path className="vls-hp-steam1" d="M148 69 q3 -4.5 0 -9" stroke={LINE} strokeWidth={2} strokeLinecap="round" fill="none" />
      <path className="vls-hp-steam2" d="M153.5 69 q-3 -4.5 0 -9" stroke={LINE} strokeWidth={2} strokeLinecap="round" fill="none" />
    </>
  );
}

/** recovering: plug wiggles into the wall socket with snapping sparks while 3 amber dots chase above the TV. */
function SceneRecovering({ theme }: { theme: ComicTheme }) {
  return (
    <>
      <style>{`
.vls-rc-pawn{transform-box:fill-box;transform-origin:50% 100%;animation:vlsRcPawn var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-rc-eyes{transform-box:fill-box;transform-origin:center;animation:vlsRcBlink var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-rc-spark{transform-box:fill-box;transform-origin:center;animation:vlsRcSpark var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-rc-plug{transform-box:fill-box;transform-origin:center;animation:vlsRcPlug var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-rc-c1{animation:vlsRcC1 var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-rc-c2{animation:vlsRcC2 var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-rc-c3{animation:vlsRcC3 var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
@keyframes vlsRcPawn{0%,100%{transform:none}24%{transform:rotate(5deg) translateX(2px)}46%{transform:translateY(-2px) rotate(2deg)}}
@keyframes vlsRcBlink{0%,62%,70%,100%{transform:scaleY(1)}66%{transform:scaleY(.1)}}
@keyframes vlsRcSpark{0%,28%,100%{opacity:.2;transform:scale(.8)}38%{opacity:1;transform:scale(1.18)}54%{opacity:.35;transform:scale(.9)}}
@keyframes vlsRcPlug{0%{transform:translate(-4px,-11px) rotate(-8deg)}16%{transform:translate(-2px,-5px) rotate(6deg)}30%{transform:translate(0,-2px) rotate(-3deg)}40%,74%{transform:translate(0,1px) rotate(0)}88%,100%{transform:translate(-4px,-11px) rotate(-8deg)}}
@keyframes vlsRcC1{0%,24%{opacity:.22}34%,62%{opacity:1}74%,100%{opacity:.22}}
@keyframes vlsRcC2{0%,34%{opacity:.22}44%,70%{opacity:1}82%,100%{opacity:.22}}
@keyframes vlsRcC3{0%,44%{opacity:.22}54%,78%{opacity:1}90%,100%{opacity:.22}}
${rmBlock(
  ["vls-rc-pawn", "vls-rc-eyes", "vls-rc-spark", "vls-rc-plug", "vls-rc-c1", "vls-rc-c2", "vls-rc-c3"],
  [
    [".vls-rc-pawn,.vls-rc-eyes,.vls-rc-plug", "transform:none"],
    [".vls-rc-spark,.vls-rc-c1,.vls-rc-c2,.vls-rc-c3", "opacity:1;transform:none"],
  ],
)}
`}</style>
      <Frame theme={theme} />
      <Floor />
      <Shadow cx={30} theme={theme} rx={11} />
      <Shadow cx={140} theme={theme} rx={20} />
      <Pawn x={30} yb={88} s={14} eyes gaze={2} eyeClassName="vls-rc-eyes" className="vls-rc-pawn" />
      <Spark x={68} y={40} className="vls-rc-spark" />
      <Socket x={78} y={62} />
      <Plug x={87} y={42} className="vls-rc-plug" />
      <g>
        <circle className="vls-rc-c1" cx={126} cy={36} r={3.5} fill={`var(--comic-tone, ${WARN})`} opacity={0.22} />
        <circle className="vls-rc-c2" cx={139} cy={36} r={3.5} fill={`var(--comic-tone, ${WARN})`} opacity={0.22} />
        <circle className="vls-rc-c3" cx={152} cy={36} r={3.5} fill={`var(--comic-tone, ${WARN})`} opacity={0.22} />
      </g>
      <MiniTv x={116} y={48} w={48} h={30} />
    </>
  );
}

/** route-failed: snapped bridge wires sway gently with a glint spark beneath a steady RedX. */
function SceneRouteFailed({ theme }: { theme: ComicTheme }) {
  return (
    <>
      <style>{`
.vls-rf-pawn{transform-box:fill-box;transform-origin:50% 100%;animation:vlsRfPawn var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-rf-eyes{transform-box:fill-box;transform-origin:center;animation:vlsRfBlink var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-rf-wire-l{transform-box:fill-box;transform-origin:0% 0%;animation:vlsRfWireL var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-rf-wire-r{transform-box:fill-box;transform-origin:100% 0%;animation:vlsRfWireR var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-rf-spark{transform-box:fill-box;transform-origin:center;animation:vlsRfSpark var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
@keyframes vlsRfPawn{0%,100%{transform:none}36%{transform:rotate(-5deg)}72%{transform:rotate(3deg)}}
@keyframes vlsRfBlink{0%,48%,56%,100%{transform:scaleY(1)}52%{transform:scaleY(.1)}}
@keyframes vlsRfWireL{0%,100%{transform:rotate(0)}35%{transform:rotate(7deg)}70%{transform:rotate(-4deg)}}
@keyframes vlsRfWireR{0%,100%{transform:rotate(0)}35%{transform:rotate(-6deg)}70%{transform:rotate(4deg)}}
@keyframes vlsRfSpark{0%,28%,56%,100%{opacity:.2;transform:scale(.7)}40%{opacity:1;transform:scale(1.15)}}
${rmBlock(
  ["vls-rf-pawn", "vls-rf-eyes", "vls-rf-wire-l", "vls-rf-wire-r", "vls-rf-spark"],
  [
    [".vls-rf-pawn,.vls-rf-eyes,.vls-rf-wire-l,.vls-rf-wire-r", "transform:none"],
    [".vls-rf-spark", "opacity:.8;transform:none"],
  ],
  false,
)}
`}</style>
      <Frame theme={theme} />
      <Floor />
      <Shadow cx={32} theme={theme} rx={11} />
      <Shadow cx={138} theme={theme} rx={21} />
      <Pawn x={32} yb={88} s={14} eyes gaze={2} eyeClassName="vls-rf-eyes" className="vls-rf-pawn" />
      <path className="vls-rf-wire-l" d="M49 62 Q63 63 72 75" stroke={LINE} strokeWidth={2.5} strokeLinecap="round" fill="none" />
      <path className="vls-rf-wire-r" d="M112 62 Q101 64 95 75" stroke={LINE} strokeWidth={2.5} strokeLinecap="round" fill="none" />
      <Spark x={83} y={76} className="vls-rf-spark" />
      <RedX cx={84} cy={48} arm={8.5} />
      <MiniTv x={112} y={40} w={52} h={34} />
      <circle cx={152} cy={68} r={2.5} fill={DANGER} />
    </>
  );
}

/** playback-failed: classic CRT pat — Pawn rhythmically pats the wobbling snow-static TV beside a retry ring that holds still. */
function ScenePlaybackFailed({ theme }: { theme: ComicTheme }) {
  return (
    <>
      <style>{`
.vls-pf-s1{animation:vlsPfStaticA 1.1s steps(3) var(--comic-repeat,1) both}
.vls-pf-s2{animation:vlsPfStaticB 1.1s steps(3) var(--comic-repeat,1) both}
.vls-pf-pawn{transform-box:fill-box;transform-origin:50% 100%;animation:vlsPfTap var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-pf-tv{transform-box:fill-box;transform-origin:50% 90%;animation:vlsPfTv var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-pf-bonk{animation:vlsPfBonk var(--comic-duration,3.2s) ease-out var(--comic-repeat,1) both}
@keyframes vlsPfStaticA{0%{transform:translate(0,0);opacity:.6}33%{transform:translate(1.2px,-1px);opacity:.9}66%{transform:translate(-1px,1px);opacity:.35}100%{transform:translate(0,0);opacity:.6}}
@keyframes vlsPfStaticB{0%{transform:translate(0,0);opacity:.35}33%{transform:translate(-1px,1.2px);opacity:.8}66%{transform:translate(1px,-1px);opacity:.45}100%{transform:translate(0,0);opacity:.35}}
@keyframes vlsPfTap{0%,12%,52%,100%{transform:none}20%{transform:translateX(5px) rotate(8deg)}28%{transform:translateX(0) rotate(-2deg)}36%{transform:translateX(5px) rotate(8deg)}44%{transform:none}}
@keyframes vlsPfTv{0%,18%,50%,100%{transform:none}22%{transform:rotate(2.2deg) translateX(1.5px)}29%{transform:rotate(-1deg)}38%{transform:rotate(2.2deg) translateX(1.5px)}45%{transform:none}}
@keyframes vlsPfBonk{0%,17%,28%,34%,44%,100%{opacity:0}21%,37%{opacity:1}}
${rmBlock(
  ["vls-pf-s1", "vls-pf-s2", "vls-pf-pawn", "vls-pf-tv", "vls-pf-bonk"],
  [
    [".vls-pf-s1", "opacity:.6;transform:none"],
    [".vls-pf-s2", "opacity:.4;transform:none"],
    [".vls-pf-pawn,.vls-pf-tv", "transform:none"],
    [".vls-pf-bonk", "opacity:0"],
  ],
  false,
)}
`}</style>
      <Frame theme={theme} />
      <Floor />
      <Shadow cx={32} theme={theme} rx={11} />
      <Shadow cx={96} theme={theme} rx={27} />
      <Pawn x={32} yb={88} s={14.5} eyes gaze={2} className="vls-pf-pawn" />
      <g className="vls-pf-bonk" stroke={STAR_GOLD} strokeWidth={2} strokeLinecap="round" fill="none" opacity={0}>
        <path d="M51 44l-4-3 M51 51l-5 0" />
      </g>
      <g className="vls-pf-tv">
        <MiniTv x={60} y={32} w={72} h={46} />
        <Static
          cls="vls-pf-s1"
          pts={[[70, 40], [86, 38], [102, 43], [118, 40], [76, 52], [94, 50], [110, 54]]}
        />
        <Static
          cls="vls-pf-s2"
          pts={[[78, 45], [96, 42], [112, 48], [72, 58], [90, 56], [108, 59]]}
        />
      </g>
      <g stroke={SKY} strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" fill="none">
        <path d="M148 48 a10 10 0 1 1 -1 11" />
        <path d="M145 48 h5 v-5" />
      </g>
    </>
  );
}

/** bandwidth-limited: Pawn pushes a big picture at a gap that is too small; it squeezes through and arrives smaller. */
function SceneBandwidthLimited({ theme }: { theme: ComicTheme }) {
  return (
    <>
      <style>{`
.vls-bw-pawn{transform-box:fill-box;transform-origin:50% 100%;animation:vlsBwPush var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-bw-eyes{transform-box:fill-box;transform-origin:center;animation:vlsBwBlink var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-bw-card{transform-box:fill-box;transform-origin:center;animation:vlsBwCard var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-bw-top{transform-box:fill-box;transform-origin:50% 0;animation:vlsBwGate var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-bw-bottom{transform-box:fill-box;transform-origin:50% 100%;animation:vlsBwGate var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-bw-tv{transform-box:fill-box;transform-origin:50% 90%;animation:vlsBwTv var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
@keyframes vlsBwPush{0%,100%{transform:none}14%{transform:translateX(5px) rotate(7deg)}26%{transform:translateX(3px) rotate(3deg)}42%{transform:translateX(11px) rotate(12deg) scale(1.03,.97)}58%{transform:translateX(5px) rotate(3deg)}72%{transform:none}}
@keyframes vlsBwBlink{0%,34%,50%,80%,88%,100%{transform:scaleY(1)}42%,84%{transform:scaleY(.15)}}
@keyframes vlsBwCard{0%{transform:scale(.8);opacity:0}7%{transform:none;opacity:1}18%{transform:translateX(12px) scale(.93,1.06)}26%{transform:translateX(7px) scale(1.03,.98)}40%{transform:translateX(24px) scale(.96,.7)}52%{transform:translateX(38px) scale(1.12,.44)}64%{transform:translateX(56px) scale(.46,.5)}76%{transform:translateX(74px) scale(.44);opacity:1}84%,100%{transform:translateX(84px) scale(.42);opacity:0}}
@keyframes vlsBwGate{0%,30%,68%,100%{transform:none}18%{transform:scaleY(1.03)}50%{transform:scale(1.06,.92)}}
@keyframes vlsBwTv{0%,76%,96%,100%{transform:none}84%{transform:scale(1.04,.96)}90%{transform:scale(.99,1.02)}}
${rmBlock(
  ["vls-bw-pawn", "vls-bw-eyes", "vls-bw-card", "vls-bw-top", "vls-bw-bottom", "vls-bw-tv"],
  [
    [".vls-bw-pawn", "transform:translateX(5px) rotate(7deg)"],
    [".vls-bw-eyes,.vls-bw-top,.vls-bw-bottom,.vls-bw-tv", "transform:none"],
    [".vls-bw-card", "opacity:1;transform:translateX(12px)"],
  ],
  false,
)}
`}</style>
      <Frame theme={theme} />
      <Floor />
      <Shadow cx={27} theme={theme} rx={11} />
      <Shadow cx={98} theme={theme} rx={10} />
      <Shadow cx={144} theme={theme} rx={18} />
      <Pawn x={27} yb={88} s={14} eyes gaze={2} eyeClassName="vls-bw-eyes" className="vls-bw-pawn" />
      <PictureCard cx={58} cy={59} w={30} h={26} className="vls-bw-card" />
      <g fill={WARN} stroke="none">
        <rect className="vls-bw-top" x={92} y={24} width={12} height={28} rx={4} />
        <rect className="vls-bw-bottom" x={92} y={66} width={12} height={22} rx={4} />
      </g>
      <g className="vls-bw-tv">
        <MiniTv x={121} y={43} w={46} h={31} />
        <PictureCard cx={144} cy={57.5} w={13} h={10} />
      </g>
    </>
  );
}

/** encoder-limited: hero hot CPU chip shivers left-center under curling heat ribbons while Pawn watches from the right. */
function SceneEncoderLimited({ theme }: { theme: ComicTheme }) {
  return (
    <>
      <style>{`
.vls-en-pawn{transform-box:fill-box;transform-origin:50% 100%;animation:vlsEnPawn var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-en-eyes{transform-box:fill-box;transform-origin:center;animation:vlsEnBlink var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-en-cpu{transform-box:fill-box;transform-origin:center;animation:vlsEnCpu .75s ease-in-out var(--comic-repeat,1) both}
.vls-en-heat1{animation:vlsEnHeat var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-en-heat2{animation:vlsEnHeat var(--comic-duration,3.2s) ease-in-out -1.1s var(--comic-repeat,1) both}
.vls-en-frame{animation:vlsEnFlow var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-en-drop{transform-box:fill-box;transform-origin:center;animation:vlsEnDrop var(--comic-duration,3.2s) ease-in var(--comic-repeat,1) both}
@keyframes vlsEnPawn{0%,100%{transform:none}44%{transform:rotate(-5deg) translateX(-1px)}}
@keyframes vlsEnBlink{0%,56%,64%,100%{transform:scaleY(1)}60%{transform:scaleY(.1)}}
@keyframes vlsEnCpu{0%,100%{transform:translate(0,0)}25%{transform:translate(-.8px,.5px)}50%{transform:translate(.8px,-.5px)}75%{transform:translate(-.5px,-.4px)}}
@keyframes vlsEnHeat{0%{transform:translateY(4px);opacity:.15}30%{opacity:1}76%{opacity:.85;transform:translateY(-5px)}100%{transform:translateY(-7px);opacity:.15}}
@keyframes vlsEnFlow{0%,6%{transform:translate(-6px,4px);opacity:0}26%,68%{transform:translate(10px,-4px);opacity:1}88%,100%{transform:translate(20px,-8px);opacity:0}}
@keyframes vlsEnDrop{0%,22%{transform:translate(0,0) rotate(0);opacity:0}34%{opacity:1;transform:translate(0,0) rotate(0)}74%{transform:translate(6px,16px) rotate(22deg);opacity:0}100%{opacity:0;transform:translate(6px,16px) rotate(22deg)}}
${rmBlock(
  ["vls-en-pawn", "vls-en-eyes", "vls-en-cpu", "vls-en-heat1", "vls-en-heat2", "vls-en-frame", "vls-en-drop"],
  [
    [".vls-en-pawn,.vls-en-eyes,.vls-en-cpu", "transform:none"],
    [".vls-en-heat1,.vls-en-heat2", "opacity:.9;transform:none"],
    [".vls-en-frame", "opacity:1;transform:translate(8px,-3px)"],
    [".vls-en-drop", "opacity:.9;transform:translate(3px,7px) rotate(10deg)"],
  ],
  false,
)}
`}</style>
      <Frame theme={theme} />
      <Floor />
      <Shadow cx={52} theme={theme} rx={22} />
      <Shadow cx={150} theme={theme} rx={11} />
      <g className="vls-en-cpu" fill="none" stroke={WARN} strokeWidth={2.4}>
        <rect x={30} y={40} width={44} height={34} rx={7} fill="var(--paper)" />
        <rect x={41} y={49} width={22} height={16} rx={3.5} fill={WARN} opacity={0.28} stroke="none" />
        <path d="M40 34v6m12-6v6m12-6v6M40 74v6m12-6v6m12-6v6M24 49h6m-6 16h6M74 49h6m-6 16h6" strokeLinecap="round" />
      </g>
      <g className="vls-en-heat1" stroke={WARN} strokeWidth={2.2} strokeLinecap="round" fill="none">
        <path d="M41 28 q3 -4.5 0 -9" />
        <path d="M63 28 q3 -4.5 0 -9" />
      </g>
      <path className="vls-en-heat2" d="M52 27 q-3 -5 0 -10" stroke={WARN} strokeWidth={2.2} strokeLinecap="round" fill="none" />
      <rect className="vls-en-frame" x={86} y={42} width={10} height={9} rx={2.2} fill={STAR_GOLD} />
      <g className="vls-en-drop">
        <rect x={87} y={62} width={10} height={9} rx={2.2} fill={DANGER} />
        <RedX cx={92} cy={66.5} arm={2.6} />
      </g>
      <g transform="translate(128 31) scale(.74) translate(-128 -31)">
        <MiniTv x={103} y={14} w={50} h={34} />
        <rect x={108} y={19} width={40} height={20} rx={3} fill={STAR_GOLD} opacity={0.18} />
      </g>
      <Pawn x={150} yb={88} s={13} eyes gaze={-2} eyeClassName="vls-en-eyes" className="vls-en-pawn" />
    </>
  );
}

/** warning: a sign springs up beside Pawn, who starts back and then leans in to read it. */
function SceneWarning({ theme }: { theme: ComicTheme }) {
  return (
    <>
      <style>{`
.vls-wn-sign{transform-box:fill-box;transform-origin:50% 100%;animation:vlsWnSign var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-wn-eyes{transform-box:fill-box;transform-origin:center;animation:vlsWnBlink var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-wn-pawn{transform-box:fill-box;transform-origin:50% 100%;animation:vlsWnRead var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
@keyframes vlsWnSign{0%,50%,100%{transform:none}6%{transform:scale(1.05,.9)}14%{transform:scale(.96,1.08) rotate(-7deg)}24%{transform:rotate(6deg)}34%{transform:rotate(-3deg)}42%{transform:rotate(1.5deg)}}
@keyframes vlsWnBlink{0%,22%,30%,66%,74%,100%{transform:scaleY(1)}26%,70%{transform:scaleY(.1)}}
@keyframes vlsWnRead{0%,8%,100%{transform:none}17%{transform:translate(-6px,-4px) rotate(-8deg) scale(.95,1.06)}27%{transform:translateX(-6px) rotate(-3deg) scale(1.05,.94)}40%{transform:translateX(-4px)}56%,82%{transform:translateX(5px) rotate(8deg)}}
${rmBlock(["vls-wn-sign", "vls-wn-eyes", "vls-wn-pawn"], [[".vls-wn-sign,.vls-wn-eyes", "transform:none"], [".vls-wn-pawn", "transform:translateX(5px) rotate(8deg)"]], false)}
`}</style>
      <Frame theme={theme} />
      <Floor />
      <Shadow cx={62} theme={theme} rx={14} />
      <Shadow cx={118} theme={theme} rx={9} />
      <Pawn x={62} yb={88} s={17} eyes gaze={2} eyeClassName="vls-wn-eyes" className="vls-wn-pawn" />
      <g className="vls-wn-sign" stroke="var(--comic-tone, var(--warn))" strokeLinecap="round">
        <path d="M118 88V62" strokeWidth={4} />
        <rect x={98} y={22} width={40} height={40} rx={11} fill="var(--paper)" strokeWidth={2.8} />
        <path d="M118 32v13" strokeWidth={4} />
        <circle cx={118} cy={53} r={2.5} fill="var(--comic-tone, var(--warn))" stroke="none" />
      </g>
    </>
  );
}

/** app-missing: Pawn peeks at the dashed place where the App would stand; its eyes look out once to say whose place it is. */
function SceneAppMissing({ theme }: { theme: ComicTheme }) {
  return (
    <>
      <style>{`
.vls-am-look{transform-box:fill-box;transform-origin:50% 100%;animation:vlsAmLook var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-am-eyes{transform-box:fill-box;transform-origin:center;animation:vlsAmBlink var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-am-q{transform-box:fill-box;transform-origin:center;animation:vlsAmQ var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-am-place{transform-box:fill-box;transform-origin:50% 100%;animation:vlsAmPlace var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-am-peek{animation:vlsAmPeek var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
@keyframes vlsAmLook{0%,100%{transform:none}14%{transform:translateX(4px) rotate(9deg)}30%{transform:translateX(-3px) rotate(-6deg)}46%,74%{transform:translateX(7px) rotate(11deg)}}
@keyframes vlsAmBlink{0%,20%,28%,60%,68%,100%{transform:scaleY(1)}24%,64%{transform:scaleY(.1)}}
@keyframes vlsAmQ{0%,100%{transform:none}22%{transform:translateY(-4px) rotate(-7deg) scale(1.08)}44%{transform:translateY(-1px) rotate(5deg)}}
@keyframes vlsAmPlace{0%,46%,78%,100%{transform:none}56%{transform:scale(1.02,.98)}66%{transform:scale(.99,1.02)}}
@keyframes vlsAmPeek{0%,46%,84%,100%{opacity:0}54%,60%,66%,76%{opacity:.75}63%{opacity:0}}
${rmBlock(
  ["vls-am-look", "vls-am-eyes", "vls-am-q", "vls-am-place", "vls-am-peek"],
  [
    [".vls-am-look", "transform:translateX(7px) rotate(11deg)"],
    [".vls-am-eyes,.vls-am-q,.vls-am-place", "transform:none"],
    [".vls-am-peek", "opacity:0"],
  ],
  false,
)}
`}</style>
      <Frame theme={theme} />
      <Floor />
      <Shadow cx={42} theme={theme} rx={12.5} />
      <Pawn x={42} yb={88} s={16} eyes gaze={2} eyeClassName="vls-am-eyes" className="vls-am-look" />
      <QuestionBubble cx={68} cy={30} className="vls-am-q" />
      <Piika x={122} yb={88} s={66} away className="vls-am-place" eyeClassName="vls-am-peek" />
    </>
  );
}

/** app-mismatch: Piika pushes a square plug at the page's round socket; it bumps back because the two do not fit. */
function SceneAppMismatch({ theme }: { theme: ComicTheme }) {
  const tone = "var(--comic-tone, var(--warn))";
  return (
    <>
      <style>{`
.vls-ax-app{transform-box:fill-box;transform-origin:50% 100%;animation:vlsAxApp var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-ax-eyes{transform-box:fill-box;transform-origin:center;animation:vlsAxBlink var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-ax-plug{animation:vlsAxPlug var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-ax-page{transform-box:fill-box;transform-origin:50% 100%;animation:vlsAxPage var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-ax-spark{transform-box:fill-box;transform-origin:0 50%;animation:vlsAxSpark var(--comic-duration,3.2s) ease-out var(--comic-repeat,1) both}
@keyframes vlsAxApp{0%,100%{transform:none}8%{transform:translateX(3px) rotate(4deg)}16%{transform:translateX(-6px) rotate(-6deg)}24%{transform:translateX(3px) rotate(4deg)}38%{transform:translateX(-7px) rotate(-7deg)}48%{transform:translateX(4px) rotate(6deg)}64%,84%{transform:rotate(5deg)}}
@keyframes vlsAxBlink{0%,34%,44%,68%,76%,100%{transform:scaleY(1)}39%,72%{transform:scaleY(.15)}}
@keyframes vlsAxPlug{0%,100%{transform:none}8%{transform:translateX(4px)}16%{transform:translateX(-13px)}24%{transform:translateX(3px)}38%{transform:translateX(-13px)}48%{transform:translateX(5px)}62%{transform:none}}
@keyframes vlsAxPage{0%,12%,24%,34%,48%,100%{transform:none}17%,39%{transform:translateX(-2px) rotate(-1.5deg)}}
@keyframes vlsAxSpark{0%,14%,28%,36%,56%,100%{opacity:0;transform:scale(.5)}18%,40%{opacity:1;transform:scale(1.15)}}
${rmBlock(
  ["vls-ax-app", "vls-ax-eyes", "vls-ax-plug", "vls-ax-page", "vls-ax-spark"],
  [
    [".vls-ax-app,.vls-ax-eyes,.vls-ax-plug,.vls-ax-page", "transform:none"],
    [".vls-ax-spark", "opacity:0"],
  ],
  false,
)}
`}</style>
      <Frame theme={theme} />
      <Floor />
      <Shadow cx={47} theme={theme} rx={30} />
      <Shadow cx={144} theme={theme} rx={16} />
      <g className="vls-ax-page">
        <BrowserWindow x={16} y={26} w={62} h={56}>
          <Pawn x={44} yb={79} s={13} eyes gaze={2} />
        </BrowserWindow>
        <rect x={71} y={45} width={14} height={20} rx={5} fill="var(--paper)" stroke={tone} strokeWidth={2.2} />
        <circle cx={78} cy={55} r={3.4} fill={tone} />
      </g>
      <g className="vls-ax-plug" stroke={tone} strokeLinecap="round" strokeLinejoin="round">
        <path d="M108 55 Q122 55 124 64 T144 70" fill="none" strokeWidth={2.6} />
        <rect x={102} y={46} width={11} height={18} rx={3} fill="var(--paper)" strokeWidth={2.2} />
        <path d="M102 50.5h-5.5v9h5.5" fill={tone} strokeWidth={1.6} />
      </g>
      <path className="vls-ax-spark" d="M88 40l3-6M93 43l6-4M88 70l3 6M93 67l6 4" fill="none" stroke={tone} strokeWidth={2.2} strokeLinecap="round" opacity={0} />
      <Piika x={144} yb={88} s={46} className="vls-ax-app" eyeClassName="vls-ax-eyes" />
    </>
  );
}

/** share-ended: curtain call — TV rests on the left while Host Pawn nods calmly on the right under a rocking moon. */
function SceneShareEnded({ theme }: { theme: ComicTheme }) {
  return (
    <>
      <style>{`
.vls-se-host{transform-box:fill-box;transform-origin:50% 100%;animation:vlsSeBreathe var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-se-moon{transform-box:fill-box;transform-origin:center;animation:vlsSeMoon var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-se-star{transform-box:fill-box;transform-origin:center;animation:vlsSeStar var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
@keyframes vlsSeBreathe{0%,100%{transform:scale(1,1)}50%{transform:scale(1.03,.96) rotate(-2deg)}}
@keyframes vlsSeMoon{0%,100%{transform:rotate(-5deg)}50%{transform:rotate(6deg)}}
@keyframes vlsSeStar{0%,100%{opacity:.4;transform:scale(.82)}50%{opacity:1;transform:scale(1.16)}}
${rmBlock(
  ["vls-se-host", "vls-se-moon", "vls-se-star"],
  [
    [".vls-se-host,.vls-se-moon", "transform:none"],
    [".vls-se-star", "opacity:.9;transform:none"],
  ],
  false,
)}
`}</style>
      <Frame theme={theme} />
      <Floor />
      <Shadow cx={60} theme={theme} rx={28} />
      <Shadow cx={134} theme={theme} rx={12} />
      <MiniTv x={24} y={32} w={72} h={46} />
      <rect x={51} y={45} width={18} height={18} rx={4.5} fill={INK_STAGE} opacity={0.72} />
      <Pawn x={134} yb={88} s={15} eyes="closed" host gaze={-2} className="vls-se-host" />
      <g className="vls-se-moon"><Moon x={152} y={24} k={1.15} /></g>
      <Star x={112} y={22} r={3.5} className="vls-se-star" />
    </>
  );
}

/* ------------------------------ component ------------------------------ */
const SCENES: Record<ComicKind, (props: { theme: ComicTheme }) => ReactNode> = {
  "connecting-p2p": SceneConnectingP2p,
  "connecting-friend": SceneConnectingFriend,
  "connecting-sfu": SceneConnectingSfu,
  "signal-connecting": SceneSignalConnecting,
  "signal-offline": SceneSignalOffline,
  "signal-failed": SceneSignalFailed,
  "share-ended": SceneShareEnded,
  "host-paused": ScenePaused,
  recovering: SceneRecovering,
  "route-failed": SceneRouteFailed,
  "playback-failed": ScenePlaybackFailed,
  "bandwidth-limited": SceneBandwidthLimited,
  "encoder-limited": SceneEncoderLimited,
  "app-missing": SceneAppMissing,
  "app-mismatch": SceneAppMismatch,
  warning: SceneWarning,
};

/**
 * Self-contained pictorial state card. Renders a 180x108 (5:3) inline SVG at
 * width min(210px, 82%). The SVG is aria-hidden: wrap it in a role="status"
 * container with a localized aria-label.
 */
export const Comic = memo(function Comic({
  kind,
  size,
  theme,
  tone,
  motion,
}: {
  kind: ComicKind;
  size?: number;
  theme: ComicTheme;
  tone?: ComicTone;
  motion?: ComicMotion;
}) {
  const presentation = getComicPresentation(kind);
  const resolvedTone = tone ?? presentation.tone;
  const resolvedMotion = motion ?? presentation.motion;
  const style = {
    ...comicStyle(resolvedTone),
    "--comic-neutral": theme === "paper" ? "var(--line)" : "#384863",
    width: size != null ? `${size}px` : "min(210px, 82%)",
    height: "auto",
    display: "block",
  } as CSSProperties;
  return (
    <svg
      key={kind}
      viewBox="0 0 180 108"
      style={style}
      data-comic-motion={resolvedMotion}
      aria-hidden="true"
      focusable="false"
      xmlns="http://www.w3.org/2000/svg"
    >
      <g className="lr-comic-content">{SCENES[kind]({ theme })}</g>
    </svg>
  );
});
