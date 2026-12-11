import { useEffect, useRef, useState } from "react";
import { loadCameraPreviews, type CameraPreview } from "../../media/camera-previews";
import { useCopy } from "../../ui/copy";
import { diagnosisGuide, diagnosisGuideLabel } from "../../ui/diagnosis";
import { Glyph } from "../../ui/icons";
import { CaptureSourceCard } from "./CaptureSourceCard";
import { HintComic } from "./hints";
import { Btn, Pill } from "./primitives";
import "../channel-diagnosis-help.css";

export function useCameraSources(active: boolean, activeVideo?: HTMLVideoElement | null,
  load = loadCameraPreviews) {
  const [sources, setSources] = useState<CameraPreview[]>([]);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<"host.camera.denied" | "host.camera.unavailable" | null>(null);
  const [revision, refresh] = useState(0);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => {
    if (!active) return;
    const request = pending.current = new AbortController();
    setBusy(true); setError(null); setSources([]);
    void load(request.signal, result => { if (!request.signal.aborted) setSources(result); }, activeVideo).catch(error => {
      if (!request.signal.aborted) setError(error instanceof DOMException && error.name === "NotAllowedError"
        ? "host.camera.denied" : "host.camera.unavailable");
    }).finally(() => { if (!request.signal.aborted) setBusy(false); });
    return () => { request.abort(); if (pending.current === request) pending.current = null; };
  }, [active, revision, activeVideo, load]);
  return { sources, busy, error, refresh: () => refresh(value => value + 1), cancel: () => pending.current?.abort() };
}

export function CameraSources({ sources, busy, error, selected, disabled, onSelect, onRefresh }:
  Pick<ReturnType<typeof useCameraSources>, "sources" | "busy" | "error"> & {
    selected: string; disabled: boolean; onSelect: (deviceId: string) => void; onRefresh?: () => void;
  }) {
  const { lang, t } = useCopy();
  return <>
    <p className="lr-source-picker-note">{t("host.sourcePicker.cameraHint")}</p>
    <div className="lr-source-picker-list" aria-busy={busy}>
      {sources.map((source, index) => <CaptureSourceCard key={source.id} cameraKey={source.id}
        title={source.label || `${t("host.device.camera")} ${index + 1}`}
        action={t("host.sourcePicker.camera", { title: source.label || `${t("host.device.camera")} ${index + 1}` })}
        icon="camera" preview={source.preview}
        selected={source.id === selected} disabled={disabled} onSelect={() => onSelect(source.id)} />)}
    </div>
    {busy && <span className="lr-source-picker-status" role="status" aria-label={t("host.sourcePicker.loading")}>
      <Glyph name="refresh" className="lr-spin" size={18} />{t("host.sourcePicker.loading")}
    </span>}
    {error ? <div className="lr-source-picker-recovery">
      <Pill icon="camera" label={t(error)} comic="source-failed" tone="bad" />
      <div className="lr-source-picker-recovery-actions">
        {onRefresh && <Btn icon="refresh" size="compact" quiet title="common.retry" cap="common.retry" disabled={busy} onClick={onRefresh} />}
        <a className="c3-inline-guide-link" href={diagnosisGuide("permissions", lang)} target="_blank" rel="noopener noreferrer">
          <Glyph name="book" size={14} />{t(diagnosisGuideLabel("permissions"))}
        </a>
      </div>
    </div>
      : !busy && !sources.length ? <span className="lr-source-picker-status" role="status" aria-label={t("host.sourcePicker.empty")}>
        <HintComic kind="hint-no-sources" size={160} />{t("host.sourcePicker.empty")}
      </span> : null}
  </>;
}
