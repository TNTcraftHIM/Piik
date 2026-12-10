import { ChannelInlineConfirm } from "../../channel/components/ChannelInlineConfirm";
import { useEffect, useId, useState, type MouseEvent, type ReactNode } from "react";
import { CertificateFingerprint, fingerprintBytes } from "./CertificateFingerprint";
import { Tooltip } from "./Tooltip";
import { NumberControl } from "./NumberControl";
import { DisclosureSummary, Btn, Pill } from "./primitives";
import type { HintKind } from "./hints";
import { Glyph, type GlyphName } from "../../ui/icons";
import { useCopy, type CopyKey } from "../../ui/copy";
import type { AppMode } from "../../lib/app-launch";
import type { TemporaryAddress } from "../../native/temporary-address";
import { useClipboardResult } from "../../ui/use-clipboard-result";
import { LoadingStatus } from "./WaitingStatus";
import "./launcher-form.css";

export interface LocalCertificate { origin: string; sha256Fingerprint: string }

export function LocalConnectionDetails({ certificate }: { certificate: LocalCertificate }) {
  const { t } = useCopy();
  const bytes = fingerprintBytes(certificate.sha256Fingerprint);
  const clipboard = useClipboardResult(`${certificate.origin}\nSHA-256 ${bytes.join(":")}`);
  const label = clipboard.status === "copied" ? "common.copied" : clipboard.status === "failed" ? "common.copyFailed" : "client.launch.copyCertificate";
  return <details className="lr-client-access-options lr-client-certificate">
    <DisclosureSummary><span>{t("client.launch.localDetails")}</span></DisclosureSummary>
    <div><p>{certificate.origin}</p><p>{t("client.launch.certificateHint")}</p>
      <strong>{t("client.launch.certificate")}</strong>
      <CertificateFingerprint bytes={bytes} />
      <Btn icon={clipboard.status === "copied" ? "check" : "copy"} title={label} cap={label}
        size="dense" quiet onClick={clipboard.copy} />
      <span role="status" aria-atomic="true" className="visually-hidden">{clipboard.status !== "idle" && t(label)}</span>
    </div>
  </details>;
}

type AddressFailure = Omit<Extract<TemporaryAddress, { state: "unavailable" }>, "state">;

const ADDRESS_REASONS: Record<string, CopyKey> = {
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

function RetryCountdown({ retryAt }: { retryAt: number }) {
  const { t } = useCopy();
  const [now, setNow] = useState(() => performance.now());
  const seconds = Math.max(0, Math.ceil((retryAt - now) / 1000));
  useEffect(() => {
    if (!seconds) return;
    const timer = setTimeout(() => setNow(performance.now()), Math.max(1, Math.ceil(retryAt - (seconds - 1) * 1000 - performance.now())));
    return () => clearTimeout(timer);
  }, [retryAt, now, seconds]);
  return <span role="timer">{seconds > 0
    ? t(seconds === 1 ? "client.launch.address.retryInOne" : "client.launch.address.retryIn", { seconds: String(seconds) })
    : t("client.launch.address.retryDue")}</span>;
}

/** Replacing a working address requires confirmation because its current links will stop working. */
export function LauncherTemporaryAddress({ address, onCheck, onReplace, onCancel, embedded = false }: {
  address: TemporaryAddress;
  onCheck?(): Promise<void>;
  onReplace?(): Promise<void>;
  onCancel?(): Promise<void>;
  /** Embedded inside a room invitation popover: omit duplicate origin copy and site-wide replace. */
  embedded?: boolean;
}) {
  const { t } = useCopy();
  const [busy, setBusy] = useState<"check" | "replace" | "cancel">();
  const origin = address.state === "published" ? address.origin : "";
  const clipboard = useClipboardResult(origin);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const run = (action: "check" | "replace" | "cancel", task: () => Promise<void>) => {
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
  if (address.state === "acquiring") {
    return <div className="lr-launcher-address" data-state="acquiring">
      <div className="lr-launcher-address-actions">
        <LoadingStatus label={address.lastFailure ? "client.launch.address.attemptFailed" : "client.launch.address.acquiring"}
          vars={{ attempt: String(address.attempt) }} still={!!address.lastFailure} compact />
        {address.lastFailure && <p>{explain(address.lastFailure)}{" "}
          {address.retryAt !== undefined && <RetryCountdown key={address.retryAt} retryAt={address.retryAt} />}
        </p>}
        {onCancel && <Btn icon="x" size="dense" quiet title="client.launch.address.cancel" cap="client.launch.address.cancel"
          busy={busy === "cancel"} disabled={!!busy} onClick={() => run("cancel", onCancel)} />}
      </div>
      {requestNotice}
    </div>;
  }
  if (address.state === "unavailable") {
    const stopped = address.reason === "tunnel-stopped";
    return <div className="lr-launcher-address" data-state={stopped ? "stopped" : "unavailable"}>
      <p role="status"><Glyph name={stopped ? "stop" : "alert"} size={16} /><span>{t(stopped ? "client.launch.address.stopped" : "client.launch.address.unavailable")}</span></p>
      {!stopped && <p>{explain(address)}</p>}
      {onReplace && <div className="lr-launcher-address-actions">
        <Btn icon="refresh" size="dense" title="client.launch.address.acquire" cap="client.launch.address.acquire"
          busy={busy === "replace"} disabled={!!busy} onClick={() => run("replace", onReplace)} />
      </div>}
      {requestNotice}
    </div>;
  }
  const copyLabel = clipboard.status === "copied" ? "common.copied" : clipboard.status === "failed" ? "common.copyFailed" : "common.copy";
  const showActions = !embedded || Boolean(onCheck);
  if (embedded && address.reachable === null && !showActions && !unconfirmed) return null;
  return <div className="lr-launcher-address" data-state="published">
    {!embedded && <p className="lr-launcher-public-address"><span>{t("client.launch.temporaryAddress")}</span>{" "}
      <a href={address.origin} target="_blank" rel="noopener noreferrer">{address.origin}</a></p>}
    {address.reachable !== null && <p role="status" data-reachable={address.reachable}>
      <Glyph name={address.reachable ? "check" : "clock"} size={16} />
      <span>{t(address.reachable ? "client.launch.address.reachable" : "client.launch.address.unreachable")}</span>
    </p>}
    {showActions && <div className="lr-launcher-address-actions">
      {!embedded && <>
        <Btn icon={clipboard.status === "copied" ? "check" : "copy"} size="dense" quiet title={copyLabel} cap={copyLabel} onClick={clipboard.copy} />
        <span role="status" aria-atomic="true" className="visually-hidden">{clipboard.status !== "idle" && t(copyLabel)}</span>
      </>}
      {onCheck && <Btn icon="refresh" size="dense" quiet={address.reachable !== false} title="client.launch.address.check" cap="client.launch.address.check"
        busy={busy === "check"} disabled={!!busy} onClick={() => run("check", onCheck)} />}
      {!embedded && onReplace && <ChannelInlineConfirm key={origin} icon="link" size="dense" quiet label={t("client.launch.address.replace")}
        question={t("client.launch.address.replaceNote")} busy={busy === "replace"} disabled={!!busy} onConfirm={() => run("replace", onReplace)} />}
    </div>}
    {requestNotice}
  </div>;
}

const MODES: Array<{
  mode: AppMode;
  icon: GlyphName;
  label: CopyKey;
  hint: CopyKey;
  comic: HintKind;
}> = [
  {
    mode: "link",
    icon: "globe",
    label: "client.launch.link",
    hint: "client.launch.linkHint",
    comic: "hint-client-link",
  },
  {
    mode: "local",
    icon: "users",
    label: "client.launch.local",
    hint: "client.launch.localHint",
    comic: "hint-client-local",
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
  localCertificate?: LocalCertificate;
  onOpen?: (event: MouseEvent<HTMLAnchorElement>) => void;
  entryURL?: (target: string) => string;
  lan?: {
    addresses: readonly { address: string; name: string }[];
    selected: string;
    onChange: (address: string) => void;
  };
  roomError?: ReactNode;
}

// The caller owns submission; controls work in the launcher and its startup dialog.
export function SiteStartControls({
  mode, onModeChange, port, publicEntry, target, localCertificate, onOpen,
  entryURL = target => target, lan, roomError,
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
      </a>{localCertificate && <LocalConnectionDetails certificate={localCertificate} />}</> : <>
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
        {MODES.map((choice) => {
          const button = (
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
          );
          return (
            <Tooltip
              key={choice.mode}
              kind={choice.comic}
            >
              {button}
            </Tooltip>
          );
        })}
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
            <span className="lr-input"><Glyph name="link" size={18} /><input type="url" inputMode="url" required pattern="https://.*" dir="ltr"
              autoComplete="url" autoCapitalize="none" spellCheck={false} placeholder="https://piik.example" value={publicEntry.origin}
              aria-label={t("client.launch.publicAddress")} aria-invalid={Boolean(publicEntry.error)} aria-describedby={publicEntry.error ? `${accessHintId}-public-error` : undefined}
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

      {mode === "local" && <p className="lr-client-access-hint">
        {t("client.launch.localHTTPS")}
      </p>}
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
      <div className="lr-site-start-actions">
      <Btn
        icon={roomError ? "refresh" : "arrowRight"}
        title={roomError ? "common.retry" : "client.launch.go"}
        cap={roomError ? "common.retry" : "client.launch.go"}
        tone="primary"
        type="submit"
        disabled={mode === "local" && lan !== undefined && !lan.selected}
      />
      </div>
      </>}
  </>;
}
