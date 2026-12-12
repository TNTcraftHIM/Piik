// Single-stage looping pictorial state scenes on a compact 180x108 (5:3)
// postcard stage: big expressive living-room characters, cozy breathing room,
// and lively looping motion without legacy 3-panel wide strip proportions.
// Each scene uses vls- prefixed keyframes; shared presentation owns tone,
// duration and repetition; settled states and reduced motion keep explicit
// informative poses. SSR-safe: pure static markup, no hooks.

import { memo, type CSSProperties, type ReactNode } from "react";
import { Glyph } from "../../ui/icons";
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

export const r2 = (n: number) => Math.round(n * 100) / 100;

/** Soft 5:3 postcard stage (172x100 inside 180x108): avoids heavy double-boxed chrome while keeping semantic tone clear. */
export function Frame({
  x = 4,
  w = 172,
  theme,
  result = false,
}: {
  x?: number;
  w?: number;
  theme: ComicTheme;
  result?: boolean;
}) {
  const paper = theme === "paper";
  const neutralStroke = paper ? "var(--line)" : "#384863";
  return (
    <rect
      x={x}
      y={4}
      width={w}
      height={100}
      rx={14}
      fill={paper ? "var(--wall)" : "#0d1526"}
      stroke={result ? `var(--comic-tone, ${neutralStroke})` : neutralStroke}
      strokeWidth={paper ? 1.5 : 2}
    />
  );
}

/** Floor/horizon line characters stand on. */
export function Floor({ x1 = 18, x2 = 162, y = 88 }: { x1?: number; x2?: number; y?: number }) {
  return (
    <path
      d={`M${x1} ${y} H${x2}`}
      stroke="#48597a"
      strokeWidth={2}
      strokeLinecap="round"
      opacity={0.55}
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

/** Invitation URL: the same 24-unit chain as the link control icon. */
export function InviteLink({ x, y, size = 24, className }: {
  x: number; y: number; size?: number; className?: string;
}) {
  return <g className={className}>
    <g transform={`translate(${x} ${y})`} color="var(--ink)">
      <Glyph name="link" size={size} />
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

/** Join-page door (paper rooms). */
export function Door({ x, y, className }: { x: number; y: number; className?: string }) {
  const inner = (
    <>
      <rect
        x={x}
        y={y}
        width={32}
        height={54}
        rx={5}
        fill="var(--wall-2)"
        stroke="var(--ink)"
        strokeWidth={2}
      />
      <circle cx={x + 25} cy={y + 28} r={2} fill="var(--ink)" />
    </>
  );
  return className ? <g className={className}>{inner}</g> : inner;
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
  className,
}: {
  cx: number;
  cy: number;
  arm?: number;
  className?: string;
}) {
  return (
    <path
      className={className}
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
  return `${holdOnStill ? block('svg[data-comic-motion="still"] ') : ""}${block('[data-comic-reduced-motion] ')}@media (prefers-reduced-motion:reduce){${block("")}}`;
}

/* ------------------------------ 5:3 postcard scenes ------------------------------ */

/** Connecting P2P / SFU: signal travels from friend to TV (direct or via ServerBox), warming the screen. */
function SceneConnecting({ theme, sfu }: { theme: ComicTheme; sfu: boolean }) {
  const k = sfu ? "vls-cs" : "vls-cn";
  const dotKf = sfu
    ? `@keyframes ${k}Dot{0%{transform:translate(0,0);opacity:0}8%{opacity:1}34%{transform:translate(36px,-34px);opacity:1}50%{transform:translate(52px,-34px);opacity:1}68%{transform:translate(66px,-6px);opacity:1}80%,100%{transform:translate(66px,-6px);opacity:0}}
@keyframes ${k}Slots{0%,28%{opacity:.25}36%,64%{opacity:1}76%,100%{opacity:.25}}`
    : `@keyframes ${k}Dot{0%{transform:translate(0,0);opacity:0}10%{opacity:1}62%{transform:translate(56px,0);opacity:1}76%,100%{transform:translate(56px,0);opacity:0}}`;
  const kills = sfu
    ? [`${k}-line`, `${k}-dot`, `${k}-slots`, `${k}-warm`, `${k}-led`]
    : [`${k}-line`, `${k}-dot`, `${k}-warm`, `${k}-led`];
  const pins: Array<readonly [string, string]> = [
    [`.${k}-dot`, "opacity:0"],
    [`.${k}-warm`, "opacity:.24"],
    [`.${k}-led`, "opacity:1"],
  ];
  if (sfu) pins.push([`.${k}-slots`, "opacity:1"]);
  return (
    <>
      <style>{`
.${k}-line{animation:${k}March var(--comic-duration,3.2s) linear var(--comic-repeat,1) both}
.${k}-dot{animation:${k}Dot var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
${sfu ? `.${k}-slots{animation:${k}Slots var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}` : ""}
.${k}-warm{animation:${k}Warm var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.${k}-led{animation:${k}Led var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
@keyframes ${k}March{to{stroke-dashoffset:-16}}
${dotKf}
@keyframes ${k}Warm{0%,48%,100%{opacity:0}60%{opacity:.28}70%{opacity:.12}80%{opacity:.32}}
@keyframes ${k}Led{0%,100%{opacity:1}50%{opacity:.35}}
${rmBlock(kills, pins)}
`}</style>
      <Frame theme={theme} result />
      <Floor />
      <Pawn x={34} yb={88} s={14} eyes gaze={2} />
      {sfu ? (
        <>
          <g stroke={LINE} strokeWidth={2.4} strokeLinecap="round" fill="none" strokeDasharray="4 4">
            <path className={`${k}-line`} d="M48 62 Q58 30 72 28" />
            <path className={`${k}-line`} d="M108 28 Q120 32 124 44" />
          </g>
          <ServerBox x={73} y={17} w={34} h={22} slotsClass={`${k}-slots`} />
          <circle className={`${k}-dot`} cx={49} cy={62} r={4} fill={MINT} />
        </>
      ) : (
        <>
          <path
            className={`${k}-line`}
            d="M52 60 H108"
            stroke={LINE}
            strokeWidth={2.5}
            strokeLinecap="round"
            fill="none"
            strokeDasharray="4 5"
          />
          <circle className={`${k}-dot`} cx={54} cy={60} r={4} fill={MINT} />
        </>
      )}
      <MiniTv x={110} y={40} w={54} h={36} />
      <rect className={`${k}-warm`} x={115} y={45} width={44} height={22} rx={3.5} fill={SKY} opacity={0} />
      <circle className={`${k}-led`} cx={137} cy={82} r={3} fill="var(--comic-tone, #4a84f2)" />
    </>
  );
}

/** The page's control link: a cozy Pawn sends a message to the channel hub, sleeps under a golden moon when offline, or celebrates with sparkles. */
function SceneSignal({ theme, state }: {
  theme: ComicTheme;
  state: "connecting" | "recovering" | "offline" | "connected" | "failed";
}) {
  const color = "var(--comic-tone, var(--ink))";
  return (
    <>
      <style>{`
.vls-signal-message{animation:vlsSignalMessage var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-signal-retry{transform-box:fill-box;transform-origin:center;animation:vlsSignalRetry var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-signal-hop{transform-box:fill-box;transform-origin:50% 100%;animation:vlsSignalHop var(--comic-duration,3.2s) cubic-bezier(.25,1.5,.45,1) var(--comic-repeat,1) both}
.vls-signal-star{transform-box:fill-box;transform-origin:center;animation:vlsSignalStar var(--comic-duration,3.2s) cubic-bezier(.3,1.5,.5,1) var(--comic-repeat,1) both}
.vls-signal-zzz{animation:vlsSignalZzz var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-signal-sweat{animation:vlsSignalSweat var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
@keyframes vlsSignalMessage{0%{transform:translate(0,0);opacity:0}10%{opacity:1}50%{transform:translate(48px,-12px);opacity:1}68%,100%{transform:translate(58px,-2px);opacity:0}}
@keyframes vlsSignalRetry{0%{transform:rotate(0)}58%,100%{transform:rotate(360deg)}}
@keyframes vlsSignalHop{0%,16%{transform:none}26%{transform:translateY(-6px) scale(.96,1.06)}36%{transform:translateY(1px)}46%,100%{transform:none}}
@keyframes vlsSignalStar{0%,20%{opacity:0;transform:scale(0) rotate(-18deg)}34%{opacity:1;transform:scale(1.24) rotate(0)}48%,100%{opacity:1;transform:scale(1)}}
@keyframes vlsSignalZzz{0%{opacity:.25;transform:translate(0,4px)}50%{opacity:1;transform:translate(4px,-4px)}100%{opacity:.25;transform:translate(7px,-9px)}}
@keyframes vlsSignalSweat{0%,50%,100%{opacity:.55;transform:translateY(0)}25%{opacity:1;transform:translateY(4px)}}
${rmBlock(["vls-signal-message", "vls-signal-retry", "vls-signal-hop", "vls-signal-star"], [
  [".vls-signal-message", "opacity:1;transform:translate(24px,-8px)"],
  [".vls-signal-retry,.vls-signal-hop", "transform:none"],
  [".vls-signal-star", "opacity:1;transform:none"],
])}
${rmBlock(["vls-signal-zzz", "vls-signal-sweat"], [[".vls-signal-zzz,.vls-signal-sweat", "opacity:.85;transform:none"]], false)}
`}</style>
      <Frame theme={theme} result />
      <Floor />
      {state === "offline" ? (
        <>
          <Pawn x={66} yb={88} s={16} eyes="closed" />
          <Moon x={136} y={32} k={1.35} />
          <g className="vls-signal-zzz" fill="none" stroke={SKY} strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round">
            <path d="M88 48h9l-9 9h9" />
            <path d="M104 33h11l-11 11h11" />
          </g>
        </>
      ) : (
        <>
          <g className={state === "connected" ? "vls-signal-hop" : undefined}>
            <Pawn x={36} yb={88} s={15} eyes gaze={2} />
          </g>
          {state === "failed" && <path className="vls-signal-sweat" d="M53 54 c2.2 3.2 2.2 5.4 0 6.4 c-2.2 -1 -2.2 -3.2 0 -6.4 Z" fill={SKY} />}
          <ServerBox x={126} y={40} w={36} h={38} />
          <path
            d={state === "connecting" ? "M56 60 Q90 30 120 60" : "M56 60 H74 M110 60 H120"}
            stroke={color}
            strokeWidth={2.4}
            strokeDasharray="4 4"
            strokeLinecap="round"
            fill="none"
          />
          {state === "connecting" ? (
            <g className="vls-signal-message">
              <rect x={54} y={47} width={19} height={14} rx={3.5} fill="var(--paper)" stroke={color} strokeWidth={2} />
              <path d="M56 49l7.5 5.5 7.5-5.5" stroke={color} strokeWidth={1.7} strokeLinejoin="round" fill="none" />
            </g>
          ) : state === "recovering" ? (
            <g className="vls-signal-retry" stroke={color} strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" fill="none">
              <path d="M84 55a10 10 0 0 1 17-2l2 3 M97 56h6v-6 M100 65a10 10 0 0 1-17 2l-2-3 M87 64h-6v6" />
            </g>
          ) : state === "connected" ? (
            <>
              <circle cx={92} cy={60} r={13} fill="var(--paper)" stroke={color} strokeWidth={2.2} />
              <path d="M86 60l4.5 4.5 9-10" stroke={color} strokeWidth={2.7} strokeLinecap="round" strokeLinejoin="round" fill="none" />
              <Star x={108} y={32} r={6} className="vls-signal-star" baseOpacity={0} />
              <Star x={118} y={44} r={3.5} className="vls-signal-star" baseOpacity={0} />
            </>
          ) : (
            <RedX cx={92} cy={60} arm={8.5} />
          )}
        </>
      )}
    </>
  );
}

/** host-paused: cozy postcard — Host takes a tea break beside a paused TV. */
function ScenePaused({ theme }: { theme: ComicTheme }) {
  return (
    <>
      <style>{`
.vls-hp-bars{animation:vlsHpBars var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-hp-led{animation:vlsHpLed var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-hp-eyes{transform-box:fill-box;transform-origin:center;animation:vlsHpBlink var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-hp-steam1{animation:vlsHpSteam var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-hp-steam2{animation:vlsHpSteam var(--comic-duration,3.2s) ease-in-out 1.4s var(--comic-repeat,1) both}
@keyframes vlsHpBars{0%,100%{opacity:.55}50%{opacity:1}}
@keyframes vlsHpLed{0%,100%{opacity:1}50%{opacity:.35}}
@keyframes vlsHpBlink{0%,44%,52%,100%{transform:scaleY(1)}48%{transform:scaleY(.12)}}
@keyframes vlsHpSteam{0%{transform:translateY(3px);opacity:.3}30%{opacity:.9}65%,100%{transform:translateY(-4px);opacity:.45}}
${rmBlock(
  ["vls-hp-bars", "vls-hp-led", "vls-hp-eyes", "vls-hp-steam2"],
  [
    [".vls-hp-bars,.vls-hp-led", "opacity:1"],
    [".vls-hp-steam2", "opacity:0"],
  ],
)}
${rmBlock(["vls-hp-steam1"], [[".vls-hp-steam1", "opacity:.6;transform:translateY(-2px)"]], false)}
`}</style>
      <Frame theme={theme} result />
      <Floor />
      <MiniTv x={20} y={32} w={72} h={46} />
      <rect x={25} y={37} width={62} height={31} rx={3.5} fill="#0a101c" opacity={0.48} />
      <g className="vls-hp-bars" fill={INK_STAGE}>
        <rect x={47} y={42} width={7} height={20} rx={3} />
        <rect x={59} y={42} width={7} height={20} rx={3} />
      </g>
      <circle className="vls-hp-led" cx={56} cy={83} r={3} fill={WARN} />
      <Pawn x={120} yb={88} s={15} eyes host gaze={-2} eyeClassName="vls-hp-eyes" />
      <rect x={144} y={74} width={13} height={13} rx={3.5} fill="#e4572e" />
      <path d="M157 77.5 a5 5 0 0 1 0 6.5" stroke="#e4572e" strokeWidth={2.4} fill="none" />
      <path className="vls-hp-steam1" d="M148 68 q3 -4 0 -8" stroke={LINE} strokeWidth={2} strokeLinecap="round" fill="none" opacity={0} />
      <path className="vls-hp-steam2" d="M153 68 q-3 -4 0 -8" stroke={LINE} strokeWidth={2} strokeLinecap="round" fill="none" opacity={0} />
    </>
  );
}

/** recovering: plug wiggles back into socket while 3 amber dots chase gently beside TV. */
function SceneRecovering({ theme }: { theme: ComicTheme }) {
  return (
    <>
      <style>{`
.vls-rc-spark{animation:vlsRcSpark var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-rc-plug{transform-box:fill-box;transform-origin:center;animation:vlsRcPlug var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-rc-sweat{transform-box:fill-box;transform-origin:center;animation:vlsRcSweat var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-rc-c1{animation:vlsRcC1 var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-rc-c2{animation:vlsRcC2 var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-rc-c3{animation:vlsRcC3 var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
@keyframes vlsRcSpark{0%,32%,100%{opacity:.45}14%{opacity:1}}
@keyframes vlsRcPlug{0%{transform:translate(-4px,-10px) rotate(-7deg)}14%{transform:translate(-2px,-4px) rotate(5deg)}26%{transform:translate(0,-1px) rotate(-2deg)}36%,100%{transform:translate(0,0) rotate(0)}}
@keyframes vlsRcSweat{0%,48%{opacity:0;transform:translateY(0)}54%{opacity:1}72%,100%{opacity:0;transform:translateY(7px)}}
@keyframes vlsRcC1{0%,22%{opacity:.25}32%,60%{opacity:1}70%,100%{opacity:.25}}
@keyframes vlsRcC2{0%,34%{opacity:.25}44%,68%{opacity:1}78%,100%{opacity:.25}}
@keyframes vlsRcC3{0%,46%{opacity:.25}56%,76%{opacity:1}86%,100%{opacity:.25}}
${rmBlock(
  ["vls-rc-spark", "vls-rc-plug", "vls-rc-sweat", "vls-rc-c1", "vls-rc-c2", "vls-rc-c3"],
  [
    [".vls-rc-plug", "transform:none"],
    [".vls-rc-spark", "opacity:1"],
    [".vls-rc-c1,.vls-rc-c2,.vls-rc-c3", "opacity:1"],
    [".vls-rc-sweat", "opacity:0"],
  ],
)}
`}</style>
      <Frame theme={theme} result />
      <Floor />
      <Pawn x={32} yb={88} s={14} eyes gaze={2} />
      <path className="vls-rc-sweat" d="M47 55 c2 3 2 5 0 6 c-2 -1 -2 -3 0 -6 Z" fill={SKY} opacity={0} />
      <Spark x={68} y={42} className="vls-rc-spark" />
      <Socket x={78} y={62} />
      <Plug x={87} y={42} className="vls-rc-plug" />
      <g>
        <circle className="vls-rc-c1" cx={124} cy={38} r={3.5} fill={`var(--comic-tone, ${WARN})`} opacity={0.25} />
        <circle className="vls-rc-c2" cx={137} cy={38} r={3.5} fill={`var(--comic-tone, ${WARN})`} opacity={0.25} />
        <circle className="vls-rc-c3" cx={150} cy={38} r={3.5} fill={`var(--comic-tone, ${WARN})`} opacity={0.25} />
      </g>
      <MiniTv x={116} y={50} w={48} h={30} />
    </>
  );
}

/** route-failed: viewer cannot reach the TV across a broken path. */
function SceneRouteFailed({ theme }: { theme: ComicTheme }) {
  return (
    <>
      <style>{`
.vls-rf-march{animation:vlsRfMarch var(--comic-duration,3.2s) linear var(--comic-repeat,1) both}
.vls-rf-x{transform-box:fill-box;transform-origin:center;animation:vlsRfX var(--comic-duration,3.2s) cubic-bezier(.3,1.4,.5,1) var(--comic-repeat,1) both}
.vls-rf-sweat{animation:vlsRfSweat var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
@keyframes vlsRfMarch{from{stroke-dashoffset:0}to{stroke-dashoffset:-16}}
@keyframes vlsRfX{0%,12%{opacity:0;transform:scale(1.4)}28%,100%{opacity:1;transform:scale(1)}}
@keyframes vlsRfSweat{0%,52%,100%{opacity:.65;transform:translateY(0)}26%{opacity:1;transform:translateY(4px)}}
${rmBlock(
  ["vls-rf-march", "vls-rf-x"],
  [[".vls-rf-x", "opacity:1;transform:none"]],
)}
${rmBlock(["vls-rf-sweat"], [[".vls-rf-sweat", "opacity:.7;transform:none"]], false)}
`}</style>
      <Frame theme={theme} result />
      <Floor />
      <Pawn x={34} yb={88} s={14} eyes gaze={2} />
      <path className="vls-rf-sweat" d="M51 54 c2.2 3.2 2.2 5.4 0 6.4 c-2.2 -1 -2.2 -3.2 0 -6.4 Z" fill={SKY} opacity={0.65} />
      <path className="vls-rf-march" d="M56 60 H72 M100 60 H108" stroke={LINE} strokeWidth={2.4} strokeDasharray="4 4" strokeLinecap="round" fill="none" />
      <RedX cx={86} cy={60} arm={8.5} className="vls-rf-x" />
      <MiniTv x={110} y={40} w={54} h={36} />
      <circle cx={152} cy={70} r={2.5} fill={DANGER} />
    </>
  );
}

/** playback-failed: viewer gently taps a static-flickering TV while a retry ring pulses. */
function ScenePlaybackFailed({ theme }: { theme: ComicTheme }) {
  return (
    <>
      <style>{`
.vls-pf-s1{animation:vlsPfStaticA var(--comic-duration,3.2s) steps(3) var(--comic-repeat,1) both}
.vls-pf-s2{animation:vlsPfStaticB var(--comic-duration,3.2s) steps(3) var(--comic-repeat,1) both}
.vls-pf-pawn{transform-box:fill-box;transform-origin:50% 100%;animation:vlsPfTap var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-pf-ring{transform-box:fill-box;transform-origin:center;animation:vlsPfRing var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
@keyframes vlsPfStaticA{0%{transform:translate(0,0);opacity:.55}33%{transform:translate(1px,-1px);opacity:.85}66%{transform:translate(-1px,1px);opacity:.35}100%{transform:translate(0,0);opacity:.55}}
@keyframes vlsPfStaticB{0%{transform:translate(0,0);opacity:.35}33%{transform:translate(-1px,1px);opacity:.75}66%{transform:translate(1px,-1px);opacity:.45}100%{transform:translate(0,0);opacity:.35}}
@keyframes vlsPfTap{0%,16%{transform:translate(0,0)}22%{transform:translate(4px,0) rotate(5deg)}28%{transform:translate(0,0)}36%{transform:translate(4px,0) rotate(5deg)}44%,100%{transform:translate(0,0)}}
@keyframes vlsPfRing{0%,48%{opacity:.4;transform:rotate(0)}66%{opacity:1;transform:rotate(180deg)}86%,100%{opacity:.4;transform:rotate(360deg)}}
${rmBlock(
  ["vls-pf-s2", "vls-pf-pawn", "vls-pf-ring"],
  [
    [".vls-pf-s2", "opacity:.4;transform:none"],
    [".vls-pf-ring", "opacity:1;transform:none"],
  ],
)}
${rmBlock(["vls-pf-s1"], [[".vls-pf-s1", "opacity:.55;transform:none"]], false)}
`}</style>
      <Frame theme={theme} result />
      <Floor />
      <Pawn x={34} yb={88} s={14} eyes gaze={2} className="vls-pf-pawn" />
      <MiniTv x={62} y={32} w={72} h={46} />
      <Static
        cls="vls-pf-s1"
        pts={[[72, 40], [88, 38], [104, 43], [120, 40], [78, 52], [96, 50], [112, 54]]}
      />
      <Static
        cls="vls-pf-s2"
        pts={[[80, 45], [98, 42], [114, 48], [74, 58], [92, 56], [110, 59]]}
      />
      <g className="vls-pf-ring" stroke={SKY} strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" fill="none">
        <path d="M148 48 a10 10 0 1 1 -1 11" />
        <path d="M145 48 h5 v-5" />
      </g>
    </>
  );
}

/** no-audio: picture plays cleanly on TV, muted sound arcs are slashed, pawn cups its ears. */
function SceneNoAudio({ theme }: { theme: ComicTheme }) {
  return (
    <>
      <style>{`
.vls-na-flick{animation:vlsNaFlick var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-na-pawn{transform-box:fill-box;transform-origin:50% 100%;animation:vlsNaShake var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-na-arm{transform-box:fill-box;transform-origin:50% 100%;animation:vlsNaArm var(--comic-duration,3.2s) cubic-bezier(.3,1.4,.5,1) var(--comic-repeat,1) both}
.vls-na-slash{transform-box:fill-box;transform-origin:center;animation:vlsNaSlash var(--comic-duration,3.2s) ease-out var(--comic-repeat,1) both}
@keyframes vlsNaFlick{0%{opacity:.2}14%{opacity:.85}28%{opacity:.25}42%{opacity:.75}56%,100%{opacity:.2}}
@keyframes vlsNaArm{0%,8%{opacity:0;transform:translateY(8px)}22%,100%{opacity:1;transform:translateY(0)}}
@keyframes vlsNaSlash{0%,18%{opacity:0;transform:scale(1.5)}30%,100%{opacity:1;transform:scale(1)}}
@keyframes vlsNaShake{0%,12%,48%,100%{transform:rotate(0)}20%{transform:rotate(-3.5deg)}28%{transform:rotate(3.5deg)}36%{transform:rotate(-2deg)}42%{transform:rotate(2deg)}}
${rmBlock(
  ["vls-na-flick", "vls-na-arm", "vls-na-slash"],
  [
    [".vls-na-flick", "opacity:.5"],
    [".vls-na-slash", "opacity:1;transform:none"],
    [".vls-na-arm", "opacity:1;transform:none"],
  ],
)}
${rmBlock(["vls-na-pawn"], [[".vls-na-pawn", "transform:none"]], false)}
`}</style>
      <Frame theme={theme} result />
      <Floor />
      <MiniTv x={18} y={32} w={62} h={42} />
      <path d="M42 44 L59 51 L42 58 Z" fill={MINT} />
      <g className="vls-na-flick" stroke={SKY} strokeWidth={2} strokeLinecap="round" opacity={0.2}>
        <path d="M29 42v5 M32 50v4" />
        <path d="M69 43v5 M66 51v4" />
      </g>
      <circle cx={49} cy={79} r={2.8} fill={LIVE} />
      <g stroke={LINE} strokeWidth={2.3} fill="none" strokeLinecap="round" strokeDasharray="3.5 3.5" opacity={0.65}>
        <path d="M89 45a10 10 0 0 1 0 16" />
        <path d="M96 39a16 16 0 0 1 0 28" />
      </g>
      <path
        className="vls-na-slash"
        d="M87 38 L113 68"
        stroke="var(--comic-tone, var(--warn))"
        strokeWidth={3.2}
        strokeLinecap="round"
        fill="none"
      />
      <g className="vls-na-pawn">
        <Pawn x={144} yb={88} s={15} eyes gaze={-2} />
        <g className="vls-na-arm">
          <circle cx={130} cy={57} r={3.2} fill={YOU} />
          <circle cx={158} cy={57} r={3.2} fill={YOU} />
        </g>
      </g>
    </>
  );
}

/** Native bandwidth adaptation: packets squeeze cleanly through a narrowing funnel as the TV scales smoothly. */
function SceneBandwidthLimited({ theme }: { theme: ComicTheme }) {
  return (
    <>
      <style>{`
.vls-bw-flow{animation:vlsBwFlow var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-bw-throat{transform-box:fill-box;transform-origin:center;animation:vlsBwThroat var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-bw-small{transform-box:fill-box;transform-origin:center;animation:vlsBwSmall var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
@keyframes vlsBwFlow{0%,8%{transform:translateX(-8px);opacity:.4}42%,100%{transform:translateX(5px);opacity:1}}
@keyframes vlsBwThroat{0%,20%,100%{transform:scaleY(1)}46%,76%{transform:scaleY(.68)}}
@keyframes vlsBwSmall{0%,38%{transform:scale(1)}56%,100%{transform:scale(.82)}}
${rmBlock(
  ["vls-bw-throat", "vls-bw-small"],
  [
    [".vls-bw-throat", "transform:scaleY(.68)"],
    [".vls-bw-small", "transform:scale(.82)"],
  ],
)}
${rmBlock(["vls-bw-flow"], [[".vls-bw-flow", "opacity:1;transform:none"]], false)}
`}</style>
      <Frame theme={theme} result />
      <Floor />
      <Pawn x={30} yb={88} s={14} eyes gaze={2} />
      <path
        className="vls-bw-throat"
        d="M52 40 H74 L92 50 V58 L74 68 H52"
        fill="none"
        stroke={WARN}
        strokeWidth={2.6}
        strokeLinejoin="round"
        strokeLinecap="round"
      />
      <path d="M92 54 H110" stroke={WARN} strokeWidth={3.6} strokeLinecap="round" />
      <g className="vls-bw-flow" fill={STAR_GOLD}>
        <circle cx={60} cy={54} r={4} fill={MINT} />
        <circle cx={74} cy={54} r={3.8} />
        <circle cx={101} cy={54} r={2.8} />
      </g>
      <g className="vls-bw-small">
        <MiniTv x={115} y={38} w={50} h={34} />
      </g>
    </>
  );
}

/** Native CPU adaptation: warm CPU chip heats up, one frame drops away, TV eases down cleanly. */
function SceneEncoderLimited({ theme }: { theme: ComicTheme }) {
  return (
    <>
      <style>{`
.vls-en-frame{animation:vlsEnFlow var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-en-drop{transform-box:fill-box;transform-origin:center;animation:vlsEnDrop var(--comic-duration,3.2s) ease-in var(--comic-repeat,1) both}
.vls-en-heat{animation:vlsEnHeat var(--comic-duration,3.2s) ease-out var(--comic-repeat,1) both}
.vls-en-small{transform-box:fill-box;transform-origin:center;animation:vlsEnSmall var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
@keyframes vlsEnFlow{0%,10%{transform:translateX(-6px);opacity:0}28%,64%{transform:none;opacity:1}80%,100%{transform:translateX(6px);opacity:0}}
@keyframes vlsEnDrop{0%,38%{transform:none;opacity:1}64%,100%{transform:translateY(14px) rotate(14deg);opacity:0}}
@keyframes vlsEnHeat{0%,10%{transform:translateY(4px);opacity:.35}38%,100%{transform:none;opacity:1}}
@keyframes vlsEnSmall{0%,42%{transform:scale(1)}60%,100%{transform:scale(.84)}}
${rmBlock(
  ["vls-en-frame", "vls-en-drop", "vls-en-small"],
  [
    [".vls-en-frame", "opacity:1;transform:none"],
    [".vls-en-drop", "opacity:0;transform:translateY(14px)"],
    [".vls-en-small", "transform:scale(.84)"],
  ],
)}
${rmBlock(["vls-en-heat"], [[".vls-en-heat", "opacity:1;transform:none"]], false)}
`}</style>
      <Frame theme={theme} result />
      <Floor />
      <Pawn x={28} yb={88} s={13} eyes gaze={2} />
      <g fill="none" stroke={WARN} strokeWidth={2.3}>
        <rect x={49} y={42} width={34} height={28} rx={6} fill="var(--paper)" />
        <path d="M56 37v5m10-5v5m10-5v5M56 70v5m10-5v5m10-5v5" strokeLinecap="round" />
      </g>
      <g className="vls-en-heat" stroke={WARN} strokeWidth={2.1} strokeLinecap="round">
        <path d="M58 31l-3-5m8 5v-6m8 6l3-5" />
      </g>
      <g className="vls-en-frame" fill={STAR_GOLD}>
        <rect x={92} y={46} width={10} height={9} rx={2} />
      </g>
      <g className="vls-en-drop">
        <rect x={92} y={62} width={10} height={9} rx={2} fill={DANGER} />
        <RedX cx={97} cy={66.5} arm={2.8} />
      </g>
      <g className="vls-en-small">
        <MiniTv x={115} y={38} w={50} h={34} />
      </g>
    </>
  );
}

/** Generic warning: cute pawn looks curiously at a friendly bouncing amber '!' triangle — unmistakable at a glance. */
function SceneWarning({ theme }: { theme: ComicTheme }) {
  return (
    <>
      <style>{`
.vls-wn-badge{transform-box:fill-box;transform-origin:50% 80%;animation:vlsWnBadge var(--comic-duration,3.2s) cubic-bezier(.25,1.5,.45,1) var(--comic-repeat,1) both}
.vls-wn-eyes{transform-box:fill-box;transform-origin:center;animation:vlsWnBlink var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-wn-pawn{transform-box:fill-box;transform-origin:50% 100%;animation:vlsWnTilt var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
@keyframes vlsWnBadge{0%,10%{transform:scale(.85) translateY(3px)}24%{transform:scale(1.1) translateY(-4px) rotate(-4deg)}34%{transform:scale(.98) rotate(3deg)}44%,100%{transform:none}}
@keyframes vlsWnBlink{0%,62%,70%,100%{transform:scaleY(1)}66%{transform:scaleY(.12)}}
@keyframes vlsWnTilt{0%,14%,54%,100%{transform:none}28%{transform:rotate(5deg)}}
${rmBlock(["vls-wn-badge", "vls-wn-eyes", "vls-wn-pawn"], [[".vls-wn-badge,.vls-wn-eyes,.vls-wn-pawn", "transform:none"]], false)}
`}</style>
      <Frame theme={theme} result />
      <Floor />
      <Pawn x={58} yb={88} s={16} eyes gaze={2} eyeClassName="vls-wn-eyes" className="vls-wn-pawn" />
      <g className="vls-wn-badge">
        <path
          d="M120 26 L146 74 Q149 79 143 79 H97 Q91 79 94 74 Z"
          fill="var(--paper)"
          stroke="var(--comic-tone, var(--warn))"
          strokeWidth={2.8}
          strokeLinejoin="round"
        />
        <path d="M120 44v15" stroke="var(--comic-tone, var(--warn))" strokeWidth={3.4} strokeLinecap="round" />
        <circle cx={120} cy={68} r={2.3} fill="var(--comic-tone, var(--warn))" />
      </g>
    </>
  );
}

function SceneMediaStatus({ theme, state }: {
  theme: ComicTheme; state: "ready" | "ended";
}) {
  const colour = "var(--comic-tone, var(--ink))";
  return <>
    <style>{`
.vls-media-watcher{transform-box:fill-box;transform-origin:50% 100%;animation:vlsMediaWatch var(--comic-duration,3.2s) cubic-bezier(.25,1.5,.45,1) var(--comic-repeat,1) both}
.vls-media-ended{animation-name:vlsMediaRest}
.vls-media-star{transform-box:fill-box;transform-origin:center;animation:vlsMediaStar var(--comic-duration,3.2s) cubic-bezier(.3,1.5,.5,1) var(--comic-repeat,1) both}
@keyframes vlsMediaWatch{0%,12%{transform:none}24%{transform:translateY(-6px) rotate(3deg)}36%,100%{transform:none}}
@keyframes vlsMediaRest{0%,36%,100%{transform:none}16%{transform:translateX(3px) rotate(3deg)}}
@keyframes vlsMediaStar{0%,18%{opacity:0;transform:scale(0) rotate(-18deg)}32%{opacity:1;transform:scale(1.25) rotate(0)}46%,100%{opacity:1;transform:scale(1)}}
${rmBlock(["vls-media-watcher", "vls-media-star"], [[".vls-media-watcher,.vls-media-star", "transform:none;opacity:1"]], false)}
`}</style>
    <Frame theme={theme} result />
    <Floor />
    <Pawn x={40} yb={88} s={15} eyes={state === "ended" ? "closed" : true} host={state === "ended"} gaze={2}
      className={`vls-media-watcher${state === "ended" ? " vls-media-ended" : ""}`} />
    <MiniTv x={72} y={32} w={74} h={46} />
    {state === "ready" ? (
      <>
        <path d="m97 55 9 8 17-19" stroke={colour} strokeWidth={3.8} strokeLinecap="round" strokeLinejoin="round" fill="none" />
        <Star x={154} y={24} r={6} className="vls-media-star" baseOpacity={0} />
        <Star x={163} y={38} r={3.5} className="vls-media-star" baseOpacity={0} />
      </>
    ) : (
      <>
        <rect x={100} y={45} width={18} height={18} rx={4.5} fill={INK_STAGE} opacity={0.75} />
        <Moon x={156} y={26} k={1.15} />
      </>
    )}
  </>;
}

/** Browser action states: bring our cute living-room Pawn into every browser action on the compact 5:3 postcard stage. */
function SceneBrowserAction({ theme, action }: {
  theme: ComicTheme; action: "refresh" | "update" | "export-failed" | "copy-failed" | "settings-failed";
}) {
  const colour = "var(--comic-tone, var(--ink))";
  return <>
    <style>{`
.vls-browser-refresh{transform-box:fill-box;transform-origin:center;animation:vlsBrowserRefresh var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-browser-update{transform-box:fill-box;transform-origin:center;animation:vlsBrowserLift var(--comic-duration,3.2s) cubic-bezier(.25,1.5,.45,1) var(--comic-repeat,1) both}
.vls-browser-star{transform-box:fill-box;transform-origin:center;animation:vlsBrowserStar var(--comic-duration,3.2s) cubic-bezier(.3,1.5,.5,1) var(--comic-repeat,1) both}
.vls-browser-export-failed,.vls-browser-copy-failed,.vls-browser-settings-failed{animation:vlsBrowserRefuse var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
@keyframes vlsBrowserRefresh{0%{transform:rotate(-360deg)}16%{transform:rotate(-280deg) scale(.9)}38%{transform:rotate(-16deg) scale(.92)}50%,100%{transform:none}}
@keyframes vlsBrowserLift{0%,10%{transform:translateY(4px)}24%{transform:translateY(-5px) scale(1.06)}36%,100%{transform:none}}
@keyframes vlsBrowserStar{0%,20%{opacity:0;transform:scale(0)}34%{opacity:1;transform:scale(1.25)}48%,100%{opacity:1;transform:scale(1)}}
@keyframes vlsBrowserRefuse{0%{transform:none}10%{transform:translateX(-4px)}18%{transform:translateX(4px)}26%{transform:translateX(-2px)}34%,100%{transform:none}}
${rmBlock(["vls-browser-refresh", "vls-browser-update", "vls-browser-star", "vls-browser-export-failed", "vls-browser-copy-failed", "vls-browser-settings-failed"], [
  [".vls-browser-star", "opacity:1;transform:none"],
], false)}
`}</style>
    <Frame theme={theme} result />
    <Floor />
    <Pawn x={36} yb={88} s={14} eyes gaze={2} className={action === "update" ? "vls-browser-update" : undefined} />
    {action === "settings-failed" ? (
      <BrowserWindow x={66} y={24} w={92} h={58}>
        <path d="M80 46h54M80 57h54M80 68h54" stroke={LINE} strokeWidth={2.4} strokeLinecap="round" />
        <g className="vls-browser-settings-failed" fill="var(--paper)" stroke={SKY} strokeWidth={2.4}>
          <circle cx={96} cy={46} r={4} /><circle cx={120} cy={57} r={4} /><circle cx={104} cy={68} r={4} />
        </g>
        <RedX cx={148} cy={72} arm={8} />
      </BrowserWindow>
    ) : action === "refresh" ? (
      <BrowserWindow x={66} y={24} w={92} h={58}>
        <path className="vls-browser-refresh" d="M106 47a13 13 0 1 1-1 15m1-15h10m-10 0V37" stroke={SKY} strokeWidth={2.8} strokeLinecap="round" strokeLinejoin="round" fill="none" />
      </BrowserWindow>
    ) : action === "update" ? (
      <>
        <BrowserWindow x={62} y={26} w={58} h={54}>
          <path d="M72 48h34M72 60h22" stroke={LINE} strokeWidth={2.8} strokeLinecap="round" />
        </BrowserWindow>
        <g className="vls-browser-update">
          <rect x={126} y={32} width={34} height={44} rx={9} fill="var(--paper)" stroke={SKY} strokeWidth={2.3} />
          <path d="M143 64V44m-7 7 7-7 7 7" stroke={SKY} strokeWidth={2.8} strokeLinecap="round" strokeLinejoin="round" fill="none" />
        </g>
        <Star x={162} y={24} r={5.5} className="vls-browser-star" baseOpacity={0} />
      </>
    ) : action === "export-failed" ? (
      <>
        <BrowserWindow x={60} y={26} w={54} h={54}>
          <path d="M72 68V56m12 12V47m12 21V53m10 15V44" stroke={SKY} strokeWidth={5} strokeLinecap="round" />
        </BrowserWindow>
        <g className="vls-browser-export-failed">
          <rect x={120} y={30} width={38} height={46} rx={8} fill="var(--paper)" stroke={colour} strokeWidth={2.2} />
          <path d="M129 44h20M129 54h14M129 64h20" stroke={LINE} strokeWidth={2.4} strokeLinecap="round" />
        </g>
        <RedX cx={154} cy={72} arm={8} />
      </>
    ) : (
      <>
        <rect x={76} y={32} width={44} height={46} rx={8} fill="var(--paper)" stroke={LINE} strokeWidth={2.2} />
        <g className="vls-browser-copy-failed">
          <rect x={94} y={22} width={44} height={46} rx={8} fill="var(--paper)" stroke={colour} strokeWidth={2.2} />
          <path d="M104 37h24M104 47h16M104 57h24" stroke={LINE} strokeWidth={2.4} strokeLinecap="round" />
        </g>
        <RedX cx={144} cy={68} arm={8} />
      </>
    )}
  </>;
}

function SceneSourceSwitching({ theme }: { theme: ComicTheme }) {
  return <>
    <style>{`
.vls-source-host{transform-box:fill-box;transform-origin:50% 100%;animation:vlsSourceHost var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
@keyframes vlsSourceHost{0%,38%,100%{transform:none}14%{transform:translateX(3px) rotate(4deg)}}
${rmBlock(["vls-source-host"], [], false)}
`}</style>
    <Frame theme={theme} result />
    <Floor />
    <Pawn x={28} yb={88} s={13} eyes host gaze={2} className="vls-source-host" />
    <BrowserWindow x={48} y={36} w={48} h={38}>
      <path d="M55 66l12-16 8 10 6-6 9 12Z" fill={SKY} />
    </BrowserWindow>
    <RedX cx={108} cy={58} arm={7.5} />
    <MiniTv x={120} y={38} w={46} h={34} />
  </>;
}

/* ------------------------------ component ------------------------------ */
const SCENES: Record<ComicKind, (props: { theme: ComicTheme }) => ReactNode> = {
  "connecting-p2p": (p) => <SceneConnecting {...p} sfu={false} />,
  "connecting-sfu": (p) => <SceneConnecting {...p} sfu />,
  "signal-connecting": (p) => <SceneSignal {...p} state="connecting" />,
  "signal-recovering": (p) => <SceneSignal {...p} state="recovering" />,
  "signal-offline": (p) => <SceneSignal {...p} state="offline" />,
  "signal-connected": (p) => <SceneSignal {...p} state="connected" />,
  "signal-failed": (p) => <SceneSignal {...p} state="failed" />,
  "media-ready": (p) => <SceneMediaStatus {...p} state="ready" />,
  "share-ended": (p) => <SceneMediaStatus {...p} state="ended" />,
  "page-refresh": (p) => <SceneBrowserAction {...p} action="refresh" />,
  "update-available": (p) => <SceneBrowserAction {...p} action="update" />,
  "debug-export-failed": (p) => <SceneBrowserAction {...p} action="export-failed" />,
  "copy-failed": (p) => <SceneBrowserAction {...p} action="copy-failed" />,
  "source-failed": SceneSourceSwitching,
  "settings-failed": (p) => <SceneBrowserAction {...p} action="settings-failed" />,
  "host-paused": ScenePaused,
  recovering: SceneRecovering,
  "route-failed": SceneRouteFailed,
  "playback-failed": ScenePlaybackFailed,
  "no-audio": SceneNoAudio,
  "bandwidth-limited": SceneBandwidthLimited,
  "encoder-limited": SceneEncoderLimited,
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
      data-comic-tone={resolvedTone}
      data-comic-motion={resolvedMotion}
      aria-hidden="true"
      focusable="false"
      xmlns="http://www.w3.org/2000/svg"
    >
      <g className="lr-comic-content">{SCENES[kind]({ theme })}</g>
    </svg>
  );
});
