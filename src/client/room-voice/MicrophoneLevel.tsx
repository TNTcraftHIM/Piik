import "./microphone-level.css";

export const microphoneLevelFill = (level: number): number => Math.min(1, Math.max(0, level) * 5);

// Same measured-input fill in the local toggle and participant microphone.
export function MicrophoneLevel({ level }: { level: number }) {
  return <span className="lr-voice-mic-level" aria-hidden="true">
    <span style={{ transform: `translateY(${100 - 100 * microphoneLevelFill(level)}%)` }} />
  </span>;
}
