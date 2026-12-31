// Contextual living-room hint scenes on a compact 180x108 (5:3) postcard stage:
// direct P2P catch, elevated server relay, local App mascot hero, pop-up browser
// living room, snapping codec press, tidy report parcel, and curious window peek.
import {
  BrowserWindow,
  COUCH,
  FAINT,
  Frame,
  Floor,
  LIVE,
  MINT,
  MiniTv,
  Pawn,
  PictureCard,
  Piika,
  QuestionBubble,
  SKY,
  ServerBox,
  Shadow,
  Star,
  rmBlock,
} from "../Comic";
import type { HintKind, HintScene } from "../../../ui/visual-kinds";

const INK = "var(--ink)";

/* hint-codec: raw picture block tumbles from MiniTv into a squashing codec press
   that pops a sparkle and shoots sleek streaming pills to a nodding blue friend. */
const hintCodec: HintScene = ({ theme }) => (
  <>
    <style>{`
.vls-codec-raw{transform-box:fill-box;transform-origin:center;animation:vlsCodecRaw var(--comic-duration,3.2s) ease-in var(--comic-repeat,1) both}
.vls-codec-box{transform-box:fill-box;transform-origin:center;animation:vlsCodecBox var(--comic-duration,3.2s) cubic-bezier(.25,1.45,.45,1) var(--comic-repeat,1) both}
.vls-codec-stream{animation:vlsCodecStream var(--comic-duration,3.2s) ease-out var(--comic-repeat,1) both}
.vls-codec-star{transform-box:fill-box;transform-origin:center;animation:vlsCodecStar var(--comic-duration,3.2s) cubic-bezier(.3,1.5,.5,1) var(--comic-repeat,1) both}
.vls-codec-nod{transform-box:fill-box;transform-origin:50% 100%;animation:vlsCodecNod var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-codec-eyes{transform-box:fill-box;transform-origin:center;animation:vlsCodecBlink var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
@keyframes vlsCodecRaw{0%{transform:translate(-8px,0) scale(.7);opacity:0}12%{opacity:1;transform:translate(2px,0) scale(1)}24%,100%{transform:translate(16px,0) scale(.5);opacity:0}}
@keyframes vlsCodecBox{0%,16%{transform:none}24%{transform:scale(1.14,.86) rotate(-3deg)}34%{transform:scale(.94,1.08) rotate(2deg)}44%,100%{transform:none}}
@keyframes vlsCodecStream{0%,22%{transform:translateX(-10px);opacity:0}38%{opacity:1;transform:translateX(2px)}78%{transform:translateX(8px);opacity:1}94%,100%{transform:translateX(12px);opacity:0}}
@keyframes vlsCodecStar{0%,22%{opacity:0;transform:scale(0) rotate(-20deg)}36%{opacity:1;transform:scale(1.24) rotate(0)}52%,100%{opacity:1;transform:scale(.95)}}
@keyframes vlsCodecNod{0%,38%,68%,100%{transform:none}48%{transform:translateY(-4px) scale(.96,1.06) rotate(-4deg)}58%{transform:scale(1.04,.95)}}
@keyframes vlsCodecBlink{0%,72%,80%,100%{transform:scaleY(1)}76%{transform:scaleY(.1)}}
${rmBlock(
  ["vls-codec-raw", "vls-codec-box", "vls-codec-stream", "vls-codec-star", "vls-codec-nod", "vls-codec-eyes"],
  [
    [".vls-codec-raw", "opacity:0"],
    [".vls-codec-box,.vls-codec-stream,.vls-codec-star,.vls-codec-nod,.vls-codec-eyes", "transform:none;opacity:1"],
  ],
)}
`}</style>
    <Frame theme={theme} />
    <Floor />
    <Shadow cx={37} theme={theme} rx={18} />
    <Shadow cx={152} theme={theme} rx={11} />
    <MiniTv x={14} y={40} w={46} h={32} />
    <path d="M32 50l11 6-11 6Z" fill={MINT} />
    <rect className="vls-codec-raw" x={60} y={51} width={9} height={9} rx={2.5} fill={MINT} />
    <g className="vls-codec-box">
      <rect x={75} y={40} width={30} height={30} rx={8.5} fill="var(--paper)" stroke={INK} strokeWidth={2.1} />
      <rect x={83} y={49} width={14} height={12} rx={3.5} fill={SKY} />
    </g>
    <Star x={108} y={32} r={5.4} className="vls-codec-star" baseOpacity={0} />
    <g className="vls-codec-stream" strokeLinecap="round" fill="none">
      <path d="M111 50h19" stroke={SKY} strokeWidth={3.4} strokeDasharray="8 5" />
      <path d="M111 60h16" stroke={MINT} strokeWidth={3.4} strokeDasharray="10 5" />
    </g>
    <Pawn x={152} yb={88} s={14} color={SKY} eyes gaze={-2} eyeClassName="vls-codec-eyes" className="vls-codec-nod" />
  </>
);

/* hint-debug-export: lively metric bars pack into a tidy parcel that arcs smoothly
   into the download tray with a cushioned landing bounce and sparkle. */
const hintDebugExport: HintScene = ({ theme }) => (
  <>
    <style>{`
.vls-export-b1{transform-box:fill-box;transform-origin:bottom;animation:vlsExportBar var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-export-b2{transform-box:fill-box;transform-origin:bottom;animation:vlsExportBar var(--comic-duration,3.2s) ease-in-out .12s var(--comic-repeat,1) both}
.vls-export-b3{transform-box:fill-box;transform-origin:bottom;animation:vlsExportBar var(--comic-duration,3.2s) ease-in-out .24s var(--comic-repeat,1) both}
.vls-export-parcel{transform-box:fill-box;transform-origin:50% 100%;animation:vlsExportParcel var(--comic-duration,3.2s) cubic-bezier(.25,1.45,.45,1) var(--comic-repeat,1) both}
.vls-export-star{transform-box:fill-box;transform-origin:center;animation:vlsExportStar var(--comic-duration,3.2s) cubic-bezier(.3,1.5,.5,1) var(--comic-repeat,1) both}
.vls-export-pawn{transform-box:fill-box;transform-origin:50% 100%;animation:vlsExportPawn var(--comic-duration,3.2s) cubic-bezier(.25,1.45,.45,1) var(--comic-repeat,1) both}
.vls-export-eyes{transform-box:fill-box;transform-origin:center;animation:vlsExportBlink var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
@keyframes vlsExportBar{0%,100%{transform:scaleY(1)}14%{transform:scaleY(1.22)}28%{transform:scaleY(.86)}40%{transform:scaleY(1)}}
@keyframes vlsExportParcel{0%,12%{opacity:0;transform:translate(-26px,-12px) scale(.75) rotate(-8deg)}32%{opacity:1;transform:translate(0,2px) scale(1.06,.92) rotate(2deg)}42%,100%{opacity:1;transform:none}}
@keyframes vlsExportStar{0%,32%{opacity:0;transform:scale(0) rotate(-18deg)}44%{opacity:1;transform:scale(1.26) rotate(0)}58%,100%{opacity:1;transform:scale(1)}}
@keyframes vlsExportPawn{0%,28%,60%,100%{transform:none}36%{transform:scale(1.06,.92)}44%{transform:translateY(-5px) scale(.96,1.06) rotate(3deg)}52%{transform:none}}
@keyframes vlsExportBlink{0%,68%,76%,100%{transform:scaleY(1)}72%{transform:scaleY(.1)}}
${rmBlock(
  ["vls-export-b1", "vls-export-b2", "vls-export-b3", "vls-export-parcel", "vls-export-star", "vls-export-pawn", "vls-export-eyes"],
  [
    [".vls-export-b1,.vls-export-b2,.vls-export-b3,.vls-export-parcel,.vls-export-star,.vls-export-pawn,.vls-export-eyes", "opacity:1;transform:none"],
  ],
)}
`}</style>
    <Frame theme={theme} />
    <Floor />
    <Shadow cx={30} theme={theme} rx={11} />
    <Shadow cx={136} theme={theme} rx={26} />
    <Pawn x={30} yb={88} s={14} eyes gaze={2} eyeClassName="vls-export-eyes" className="vls-export-pawn" />
    <rect className="vls-export-b1" x={55} y={64} width={7} height={18} rx={2.5} fill={SKY} />
    <rect className="vls-export-b2" x={66} y={50} width={7} height={32} rx={2.5} fill={MINT} />
    <rect className="vls-export-b3" x={77} y={58} width={7} height={24} rx={2.5} fill={SKY} />
    <path d="M90 58 Q100 50 108 58" fill="none" stroke={FAINT} strokeWidth={2.1} strokeDasharray="3 3" strokeLinecap="round" />
    <g className="vls-export-parcel">
      <rect x={114} y={30} width={44} height={38} rx={9} fill="var(--paper)" stroke={INK} strokeWidth={2.1} />
      <path d="M126 57V48M136 57V40M146 57V45" stroke={SKY} strokeWidth={4} strokeLinecap="round" />
    </g>
    <path d="M109 73v9h54v-9" fill="none" stroke={INK} strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" />
    <Star x={160} y={24} r={5.4} className="vls-export-star" baseOpacity={0} />
  </>
);

/* hint-no-sources: curious pawn leans forward peeking into an empty browser window that a
   thin scan line crosses and leaves empty, with a double-blink and bobbing amber '?' bubble. */
const hintNoSources: HintScene = ({ theme }) => (
  <>
    <style>{`
.vls-source-look{transform-box:fill-box;transform-origin:50% 100%;animation:vlsSourceLook var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-source-eyes{transform-box:fill-box;transform-origin:center;animation:vlsSourceBlink var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-source-q{transform-box:fill-box;transform-origin:center;animation:vlsSourceQ var(--comic-duration,3.2s) cubic-bezier(.25,1.45,.45,1) var(--comic-repeat,1) both}
.vls-source-scan{animation:vlsSourceScan var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
@keyframes vlsSourceLook{0%,100%{transform:none}22%{transform:translateX(4px) rotate(10deg)}56%{transform:translateX(3px) rotate(7deg)}78%{transform:rotate(-2deg)}}
@keyframes vlsSourceBlink{0%,36%,44%,52%,60%,100%{transform:scaleY(1)}40%,56%{transform:scaleY(.1)}}
@keyframes vlsSourceQ{0%,10%{transform:translateY(3px) scale(.88);opacity:.6}28%{transform:translateY(-4px) scale(1.08) rotate(-5deg);opacity:1}56%{transform:translateY(-2px) rotate(3deg);opacity:1}82%,100%{transform:translateY(0);opacity:.85}}
@keyframes vlsSourceScan{0%{transform:translateX(0);opacity:0}10%{opacity:.6}45%{transform:translateX(48px);opacity:.6}72%{transform:translateX(0);opacity:.45}84%,100%{transform:translateX(0);opacity:0}}
${rmBlock(
  ["vls-source-look", "vls-source-eyes", "vls-source-q", "vls-source-scan"],
  [
    [".vls-source-look,.vls-source-eyes,.vls-source-q", "transform:none;opacity:1"],
    [".vls-source-scan", "opacity:0;transform:none"],
  ],
  false,
)}
`}</style>
    <Frame theme={theme} />
    <Floor />
    <Shadow cx={38} theme={theme} rx={12} />
    <Shadow cx={118} theme={theme} rx={36} />
    <Pawn x={38} yb={88} s={15.5} eyes gaze={2} eyeClassName="vls-source-eyes" className="vls-source-look" />
    <QuestionBubble cx={58} cy={29} className="vls-source-q" />
    <BrowserWindow x={76} y={24} w={86} h={58}>
      <rect x={90} y={44} width={58} height={26} rx={6} fill="none" stroke={FAINT} strokeWidth={2} strokeDasharray="4 4" />
      <path className="vls-source-scan" d="M95 49v16" stroke={SKY} strokeWidth={2.2} strokeLinecap="round" opacity={0} />
    </BrowserWindow>
  </>
);

/* hint-route-p2p: energetic game of catch — green pawn crouches and tosses a glowing
   orb on a high parabolic arc to blue friend, who catches with a squash-and-stretch hop. */
const hintRouteP2p: HintScene = ({ theme }) => (
  <>
    <style>{`
.vls-p2p-eyes{transform-box:fill-box;transform-origin:center;animation:vlsP2pBlink var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-p2p-arc{stroke-dasharray:1;animation:vlsP2pArc var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-p2p-orb{transform-box:fill-box;transform-origin:center;animation:vlsP2pOrb var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-p2p-star{transform-box:fill-box;transform-origin:center;animation:vlsP2pStar var(--comic-duration,3.2s) cubic-bezier(.3,1.5,.5,1) var(--comic-repeat,1) both}
.vls-p2p-a{transform-box:fill-box;transform-origin:50% 100%;animation:vlsP2pToss var(--comic-duration,3.2s) cubic-bezier(.25,1.45,.45,1) var(--comic-repeat,1) both}
.vls-p2p-b{transform-box:fill-box;transform-origin:50% 100%;animation:vlsP2pCatch var(--comic-duration,3.2s) cubic-bezier(.25,1.45,.45,1) var(--comic-repeat,1) both}
.vls-p2p-sb{transform-box:fill-box;transform-origin:center;animation:vlsP2pShadowB var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
@keyframes vlsP2pBlink{0%,66%,74%,100%{transform:scaleY(1)}70%{transform:scaleY(.1)}}
@keyframes vlsP2pArc{0%,8%{stroke-dashoffset:1}36%,100%{stroke-dashoffset:0}}
@keyframes vlsP2pOrb{0%,8%{opacity:0;transform:translate(-34px,20px) scale(.65)}14%{opacity:1;transform:translate(-26px,6px) scale(1)}26%{opacity:1;transform:translate(0,-6px) scale(1.18)}40%{opacity:1;transform:translate(34px,18px) scale(.92)}52%,100%{opacity:0;transform:translate(36px,20px) scale(.5)}}
@keyframes vlsP2pStar{0%,22%{opacity:0;transform:scale(0) rotate(-20deg)}36%{opacity:1;transform:scale(1.28) rotate(0)}52%,100%{opacity:1;transform:scale(1)}}
@keyframes vlsP2pToss{0%,100%{transform:none}6%{transform:scale(1.07,.91) rotate(-4deg)}15%{transform:translateY(-4px) scale(.95,1.06) rotate(6deg)}26%{transform:none}}
@keyframes vlsP2pCatch{0%,34%,68%,100%{transform:none}40%{transform:scale(1.08,.9) rotate(-3deg)}49%{transform:translateY(-8px) scale(.94,1.08)}59%{transform:translateY(.5px) scale(1.05,.94)}}
@keyframes vlsP2pShadowB{0%,34%,68%,100%{transform:scaleX(1)}49%{transform:scaleX(.62)}}
${rmBlock(
  ["vls-p2p-eyes", "vls-p2p-arc", "vls-p2p-orb", "vls-p2p-star", "vls-p2p-a", "vls-p2p-b", "vls-p2p-sb"],
  [
    [".vls-p2p-arc", "stroke-dashoffset:0"],
    [".vls-p2p-orb", "opacity:1;transform:translate(0,-5px)"],
    [".vls-p2p-star", "opacity:1;transform:none"],
    [".vls-p2p-eyes,.vls-p2p-a,.vls-p2p-b,.vls-p2p-sb", "transform:none"],
  ],
)}
`}</style>
    <Frame theme={theme} />
    <Floor />
    <Shadow cx={40} theme={theme} rx={12} />
    <Shadow cx={140} theme={theme} rx={12} className="vls-p2p-sb" />
    <Pawn x={40} yb={88} s={15} eyes gaze={2} eyeClassName="vls-p2p-eyes" className="vls-p2p-a" />
    <Pawn x={140} yb={88} s={15} color={SKY} eyes gaze={-2} eyeClassName="vls-p2p-eyes" className="vls-p2p-b" />
    <path
      className="vls-p2p-arc"
      d="M56 58 Q90 14 124 58"
      pathLength={1}
      stroke={SKY}
      strokeWidth={2.8}
      strokeLinecap="round"
      fill="none"
    />
    <circle className="vls-p2p-orb" cx={90} cy={38} r={4.8} fill={MINT} stroke={LIVE} strokeWidth={1.8} />
    <Star x={90} y={20} r={5.8} className="vls-p2p-star" baseOpacity={0} />
  </>
);

/* hint-route-sfu: volleyball relay — green pawn sends a glowing orb up into the
   elevated ServerBox (which bounces and lights its slots) and down to blue friend. */
const hintRouteSfu: HintScene = ({ theme }) => (
  <>
    <style>{`
.vls-sfu-eyes{transform-box:fill-box;transform-origin:center;animation:vlsSfuBlink var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-sfu-a1{stroke-dasharray:1;animation:vlsSfuA1 var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-sfu-a2{stroke-dasharray:1;animation:vlsSfuA2 var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-sfu-orb{transform-box:fill-box;transform-origin:center;animation:vlsSfuOrb var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-sfu-hub{transform-box:fill-box;transform-origin:center;animation:vlsSfuHub var(--comic-duration,3.2s) cubic-bezier(.25,1.45,.45,1) var(--comic-repeat,1) both}
.vls-sfu-slots{animation:vlsSfuSlots var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-sfu-star{transform-box:fill-box;transform-origin:center;animation:vlsSfuStar var(--comic-duration,3.2s) cubic-bezier(.3,1.5,.5,1) var(--comic-repeat,1) both}
.vls-sfu-a{transform-box:fill-box;transform-origin:50% 100%;animation:vlsSfuToss var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-sfu-b{transform-box:fill-box;transform-origin:50% 100%;animation:vlsSfuCatch var(--comic-duration,3.2s) cubic-bezier(.25,1.45,.45,1) var(--comic-repeat,1) both}
.vls-sfu-sb{transform-box:fill-box;transform-origin:center;animation:vlsSfuShadowB var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
@keyframes vlsSfuBlink{0%,66%,74%,100%{transform:scaleY(1)}70%{transform:scaleY(.1)}}
@keyframes vlsSfuA1{0%,6%{stroke-dashoffset:1}24%,100%{stroke-dashoffset:0}}
@keyframes vlsSfuA2{0%,26%{stroke-dashoffset:1}46%,100%{stroke-dashoffset:0}}
@keyframes vlsSfuOrb{0%,6%{opacity:0;transform:translate(-38px,32px) scale(.65)}16%{opacity:1;transform:translate(-26px,8px) scale(1)}26%{opacity:1;transform:translate(0,0) scale(1.1)}38%{opacity:1;transform:translate(26px,10px) scale(1)}48%{opacity:1;transform:translate(38px,32px) scale(.9)}58%,100%{opacity:0;transform:translate(40px,34px) scale(.5)}}
@keyframes vlsSfuHub{0%,22%,42%,100%{transform:none}28%{transform:scale(1.09,.93) translateY(-2px)}35%{transform:scale(.97,1.03)}}
@keyframes vlsSfuSlots{0%,20%{opacity:.28}28%,100%{opacity:1}}
@keyframes vlsSfuStar{0%,24%{opacity:0;transform:scale(0) rotate(-18deg)}38%{opacity:1;transform:scale(1.24) rotate(0)}52%,100%{opacity:1;transform:scale(1)}}
@keyframes vlsSfuToss{0%,100%{transform:none}8%{transform:scale(1.06,.93)}16%{transform:translateY(-3px) rotate(4deg)}26%{transform:none}}
@keyframes vlsSfuCatch{0%,42%,74%,100%{transform:none}48%{transform:scale(1.07,.91)}56%{transform:translateY(-7px) scale(.94,1.07)}65%{transform:translateY(.5px) scale(1.04,.95)}}
@keyframes vlsSfuShadowB{0%,42%,74%,100%{transform:scaleX(1)}56%{transform:scaleX(.64)}}
${rmBlock(
  ["vls-sfu-eyes", "vls-sfu-a1", "vls-sfu-a2", "vls-sfu-orb", "vls-sfu-hub", "vls-sfu-slots", "vls-sfu-star", "vls-sfu-a", "vls-sfu-b", "vls-sfu-sb"],
  [
    [".vls-sfu-a1,.vls-sfu-a2", "stroke-dashoffset:0"],
    [".vls-sfu-orb", "opacity:0"],
    [".vls-sfu-slots,.vls-sfu-star", "opacity:1;transform:none"],
    [".vls-sfu-eyes,.vls-sfu-hub,.vls-sfu-a,.vls-sfu-b,.vls-sfu-sb", "transform:none"],
  ],
)}
`}</style>
    <Frame theme={theme} />
    <Floor />
    <Shadow cx={36} theme={theme} rx={12} />
    <Shadow cx={144} theme={theme} rx={12} className="vls-sfu-sb" />
    <g className="vls-sfu-hub">
      <ServerBox x={72} y={16} w={36} h={24} slotsClass="vls-sfu-slots" />
    </g>
    <Star x={117} y={18} r={5} className="vls-sfu-star" baseOpacity={0} />
    <Pawn x={36} yb={88} s={15} eyes gaze={2} eyeClassName="vls-sfu-eyes" className="vls-sfu-a" />
    <Pawn x={144} yb={88} s={15} color={SKY} eyes gaze={-2} eyeClassName="vls-sfu-eyes" className="vls-sfu-b" />
    <path className="vls-sfu-a1" d="M50 60 Q56 30 70 28" pathLength={1} stroke={SKY} strokeWidth={2.7} strokeLinecap="round" fill="none" />
    <path className="vls-sfu-a2" d="M110 28 Q124 30 130 60" pathLength={1} stroke={SKY} strokeWidth={2.7} strokeLinecap="round" fill="none" />
    <circle className="vls-sfu-orb" cx={90} cy={28} r={4.5} fill={MINT} stroke={LIVE} strokeWidth={1.7} />
  </>
);

/* hint-client-site: pop-up cozy living room (couch accent, bouncing friend, glowing TV)
   springs open inside a clean browser tab with staggered kirakira sparkles. */
const hintClientSite: HintScene = ({ theme }) => (
  <>
    <style>{`
.vls-site-tv{transform-box:fill-box;transform-origin:50% 100%;animation:vlsSiteTv var(--comic-duration,3.2s) cubic-bezier(.25,1.45,.45,1) var(--comic-repeat,1) both}
.vls-site-pawn{transform-box:fill-box;transform-origin:50% 100%;animation:vlsSitePawn var(--comic-duration,3.2s) cubic-bezier(.25,1.5,.45,1) var(--comic-repeat,1) both}
.vls-site-star{transform-box:fill-box;transform-origin:center;animation:vlsSiteStar var(--comic-duration,3.2s) cubic-bezier(.3,1.5,.5,1) var(--comic-repeat,1) both}
.vls-site-star-b{transform-box:fill-box;transform-origin:center;animation:vlsSiteStar var(--comic-duration,3.2s) cubic-bezier(.3,1.5,.5,1) .18s var(--comic-repeat,1) both}
@keyframes vlsSiteTv{0%,6%{transform:translateY(8px) scale(.92);opacity:.2}24%{transform:translateY(-2px) scale(1.03);opacity:1}34%,100%{transform:none;opacity:1}}
@keyframes vlsSitePawn{0%,14%{transform:translateY(8px) scale(.9);opacity:.2}30%{transform:translateY(-5px) scale(.95,1.07);opacity:1}40%{transform:translateY(.5px) scale(1.05,.94);opacity:1}48%,100%{transform:none;opacity:1}}
@keyframes vlsSiteStar{0%,28%{opacity:0;transform:scale(0) rotate(-18deg)}42%{opacity:1;transform:scale(1.26) rotate(0)}56%,100%{opacity:1;transform:scale(1)}}
${rmBlock(
  ["vls-site-tv", "vls-site-pawn", "vls-site-star", "vls-site-star-b"],
  [[".vls-site-tv,.vls-site-pawn,.vls-site-star,.vls-site-star-b", "transform:none;opacity:1"]],
)}
`}</style>
    <Frame theme={theme} />
    <Shadow cx={88} cy={92} theme={theme} rx={54} />
    <BrowserWindow x={20} y={16} w={132} h={74}>
      <rect x={34} y={76} width={38} height={7} rx={3.5} fill={COUCH} opacity={0.8} />
      <g className="vls-site-pawn">
        <Pawn x={52} yb={82} s={13} eyes gaze={2} />
      </g>
      <g className="vls-site-tv">
        <MiniTv x={82} y={38} w={56} h={34} />
        <path d="M104 48l12 6-12 6Z" fill={MINT} />
      </g>
    </BrowserWindow>
    <Star x={158} y={22} r={5.8} className="vls-site-star" baseOpacity={0} />
    <Star x={165} y={37} r={3.6} className="vls-site-star-b" baseOpacity={0} />
  </>
);

/* hint-app-connect: Piika, the App on this device, tosses a picture into the channel's page with its
   sound skipping after it, and the friends on that page hop. */
const hintAppConnect: HintScene = ({ theme }) => (
  <>
    <style>{`
.vls-ac-app{transform-box:fill-box;transform-origin:50% 100%;animation:vlsAcApp var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-ac-shadow{transform-box:fill-box;transform-origin:center;animation:vlsAcShadow var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-ac-wink{animation:vlsAcWink var(--comic-duration,3.2s) step-end var(--comic-repeat,1) both}
.vls-ac-wink-open{animation:vlsAcOpen var(--comic-duration,3.2s) step-end var(--comic-repeat,1) both}
.vls-ac-card{transform-box:fill-box;transform-origin:center;animation:vlsAcCard var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-ac-note{transform-box:fill-box;transform-origin:center;animation:vlsAcNote var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-ac-page{transform-box:fill-box;transform-origin:50% 100%;animation:vlsAcPage var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-ac-f1{transform-box:fill-box;transform-origin:50% 100%;animation:vlsAcFriend var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-ac-f2{transform-box:fill-box;transform-origin:50% 100%;animation:vlsAcFriend var(--comic-duration,3.2s) ease-in-out .14s var(--comic-repeat,1) both}
@keyframes vlsAcApp{0%,44%,100%{transform:none}10%{transform:translateY(-1px) scale(.98,1.03)}19%{transform:scale(1.09,.87) rotate(3deg)}27%{transform:translateY(-9px) scale(.94,1.08) rotate(-8deg)}37%{transform:scale(1.06,.93)}}
@keyframes vlsAcShadow{0%,19%,37%,100%{transform:none}27%{transform:scaleX(.66)}}
@keyframes vlsAcWink{0%{opacity:0}58%{opacity:1}72%{opacity:0}}
@keyframes vlsAcOpen{0%{opacity:1}58%{opacity:0}72%{opacity:1}}
@keyframes vlsAcCard{0%{transform:translate(83px,16px) scale(.1);opacity:0}9%{transform:translate(83px,-6px) scale(.5);opacity:1}19%{transform:translate(83px,1px) scale(.52,.42)}27%{transform:translate(64px,-20px) scale(.55) rotate(-12deg)}35%{transform:translate(32px,-16px) scale(.74) rotate(-7deg)}43%{transform:translate(2px,1px) scale(1.07,.88)}50%{transform:scale(.97,1.04)}56%,100%{transform:none;opacity:1}}
@keyframes vlsAcNote{0%,26%{transform:translate(28px,22px) scale(.3);opacity:0}34%{transform:translate(24px,-2px) scale(1) rotate(12deg);opacity:1}46%{transform:translate(8px,-7px) rotate(-10deg)}56%{transform:translate(0,2px) scale(1.1,.9)}64%,100%{transform:none;opacity:1}}
@keyframes vlsAcPage{0%,40%,58%,100%{transform:none}45%{transform:scale(1.02,.97)}51%{transform:scale(.99,1.02)}}
@keyframes vlsAcFriend{0%,46%,76%,100%{transform:none}52%{transform:scale(1.1,.88)}60%{transform:translateY(-6px) scale(.93,1.09)}69%{transform:scale(1.06,.93)}}
${rmBlock(
  ["vls-ac-app", "vls-ac-shadow", "vls-ac-wink", "vls-ac-wink-open", "vls-ac-card", "vls-ac-note", "vls-ac-page", "vls-ac-f1", "vls-ac-f2"],
  [
    [".vls-ac-app,.vls-ac-shadow,.vls-ac-card,.vls-ac-note,.vls-ac-page,.vls-ac-f1,.vls-ac-f2", "transform:none;opacity:1"],
    [".vls-ac-wink", "opacity:0"],
    [".vls-ac-wink-open", "opacity:1"],
  ],
)}
`}</style>
    <Frame theme={theme} />
    <Floor />
    <Shadow cx={54} theme={theme} rx={38} />
    <Shadow cx={138} theme={theme} rx={17} className="vls-ac-shadow" />
    <g className="vls-ac-page">
      <BrowserWindow x={14} y={16} w={80} h={66}>
        <rect x={26} y={30} width={56} height={24} rx={5} fill="none" stroke={FAINT} strokeWidth={1.6} strokeDasharray="4 4" />
        <Pawn x={42} yb={79} s={8} color={SKY} eyes gaze={1} className="vls-ac-f1" />
        <Pawn x={66} yb={79} s={8} color={COUCH} eyes gaze={-1} className="vls-ac-f2" />
      </BrowserWindow>
    </g>
    <Piika x={138} yb={88} s={48} className="vls-ac-app" winkClassName="vls-ac-wink" />
    <PictureCard cx={54} cy={42} w={56} h={24} className="vls-ac-card" />
    <g className="vls-ac-note" fill={SKY} stroke={SKY} strokeLinecap="round" strokeLinejoin="round">
      <path d="M107 38V25l7 3" fill="none" strokeWidth={2.4} />
      <circle cx={104.4} cy={38.4} r={2.8} stroke="none" />
    </g>
  </>
);

export const HINT_SCENES: Record<HintKind, HintScene> = {
  "hint-codec": hintCodec,
  "hint-debug-export": hintDebugExport,
  "hint-no-sources": hintNoSources,
  "hint-route-p2p": hintRouteP2p,
  "hint-route-sfu": hintRouteSfu,
  "hint-app-connect": hintAppConnect,
  "hint-client-site": hintClientSite,
};
