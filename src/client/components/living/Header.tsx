// App header: brand mark, connection state, and help.
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { debugError, withBrowserDebug } from "../../lib/debug";
import { exportDiagnostics, type DiagnosticExportCoverage, type DiagnosticExportOutcome } from "../../lib/diagnostic-export";
import { BrandMark } from "./BrandMark";
import { Tooltip } from "./Tooltip";
import type { ComicKind } from "./Comic";
import { useCopy } from "../../ui/copy";
import { ChannelSettingsActions, ChannelSettingsDialog } from "../../channel/components/ChannelSettingsDialog";
import { navigateMenu } from "../../ui/menu-navigation";
import { Glyph } from "../../ui/icons";
import { useAnchoredPopover } from "./use-anchored-popover";
import { diagnosisGuide } from "../../ui/diagnosis";
import { useSurfaceDocument } from "../../ui/panel-window";
import { useLongWait } from "../../ui/long-wait";
import { webRelease, webVersion } from "../../lib/release-update";
import { Btn, Notice, Pill, SwitchItem } from "./primitives";
import "./diagnostic-export.css";

export type LedState = "live" | "busy" | "warn" | "bad" | "off";

export function LedStrip({
  state,
  label,
  comic,
}: {
  state: LedState;
  label: string;
  comic: ComicKind;
}) {
  const strip = (
    <button
      type="button"
      className="lr-leds"
      data-state={state}
      aria-label={label}
    >
      <span className="lr-connection-dots" aria-hidden="true"><i /><i /><i /></span>
      <span className="lr-leds-label">{label}</span>
    </button>
  );
  return (
    <Notice tone={state}>
      <Tooltip toggleOnClick kind={comic} tone={state} motion={state === "busy" || state === "warn" ? "progress" : "still"} text={label} place="below" align="start">
        {strip}
      </Tooltip>
    </Notice>
  );
}

type DiagnosticTarget = { appPort?: number; launcher?: boolean };

export function DiagnosticsButton({ quiet, size, appPort, launcher, renderTrigger }: Pick<ComponentProps<typeof Btn>, "quiet" | "size"> & DiagnosticTarget & { renderTrigger?: (open: () => void) => ReactNode } = {}) {
  const { t } = useCopy();
  const owner = useSurfaceDocument();
  const [debugExport, setDebugExport] = useState<"idle" | "busy" | DiagnosticExportOutcome>("idle");
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const [coverage, setCoverage] = useState<DiagnosticExportCoverage | null>(null);
  const [redactAddresses, setRedactAddresses] = useState(true);
  const [open, setOpen] = useState(false);
  const returnFocus = useRef<HTMLElement | null>(null);
  function openReport() {
    setRedactAddresses(true);
    returnFocus.current = owner?.activeElement?.closest<HTMLElement>("button, a[href]") ?? null;
    setOpen(true);
  }
  const appWaitStarted = useMemo(() => debugExport === "app-pending" ? performance.now() : undefined, [debugExport]);
  const offerPageOnly = useLongWait(appWaitStarted);
  const busy = debugExport === "app-pending" || debugExport === "busy" || debugExport === "requested" || debugExport === "started";
  const failed = debugExport === "failed";
  const result = debugExport === "saved" ? "debug.saved"
    : debugExport === "cancelled" ? "channel.attachment.downloadCancelled"
    : debugExport === "dispatched" ? "channel.attachment.downloadSent"
    : debugExport === "unconfirmed" ? "channel.attachment.downloadUnconfirmed" : null;
  function beginExport(pageOnly: boolean) {
    request.current?.abort();
    const controller = request.current = new AbortController();
    setDebugExport("busy");
    setCoverage(null);
    void exportDiagnostics(appPort, launcher, controller.signal, state => {
      if (controller.signal.aborted) return;
      setDebugExport(state);
    }, value => { if (!controller.signal.aborted) setCoverage(value); }, pageOnly, { includeNetworkAddresses: !redactAddresses }).catch((error) => {
      if (controller.signal.aborted) return;
      debugError("export", "collector-failed", error, { collector: "download" });
      setDebugExport("failed");
    });
  }
  const reportOptions = <>
    <SwitchItem checked={redactAddresses} onChange={setRedactAddresses} label={t("debug.redactAddresses")} disabled={busy} />
    <p>{t("debug.redactAddressesHint")}</p>
    <p>{t("debug.privateContentExcluded")}</p>
  </>;
  const exportAction = <Btn size="compact" tone="primary" title={failed ? "common.retry" : "debug.exportAction"} disabled={busy} busy={busy}
    hint={failed ? "debug-export-failed" : "hint-debug-export"} hintText={failed ? "debug.exportFailed" : "debug.exportHint"}
    hintTone={failed ? "bad" : busy ? "busy" : "off"} hintMotion={failed ? "still" : busy ? "progress" : "demo"}
    icon={failed ? "alert" : "arrowDown"} cap={failed ? "common.retry" : "debug.exportAction"}
    onClick={() => beginExport(false)} />;
  const contents = (
    <div className="lr-diagnostic-export">
      <div className="lr-report-fields" role="group" aria-label={t("debug.options")}>{reportOptions}</div>
      {failed && <Pill icon="alert" tone="bad" comic="debug-export-failed" alert onDismiss={() => setDebugExport("idle")} label={t("debug.exportFailed")} />}
      {offerPageOnly && <Btn size="compact" quiet icon="arrowDown" title="debug.pageOnly" cap="debug.pageOnly"
        onClick={() => beginExport(true)} />}
      {result && <Pill icon={debugExport === "saved" ? "check" : "arrowDown"}
        tone={debugExport === "saved" ? "live" : "off"} onDismiss={() => setDebugExport("idle")} label={t(result)} />}
      {offerPageOnly && <p role="status" className="lr-diagnostic-result">{t("debug.appUnconfirmed")}</p>}
      {result && coverage && <p role="status" className="lr-diagnostic-result">
        {t(coverage.app === "unavailable" ? "debug.appUnavailable" : coverage.app === "skipped" ? "debug.appSkipped"
          : coverage.partial ? "debug.partial" : coverage.app === "not_connected" ? "debug.pageOnlyNormal" : "debug.pageAndApp")}
      </p>}
    </div>
  );
  return <>
    {renderTrigger ? renderTrigger(openReport) : <Btn size={size} quiet={quiet} icon="cpu"
      title="debug.export" cap="debug.export" hasPopup="dialog" onClick={openReport} />}
    {open && <ChannelSettingsDialog title={t("debug.export")} compact dismissOnBackdrop={!busy} onClose={() => {
      setOpen(false);
      returnFocus.current?.focus({ preventScroll: true });
    }}>
      <div className="c3-settings-panels c3-report-dialog">{contents}</div>
      <ChannelSettingsActions>{exportAction}</ChannelSettingsActions>
    </ChannelSettingsDialog>}
  </>;
}

function WebVersion({ onClick }: { onClick(): void }) {
  return webRelease ? <a href={webRelease} onClick={onClick} target="_blank" rel="noopener noreferrer"
    aria-label={`Piik Web ${webVersion}`}>{webVersion}</a> : <span>{webVersion}</span>;
}

export function HeaderControls({ diagnosticControl, appControl, helpIdentity, previewControls, people, roomSettings }: {
  helpIdentity?: ReactNode;
  diagnosticControl?: DiagnosticTarget | null;
  appControl?: ReactNode;
  previewControls?: ReactNode;
  people?: { open: boolean; disabled: boolean; toggle(): void };
  /** The open room's settings, which its row shows only under a pointer or keyboard focus. */
  roomSettings?: { label: string; open(): void };
} = {}) {
  const { lang, t } = useCopy();
  const id = useId();
  const trigger = useRef<HTMLSpanElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const returnFocus = useCallback(() => trigger.current?.querySelector("button"), []);
  const attach = useAnchoredPopover(trigger, panel, { returnFocus });
  const focusMenu = (last = false) => {
    const items = panel.current?.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]:not(:disabled), [role="menuitem"]');
    (last ? items?.item(items.length - 1) : items?.item(0))?.focus();
  };
  const dismiss = () => { panel.current?.hidePopover(); returnFocus()?.focus({ preventScroll: true }); };
  return <div className="lr-top-right lr-header-controls">
    {appControl}{previewControls}
    <span ref={trigger} className="lr-header-more" onKeyDown={event => {
      if (event.key === "ArrowDown") { event.preventDefault(); returnFocus()?.click(); }
    }}>
      <Btn icon="more" title="header.more" textTooltip size="compact" quiet hasPopup="menu"
        popoverTarget={id} controls={`${id}-menu`} expanded={open} />
    </span>
    <div ref={attach} id={id} popover="auto" className="lr-menu lr-more-menu" onToggle={event => {
      if (event.target !== event.currentTarget) return;
      setOpen(event.newState === "open");
      if (event.newState === "open") focusMenu();
    }} onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget) && !trigger.current?.contains(event.relatedTarget)) {
        event.currentTarget.hidePopover();
      }
    }}>
      <div id={`${id}-menu`} role="menu" aria-label={t("header.more")} onKeyDown={event => {
        if (event.key === "Tab" && event.shiftKey) dismiss();
        else navigateMenu(event);
      }}>
        {roomSettings && <button type="button" role="menuitem" tabIndex={-1} aria-haspopup="dialog" className="lr-choice-menu-item"
          onClick={() => { dismiss(); roomSettings.open(); }}><Glyph name="couch" size={16} /><span>{roomSettings.label}</span></button>}
        {people && <button type="button" role="menuitemcheckbox" tabIndex={-1} className="lr-choice-menu-item"
          aria-checked={people.open} disabled={people.disabled} aria-controls="c3-people"
          onClick={() => { dismiss(); people.toggle(); }}><Glyph name="users" size={16} />{t("channel.people.users")}</button>}
        <a role="menuitem" tabIndex={-1} className="lr-choice-menu-item" href={diagnosisGuide("troubleshooting", lang)}
          target="_blank" rel="noopener noreferrer" onClick={dismiss}
          onKeyDown={event => {
            if (event.key === " ") { event.preventDefault(); event.currentTarget.click(); }
          }}>
          <Glyph name="book" size={16} /><span>{t("help.troubleshooting")}</span><span aria-hidden="true">↗</span>
        </a>
        {diagnosticControl !== null && <DiagnosticsButton {...diagnosticControl} renderTrigger={openReport =>
          <button type="button" role="menuitem" tabIndex={-1} aria-haspopup="dialog" className="lr-choice-menu-item"
            onClick={() => { dismiss(); openReport(); }}><Glyph name="cpu" size={16} /><span>{t("debug.export")}</span></button>} />}
      </div>
      <small className="lr-menu-footer">
        <a href="https://piik.tv" target="_blank" rel="noopener noreferrer" onClick={dismiss}
          onKeyDown={event => {
            if (event.key === "Tab" && event.shiftKey) { event.preventDefault(); focusMenu(true); }
          }}>{t("help.website")}</a>
        <a href="https://github.com/TNTcraftHIM/Piik" target="_blank" rel="noopener noreferrer" onClick={dismiss}>GitHub</a>
        <span>{helpIdentity ?? <>Piik Web <WebVersion onClick={dismiss} /></>}</span>
      </small>
    </div>
  </div>;
}

export function AppHeader({
  led,
  appIdentity,
  appVersion,
  leadingControl,
  previewControls,
  homeHref = "/",
  diagnosticControl,
  appControl,
  atHome = false,
}: {
  led?: React.ReactNode;
  appIdentity?: React.ReactNode;
  appVersion?: string;
  leadingControl?: React.ReactNode;
  previewControls?: React.ReactNode;
  homeHref?: string;
  diagnosticControl?: DiagnosticTarget | null;
  appControl?: React.ReactNode;
  atHome?: boolean;
}) {
  const { t } = useCopy();
  return (
    <header className="lr-top">
      {appIdentity && <span className="lr-top-app-identity">{appIdentity}</span>}
      {leadingControl}
      {homeHref !== "/app" && <a
        className="lr-brand"
        href={withBrowserDebug(homeHref)}
        aria-label={t("brand.home")}
        aria-current={atHome ? "page" : undefined}
      >
        {!atHome && <Glyph name="chevron" size={14} className="lr-home-arrow" />}
        <BrandMark size={34} motion="once" />
      </a>}
      <div className="lr-top-right">
        {led}
        <HeaderControls helpIdentity={homeHref === "/app" ? <>Piik App {appVersion}</> : undefined}
          previewControls={previewControls} diagnosticControl={diagnosticControl}
          appControl={appControl} />
      </div>
    </header>
  );
}
