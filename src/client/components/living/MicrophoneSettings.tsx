import { SwitchItem } from "./primitives";
import { useCopy } from "../../ui/copy";
import type { CaptureDevice } from "../../media/capture-devices";
import { AudioDevicePicker } from "./AudioDeviceSelect";
import { AudioVolumeControl } from "./AudioVolumeControl";

export function MicrophoneSettings({ enabled, disabled, volume, onVolume, deviceId, onDevice, loadDevices, voiceProcessing, onVoiceProcessing, host, browser = true, sharing = false }: {
  enabled: boolean; disabled?: boolean; host: boolean;
  browser?: boolean; sharing?: boolean;
  volume: number; onVolume: (volume: number) => void;
  deviceId: string; onDevice: (id: string) => void; loadDevices: (signal?: AbortSignal) => Promise<CaptureDevice[]>;
  voiceProcessing?: boolean; onVoiceProcessing?: (enabled: boolean) => void;
}) {
  const { t } = useCopy();
  return <div className="lr-door-group lr-audio-settings" role="group" aria-label={t("host.microphone.settings")}>
      <AudioDevicePicker value={deviceId} load={loadDevices}
        label={sharing ? "host.commentary.device" : "voice.input.device"}
        onChange={onDevice} disabled={disabled} revision={enabled} browser={browser} />
      <div className="lr-microphone-volume lr-audio-settings">
        <AudioVolumeControl volume={volume} onVolume={onVolume} disabled={disabled}
          label={sharing ? "host.commentary.volume" : "voice.input.volume"}
          hint={host ? "hint-microphone-volume" : "hint-voice-microphone-volume"} />
      </div>
        {voiceProcessing !== undefined && onVoiceProcessing ? <div className="lr-row-group">
          <SwitchItem checked={voiceProcessing} onChange={onVoiceProcessing} disabled={disabled}
            label={t("host.microphone.voiceProcessing")} note={t("host.microphone.voiceProcessingHint")}
            hint={host ? "hint-microphone-processing" : "hint-voice-microphone-processing"} />
        </div> : null}
  </div>;
}
