// Contextual living-room hint scenes on a compact 180x108 (5:3) postcard stage:
// direct P2P vs server forwarding, local App ready, shareable browser link,
// codec packaging, diagnostic report parcel, and empty window search.
import {
  BrowserWindow,
  FAINT,
  Frame,
  Floor,
  LIVE,
  MINT,
  MiniTv,
  Pawn,
  SKY,
  ServerBox,
  Star,
  WARN,
  rmBlock,
} from "../Comic";
import { BrandMark } from "../BrandMark";
import type { GeneralHintKind, HintScene } from "../../../ui/visual-kinds";

const INK = "var(--ink)";

/* hint-codec: MiniTv puffs frames through a friendly snapping encoder badge
   (with a golden sparkle) into neat streaming dots watched by a nodding pawn. */
const hintCodec: HintScene = ({ theme }) => (
  <>
    <style>{`
.vls-codec-box{transform-box:fill-box;transform-origin:center;animation:vlsCodecBox var(--comic-duration,3.2s) cubic-bezier(.25,1.45,.45,1) var(--comic-repeat,1) both}
.vls-codec-stream{animation:vlsCodecStream var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-codec-star{transform-box:fill-box;transform-origin:center;animation:vlsCodecStar var(--comic-duration,3.2s) cubic-bezier(.3,1.5,.5,1) var(--comic-repeat,1) both}
.vls-codec-nod{transform-box:fill-box;transform-origin:50% 100%;animation:vlsCodecNod var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
@keyframes vlsCodecBox{0%,8%{transform:scale(.9)}20%{transform:scale(1.1) rotate(-3deg)}32%,100%{transform:none}}
@keyframes vlsCodecStream{0%,16%{transform:translateX(-8px);opacity:.2}40%,82%{transform:translateX(4px);opacity:1}100%{transform:translateX(7px);opacity:.3}}
@keyframes vlsCodecStar{0%,18%{opacity:0;transform:scale(0) rotate(-20deg)}32%{opacity:1;transform:scale(1.22) rotate(0)}44%,100%{opacity:1;transform:scale(1)}}
@keyframes vlsCodecNod{0%,34%,62%,100%{transform:none}46%{transform:translateY(-3px) rotate(-3deg)}}
${rmBlock(
  ["vls-codec-box", "vls-codec-stream", "vls-codec-star", "vls-codec-nod"],
  [
    [".vls-codec-box,.vls-codec-stream,.vls-codec-star,.vls-codec-nod", "transform:none;opacity:1"],
  ],
)}
`}</style>
    <Frame theme={theme} result />
    <Floor />
    <MiniTv x={14} y={40} w={46} h={32} />
    <path d="M32 50l11 6-11 6Z" fill={MINT} />
    <path d="M64 56h10" stroke={FAINT} strokeWidth={2.2} strokeDasharray="3 3" strokeLinecap="round" fill="none" />
    <g className="vls-codec-box">
      <rect x={76} y={41} width={30} height={28} rx={8} fill="var(--paper)" stroke={INK} strokeWidth={2.1} />
      <rect x={84} y={49} width={14} height={12} rx={3.5} fill={SKY} />
    </g>
    <Star x={110} y={34} r={5.2} className="vls-codec-star" baseOpacity={0} />
    <g className="vls-codec-stream" strokeLinecap="round" fill="none">
      <path d="M113 51h19" stroke={SKY} strokeWidth={3.2} strokeDasharray="7 6" />
      <path d="M113 61h16" stroke={MINT} strokeWidth={3.2} strokeDasharray="10 6" />
    </g>
    <Pawn x={152} yb={88} s={14} color={SKY} eyes gaze={-2} className="vls-codec-nod" />
  </>
);

/* hint-debug-export: cute pawn packs lively signal bars into a tidy rounded
   diagnostic parcel that bounces cleanly into the tray with a golden star. */
const hintDebugExport: HintScene = ({ theme }) => (
  <>
    <style>{`
.vls-export-bars{transform-box:fill-box;transform-origin:bottom;animation:vlsExportBars var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-export-parcel{transform-box:fill-box;transform-origin:center;animation:vlsExportParcel var(--comic-duration,3.2s) cubic-bezier(.25,1.45,.45,1) var(--comic-repeat,1) both}
.vls-export-star{transform-box:fill-box;transform-origin:center;animation:vlsExportStar var(--comic-duration,3.2s) cubic-bezier(.3,1.5,.5,1) var(--comic-repeat,1) both}
.vls-export-pawn{transform-box:fill-box;transform-origin:50% 100%;animation:vlsExportPawn var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
@keyframes vlsExportBars{0%,100%{transform:scaleY(1)}14%{transform:scaleY(1.12)}28%{transform:scaleY(.92)}}
@keyframes vlsExportParcel{0%,10%{opacity:0;transform:translate(-18px,-8px) scale(.85)}32%{opacity:1;transform:translateY(2px) scale(1.04)}42%,100%{opacity:1;transform:none}}
@keyframes vlsExportStar{0%,32%{opacity:0;transform:scale(0)}44%{opacity:1;transform:scale(1.25)}56%,100%{opacity:1;transform:scale(1)}}
@keyframes vlsExportPawn{0%,28%,56%,100%{transform:none}40%{transform:translateY(-4px) rotate(3deg)}}
${rmBlock(
  ["vls-export-bars", "vls-export-parcel", "vls-export-star", "vls-export-pawn"],
  [
    [".vls-export-bars,.vls-export-parcel,.vls-export-star,.vls-export-pawn", "opacity:1;transform:none"],
  ],
)}
`}</style>
    <Frame theme={theme} result />
    <Floor />
    <Pawn x={32} yb={88} s={14} eyes gaze={2} className="vls-export-pawn" />
    <g className="vls-export-bars">
      <rect x={57} y={64} width={7} height={18} rx={2.5} fill={SKY} />
      <rect x={68} y={50} width={7} height={32} rx={2.5} fill={MINT} />
      <rect x={79} y={58} width={7} height={24} rx={2.5} fill={SKY} />
    </g>
    <path d="M92 60h14m-4-4 4 4-4 4" fill="none" stroke={FAINT} strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" />
    <g className="vls-export-parcel">
      <rect x={114} y={30} width={44} height={38} rx={9} fill="var(--paper)" stroke={INK} strokeWidth={2.1} />
      <path d="M126 57V48M136 57V40M146 57V45" stroke={SKY} strokeWidth={4} strokeLinecap="round" />
    </g>
    <path d="M109 73v9h54v-9" fill="none" stroke={INK} strokeWidth={2.1} strokeLinecap="round" strokeLinejoin="round" />
    <Star x={160} y={24} r={5.2} className="vls-export-star" baseOpacity={0} />
  </>
);

/* hint-no-sources: curious pawn tilts its head with a floating amber '?' bubble
   while peeking into a friendly empty window. */
const hintNoSources: HintScene = ({ theme }) => (
  <>
    <style>{`
.vls-source-look{transform-box:fill-box;transform-origin:50% 100%;animation:vlsSourceLook var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-source-q{transform-box:fill-box;transform-origin:center;animation:vlsSourceQ var(--comic-duration,3.2s) cubic-bezier(.25,1.45,.45,1) var(--comic-repeat,1) both}
@keyframes vlsSourceLook{0%,8%,52%,100%{transform:none}24%{transform:rotate(8deg) translateY(-1px)}}
@keyframes vlsSourceQ{0%,14%{opacity:0;transform:translateY(5px) scale(.7)}32%{opacity:1;transform:translateY(-2px) scale(1.08)}46%,100%{opacity:1;transform:none}}
${rmBlock(["vls-source-look", "vls-source-q"], [[".vls-source-look,.vls-source-q", "transform:none;opacity:1"]], false)}
`}</style>
    <Frame theme={theme} result />
    <Floor />
    <Pawn x={40} yb={88} s={15} eyes gaze={2} className="vls-source-look" />
    <g className="vls-source-q">
      <circle cx={62} cy={30} r={10.5} fill="var(--paper)" stroke={WARN} strokeWidth={2.2} />
      <path d="M59.2 27.2a3 3 0 0 1 5.6.6c0 1.9-2.6 2.3-2.6 4" fill="none" stroke={WARN} strokeWidth={2.1} strokeLinecap="round" />
      <circle cx={62.2} cy={35.6} r={1.2} fill={WARN} />
    </g>
    <BrowserWindow x={78} y={26} w={84} h={56}>
      <rect x={92} y={44} width={56} height={24} rx={6} fill="none" stroke={FAINT} strokeWidth={2} strokeDasharray="4 4" />
      <path d="M113 56h14" stroke={FAINT} strokeWidth={2.4} strokeLinecap="round" />
    </BrowserWindow>
  </>
);

/* hint-route-p2p: two cheerful pawns toss a glowing orb straight across a high arc,
   popping a golden kirakira star at the peak and celebrating with a bouncy hop. */
const hintRouteP2p: HintScene = ({ theme }) => (
  <>
    <style>{`
.vls-p2p-eyes{transform-box:fill-box;transform-origin:center;animation:vlsP2pBlink var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-p2p-arc{stroke-dasharray:1;animation:vlsP2pArc var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-p2p-orb{transform-box:fill-box;transform-origin:center;animation:vlsP2pOrb var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-p2p-star{transform-box:fill-box;transform-origin:center;animation:vlsP2pStar var(--comic-duration,3.2s) cubic-bezier(.3,1.5,.5,1) var(--comic-repeat,1) both}
.vls-p2p-hop-a{transform-box:fill-box;transform-origin:50% 100%;animation:vlsP2pHop var(--comic-duration,3.2s) cubic-bezier(.25,1.5,.45,1) var(--comic-repeat,1) both}
.vls-p2p-hop-b{transform-box:fill-box;transform-origin:50% 100%;animation:vlsP2pHop var(--comic-duration,3.2s) cubic-bezier(.25,1.5,.45,1) .1s var(--comic-repeat,1) both}
@keyframes vlsP2pBlink{0%,62%,70%,100%{transform:scaleY(1)}66%{transform:scaleY(.12)}}
@keyframes vlsP2pArc{0%,6%{stroke-dashoffset:1}30%,100%{stroke-dashoffset:0}}
@keyframes vlsP2pOrb{0%,8%{opacity:0;transform:translate(-34px,16px) scale(.6)}22%{opacity:1;transform:translate(0,-3px) scale(1.15)}38%{opacity:1;transform:translate(34px,16px) scale(.9)}52%,100%{opacity:0;transform:translate(34px,16px) scale(.5)}}
@keyframes vlsP2pStar{0%,22%{opacity:0;transform:scale(0) rotate(-20deg)}36%{opacity:1;transform:scale(1.28) rotate(0)}48%,100%{opacity:1;transform:scale(1)}}
@keyframes vlsP2pHop{0%,32%{transform:none}40%{transform:translateY(-7px) scale(.96,1.06)}48%{transform:translateY(1px) scale(1.04,.96)}56%,100%{transform:none}}
${rmBlock(
  ["vls-p2p-eyes", "vls-p2p-arc", "vls-p2p-orb", "vls-p2p-star", "vls-p2p-hop-a", "vls-p2p-hop-b"],
  [
    [".vls-p2p-arc", "stroke-dashoffset:0"],
    [".vls-p2p-orb", "opacity:0"],
    [".vls-p2p-star", "opacity:1;transform:none"],
    [".vls-p2p-eyes,.vls-p2p-hop-a,.vls-p2p-hop-b", "transform:none"],
  ],
)}
`}</style>
    <Frame theme={theme} result />
    <Floor />
    <g className="vls-p2p-hop-a">
      <Pawn x={42} yb={88} s={15} eyes gaze={2} eyeClassName="vls-p2p-eyes" />
    </g>
    <g className="vls-p2p-hop-b">
      <Pawn x={138} yb={88} s={15} color={SKY} eyes gaze={-2} eyeClassName="vls-p2p-eyes" />
    </g>
    <path
      className="vls-p2p-arc"
      d="M58 58 Q90 18 122 58"
      pathLength={1}
      stroke={SKY}
      strokeWidth={3}
      strokeLinecap="round"
      fill="none"
    />
    <circle className="vls-p2p-orb" cx={90} cy={38} r={4.8} fill={MINT} stroke={LIVE} strokeWidth={1.8} />
    <Star x={90} y={22} r={6} className="vls-p2p-star" baseOpacity={0} />
  </>
);

/* hint-route-sfu: pawns bounce a glowing orb smoothly through a cozy centered
   relay hub whose green LEDs light up right on touchdown. */
const hintRouteSfu: HintScene = ({ theme }) => (
  <>
    <style>{`
.vls-sfu-eyes{transform-box:fill-box;transform-origin:center;animation:vlsSfuBlink var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-sfu-a1{stroke-dasharray:1;animation:vlsSfuA1 var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-sfu-a2{stroke-dasharray:1;animation:vlsSfuA2 var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-sfu-slots{animation:vlsSfuSlots var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-sfu-star{transform-box:fill-box;transform-origin:center;animation:vlsSfuStar var(--comic-duration,3.2s) cubic-bezier(.3,1.5,.5,1) var(--comic-repeat,1) both}
.vls-sfu-hop-a{transform-box:fill-box;transform-origin:50% 100%;animation:vlsSfuHop var(--comic-duration,3.2s) cubic-bezier(.25,1.5,.45,1) var(--comic-repeat,1) both}
.vls-sfu-hop-b{transform-box:fill-box;transform-origin:50% 100%;animation:vlsSfuHop var(--comic-duration,3.2s) cubic-bezier(.25,1.5,.45,1) .1s var(--comic-repeat,1) both}
@keyframes vlsSfuBlink{0%,62%,70%,100%{transform:scaleY(1)}66%{transform:scaleY(.12)}}
@keyframes vlsSfuA1{0%,6%{stroke-dashoffset:1}24%,100%{stroke-dashoffset:0}}
@keyframes vlsSfuSlots{0%,18%{opacity:.3}28%,100%{opacity:1}}
@keyframes vlsSfuA2{0%,22%{stroke-dashoffset:1}40%,100%{stroke-dashoffset:0}}
@keyframes vlsSfuStar{0%,24%{opacity:0;transform:scale(0)}38%{opacity:1;transform:scale(1.22)}50%,100%{opacity:1;transform:scale(1)}}
@keyframes vlsSfuHop{0%,38%{transform:none}46%{transform:translateY(-6px) scale(.96,1.06)}54%,100%{transform:none}}
${rmBlock(
  ["vls-sfu-eyes", "vls-sfu-a1", "vls-sfu-a2", "vls-sfu-slots", "vls-sfu-star", "vls-sfu-hop-a", "vls-sfu-hop-b"],
  [
    [".vls-sfu-a1,.vls-sfu-a2", "stroke-dashoffset:0"],
    [".vls-sfu-slots,.vls-sfu-star", "opacity:1;transform:none"],
    [".vls-sfu-eyes,.vls-sfu-hop-a,.vls-sfu-hop-b", "transform:none"],
  ],
)}
`}</style>
    <Frame theme={theme} result />
    <Floor />
    <ServerBox x={72} y={18} w={36} h={24} slotsClass="vls-sfu-slots" />
    <Star x={116} y={18} r={4.8} className="vls-sfu-star" baseOpacity={0} />
    <g className="vls-sfu-hop-a">
      <Pawn x={38} yb={88} s={15} eyes gaze={2} eyeClassName="vls-sfu-eyes" />
    </g>
    <g className="vls-sfu-hop-b">
      <Pawn x={142} yb={88} s={15} color={SKY} eyes gaze={-2} eyeClassName="vls-sfu-eyes" />
    </g>
    <path
      className="vls-sfu-a1"
      d="M52 60 Q58 32 70 30"
      pathLength={1}
      stroke={SKY}
      strokeWidth={2.8}
      strokeLinecap="round"
      fill="none"
    />
    <path
      className="vls-sfu-a2"
      d="M110 30 Q122 32 128 60"
      pathLength={1}
      stroke={SKY}
      strokeWidth={2.8}
      strokeLinecap="round"
      fill="none"
    />
  </>
);

/* hint-client-site: browser window hosts a cozy living room with a bouncing
   friend pawn, glowing Piik TV, and golden kirakira sparkles. */
const hintClientSite: HintScene = ({ theme }) => (
  <>
    <style>{`
.vls-site-page{animation:vlsSitePage var(--comic-duration,3.2s) cubic-bezier(.25,1.4,.45,1) var(--comic-repeat,1) both}
.vls-site-star{transform-box:fill-box;transform-origin:center;animation:vlsSiteStar var(--comic-duration,3.2s) cubic-bezier(.3,1.5,.5,1) var(--comic-repeat,1) both}
.vls-site-star-b{transform-box:fill-box;transform-origin:center;animation:vlsSiteStar var(--comic-duration,3.2s) cubic-bezier(.3,1.5,.5,1) .14s var(--comic-repeat,1) both}
@keyframes vlsSitePage{0%,8%{transform:translateY(6px);opacity:.35}26%{transform:translateY(-2px);opacity:1}34%,100%{transform:none;opacity:1}}
@keyframes vlsSiteStar{0%,26%{opacity:0;transform:scale(0) rotate(-18deg)}38%{opacity:1;transform:scale(1.26) rotate(0)}50%,100%{opacity:1;transform:scale(1)}}
${rmBlock(
  ["vls-site-page", "vls-site-star", "vls-site-star-b"],
  [[".vls-site-page,.vls-site-star,.vls-site-star-b", "transform:none;opacity:1"]],
)}
`}</style>
    <Frame theme={theme} result />
    <BrowserWindow x={20} y={18} w={128} h={72}>
      <g className="vls-site-page">
        <Pawn x={50} yb={84} s={13} eyes gaze={2} />
        <MiniTv x={78} y={38} w={58} h={34} />
        <path d="M101 48l12 6-12 6Z" fill={MINT} />
      </g>
    </BrowserWindow>
    <Star x={156} y={24} r={6} className="vls-site-star" baseOpacity={0} />
    <Star x={164} y={38} r={3.5} className="vls-site-star-b" baseOpacity={0} />
  </>
);

export const GENERAL_SCENES: Record<GeneralHintKind, HintScene> = {
  "hint-codec": hintCodec,
  "hint-debug-export": hintDebugExport,
  "hint-no-sources": hintNoSources,
  "hint-route-p2p": hintRouteP2p,
  "hint-route-sfu": hintRouteSfu,
  "hint-app-ready": () => <g transform="translate(48 12)" color={INK}><BrandMark size={84} motion="loop" /></g>,
  "hint-client-site": hintClientSite,
};
