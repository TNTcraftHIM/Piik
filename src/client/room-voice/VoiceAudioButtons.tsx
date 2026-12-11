import type { ComponentProps } from "react";
import { Btn } from "../components/living/primitives";
import { MicrophoneLevel } from "./MicrophoneLevel";
import "./voice-audio-buttons.css";

type ButtonState = Pick<ComponentProps<typeof Btn>, "cap" | "disabled" | "busy" | "quiet" | "className" | "draw" | "hint" | "hintText" | "keyShortcuts" | "shortcutLabel" | "onClick">;

/** A closed microphone and paused listening carry the calling convention's red mark. */
const stateClass = (className: string | undefined, open: boolean) => open ? className : `${className ?? ""} is-voice-closed`.trim();

export function VoiceMicrophoneButton({ active, level, cancelPending, title = "host.device.microphone", ...button }: ButtonState & { title?: ComponentProps<typeof Btn>["title"]; active: boolean; level?: number; cancelPending?: boolean }) {
  return <Btn {...button} className={stateClass(button.className, active || !!cancelPending)} icon={active ? "microphone" : "microphoneOff"}
    title={cancelPending ? "voice.cancelMicrophoneRequest" : title}
    shortcutLabel={cancelPending ? undefined : button.shortcutLabel}
    textTooltip={Boolean(!button.cap || button.shortcutLabel || cancelPending)}
    busy={cancelPending || button.busy} size="compact" pressed={cancelPending ? undefined : active}
    iconOverlay={active && !button.busy && level !== undefined && <MicrophoneLevel level={level} />} />;
}

export function VoiceListeningButton({ deafened, ...button }: ButtonState & { deafened: boolean }) {
  return <Btn {...button} className={stateClass(button.className, !deafened)} icon={deafened ? "headphonesOff" : "headphones"} title="voice.listening"
    textTooltip={Boolean(!button.cap || button.shortcutLabel)} size="compact" pressed={!deafened} />;
}
