import { useEffect, useState, useSyncExternalStore } from "react";
import { Btn } from "../../components/living/primitives";
import { AudioDevicePicker } from "../../components/living/AudioDeviceSelect";
import { playbackOutput } from "../../media/playback-output";
import { browserPlaybackDevices } from "../../media/capture-devices";
import { saveRoomPreferences } from "../../lib/room-preferences";
import { useCopy } from "../../ui/copy";
import { GuideLink } from "../../components/GuideLink";

type OutputDevices = MediaDevices & { selectAudioOutput?: () => Promise<MediaDeviceInfo> };
/** The chosen playback device for a summary: the default by name, another by its label once the browser lists it. */
export function usePlaybackDeviceName(): string | undefined {
  const { t } = useCopy();
  const selected = useSyncExternalStore(playbackOutput.subscribe, () => playbackOutput.selected);
  const [label, setLabel] = useState<{ id: string; label: string }>();
  useEffect(() => {
    if (!selected || !navigator.mediaDevices?.enumerateDevices) return;
    let current = true;
    void browserPlaybackDevices().then(devices => {
      if (current) setLabel({ id: selected, label: devices.find(device => device.id === selected)?.label ?? "" });
    }, () => {});
    return () => { current = false; };
  }, [selected]);
  return !selected ? t("host.device.default") : label?.id === selected && label.label || undefined;
}

/** The chosen playback device is missing or refuses to play. No press on the page starts sound on it. */
export function usePlaybackDeviceFailed(): boolean {
  const failed = () => playbackOutput.failed;
  return useSyncExternalStore(playbackOutput.subscribe, failed, failed);
}

export function PlaybackDeviceSelect({ showRecoveryGuide = true }: { showRecoveryGuide?: boolean }) {
  const { t } = useCopy();
  const media = navigator.mediaDevices as OutputDevices | undefined;
  const selected = useSyncExternalStore(playbackOutput.subscribe, () => playbackOutput.selected);
  const failed = usePlaybackDeviceFailed();
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [pickerFailed, setPickerFailed] = useState(false);
  if (!media?.enumerateDevices || !HTMLMediaElement.prototype.setSinkId || typeof AudioContext === "undefined" || !("setSinkId" in AudioContext.prototype)) {
    return <small>{t("voice.output.system")}</small>;
  }
  async function change(id?: string) {
    setBusy(true);
    setPickerFailed(false);
    let value = id;
    try {
      value ??= (await media!.selectAudioOutput!()).deviceId;
      await playbackOutput.choose(value);
      saveRoomPreferences({ playbackDeviceId: value });
      setRevision(v => v + 1);
    } catch (error) {
      // Closing the browser's own picker chooses nothing. A device can be refused with the same name, and that is a failure.
      if (value !== undefined || !(error instanceof DOMException && error.name === "NotAllowedError")) setPickerFailed(true);
    } finally { setBusy(false); }
  }
  return <>
    <AudioDevicePicker output value={selected} label="voice.output.device" load={browserPlaybackDevices} revision={revision}
      changing={busy} onChange={id => void change(id)} />
    {media.selectAudioOutput && <Btn icon="speaker" size="compact" title="voice.output.choose" cap="voice.output.choose" disabled={busy} onClick={() => void change()} />}
    {(failed || pickerFailed) && <div className="c3-device-recovery" role="status">
      <small>{t("voice.output.failed")}</small>
      <div className="c3-device-recovery-actions">
        <Btn icon="refresh" size="dense" quiet title="voice.output.restoreDefault" cap="voice.output.restoreDefault"
          disabled={busy} onClick={() => void change("")} />
        {showRecoveryGuide && <GuideLink topic="voiceAudio" />}
      </div>
    </div>}
  </>;
}
