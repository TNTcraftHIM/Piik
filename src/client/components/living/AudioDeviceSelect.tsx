import { useCallback, useEffect, useId, useRef, useState } from "react";
import { refreshBrowserAudioDevices, type CaptureDevice } from "../../media/capture-devices";
import { useCopy, type CopyKey } from "../../ui/copy";
import { Tooltip } from "./Tooltip";
import { Btn } from "./primitives";

type DeviceList = { status: "loading" | "ready" | "failed"; devices: CaptureDevice[]; failure?: CopyKey };
// The caller owns ongoing capture and device replacement.
export function AudioDevicePicker({ value, load, onChange, label, disabled, changing, revision, browser = true, output = false }: {
  value: string; load: (signal?: AbortSignal) => Promise<CaptureDevice[]>;
  onChange: (id: string) => void; label: CopyKey; disabled?: boolean; changing?: boolean; revision?: unknown; browser?: boolean; output?: boolean;
}) {
  const [list, setList] = useState<DeviceList>({ status: "loading", devices: [] });
  const pending = useRef<{ controller: AbortController; requestAccess: boolean } | null>(null);
  const mediaDevices = browser ? navigator.mediaDevices : undefined;
  const unavailable = browser && (!mediaDevices?.enumerateDevices || !output && !mediaDevices.getUserMedia);
  const canProbe = !!mediaDevices?.getUserMedia && (!output || !("selectAudioOutput" in mediaDevices));
  const update = useCallback((requestAccess = false) => {
    pending.current?.controller.abort();
    const controller = new AbortController();
    pending.current = { controller, requestAccess };
    const { signal } = controller;
    setList(previous => ({ ...previous, status: "loading" }));
    const result = requestAccess ? refreshBrowserAudioDevices(load, signal) : load(signal);
    void result.then(devices => {
      if (!signal.aborted) setList({ status: "ready", devices });
    }, error => {
      const failure = requestAccess && error instanceof DOMException && error.name === "NotAllowedError"
        ? "voice.error.microphoneDenied" : "host.device.listFailed";
      if (!signal.aborted) setList(previous => ({ ...previous, status: "failed", failure }));
    }).finally(() => {
      if (pending.current?.controller === controller) pending.current = null;
    });
  }, [load]);
  useEffect(() => {
    if (unavailable) return;
    // A permission refresh enumerates after the probe, including any changes while waiting.
    const deviceChanged = () => { if (!pending.current?.requestAccess) update(); };
    update();
    mediaDevices?.addEventListener("devicechange", deviceChanged);
    return () => {
      pending.current?.controller.abort();
      mediaDevices?.removeEventListener("devicechange", deviceChanged);
    };
  }, [update, revision, mediaDevices, unavailable]);

  return <AudioDeviceSelect value={value} list={list} label={label} disabled={disabled} changing={changing} unavailable={unavailable}
    onChange={onChange} onRefresh={() => update(canProbe)} output={output} permissionHint={canProbe} />;
}

export function AudioDeviceSelect({ value, list, label, disabled, changing, unavailable, onChange, onRefresh, output, permissionHint }: {
  value: string; list: DeviceList; label: CopyKey; disabled?: boolean; changing?: boolean; unavailable?: boolean;
  onChange: (id: string) => void; onRefresh?: () => void; output?: boolean; permissionHint?: boolean;
}) {
  const { t } = useCopy();
  const id = useId(), messageId = id + "-message";
  const busy = !unavailable && list.status === "loading";
  const devices = list.status === "ready" ? list.devices : [];
  const selected = list.devices.find(device => device.id === value);
  const deviceLabel = output ? "voice.output.device" : "host.device.microphone";
  const selectedFallback = list.status === "ready" ? t("host.device.missing")
    : selected?.label || t(busy ? "common.loading" : deviceLabel);
  const status = unavailable ? t("voice.error.microphoneUnavailable")
    : list.status === "failed" ? t(list.failure ?? "host.device.listFailed")
    : permissionHint && !busy && devices.every(device => !device.label)
      ? t(output ? "voice.output.permissionHint" : "host.device.permission.microphone") : undefined;

  const select = <select id={id} value={value} disabled={disabled || unavailable} aria-busy={busy || changing || undefined}
      aria-describedby={status ? messageId : undefined} onChange={event => { if (!changing) onChange(event.target.value); }}>
      <option value="">{t("host.device.default")}</option>
      {value !== "" && !devices.some(device => device.id === value) &&
        <option value={value} disabled>{selectedFallback}</option>}
      {devices.map((device, index) => <option key={device.id} value={device.id}>
        {device.label || t(deviceLabel) + " " + (index + 1)}
      </option>)}
    </select>;
  return <div className="lr-capture-device">
    <label htmlFor={id}>{t(label)}</label>
    <div className="lr-capture-device-controls">
      <Tooltip className="lr-device-value" overflow={{ text: selected?.label ?? "", selector: "select" }} disabled={!selected?.label}>
        {select}
      </Tooltip>
      {onRefresh && <Btn icon="refresh" size="compact" quiet controls={id}
        title={{ text: t("host.device.refreshFor", { device: t(label) }) }} textTooltip hintText="host.device.refresh"
        disabled={busy || changing || disabled || unavailable} busy={busy} onClick={onRefresh} />}
    </div>
    {status && <small id={messageId} role="status">{status}</small>}
  </div>;
}
