import { FAINT, Frame, Pawn, SKY, rmBlock } from "../Comic";
import { Glyph } from "../../../ui/icons";
import type { ComicTheme, HintScene, VoiceHintKind } from "../../../ui/visual-kinds";
import { MicrophoneHint } from "./set1";

function VoiceMotion() {
  return <style>{`
.vls-voice-step{animation:vlsVoiceStep var(--comic-duration,3.2s) ease-out var(--comic-repeat,1) both}
.vls-voice-exit{animation-name:vlsVoiceExit}
@keyframes vlsVoiceStep{0%,10%{transform:translateX(-16px)}32%{transform:translate(2px,-3px)}44%,100%{transform:none}}
@keyframes vlsVoiceExit{0%,10%{transform:translateX(16px)}32%{transform:translate(-2px,-3px)}44%,100%{transform:none}}
${rmBlock(["vls-voice-step", "vls-voice-exit"], [
  [".vls-voice-step,.vls-voice-exit", "transform:none"],
])}
  `}</style>;
}

function MembershipHint({ theme, leave = false }: { theme: ComicTheme; leave?: boolean }) {
  return <><VoiceMotion />{[0, 160].map((x, index) => {
    const joined = Boolean(index) !== leave;
    return <g key={x}>
      <Frame x={x + 4} w={152} theme={theme} result={Boolean(index)} />
      <path d={`M${x + 65} 78h73V28H65`} fill="none" stroke={FAINT} strokeWidth={2} strokeDasharray="3 5" />
      <Pawn x={x + 117} yb={78} s={11} color={SKY} eyes gaze={-1} />
      <g className={index ? leave ? "vls-voice-step vls-voice-exit" : "vls-voice-step" : undefined}>
        <Pawn x={x + (joined ? 82 : 36)} yb={78} s={13} eyes gaze={joined ? 1 : -1} />
        <g transform={`translate(${x + (joined ? 73 : 27)} 17)`}><Glyph name="headphones" size={18} /></g>
      </g>
    </g>;
  })}</>;
}

export const VOICE_SCENES: Record<VoiceHintKind, HintScene> = {
  "hint-voice-join": props => <MembershipHint {...props} />,
  "hint-voice-leave": props => <MembershipHint {...props} leave />,
  "hint-voice-microphone-volume": props => <MicrophoneHint {...props} mode="volume" host={false} />,
  "hint-voice-microphone-processing": props => <MicrophoneHint {...props} mode="processing" host={false} />,
};
