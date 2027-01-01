import { useId } from "react";
import type { NativeCaptureTarget } from "../../native/wire";
import { audioApplicationKey, audioApplications } from "../../native/capture-selection";
import { useCopy } from "../../ui/copy";
import { Btn, HelpButton } from "./primitives";

export function AudioExclusionSelect({ sources, value, onChange, disabled, busy, failed, onRefresh }: {
  sources: NativeCaptureTarget[]; value?: NativeCaptureTarget;
  onChange: (target: NativeCaptureTarget | undefined) => void;
  disabled?: boolean; busy?: boolean; failed?: boolean; onRefresh?: () => void;
}) {
  const { t } = useCopy();
  const id = useId();
  const applications = audioApplications(sources);
  const key = value ? audioApplicationKey(value) : "";
  const missing = !!value && !applications.some(target => audioApplicationKey(target) === key);
  const label = t("host.sourcePicker.excludeAudio");
  const status = failed ? t("host.sourcePicker.excludeListFailed") : value ? t("host.sourcePicker.excludeAudioLifetime") : undefined;
  return <div className="lr-capture-device lr-audio-exclusion-select">
    <label htmlFor={id}>{label}</label>
    <div className="lr-capture-device-controls">
      <select id={id} value={key} disabled={disabled || busy}
        aria-describedby={status ? `${id}-hint` : undefined}
        onChange={event => onChange(applications.find(target => audioApplicationKey(target) === event.target.value))}>
        <option value="">{t("host.sourcePicker.excludeNone")}</option>
        {missing && <option value={key} disabled>{value.title}{!failed && ` (${t("host.sourcePicker.excludeMissing")})`}</option>}
        {applications.map(target => <option key={audioApplicationKey(target)} value={audioApplicationKey(target)}>{target.title}</option>)}
      </select>
      {!status && <HelpButton label={label} text={t("host.sourcePicker.excludeAudioChoose")} />}
      {onRefresh && <Btn icon="refresh" size="compact" quiet title="host.sourcePicker.refreshApplications" textTooltip
        disabled={disabled || busy} busy={busy} onClick={onRefresh} />}
    </div>
    {status && <small id={`${id}-hint`} role={failed ? "status" : undefined}>{status}</small>}
  </div>;
}
