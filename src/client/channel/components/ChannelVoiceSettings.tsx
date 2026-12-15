import { useCallback, useId } from "react";
import { MicrophoneSettings } from "../../components/living/MicrophoneSettings";
import { WrappingSegmentedControl } from "../../components/living/WrappingSegmentedControl";
import { supportsStrongerSuppression } from "../../media/microphone-input";
import { dbfsFromLevel, microphoneModes, VOICE_ACTIVATION_RANGE_DBFS, type MicrophoneMode } from "../../media/voice-gate";
import { RangeSlider, SwitchItem } from "../../components/living/primitives";
import { useVoiceLevels } from "../../room-voice/use-voice-levels";
import { useCopy } from "../../ui/copy";
import type { ChannelController } from "../types";
import type { useVoiceShortcuts } from "../use-voice-shortcuts";
import { voiceShortcutLabel, type VoiceShortcutBinding } from "../voice-shortcut-binding";
import { ChannelVoiceShortcutSettings } from "./ChannelVoiceShortcutSettings";
import { useSettingsAction } from "../../ui/use-settings-action";
import { ChannelSettingsError } from "./ChannelSettingsDialog";
import "./channel-voice-settings.css";

type VoiceSettingsProps = {
  channel: ChannelController; available: boolean; shortcuts: ReturnType<typeof useVoiceShortcuts>;
};

export function ChannelVoiceSettingsForm({ channel, available, shortcuts, active = true }: VoiceSettingsProps & { active?: boolean }) {
  const { t } = useCopy();
  const id = useId();
  const busy = channel.voiceBusy();
  const enabled = channel.state?.publications.some(publication => publication.kind === "voice" && publication.sessionId === channel.sessionId) ?? false;
  const enhanced = Boolean(channel.voiceInput.strongerSuppression);
  const supportsEnhanced = supportsStrongerSuppression();
  const enhancedHint = !supportsEnhanced
    ? t(enhanced ? "voice.noise.unsupported" : "voice.noise.unavailable")
    : !channel.voiceInput.voiceProcessing
      ? t("voice.noise.needsProcessing", { name: t("host.microphone.voiceProcessing") })
      : t("voice.noise.enhancedHint");
  const { error, run } = useSettingsAction(true, channel.configureVoiceInput);
  const configure = (settings: Parameters<ChannelController["configureVoiceInput"]>[0]) => {
    void run(() => channel.configureVoiceInput(settings, false));
  };
  return <>
    <section aria-labelledby={id}>
      <h3 id={id}>{t("host.device.microphone")}</h3>
      <MicrophoneModeSettings channel={channel} disabled={busy} captured={enabled && active}
        talk={shortcuts.bindings.talk} mac={shortcuts.mac}
        onChange={mode => { void run(() => channel.setMicrophoneMode(mode, false)); }} />
      <MicrophoneSettings enabled={enabled} disabled={!available || busy}
        loadDevices={channel.microphones} deviceId={channel.voiceInput.deviceId} onDevice={deviceId => configure({ deviceId })}
        volume={channel.voiceInput.volume} onVolume={channel.setInputVolume}
        voiceProcessing={channel.voiceInput.voiceProcessing} onVoiceProcessing={voiceProcessing => configure({ voiceProcessing })} />
      <div className="lr-door-group lr-audio-settings">
        <SwitchItem checked={enhanced}
          onChange={strongerSuppression => configure({ strongerSuppression })}
          disabled={!available || busy || !enhanced && (!channel.voiceInput.voiceProcessing || !supportsEnhanced)}
          label={t("voice.noise.enhanced")} description={enhancedHint} />
      </div>
      <ChannelSettingsError error={error} />
    </section>
    <ChannelVoiceShortcutSettings pushToTalk={channel.voiceTransmission.mode === "push"} {...shortcuts} />
  </>;
}

/** How the shared microphone transmits. Mute still overrides every mode. */
function MicrophoneModeSettings({ channel, disabled, captured, talk, mac, onChange }: {
  channel: ChannelController; disabled: boolean; captured: boolean; talk: VoiceShortcutBinding | null; mac: boolean;
  onChange: (mode: MicrophoneMode) => void;
}) {
  const { t } = useCopy();
  const id = useId();
  const { mode } = channel.voiceTransmission;
  const hint = mode === "open" ? t("voice.mode.openHint") : mode === "activity" ? t("voice.mode.activityHint")
    : talk ? t("voice.mode.pushHint", { shortcut: voiceShortcutLabel(talk, mac) }) : t("voice.mode.pushUnbound");
  return <section className="c3-voice-mode" aria-labelledby={`${id}-title`}>
    <div className="c3-setting-row">
    <span id={`${id}-title`} className="c3-setting-name">{t("voice.mode")}</span>
    <WrappingSegmentedControl role="radiogroup" aria-labelledby={`${id}-title`} aria-describedby={`${id}-hint`}>
      {microphoneModes.map(value => <label key={value} className={value === mode ? "is-selected" : undefined}>
        <input type="radio" name={id} value={value} checked={value === mode} disabled={disabled}
          onChange={() => onChange(value)} />
        <span>{t(`voice.mode.${value}`)}</span>
      </label>)}
    </WrappingSegmentedControl>
    </div>
    {/* The explanation follows the mode it explains, so a mode with a longer one never moves the modes from under the pointer. */}
    <p id={`${id}-hint`}>{hint}</p>
    {mode === "activity" && <ActivationThreshold channel={channel} disabled={disabled} captured={captured} />}
  </section>;
}

/** The slider sets the level voice activation needs; the meter beneath reads the microphone before the gate, on the same scale. */
function ActivationThreshold({ channel, disabled, captured }: {
  channel: ChannelController; disabled: boolean; captured: boolean;
}) {
  const { t } = useCopy();
  const id = useId();
  const [min, max] = VOICE_ACTIVATION_RANGE_DBFS;
  const threshold = channel.voiceTransmission.activationThreshold;
  // The shared level poller follows the visible surface; it reads maps keyed by source.
  const read = useCallback(async () => {
    const level = channel.microphoneLevel();
    return new Map(level === undefined ? [] : [["input", level]]);
  }, [channel.microphoneLevel]);
  const level = useVoiceLevels(read, captured).get("input");
  const dbfs = level === undefined ? undefined : dbfsFromLevel(level);
  const position = (value: number) => `${Math.min(100, Math.max(0, (value - min) / (max - min) * 100))}%`;
  const valueText = `${threshold} dB`;
  return <div className="lr-door-group lr-audio-settings c3-voice-activation c3-setting-row c3-setting-wide">
    <label htmlFor={id}><span>{t("voice.mode.sensitivity")}</span><span className="lr-volume-value" aria-hidden="true">{valueText}</span></label>
    <RangeSlider id={id} min={min} max={max} step={1} value={threshold} disabled={disabled} aria-valuetext={valueText}
      onChange={event => channel.setActivationThreshold(Number(event.target.value))} />
    {captured ? <span className="c3-voice-activation-meter" aria-hidden="true" data-passing={dbfs !== undefined && dbfs >= threshold || undefined}>
      {dbfs !== undefined && <span style={{ width: position(dbfs) }} />}
    </span> : <small>{t("voice.mode.levelUnavailable")}</small>}
  </div>;
}
