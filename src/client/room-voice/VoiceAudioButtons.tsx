import type { ComponentProps } from "react";
import { Btn } from "../components/living/primitives";
import { AudioVolumeMenu } from "../components/living/AudioVolumeMenu";
import { MicrophoneLevel } from "./MicrophoneLevel";
import "./voice-audio-buttons.css";

type ButtonState = Pick<ComponentProps<typeof Btn>, "cap" | "capOverflowTooltip" | "disabled" | "busy" | "quiet" | "className" | "draw" | "hint" | "hintText" | "keyShortcuts" | "shortcutLabel" | "onClick">;

/** A closed microphone and paused listening carry the calling convention's red mark. */
const stateClass = (className: string | undefined, open: boolean) => open ? className : `${className ?? ""} is-voice-closed`.trim();

type Volume = Pick<ComponentProps<typeof AudioVolumeMenu>, "volume" | "onVolume">;

export function VoiceMicrophoneButton({ active, level, cancelPending, title = "host.device.microphone", input, ...button }: ButtonState & { title?: ComponentProps<typeof Btn>["title"]; active: boolean; level?: number; cancelPending?: boolean; input?: Volume }) {
  const unavailable = cancelPending || button.disabled;
  const mic = <Btn {...button} className={stateClass(button.className, active || !!cancelPending)} icon={active ? "microphone" : "microphoneOff"}
    title={cancelPending ? "voice.cancelMicrophoneRequest" : title}
    shortcutLabel={cancelPending ? undefined : button.shortcutLabel}
    textTooltip={Boolean(unavailable || !input && (!button.cap || button.shortcutLabel))}
    busy={cancelPending || button.busy} size="compact" pressed={cancelPending ? undefined : active}
    iconOverlay={active && !button.busy && level !== undefined && <MicrophoneLevel level={level} />} />;
  return input ? <AudioVolumeMenu {...input} label="voice.input.volume" disabled={unavailable}
    shortcut={button.shortcutLabel ? { action: "host.device.microphone", keys: button.shortcutLabel } : undefined}>{mic}</AudioVolumeMenu> : mic;
}

export function VoiceListeningButton({ deafened, output, ...button }: ButtonState & { deafened: boolean; output: Volume }) {
  return <AudioVolumeMenu {...output} label="voice.listeningVolume"
    shortcut={button.shortcutLabel ? { action: "voice.listening", keys: button.shortcutLabel } : undefined}>
    <Btn {...button} className={stateClass(button.className, !deafened)} icon={deafened ? "headphonesOff" : "headphones"}
      title="voice.listening" size="compact" pressed={!deafened} />
  </AudioVolumeMenu>;
}
