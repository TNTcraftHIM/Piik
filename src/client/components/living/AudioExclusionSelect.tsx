import { useEffect, useId, useState } from "react";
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
        {missing && <option value={key} disabled>{value.title} ({t("host.sourcePicker.excludeMissing")})</option>}
        {applications.map(target => <option key={audioApplicationKey(target)} value={audioApplicationKey(target)}>{target.title}</option>)}
      </select>
      {!status && <HelpButton label={label} text={t("host.sourcePicker.excludeAudioChoose")} />}
      {onRefresh && <Btn icon="refresh" className="lr-device-refresh" title="host.sourcePicker.refreshApplications" textTooltip
        disabled={disabled || busy} busy={busy} onClick={onRefresh} />}
    </div>
    {status && <small id={`${id}-hint`} role={failed ? "status" : undefined}>{status}</small>}
  </div>;
}

// Reuse native source enumeration. The Host owns applying the selected audio input.
export function LiveAudioExclusion({ initialSources, load, ...selection }: {
  initialSources: NativeCaptureTarget[];
  load: (signal: AbortSignal) => Promise<NativeCaptureTarget[]>;
  value?: NativeCaptureTarget; onChange: (target: NativeCaptureTarget | undefined) => void; disabled?: boolean;
}) {
  const [sources, setSources] = useState(initialSources);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!revision) return;
    const reading = new AbortController();
    setBusy(true);
    void load(reading.signal).then(sources => {
      if (!reading.signal.aborted) { setSources(sources); setFailed(false); }
    }, () => { if (!reading.signal.aborted) setFailed(true); })
      .finally(() => { if (!reading.signal.aborted) setBusy(false); });
    return () => reading.abort();
  }, [load, revision]);
  return <AudioExclusionSelect {...selection} sources={sources} busy={busy} failed={failed}
    onRefresh={() => setRevision(value => value + 1)} />;
}
