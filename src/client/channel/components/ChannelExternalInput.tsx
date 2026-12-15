import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { DisclosureSummary } from "../../components/living/primitives";
import { useCopy } from "../../ui/copy";
import { useClipboardResult } from "../../ui/use-clipboard-result";
import { Glyph, type GlyphName } from "../../ui/icons";
import { externalInputError, type NativeExternalInput } from "../app-link";
import { ObsFormat } from "../../components/living/ObsFormat";
import { ChannelAction } from "./ChannelAction";
import { ChannelSettingsError } from "./ChannelSettingsDialog";
import "./channel-share-control.css";

/** A value another program asks for, in the field shape the launcher and remote control use, copied in one press.
 *  Until it exists the field waits empty in its place. A secret stays masked, as OBS masks it, until it is shown. */
export function ConnectionField({ label, value, glyph, placeholder, secret = false }: {
  label: string; value?: string; glyph?: GlyphName; placeholder?: string; secret?: boolean;
}) {
  const id = useId(), { t } = useCopy(), copy = useClipboardResult(value), [shown, setShown] = useState(false);
  const masked = secret && !shown;
  return <div className="c3-external-input-field">
    <label htmlFor={id}>{label}</label>
    <span className="lr-input c3-connection-value">
      {glyph && <Glyph name={glyph} size={18} />}
      <input id={id} readOnly disabled={value === undefined} dir="ltr" type={masked ? "password" : "text"} value={value ?? ""}
        placeholder={placeholder} onFocus={event => event.currentTarget.select()} />
      {value !== undefined && <>
        {secret && <ChannelAction icon={masked ? "eye" : "eyeOff"} quiet iconOnly textTooltip pressed={!masked}
          label={t("screen.showField", { label })} onClick={() => setShown(!shown)} />}
        <ChannelAction icon={copy.status === "copied" ? "check" : "copy"} quiet iconOnly textTooltip
          label={copy.status === "copied" ? t("common.copied") : t("screen.copyField", { label })} onClick={copy.copy} />
      </>}
    </span>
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

/** The steps in OBS, in order. The values OBS asks for stand in the step that uses them, under OBS's own names, and
 *  wait empty there until Piik has made them, so nothing moves when they arrive. Where OBS stands, when a surface
 *  shows it, follows the step that starts the stream. */
export function ObsSteps({ input, status, onLive }: { input?: NativeExternalInput; status?: ReactNode; onLive?(): void }) {
  const { t } = useCopy(), pending = t("screen.obsStepFieldsPending");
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
      <ConnectionField label="Server" glyph="server" value={input?.endpoint} placeholder={pending} />
      <ConnectionField label="Bearer Token" glyph="key" secret value={input?.token} placeholder={pending} /></li>
    <li><span>{t("screen.obsStepStart")}</span>{status}</li>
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
