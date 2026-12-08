import { DisclosureSummary } from "../../components/living/primitives";
import { useId, useLayoutEffect, useRef } from "react";
import { useSurfaceDocument } from "../../ui/panel-window";
import { useCopy } from "../../ui/copy";
import { useClipboardResult } from "../../ui/use-clipboard-result";
import type { NativeExternalInput } from "../app-link";
import { channelErrorPresentation } from "../../ui/error-presentation";
import { ChannelDiagnosisHelp } from "../../components/ChannelDiagnosisHelp";
import { ChannelAction } from "./ChannelAction";
import { FloatingPanel } from "../../components/living/FloatingPanel";
import "./channel-share-control.css";

export function ConnectionField({ label, value }: { label: string; value: string }) {
  const id = useId(), { t } = useCopy(), copy = useClipboardResult(value);
  return <div className="c3-external-input-field">
    <label htmlFor={id}>{label}</label>
    <div><input id={id} className="c3-input" readOnly value={value} onFocus={event => event.currentTarget.select()} />
      <ChannelAction icon={copy.status === "copied" ? "check" : "copy"} quiet iconOnly textTooltip
        label={copy.status === "copied" ? t("common.copied") : t("screen.copyField", { label })} onClick={copy.copy} /></div>
    <p role="status" aria-atomic="true" className={copy.status === "failed" ? undefined : "visually-hidden"}>
      {copy.status === "failed" ? t("screen.copyManually") : copy.status === "copied" ? t("common.copied") : null}
    </p>
  </div>;
}

export function ChannelExternalInput({ input, busy, onStop, onClose }: {
  input: NativeExternalInput; busy: boolean; onStop(): void; onClose(): void;
}) {
  const { t } = useCopy();
  const owner = useSurfaceDocument();
  const panelId = useId();
  const trigger = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!owner?.defaultView) return;
    const panel = owner.getElementById(panelId);
    trigger.current = owner.activeElement instanceof owner.defaultView.HTMLElement ? owner.activeElement : null;
    // OBS is opened programmatically. Name its opener as the source, as the
    // declarative tool buttons do, so the panel follows it in keyboard order;
    // FloatingPanel returns focus to the same trigger when it closes.
    panel?.showPopover(trigger.current ? { source: trigger.current } : undefined);
  }, [owner, panelId]);
  const state = input.state === "live" ? t("screen.obsLive")
    : input.state === "prepared" ? t("screen.obsConnecting")
      : t("screen.obsWaitingToStart");
  const { message } = channelErrorPresentation(input.error ?? (input.state === "error" ? "external_input_failed" : null), t,
    "channel.error.externalInputFailed", input.unsupportedVideoFormat);
  return <FloatingPanel id={panelId} trigger={trigger} title="OBS / WHIP" compact
    onOpenChange={open => { if (!open) onClose(); }}>
    <div className="c3-external-input c3-obs-panel-body">
      {message ? <>
        <p className="c3-settings-error" role="alert">{message}</p>
        <ChannelDiagnosisHelp diagnosis={{ topic: "obs" }} />
      </> : <strong className="c3-obs-status" role="status" data-tone={input.state === "live" ? "live" : "busy"}>{state}</strong>}
      <p>{t("screen.obsInstructions")}</p>
      <ConnectionField label="Server" value={input.endpoint} />
      <ConnectionField label="Bearer Token" value={input.token} />
      <details className="c3-settings-details">
        <DisclosureSummary>{t("screen.obsFormat")}</DisclosureSummary>
        <p>{t("screen.obsFormatHelp")}</p>
      </details>
      <p>{t("screen.obsLifecycle")}</p>
      <ChannelAction icon="stop" danger label={t(input.state === "live" ? "screen.obsStop" : "screen.obsCancel")} busy={busy} onClick={onStop} />
    </div>
  </FloatingPanel>;
}
