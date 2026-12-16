import { useId, useState, type ReactNode } from "react";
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

/** The App reports a complete local picture as prepared until the sharer commits it. */
export function obsStateLabel(input: Pick<NativeExternalInput, "state"> & { started?: boolean }) {
  if (input.started === false && (input.state === "prepared" || input.state === "live")) return "screen.obsReceiving";
  if (input.state === "live") return "screen.obsLive";
  return input.state === "prepared" ? "screen.obsConnecting" : "screen.obsWaitingToStart";
}

/** Where an OBS input stands, or what went wrong with it. */
export function ObsState({ input }: { input: NativeExternalInput & { started?: boolean } }) {
  const { t } = useCopy();
  const error = externalInputError(input);
  if (error) return <ChannelSettingsError error={error} fallback="channel.error.externalInputFailed"
    unsupportedVideoFormat={input.unsupportedVideoFormat} showHelp={false} />;
  const label = obsStateLabel(input);
  return <strong className="c3-obs-status" role="status" data-tone={label === "screen.obsLive" || label === "screen.obsReceiving" ? "live" : "busy"}>{t(label)}</strong>;
}

/** The steps in OBS, in order. The values OBS asks for stand in the step that uses them, under OBS's own names, and
 *  wait empty there until Piik has made them, so nothing moves when they arrive. Where OBS stands, when a surface
 *  shows it, follows the step that starts the stream. */
export function ObsSteps({ input, status }: { input?: NativeExternalInput; status?: ReactNode }) {
  const { t } = useCopy();
  return <ol className="c3-obs-steps">
    <li><span>{t("screen.obsStepService")}</span></li>
    <li><span>{t("screen.obsStepFields")}</span><ObsFields input={input} /></li>
    <li><span>{t("screen.obsStepStart")}</span>{status}</li>
  </ol>;
}

/** The two values OBS asks for, under OBS's own names. */
function ObsFields({ input }: { input?: NativeExternalInput }) {
  const pending = useCopy().t("screen.obsStepFieldsPending");
  return <>
    <ConnectionField label="Server" glyph="server" value={input?.endpoint} placeholder={pending} />
    <ConnectionField label="Bearer Token" glyph="key" secret value={input?.token} placeholder={pending} />
  </>;
}

/** A published share keeps its old picture while OBS waits to replace it. */
export function obsWaiting(input: (NativeExternalInput & { replacing: boolean; started: boolean }) | undefined): NativeExternalInput | undefined {
  return input?.started && !input.replacing && (externalInputError(input) || input.state !== "live") ? input : undefined;
}

/** Your OBS share's picture while OBS sends none, before its first picture or after OBS stops: one set of steps, values
 *  and status, prioritized by the television's available width and height so a roomy desktop screen shows the full guide
 *  while a compact tile or phone keeps the two copyable values (and any error) without squeezing surrounding layout. A
 *  thumbnail keeps only where OBS stands, in the text every waiting thumbnail uses. The tile's own controls stop it. */
export function ObsWaiting({ input, thumbnail }: { input: NativeExternalInput; thumbnail: boolean }) {
  return <div className="c3-monitor-wait c3-obs-waiting" data-has-error={externalInputError(input) ? "" : undefined}>
    {thumbnail ? <ObsState input={input} /> : <ObsSteps input={input} status={<ObsState input={input} />} />}
  </div>;
}

/** Where OBS stands, with the cancel action in view. The steps stay open until OBS sends a picture. */
export function ObsConnection({ input, busy, onCancel }: { input: NativeExternalInput; busy: boolean; onCancel?(): void }) {
  const { t } = useCopy();
  const live = input.state === "live" && !externalInputError(input);
  return <div className="c3-external-input c3-obs-connection">
    <ObsState input={input} />
    {live && <ObsFormat />}
    <p>{t("screen.obsLifecycle")}</p>
    {onCancel && input.state !== "live" && <ChannelAction icon="stop" danger label={t("screen.obsCancel")} busy={busy} onClick={onCancel} />}
    <details className="c3-settings-details" open={!live || undefined}>
      <DisclosureSummary>{t("screen.obsSettings")}</DisclosureSummary>
      <ObsSteps input={input} />
      {!live && <ObsFormat />}
    </details>
  </div>;
}
