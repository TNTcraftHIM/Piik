import { useEffect, useRef, useState } from "react";
import type { loadCameraPreviews, CameraPreview } from "../../media/camera-previews";
import { useCopy } from "../../ui/copy";
import { GuideLink } from "../GuideLink";
import { Glyph } from "../../ui/icons";
import { CaptureSourceCard } from "./CaptureSourceCard";
import { HintComic } from "./hints";
import { Btn } from "./primitives";
import { WaitingCaption } from "./WaitingStatus";
import "../channel-diagnosis-help.css";

export function useCameraSources(active: boolean, load: typeof loadCameraPreviews) {
  const [sources, setSources] = useState<CameraPreview[]>([]);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<"host.camera.denied" | "host.camera.unavailable" | null>(null);
  const [revision, refresh] = useState(0);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => {
    if (!active) return;
    const request = pending.current = new AbortController();
    setBusy(true); setError(null); setSources([]);
    void load(request.signal, result => { if (!request.signal.aborted) setSources(result); }).catch(error => {
      if (!request.signal.aborted) setError(error instanceof DOMException && error.name === "NotAllowedError"
        ? "host.camera.denied" : "host.camera.unavailable");
    }).finally(() => { if (!request.signal.aborted) setBusy(false); });
    return () => { request.abort(); if (pending.current === request) pending.current = null; };
  }, [active, revision, load]);
  return { sources, busy, error, refresh: () => refresh(value => value + 1), cancel: () => pending.current?.abort() };
}

/** A camera without a label is named by its place in the list. */
export const cameraTitle = (source: CameraPreview, index: number, camera: string) => source.label || `${camera} ${index + 1}`;

export function CameraSources({ sources, busy, error, selected, current, disabled, onSelect, onCommit, onRefresh }:
  Pick<ReturnType<typeof useCameraSources>, "sources" | "busy" | "error"> & {
    selected?: string; current?: string; disabled: boolean; onSelect: (deviceId: string) => void; onCommit: (deviceId: string) => void;
    onRefresh: () => void;
  }) {
  const { t } = useCopy();
  return <>
    <p className="lr-source-picker-note">{t("host.sourcePicker.cameraHint")}</p>
    <div className="lr-source-picker-list" aria-busy={busy}>
      {sources.map((source, index) => {
        const title = cameraTitle(source, index, t("host.device.camera"));
        return <CaptureSourceCard key={source.id} cameraKey={source.id} title={title}
          action={t("host.sourcePicker.camera", { title })} icon="camera" preview={source.preview}
          selected={source.id === selected} current={source.id === current} disabled={disabled}
          onSelect={() => onSelect(source.id)} onCommit={() => onCommit(source.id)} />;
      })}
    </div>
    {busy && <span className="lr-source-picker-status" role="status" aria-label={t("host.sourcePicker.loading")}>
      <Glyph name="refresh" className="lr-spin" size={18} />{t("host.sourcePicker.loading")}{!sources.length && <WaitingCaption />}
    </span>}
    {error ? <div className="lr-source-picker-recovery">
      <p className="c3-settings-error" role="alert">{t(error)}</p>
      <div className="lr-source-picker-recovery-actions">
        <Btn icon="refresh" size="compact" quiet title="common.retry" cap="common.retry" disabled={busy} onClick={onRefresh} />
        <GuideLink topic="permissions" />
      </div>
    </div>
      : !busy && !sources.length ? <span className="lr-source-picker-status" role="status" aria-label={t("host.sourcePicker.empty")}>
        <HintComic kind="hint-no-sources" size={160} />{t("host.sourcePicker.empty")}
      </span> : null}
  </>;
}
