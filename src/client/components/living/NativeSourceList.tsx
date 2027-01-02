import { useCallback, useEffect, useRef, useState } from "react";
import { nativeCaptureTargetKey } from "../../native/capture-selection";
import type { NativeCaptureTarget } from "../../native/wire";
import { ChannelDiagnosisHelp } from "../ChannelDiagnosisHelp";
import { channelErrorCopy, channelErrorPresentation } from "../../ui/error-presentation";
import { useCopy } from "../../ui/copy";
import { Glyph } from "../../ui/icons";
import { HintComic } from "./hints";
import { Pill } from "./primitives";
import { WaitingCaption } from "./WaitingStatus";
import { CaptureSourceCard } from "./CaptureSourceCard";

export type NativeSourceList =
  | { kind: "browser" }
  | { kind: "loading" }
  | { kind: "unavailable" }
  | { kind: "unsupported"; reason?: "software" | "hardware" | "legacy" }
  | { kind: "failed"; error?: string }
  | {
      kind: "ready";
      sources: NativeCaptureTarget[];
      /** Hidden from picture selection, still available for process audio exclusion. */
      cloakedWindows?: ReadonlySet<string>;
      processAudio: boolean;
      systemAudio: boolean;
      renderEndpoints?: { id: string; label: string }[] | null;
      processAudioExclusion?: boolean;
      windowsCaptureUnavailable?: boolean;
      browserFallback?: boolean;
      captureBorderControl?: boolean;
      captureCursorControl?: boolean;
    };

/** What an App tab says when it has no source to offer: the App's sources loading or failing, or none to share. */
export function NativeSourceStatus({ sources, listed, emptyLabel }: {
  sources: NativeSourceList;
  /** How many sources the open tab lists. */
  listed: number;
  emptyLabel?: string;
}) {
  const { t } = useCopy();
  const empty = emptyLabel ?? t("host.sourcePicker.empty");
  const issueKey = sources.kind === "unsupported" && sources.reason === "legacy" ? "channel.error.strictEncodingUnsupported"
    : sources.kind === "unsupported" && sources.reason === "hardware" ? "channel.error.captureEncodingUnsupported"
    : sources.kind === "unsupported" && sources.reason === "software" ? "host.sourcePicker.softwareUnavailable"
    : (sources.kind === "unsupported" || sources.kind === "failed")
      ? `host.sourcePicker.${sources.kind}` as const
      : null;
  const failure = sources.kind === "failed" ? channelErrorCopy(sources.error, "host.sourcePicker.failed") : null;
  const issue = failure ? channelErrorPresentation(failure, t).message : issueKey ? t(issueKey) : null;
  return <>
    {sources.kind === "loading" ? (
      <span className="lr-source-picker-status" role="status" aria-label={t("host.sourcePicker.loading")}>
        <Glyph name="loader" className="lr-spin" size={18} />{t("host.sourcePicker.loading")}<WaitingCaption />
      </span>
    ) : failure ? <p className="c3-settings-error" role="alert">{issue}</p> : issue ? (
      <Pill icon="alert" label={issue} />
    ) : listed === 0 ? (
      <span
        className="lr-source-picker-status"
        role="status"
        aria-label={empty}
      >
        <HintComic kind="hint-no-sources" size={180} />
        {empty}
      </span>
    ) : null}
    {(sources.kind === "failed" || (sources.kind === "ready" && listed === 0)) &&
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
  current,
  onPreview,
  onSelect,
  onCommit,
}: {
  target: NativeCaptureTarget;
  description?: string;
  disabled: boolean;
  selected: boolean;
  current?: boolean;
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
  // A refreshed catalog may reuse the same window key without rendering the loading state.
  const [image, setImage] = useState<{ target: NativeCaptureTarget; value: string }>();
  const preview = image?.target === target ? image.value : null;
  const requestPreview = useCallback(() => {
    if (target.kind === "picker" || preview || previewRequestRef.current) return;
    const request = new AbortController();
    previewRequestRef.current = request;
    void onPreview(target, request.signal).catch(() => null).then((value) => {
      if (previewRequestRef.current !== request) return;
      if (value) setImage({ target, value });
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
    let retired = false;
    const observer = new IntersectionObserver((entries) => {
      if (retired) return;
      if (entries.at(-1)?.isIntersecting) requestPreview();
      else cancel();
    });
    observer.observe(button);
    return () => { retired = true; observer.disconnect(); cancel(); };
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
    disabled={disabled} selected={selected} current={current} onPreview={requestPreview} onSelect={onSelect} onCommit={onCommit} />;
}
