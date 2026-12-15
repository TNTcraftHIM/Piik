import { ChannelInlineConfirm } from "../../channel/components/ChannelInlineConfirm";
import { ChannelSettingsActions } from "../../channel/components/ChannelSettingsDialog";
import { useEffect, useId, useState, type MouseEvent, type ReactNode } from "react";
import { NumberControl } from "./NumberControl";
import { DisclosureSummary, Btn, Pill } from "./primitives";
import { Glyph, type GlyphName } from "../../ui/icons";
import { useCopy, type CopyKey } from "../../ui/copy";
import type { AppMode } from "../../lib/app-launch";
import { completeSiteAddress } from "../../lib/site-address";
import type { TemporaryAddress, TemporaryAddressAction } from "../../native/temporary-address";
import { useClipboardResult } from "../../ui/use-clipboard-result";
import { LoadingStatus } from "./WaitingStatus";
import { GuideLink } from "../GuideLink";
import { useLongWait } from "../../ui/long-wait";
import "./launcher-form.css";

export function LocalConnectionDetails({ origin }: { origin: string }) {
  const { t } = useCopy();
  const clipboard = useClipboardResult(origin);
  const label = clipboard.status === "copied" ? "common.copied" : clipboard.status === "failed" ? "common.copyFailed" : "common.copy";
  return <details className="lr-client-access-options lr-client-local-address">
    <DisclosureSummary><span>{t("client.launch.localDetails")}</span></DisclosureSummary>
    <div><p dir="ltr">{origin}</p>
      <Btn icon={clipboard.status === "copied" ? "check" : "copy"} title={label} cap={label}
        size="dense" quiet onClick={clipboard.copy} />
      <span role="status" aria-atomic="true" className="visually-hidden">{clipboard.status !== "idle" && t(label)}</span>
    </div>
  </details>;
}

type AddressFailure = Omit<Extract<TemporaryAddress, { state: "unavailable" }>, "state">;

const ADDRESS_REASONS: Record<string, CopyKey> = {
  "alternative-failed": "client.launch.address.alternativeFailed",
  "tunnel-exited": "client.launch.address.reason.exited",
  "tunnel-unavailable": "client.launch.address.reason.unavailable",
};

const PROVIDER_STAGES: Record<string, CopyKey> = {
  "requesting-address": "client.launch.address.stage.allocation",
  "address-request-failed": "client.launch.address.stage.allocation",
  "address-response-invalid": "client.launch.address.stage.allocation",
  "address-rejected": "client.launch.address.stage.allocation",
  "awaiting-edge-registration": "client.launch.address.stage.registration",
  "edge-registered": "client.launch.address.stage.disconnected",
};

/** Show the next action available to the person, then the automatic retry. */
function useRetryCountdown(retryAt?: number, manualAt?: number) {
  const { t } = useCopy();
  const now = performance.now();
  const locked = manualAt !== undefined && manualAt > now;
  const manual = locked && retryAt !== undefined && manualAt < retryAt;
  const deadline = manual ? manualAt : retryAt;
  const seconds = deadline === undefined ? 0 : Math.max(0, Math.ceil((deadline - now) / 1000));
  const [tick, refresh] = useState(0);
  useEffect(() => {
    if (!seconds || deadline === undefined) return;
    const next = deadline - (seconds - 1) * 1000;
    const timer = setTimeout(() => refresh(n => n + 1), Math.max(1, Math.ceil(next - performance.now())));
    return () => clearTimeout(timer);
  }, [deadline, seconds, tick]);
  const label = !seconds ? "client.launch.address.retryDue" : manual ? "client.launch.address.retryWait"
    : seconds === 1 ? "client.launch.address.retryInOne" : "client.launch.address.retryIn";
  return { text: t(label, { seconds: String(seconds) }), enabled: !locked && seconds > 0 };
}

/** Replacing a working address requires confirmation because its current links will stop working. */
export function LauncherTemporaryAddress({ address, onReplace, onRetry, onCancel, onAlternative }: {
  address: TemporaryAddress;
  onAlternative?(): Promise<void>;
  onReplace?(): Promise<void>;
  onRetry?(): Promise<void>;
  onCancel?(): Promise<void>;
}) {
  const { t } = useCopy();
  const [busy, setBusy] = useState<TemporaryAddressAction>();
  const origin = address.state === "published" ? address.origin : "";
  const clipboard = useClipboardResult(origin);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const [acquiringSince, setAcquiringSince] = useState<number | undefined>(() =>
    address.state === "acquiring" ? performance.now() : undefined,
  );
  useEffect(() => {
    setAcquiringSince(current => address.state === "acquiring" ? (current ?? performance.now()) : undefined);
  }, [address.state]);
  const waiting = address.state === "acquiring" && address.lastFailure ? address : undefined;
  const retry = useRetryCountdown(waiting?.retryAt, onRetry ? waiting?.manualRetryAt : undefined);
  const slowAcquiring = useLongWait(address.state === "acquiring" ? acquiringSince : undefined);
  const run = (action: TemporaryAddressAction, task: () => Promise<void>) => {
    setBusy(action);
    setUnconfirmed(false);
    void task().catch(() => setUnconfirmed(true)).finally(() => setBusy(undefined));
  };
  const requestNotice = unconfirmed && <p role="alert"><Glyph name="alert" size={16} /><span>{t("client.launch.address.unconfirmed")}</span></p>;
  const explain = (failure: AddressFailure) => {
    if (failure.provider?.stage === "allocation-http-status" && failure.provider.httpStatus) {
      return t(failure.provider.httpStatus === 429 ? "client.launch.address.rateLimited" : "client.launch.address.httpStatus", { status: String(failure.provider.httpStatus) });
    }
    const stageKey = failure.provider?.stage ? PROVIDER_STAGES[failure.provider.stage] : undefined;
    if (stageKey) return t(stageKey);
    return t(ADDRESS_REASONS[failure.reason] ?? "client.launch.address.reason.other", { status: String(failure.status ?? "") });
  };
  const alternative = address.state !== "published" && address.alternativeAvailable === true && onAlternative &&
    <Btn icon="globe" size="dense" title="client.launch.address.alternative" cap="client.launch.address.alternative"
      busy={busy === "alternative"} disabled={!!busy} onClick={() => run("alternative", onAlternative)} />;
  if (address.state === "acquiring") {
    return <div className="lr-launcher-address" data-state="acquiring">
      <div className="lr-launcher-address-request">
        <LoadingStatus label={address.alternativePending ? "client.launch.address.alternativePending"
          : address.lastFailure ? "client.launch.address.attemptFailed" : "client.launch.address.acquiring"}
          vars={{ attempt: String(address.attempt) }} still={!!address.lastFailure} compact />
        {onCancel && <Btn icon="x" size="dense" quiet title="client.launch.address.cancel" cap="client.launch.address.cancel"
          busy={busy === "cancel"} disabled={!!busy} onClick={() => run("cancel", onCancel)} />}
      </div>
      {address.lastFailure && <p>{explain(address.lastFailure)}{" "}
        {address.retryAt !== undefined && <span role="timer">{retry.text}</span>}
      </p>}
      {(address.lastFailure || slowAcquiring || alternative) && <div className="lr-launcher-address-help">
        {alternative}
        <GuideLink topic="publicAddress" />
        {onRetry && waiting?.manualRetryAt !== undefined && <Btn icon="refresh" size="dense" title="common.retry" cap="common.retry"
          disabled={!!busy || !retry.enabled} busy={busy === "retry"} onClick={() => run("retry", onRetry)} />}
      </div>}
      {requestNotice}
    </div>;
  }
  if (address.state === "unavailable") {
    const stopped = address.reason === "tunnel-stopped";
    return <div className="lr-launcher-address" data-state={stopped ? "stopped" : "unavailable"}>
      <p role="status"><Glyph name={stopped ? "stop" : "alert"} size={16} /><span>{t(stopped ? "client.launch.address.stopped" : "client.launch.address.unavailable")}</span></p>
      {!stopped && <p>{explain(address)}</p>}
      {(onReplace || alternative) && <div className="lr-launcher-address-actions">
        {onReplace && <Btn icon="refresh" size="dense" title="client.launch.address.acquire" cap="client.launch.address.acquire"
          busy={busy === "replace"} disabled={!!busy} onClick={() => run("replace", onReplace)} />}
        {alternative}
      </div>}
      {!stopped && <GuideLink topic="publicAddress" />}
      {requestNotice}
    </div>;
  }
  const copyLabel = clipboard.status === "copied" ? "common.copied" : clipboard.status === "failed" ? "common.copyFailed" : "common.copy";
  return <div className="lr-launcher-address" data-state="published">
    <p className="lr-launcher-public-address"><span>{t("client.launch.temporaryAddress")}</span>{" "}
      <a href={address.origin} target="_blank" rel="noopener noreferrer">{address.origin}</a></p>
    <div className="lr-launcher-address-actions">
      <Btn icon={clipboard.status === "copied" ? "check" : "copy"} size="dense" quiet title={copyLabel} cap={copyLabel} onClick={clipboard.copy} />
      <span role="status" aria-atomic="true" className="visually-hidden">{clipboard.status !== "idle" && t(copyLabel)}</span>
      {onReplace && <ChannelInlineConfirm key={origin} icon="link" size="dense" quiet label={t("client.launch.address.replace")}
        question={t("client.launch.address.replaceNote")} busy={busy === "replace"} disabled={!!busy} onConfirm={() => run("replace", onReplace)} />}
    </div>
    {address.reachable === false && <GuideLink topic="publicAddress" />}
    {requestNotice}
  </div>;
}

const MODES: Array<{
  mode: AppMode;
  icon: GlyphName;
  label: CopyKey;
  hint: CopyKey;
}> = [
  {
    mode: "link",
    icon: "globe",
    label: "client.launch.link",
    hint: "client.launch.linkHint",
  },
  {
    mode: "local",
    icon: "users",
    label: "client.launch.local",
    hint: "client.launch.localHint",
  },
];

export interface SiteStartControlsProps {
  mode: AppMode;
  onModeChange: (mode: AppMode) => void;
  port?: { value: number; onChange(value: number): void };
  publicEntry?: {
    existing: boolean;
    origin: string;
    localAddress: string;
    error?: string;
    onChange(next: { existing: boolean; origin: string }): void;
  };
  target?: string;
  localOrigin?: string;
  onOpen?: (event: MouseEvent<HTMLAnchorElement>) => void;
  entryURL?: (target: string) => string;
  lan?: {
    addresses: readonly { address: string; name: string }[];
    selected: string;
    onChange: (address: string) => void;
  };
  roomError?: ReactNode;
  /** The form the start action submits from a dialog's footer. */
  form?: string;
}

// The caller owns submission; controls work in the launcher and its startup dialog.
export function SiteStartControls({
  mode, onModeChange, port, publicEntry, target, localOrigin, onOpen,
  entryURL = target => target, lan, roomError, form,
}: SiteStartControlsProps) {
  const { t } = useCopy();
  const chooseLAN = mode === "local" && lan && (lan.addresses.length !== 1 || !lan.selected);
  const accessHintId = useId();
  const clipboard = useClipboardResult(publicEntry?.localAddress);
  const copyLabel = clipboard.status === "copied" ? "common.copied" : clipboard.status === "failed" ? "common.copyFailed" : "common.copy";
  const AddressLabel = chooseLAN ? "label" : "div";
  return <>
      {target ? <>{roomError}<a className="lr-btn is-primary" href={entryURL(target)} onClick={onOpen} aria-label={t("client.launch.go")}>
        <Glyph name="arrowRight" size={19} /><span className="lr-cap">{t("client.launch.go")}</span>
      </a>{localOrigin && <LocalConnectionDetails origin={localOrigin} />}</> : <>
      <div className="lr-site-start-fields">
      {roomError && <div>{roomError}</div>}
      <div
        className="lr-client-modes"
        role="radiogroup"
        aria-label={t("client.launch.title")}
        onKeyDown={(event) => {
          if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
          event.preventDefault();
          const direction = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : -1;
          const index = (MODES.findIndex((choice) => choice.mode === mode) + direction + MODES.length) % MODES.length;
          onModeChange(MODES[index]!.mode);
          event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')[index]?.focus();
        }}
      >
        {MODES.map((choice) => (
          <button
            key={choice.mode}
            type="button"
            role="radio"
            className={`lr-tile lr-client-mode${mode === choice.mode ? " is-selected" : ""}`}
            aria-checked={mode === choice.mode}
            tabIndex={mode === choice.mode ? 0 : -1}
            aria-label={t(choice.label)}
            aria-describedby={`${accessHintId}-${choice.mode}`}
            onClick={() => {
              onModeChange(choice.mode);
            }}
          >
            <Glyph name={choice.icon} size={27} />
            <span>
              <strong>{t(choice.label)}</strong>
              <small id={`${accessHintId}-${choice.mode}`}>{t(choice.hint)}</small>
            </span>
          </button>
        ))}
      </div>

      {mode === "link" && publicEntry && <div className="lr-client-public-entry">
        <fieldset className="lr-toggle lr-client-public-source">
          <legend className="visually-hidden">{t("client.launch.publicAddress")}</legend>
          {[false, true].map(existing => <label key={String(existing)}>
            <input type="radio" name={`${accessHintId}-public-source`} checked={publicEntry.existing === existing}
              onChange={() => publicEntry.onChange({ existing, origin: publicEntry.origin })} />
            <span><Glyph name={existing ? "link" : "globe"} size={18} /><span>{t(existing ? "client.launch.existingAddress" : "client.launch.automaticAddress")}</span></span>
          </label>)}
        </fieldset>
        {publicEntry.existing ? <>
          <label className="lr-client-public-origin"><span>{t("client.launch.publicAddress")}</span>
            <span className="lr-input"><Glyph name="link" size={18} /><input inputMode="url" required dir="ltr"
              autoComplete="url" autoCapitalize="none" spellCheck={false} placeholder="https://piik.example" value={publicEntry.origin}
              aria-label={t("client.launch.publicAddress")} aria-invalid={Boolean(publicEntry.error)} aria-describedby={publicEntry.error ? `${accessHintId}-public-error` : undefined}
              onBlur={() => {
                const origin = completeSiteAddress(publicEntry.origin);
                if (origin !== publicEntry.origin) publicEntry.onChange({ existing: true, origin });
              }}
              onChange={event => publicEntry.onChange({ existing: true, origin: event.target.value })} /></span>
          </label>
          {publicEntry.error && <p id={`${accessHintId}-public-error`} role="alert">{publicEntry.error}</p>}
          <div className="lr-client-forward-target"><span>{t("client.launch.forwardTarget")}</span>
            <div><code dir="ltr">{publicEntry.localAddress}</code><Btn icon={clipboard.status === "copied" ? "check" : "copy"} size="dense" quiet title={copyLabel} cap={copyLabel} onClick={clipboard.copy} /></div>
            <span role="status" aria-atomic="true" className="visually-hidden">{clipboard.status !== "idle" && t(copyLabel)}</span>
          </div>
          <p>{t("client.launch.existingAddressHint")}</p>
        </> : <p>{t("client.launch.automaticAddressHint")}</p>}
      </div>}

      {mode === "local" && lan && <div className="lr-client-room-settings">
          {lan.addresses.length === 0 ? (
            <Pill icon="wifiOff" tone="warn" comic="signal-offline" label={t("client.launch.lanUnavailable")} />
          ) : <div className="lr-capture-device lr-client-lan">
            <AddressLabel className="lr-client-lan-label" htmlFor={chooseLAN ? `${accessHintId}-address` : undefined}><Glyph name="users" size={17} />
              <span>{t("client.launch.lanAddress")}</span>
            </AddressLabel>
            {chooseLAN ? <select id={`${accessHintId}-address`} value={lan.selected} aria-label={t("client.launch.lanAddress")}
              aria-describedby={`${accessHintId}-lan`} onChange={event => lan.onChange(event.target.value)}>
              <option value="" disabled>{t("client.launch.chooseAddress")}</option>
              {lan.addresses.map(({ address, name }) => (
                <option key={address} value={address}>{address} · {name}</option>
              ))}
            </select> : <p className="lr-client-lan-value" dir="ltr">{lan.selected}<span>{lan.addresses[0]?.name}</span></p>}
            {chooseLAN && <small id={`${accessHintId}-lan`}>{t("client.launch.lanHint")}</small>}
          </div>}
      </div>}

      {port && <details className="lr-client-access-options lr-client-port-options">
        <DisclosureSummary><span>{t("client.launch.sitePort")}</span>
          <span className="c3-settings-value">{port.value}</span></DisclosureSummary>
        <NumberControl value={port.value} min={1} max={65535} step={1} unit="" showUnit={false}
          name="site-port" label={t("client.launch.sitePort")} invalidMessage={t("client.launch.sitePortInvalid")}
          disabled={false} onChange={port.onChange} className="lr-client-port">
          {input => <label><span>{t("client.launch.sitePort")}</span>{input}</label>}
        </NumberControl>
        <p className="lr-client-access-hint">{t(mode === "link" && publicEntry?.existing ? "client.launch.forwardPortHint" : "client.launch.sitePortHint")}</p>
      </details>}
      </div>
      <ChannelSettingsActions><Btn
        icon={roomError ? "refresh" : "arrowRight"}
        title={roomError ? "common.retry" : "client.launch.go"}
        cap={roomError ? "common.retry" : "client.launch.go"}
        tone="primary"
        type="submit"
        form={form}
        disabled={mode === "local" && lan !== undefined && !lan.selected}
      /></ChannelSettingsActions>
      </>}
  </>;
}
