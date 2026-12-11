// Contextual explanation scenes that depict non-obvious spatial or system models:
// direct P2P vs server forwarding, local App approval/connection, codec packaging,
// diagnostic export, and empty source lists.
import {
  BrowserWindow,
  FAINT,
  Frame,
  MiniTv,
  Pawn,
  SKY,
  ServerBox,
  Star,
  rmBlock,
} from "../Comic";
import { BrandMark } from "../BrandMark";
import type { GeneralHintKind, HintScene } from "../../../ui/visual-kinds";

const INK = "var(--ink)";

const hintCodec: HintScene = ({ theme }) => (
  <>
    <style>{`
.vls-codec-piece{animation:vlsCodecPiece var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-codec-packets{transform-box:fill-box;transform-origin:left;animation:vlsCodecPackets var(--comic-duration,3.2s) ease-out var(--comic-repeat,1) both}
@keyframes vlsCodecPiece{0%,8%{transform:translateX(-10px)}28%,100%{transform:none}}
@keyframes vlsCodecPackets{0%,18%{transform:scaleX(0)}42%,100%{transform:none}}
${rmBlock(["vls-codec-piece", "vls-codec-packets"], [[".vls-codec-piece,.vls-codec-packets", "transform:none"]])}
`}</style>
    <Frame x={4} w={152} theme={theme} />
    <Frame x={164} w={152} theme={theme} result />
    <MiniTv x={28} y={24} w={60} h={39} />
    <path d="M97 32h10a4 4 0 1 0 8 0h10v10a4 4 0 1 0 0 8v10h-28Z" fill="var(--paper)" stroke={INK} strokeWidth={2} />
    <path className="vls-codec-piece" d="M183 33h10a4 4 0 1 0 8 0h10v10a4 4 0 1 0 0 8v10h-28Z" fill="var(--paper)" stroke={INK} strokeWidth={2} />
    <path className="vls-codec-packets" d="M227 36h60m-60 12h60m-60 12h60" stroke={INK} strokeWidth={2} strokeDasharray="9 6" />
  </>
);

const hintDebugExport: HintScene = ({ theme }) => (
  <>
    <style>{`
.vls-export-report{animation:vlsExportReport var(--comic-duration,3.2s) ease-out var(--comic-repeat,1) both}
.vls-export-arrow{animation:vlsExportArrow var(--comic-duration,3.2s) ease-out var(--comic-repeat,1) both}
@keyframes vlsExportReport{0%,8%{opacity:0;transform:translateY(-8px)}30%,100%{opacity:1;transform:none}}
@keyframes vlsExportArrow{0%,26%{opacity:0}42%,100%{opacity:1}}
${rmBlock(["vls-export-report", "vls-export-arrow"], [[".vls-export-report,.vls-export-arrow", "opacity:1;transform:none"]])}
`}</style>
    <Frame x={4} w={152} theme={theme} />
    <Frame x={164} w={152} theme={theme} result />
    <path d="M32 72H128" stroke={INK} strokeWidth={2.5} strokeLinecap="round" />
    <g fill={INK}>
      <rect x={40} y={54} width={12} height={18} rx={2.5} />
      <rect x={62} y={36} width={12} height={36} rx={2.5} />
      <rect x={84} y={46} width={12} height={26} rx={2.5} />
      <rect x={106} y={26} width={12} height={46} rx={2.5} />
    </g>
    <g className="vls-export-report">
      <rect x={218} y={14} width={44} height={42} rx={5} fill="var(--paper)" stroke={INK} strokeWidth={2.5} />
      <path d="M228 45V35M240 45V25M252 45V31" stroke={INK} strokeWidth={5} strokeLinecap="round" />
    </g>
    <path className="vls-export-arrow" d="M240 61V73M234 68L240 74L246 68" fill="none"
      stroke={INK} strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" />
    <path d="M215 74V84H265V74" fill="none"
      stroke={INK} strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" />
  </>
);

const hintNoSources: HintScene = ({ theme }) => (
  <>
    <style>{`
.vls-source-look{transform-box:fill-box;transform-origin:50% 100%;animation:vlsSourceLook var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
@keyframes vlsSourceLook{0%,8%,42%,100%{transform:none}22%{transform:rotate(7deg)}}
${rmBlock(["vls-source-look"], [[".vls-source-look", "transform:none"]], false)}
`}</style>
    <Frame x={4} w={312} theme={theme} result />
    <Pawn x={53} yb={79} s={15} eyes gaze={2} className="vls-source-look" />
    <BrowserWindow x={94} y={14} w={172} h={67}>
      <rect x={124} y={36} width={112} height={30} rx={4} fill="none" stroke={FAINT} strokeWidth={2} strokeDasharray="4 4" />
      <path d="M172 51h16" stroke={INK} strokeWidth={2.5} strokeLinecap="round" />
    </BrowserWindow>
  </>
);

/* hint-route-p2p: [two pawns apart] → [direct neutral arc pawn→pawn,
   route dot on the apex]. Demo: arc draws 6-28%, both pawns hop 30-42%,
   panel-1 pair blinks at 64%; rest ~58%. */
const hintRouteP2p: HintScene = ({ theme }) => (
  <>
    <style>{`
.vls-p2p-eyes{transform-box:fill-box;transform-origin:center;animation:vlsP2pBlink var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-p2p-arc{stroke-dasharray:1;animation:vlsP2pArc var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-p2p-hop{animation:vlsP2pHop var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
@keyframes vlsP2pBlink{0%,60%,68%,100%{transform:scaleY(1)}64%{transform:scaleY(.12)}}
@keyframes vlsP2pArc{0%,6%{stroke-dashoffset:1}28%,100%{stroke-dashoffset:0}}
@keyframes vlsP2pHop{0%,30%{transform:translateY(0)}36%{transform:translateY(-4px)}42%,100%{transform:translateY(0)}}
${rmBlock(
  ["vls-p2p-eyes", "vls-p2p-arc", "vls-p2p-hop"],
  [
    [".vls-p2p-arc", "stroke-dashoffset:0"],
    [".vls-p2p-eyes,.vls-p2p-hop", "transform:none"],
  ],
)}
`}</style>
    <Frame x={4} w={152} theme={theme} />
    <Frame x={164} w={152} theme={theme} result />
    <Pawn x={42} yb={74} s={9} eyes gaze={2} eyeClassName="vls-p2p-eyes" />
    <Pawn x={118} yb={74} s={9} color={SKY} eyes gaze={-2} eyeClassName="vls-p2p-eyes" />
    <g fill={FAINT}>
      <circle cx={74} cy={60} r={1.5} />
      <circle cx={88} cy={60} r={1.5} />
    </g>
    <g className="vls-p2p-hop">
      <Pawn x={202} yb={74} s={9} eyes />
      <Pawn x={278} yb={74} s={9} color={SKY} eyes />
    </g>
    <path
      className="vls-p2p-arc"
      d="M213 58 Q240 30 267 58"
      pathLength={1}
      stroke={INK}
      strokeWidth={3}
      strokeLinecap="round"
      fill="none"
    />
    <circle cx={240} cy={44} r={3.5} fill={INK} />
  </>
);

/* hint-route-sfu: [two pawns apart] → [two neutral arcs detour up
   through a server box]. Demo: left arc 6-24%, right arc 14-32%,
   both pawns hop 34-46%, panel-1 pair blinks at 64%; rest ~54%. */
const hintRouteSfu: HintScene = ({ theme }) => (
  <>
    <style>{`
.vls-sfu-eyes{transform-box:fill-box;transform-origin:center;animation:vlsSfuBlink var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-sfu-a1{stroke-dasharray:1;animation:vlsSfuA1 var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-sfu-a2{stroke-dasharray:1;animation:vlsSfuA2 var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-sfu-hop{animation:vlsSfuHop var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
@keyframes vlsSfuBlink{0%,60%,68%,100%{transform:scaleY(1)}64%{transform:scaleY(.12)}}
@keyframes vlsSfuA1{0%,6%{stroke-dashoffset:1}24%,100%{stroke-dashoffset:0}}
@keyframes vlsSfuA2{0%,14%{stroke-dashoffset:1}32%,100%{stroke-dashoffset:0}}
@keyframes vlsSfuHop{0%,34%{transform:translateY(0)}40%{transform:translateY(-4px)}46%,100%{transform:translateY(0)}}
${rmBlock(
  ["vls-sfu-eyes", "vls-sfu-a1", "vls-sfu-a2", "vls-sfu-hop"],
  [
    [".vls-sfu-a1,.vls-sfu-a2", "stroke-dashoffset:0"],
    [".vls-sfu-eyes,.vls-sfu-hop", "transform:none"],
  ],
)}
`}</style>
    <Frame x={4} w={152} theme={theme} />
    <Frame x={164} w={152} theme={theme} result />
    <Pawn x={42} yb={74} s={9} eyes gaze={2} eyeClassName="vls-sfu-eyes" />
    <Pawn x={118} yb={74} s={9} color={SKY} eyes gaze={-2} eyeClassName="vls-sfu-eyes" />
    <g fill={FAINT}>
      <circle cx={74} cy={60} r={1.5} />
      <circle cx={88} cy={60} r={1.5} />
    </g>
    <ServerBox x={228} y={12} />
    <g className="vls-sfu-hop">
      <Pawn x={200} yb={76} s={9} eyes />
      <Pawn x={280} yb={76} s={9} color={SKY} eyes />
    </g>
    <path
      className="vls-sfu-a1"
      d="M209 60 Q219 34 232 29"
      pathLength={1}
      stroke={INK}
      strokeWidth={3}
      strokeLinecap="round"
      fill="none"
    />
    <path
      className="vls-sfu-a2"
      d="M271 60 Q261 34 248 29"
      pathLength={1}
      stroke={INK}
      strokeWidth={3}
      strokeLinecap="round"
      fill="none"
    />
  </>
);

const hintClientSite: HintScene = ({ theme }) => (
  <>
    <style>{`
.vls-site-page{animation:vlsSitePage var(--comic-duration,3.2s) ease-out var(--comic-repeat,1) both}
.vls-site-star{transform-box:fill-box;transform-origin:center;animation:vlsSiteStar var(--comic-duration,3.2s) cubic-bezier(.3,1.5,.5,1) var(--comic-repeat,1) both}
@keyframes vlsSitePage{0%,8%{transform:translateY(4px);opacity:0}28%,100%{transform:none;opacity:1}}
@keyframes vlsSiteStar{0%,28%{opacity:0;transform:scale(0)}36%{opacity:1;transform:scale(1.2)}44%,100%{opacity:1;transform:scale(1)}}
${rmBlock(
  ["vls-site-page", "vls-site-star"],
  [[".vls-site-page,.vls-site-star", "transform:none;opacity:1"]],
)}
`}</style>
    <Frame x={4} w={152} theme={theme} />
    <Frame x={164} w={152} theme={theme} result />
    <BrowserWindow x={24} y={18} w={120} h={64} />
    <Pawn x={44} yb={75} s={8} eyes />
    <ServerBox x={74} y={42} w={36} h={24} />
    <BrowserWindow x={184} y={18} w={120} h={64} />
    <g className="vls-site-page">
      <Pawn x={205} yb={75} s={8} eyes />
      <MiniTv x={232} y={40} w={54} h={30} />
    </g>
    <Star x={290} y={37} r={5} className="vls-site-star" baseOpacity={0} />
  </>
);

export const GENERAL_SCENES: Record<GeneralHintKind, HintScene> = {
  "hint-codec": hintCodec,
  "hint-debug-export": hintDebugExport,
  "hint-no-sources": hintNoSources,
  "hint-route-p2p": hintRouteP2p,
  "hint-route-sfu": hintRouteSfu,
  "hint-app-ready": () => <g transform="translate(112 0)" color={INK}><BrandMark size={96} motion="loop" /></g>,
  "hint-client-site": hintClientSite,
};
