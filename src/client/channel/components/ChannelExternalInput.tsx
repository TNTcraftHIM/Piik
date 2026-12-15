import { useEffect, useId, useRef } from "react";
import { DisclosureSummary } from "../../components/living/primitives";
import { useCopy } from "../../ui/copy";
import { useClipboardResult } from "../../ui/use-clipboard-result";
import { externalInputError, type NativeExternalInput } from "../app-link";
import { ObsFormat } from "../../components/living/ObsFormat";
import { ChannelAction } from "./ChannelAction";
import { ChannelSettingsError } from "./ChannelSettingsDialog";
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

/** The words for where an OBS input stands while nothing has gone wrong with it. */
export function obsStateLabel(input: Pick<NativeExternalInput, "state">) {
  return input.state === "live" ? "screen.obsLive" : input.state === "prepared" ? "screen.obsConnecting" : "screen.obsWaitingToStart";
}

/** Where an OBS input stands, or what went wrong with it. */
export function ObsState({ input }: { input: NativeExternalInput }) {
  const { t } = useCopy();
  const error = externalInputError(input);
  if (error) return <ChannelSettingsError error={error} fallback="channel.error.externalInputFailed"
    unsupportedVideoFormat={input.unsupportedVideoFormat} showHelp={false} />;
  return <strong className="c3-obs-status" role="status" data-tone={input.state === "live" ? "live" : "busy"}>{t(obsStateLabel(input))}</strong>;
}

/** The steps in OBS, in order. The values OBS asks for stand in the step that uses them, once Piik has made them. */
export function ObsSteps({ input, onLive }: { input?: NativeExternalInput; onLive?(): void }) {
  const { t } = useCopy();
  // Only a transition witnessed by the visible OBS page can dismiss the picker.
  const live = input?.state === "live" && !externalInputError(input);
  const wasLive = useRef(live);
  useEffect(() => {
    if (live && !wasLive.current) onLive?.();
    wasLive.current = live;
  }, [live, onLive]);
  return <ol className="c3-obs-steps">
    <li><span>{t("screen.obsStepService")}</span></li>
    <li><span>{t("screen.obsStepFields")}</span>
      {input ? <><ConnectionField label="Server" value={input.endpoint} /><ConnectionField label="Bearer Token" value={input.token} /></>
        : <p>{t("screen.obsStepFieldsPending")}</p>}</li>
    <li><span>{t("screen.obsStepStart")}</span></li>
  </ol>;
}

/** An OBS share's settings: where it stands, how OBS connects, what it must send, and its cancel until it is in the room;
 *  a share in the room stops as every share does. Once live, where the picture and sound are adjusted leads, and the
 *  connection folds away until OBS needs it again. */
export function ObsConnection({ input, busy, onCancel }: { input: NativeExternalInput; busy: boolean; onCancel?(): void }) {
  const { t } = useCopy();
  const live = input.state === "live" && !externalInputError(input);
  return <div className="c3-external-input c3-obs-connection">
    <ObsState input={input} />
    {live ? <><ObsFormat /><details className="c3-settings-details"><DisclosureSummary>{t("screen.obsSettings")}</DisclosureSummary>
      <ObsSteps input={input} /></details></> : <><ObsSteps input={input} /><ObsFormat /></>}
    <p>{t("screen.obsLifecycle")}</p>
    {onCancel && input.state !== "live" && <ChannelAction icon="stop" danger label={t("screen.obsCancel")} busy={busy} onClick={onCancel} />}
  </div>;
}
