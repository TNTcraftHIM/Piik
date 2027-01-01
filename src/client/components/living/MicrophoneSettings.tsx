import { SwitchItem } from "./primitives";
import { useCopy } from "../../ui/copy";
import type { CaptureDevice } from "../../media/capture-devices";
import { AudioDevicePicker } from "./AudioDeviceSelect";
import { AudioVolumeControl } from "./AudioVolumeControl";

export function MicrophoneSettings({ enabled, disabled, busy, changing = busy, volume, onVolume, deviceId, onDevice, loadDevices, voiceProcessing, onVoiceProcessing, browser = true }: {
  enabled: boolean; disabled?: boolean; busy?: boolean; changing?: boolean;
  browser?: boolean;
  volume: number; onVolume: (volume: number) => void;
  deviceId: string; onDevice: (id: string) => void; loadDevices: (signal?: AbortSignal) => Promise<CaptureDevice[]>;
  voiceProcessing?: boolean; onVoiceProcessing?: (enabled: boolean) => void;
}) {
  const { t } = useCopy();
  return <div className="lr-door-group lr-audio-settings" role="group" aria-label={t("host.microphone.settings")}>
      <AudioDevicePicker value={deviceId} load={loadDevices}
        label="voice.input.device"
        onChange={onDevice} disabled={disabled} changing={changing} revision={enabled} browser={browser} />
      <div className="lr-microphone-volume lr-audio-settings">
        <AudioVolumeControl volume={volume} onVolume={onVolume} disabled={disabled || busy}
          label="voice.input.volume" />
      </div>
        {voiceProcessing !== undefined && onVoiceProcessing ? <div className="lr-door-group lr-audio-settings">
          <SwitchItem checked={voiceProcessing} onChange={onVoiceProcessing} disabled={disabled || busy}
            label={t("host.microphone.voiceProcessing")} description={t("host.microphone.voiceProcessingHint")} />
        </div> : null}
  </div>;
}
