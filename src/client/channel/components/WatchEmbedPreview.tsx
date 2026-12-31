import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { WatchMedia } from "../watch-media";
import { Btn } from "../../components/living/primitives";
import { useCopy, type CopyKey } from "../../ui/copy";
import { ChannelSettingsActions, ChannelSettingsError } from "./ChannelSettingsDialog";
import "./channel-media.css";

/** Keep the embedded player mounted until the stage takes its element. */
export function WatchEmbedPreview({ media, busy = false, committing = false, confirmLabel = "watch.selectVideo", lead, onConfirm, onCancel, onOriginalPage }: {
  media: WatchMedia; busy?: boolean; committing?: boolean; confirmLabel?: CopyKey; lead?: ReactNode; onConfirm?(): void; onCancel(): void; onOriginalPage?: () => void;
}) {
  const { t } = useCopy();
  const slot = useRef<HTMLDivElement>(null);
  const instruction = useRef<HTMLParagraphElement>(null);
  const [ready, setReady] = useState(false), [error, setError] = useState<string | null>(null);
  useLayoutEffect(() => { instruction.current?.focus(); }, [media]);
  useLayoutEffect(() => {
    const surface = media.presentation, target = slot.current;
    if (surface?.kind !== "embed" || !target) return;
    if (surface.element.parentNode !== target) {
      if (surface.element.isConnected) target.moveBefore(surface.element, null);
      else target.append(surface.element);
    }
    const ownerDocument = target.ownerDocument;
    const sync = () => {
      if (surface.element.parentNode === target) surface.setVisible(ownerDocument.visibilityState === "visible");
    };
    ownerDocument.addEventListener("visibilitychange", sync); sync();
    return () => {
      ownerDocument.removeEventListener("visibilitychange", sync);
      if (surface.element.parentNode === target) surface.setVisible(false);
    };
  }, [media]);
  useEffect(() => {
    const controller = new AbortController();
    setReady(false); setError(null);
    void media.ready(controller.signal).then(() => { if (!controller.signal.aborted) setReady(true); }, failure => {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "watch_media_failed");
    });
    return () => controller.abort();
  }, [media]);
  return <div className="c3-settings-panels c3-external-input">
    <p ref={instruction} tabIndex={-1}>{t(onConfirm ? "watch.embedHelp" : "watch.embedReceiveHelp")}</p>
    <div ref={slot} className="c3-watch-embed-preview" />
    <ChannelSettingsError error={error} />
    <ChannelSettingsActions lead={lead}>
      {onOriginalPage && <Btn icon="window" quiet title="watch.openPage" cap="watch.openPage" disabled={busy} onClick={onOriginalPage} />}
      <Btn icon="x" quiet title="common.cancel" cap="common.cancel" disabled={committing} onClick={onCancel} />
      {onConfirm && <Btn icon="play" tone="primary" title={confirmLabel} cap={confirmLabel} busy={busy} disabled={busy || !ready || !!error} onClick={onConfirm} />}
    </ChannelSettingsActions>
  </div>;
}
