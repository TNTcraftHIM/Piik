import { Door, Frame, INK_STAGE, Pawn, SKY, TV_SCREEN, rmBlock } from "../Comic";
import type { AdmissionHintKind, HintScene } from "../../../ui/visual-kinds";

function CodePlate({ x, y }: { x: number; y: number }) {
  return <g className="vls-admission-code">
    <rect x={x} y={y} width={70} height={24} rx={6} fill={TV_SCREEN} />
    {[10, 25, 40, 55].map(dx => <rect key={dx} x={x + dx} y={y + 6} width={7} height={12} rx={2}
      fill="none" stroke={INK_STAGE} strokeWidth={2} />)}
  </g>;
}

function OpenDoorway({ x }: { x: number }) {
  return <>
    <rect x={x} y={18} width={32} height={56} rx={5} fill="var(--wall-2)" stroke="var(--ink)" strokeWidth={2.5} />
    <path d={`M${x} 18l-12 6v56l12-6Z`} fill="var(--paper)" stroke="var(--ink)" strokeWidth={2.5} strokeLinejoin="round" />
    <circle cx={x - 8} cy={50} r={1.8} fill="var(--ink)" />
  </>;
}

// Private restricts code-only entry, regardless of which credentials are enabled.
const PrivatePolicy: HintScene = ({ theme }) => <>
  <style>{`
.vls-policy-private-guest{transform-box:fill-box;transform-origin:50% 100%;animation:vlsPrivateDoor var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
@keyframes vlsPrivateDoor{0%,8%,48%,100%{transform:none}18%{transform:translate(3px,-3px)}28%{transform:translateX(3px)}38%{transform:rotate(-5deg)}}
${rmBlock(["vls-policy-private-guest"], [[".vls-policy-private-guest", "transform:none"]], false)}
`}</style>
  <Frame x={4} w={152} theme={theme} />
  <Frame x={164} w={152} theme={theme} result />
  <CodePlate x={20} y={29} />
  <path d="M54 64h30m-4-4 4 4-4 4" fill="none" stroke="var(--ink)" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />
  <Door x={104} y={20} />
  <Door x={224} y={20} />
  <g className="vls-policy-private-lock" fill="var(--paper)" stroke="var(--ink)" strokeWidth={2} strokeLinejoin="round">
    <path d="M235 46v-5a5 5 0 0 1 10 0v5" fill="none" />
    <rect x={231} y={46} width={18} height={14} rx={3} />
  </g>
  <Pawn x={201} yb={78} s={6.5} eyes gaze={1} className="vls-policy-private-guest" />
</>;

// Credential hints explain a way into the room; policy controls explain limits.
const OpenAdmission: HintScene = ({ theme }) => <>
  <style>{`
.vls-ad-open-guest,.vls-ad-open-friend{transform-box:fill-box;transform-origin:50% 100%;animation:vlsAdmissionHop var(--comic-duration,3.2s) ease-in-out var(--comic-repeat,1) both}
.vls-ad-open-friend{animation-delay:.2s}
@keyframes vlsAdmissionHop{0%,6%{transform:none}14%{transform:translateY(-5px)}22%{transform:none}28%{transform:translateY(-3px)}34%,100%{transform:none}}
${rmBlock(["vls-ad-open-guest", "vls-ad-open-friend"], [[".vls-ad-open-guest,.vls-ad-open-friend", "transform:none"]], false)}
`}</style>
  <Frame x={4} w={152} theme={theme} />
  <Frame x={164} w={152} theme={theme} result />
  <CodePlate x={20} y={29} />
  <path d="M54 64h30m-4-4 4 4-4 4" fill="none" stroke="var(--ink)" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />
  <Door x={104} y={20} />
  <OpenDoorway x={224} />
  <Pawn x={204} yb={78} s={6.5} eyes gaze={1} className="vls-ad-open-guest" />
  <Pawn x={238} yb={74} s={6.5} eyes gaze={-1} color={SKY} className="vls-ad-open-friend" />
</>;

export const ADMISSION_SCENES: Record<AdmissionHintKind, HintScene> = {
  "hint-policy-private": PrivatePolicy,
  "hint-admission-code": OpenAdmission,
};
