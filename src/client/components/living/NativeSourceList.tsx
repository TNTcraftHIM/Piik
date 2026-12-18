import { useCallback, useEffect, useRef, useState } from "react";
import { nativeCaptureTargetKey } from "../../native/capture-selection";
import type { NativeCaptureTarget } from "../../native/wire";
import { ChannelDiagnosisHelp } from "../ChannelDiagnosisHelp";
import { channelErrorCopy, channelErrorPresentation } from "../../ui/error-presentation";
import { useCopy } from "../../ui/copy";
import { Glyph } from "../../ui/icons";
import { HintComic } from "./hints";
import { Pill } from "./primitives";
import { CaptureSourceCard } from "./CaptureSourceCard";

export type NativeSourceList =
  | { kind: "browser" }
  | { kind: "loading"; appDetected?: boolean }
  | { kind: "unavailable" }
  | { kind: "incompatible" }
  | { kind: "unsupported" }
  | { kind: "failed"; error?: string }
  | {
      kind: "ready";
      sources: NativeCaptureTarget[];
      processAudio: boolean;
      systemAudio: boolean;
      renderEndpoints?: { id: string; label: string }[] | null;
      processAudioExclusion?: boolean;
      captureBorderControl?: boolean;
      captureCursorControl?: boolean;
    };

export function nativeAppDetected(sources: NativeSourceList | null): boolean {
  return sources?.kind === "loading" ? sources.appDetected === true
    : sources !== null && sources.kind !== "browser" && sources.kind !== "unavailable";
}

/** What the source list says when it has no source to offer: the App's sources loading or failing, or none to share. */
export function NativeSourceStatus({ sources, native, listed }: {
  sources: NativeSourceList;
  /** The open tab lists the App's sources. Without one, the list can only say that there is nothing to share. */
  native: boolean;
  /** How many sources the open tab lists. */
  listed: number;
}) {
  const { t } = useCopy();
  const issueKey = !native ? null : sources.kind === "incompatible" ? "native.incompatible"
    : (sources.kind === "unsupported" || sources.kind === "failed")
      ? `host.sourcePicker.${sources.kind}` as const
      : null;
  const failure = native && sources.kind === "failed" ? channelErrorCopy(sources.error, "host.sourcePicker.failed") : null;
  const issue = failure ? channelErrorPresentation(failure, t).message : issueKey ? t(issueKey) : null;
  return <>
    {native && sources.kind === "loading" ? (
      <span className="lr-source-picker-status" role="status" aria-label={t("host.sourcePicker.loading")}>
        <Glyph name="loader" className="lr-spin" size={18} />{t("host.sourcePicker.loading")}
      </span>
    ) : issue ? (
      <Pill icon="alert" label={issue} tone={failure ? "bad" : "warn"} alert={!!failure}
        comic={failure ? "source-failed" : "warning"} />
    ) : listed === 0 ? (
      <span
        className="lr-source-picker-status"
        role="status"
        aria-label={t(native ? "host.sourcePicker.empty" : "host.capture.noSource")}
      >
        <HintComic kind="hint-no-sources" size={180} />
        {t(native ? "host.sourcePicker.empty" : "host.capture.noSource")}
      </span>
    ) : null}
    {native && (sources.kind === "failed" || (sources.kind === "ready" && listed === 0)) &&
      <ChannelDiagnosisHelp diagnosis={failure?.diagnosis && failure.diagnosis.topic !== "permissions"
        ? failure.diagnosis : { topic: "capture" }} report />}
  </>;
}

/** One of the App's sources in the list. A window or screen loads its preview while the card is in view. */
export function NativeSourceCard({
  target,
  description,
  disabled,
  selected,
  onPreview,
  onSelect,
  onCommit,
}: {
  target: NativeCaptureTarget;
  description?: string;
  disabled: boolean;
  selected: boolean;
  onPreview: (
    target: NativeCaptureTarget,
    signal?: AbortSignal,
  ) => Promise<string | null>;
  onSelect: () => void;
  onCommit?: () => void;
}) {
  const { t } = useCopy();
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const previewRequestRef = useRef<AbortController | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const requestPreview = useCallback(() => {
    if (target.kind === "picker" || preview || previewRequestRef.current) return;
    const request = new AbortController();
    previewRequestRef.current = request;
    void onPreview(target, request.signal).catch(() => null).then((value) => {
      if (previewRequestRef.current !== request) return;
      if (value) setPreview(value);
      else previewRequestRef.current = null;
    });
  }, [onPreview, target, preview]);

  useEffect(() => {
    const button = buttonRef.current;
    if (!button || preview || target.kind === "picker") return;
    const cancel = () => {
      previewRequestRef.current?.abort();
      previewRequestRef.current = null;
    };
    const observer = new IntersectionObserver((entries) => {
      if (entries.at(-1)?.isIntersecting) requestPreview();
      else cancel();
    });
    observer.observe(button);
    return () => { observer.disconnect(); cancel(); };
  }, [requestPreview, preview, target.kind]);

  const title =
    target.kind === "picker" ? t("host.sourcePicker.system") : target.title;
  const action =
    target.kind === "picker"
      ? t("host.sourcePicker.systemAction")
      : t(
          target.kind === "display"
            ? "host.sourcePicker.display"
            : "host.sourcePicker.window",
          { title },
        );

  return <CaptureSourceCard title={title} description={description} action={action}
    icon={target.kind === "picker" ? "share" : target.kind} appIcon={target.kind === "window" ? target.appIcon ?? null : undefined}
    preview={target.kind === "picker" ? undefined : preview} nativeKey={nativeCaptureTargetKey(target)} buttonRef={buttonRef}
    disabled={disabled} selected={selected} onPreview={requestPreview} onSelect={onSelect} onCommit={onCommit} />;
}
