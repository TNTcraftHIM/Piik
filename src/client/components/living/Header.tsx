// App header: brand mark, LED connection state, language selection and theme.
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type ReactNode } from "react";
import { debugError, withBrowserDebug } from "../../lib/debug";
import { exportDiagnostics, type DiagnosticExportCoverage, type DiagnosticExportOutcome } from "../../lib/diagnostic-export";
import { BrandMark } from "./BrandMark";
import { Tooltip } from "./Tooltip";
import type { ComicKind } from "./Comic";
import { useCopy } from "../../ui/copy";
import { LanguageControl } from "./LanguageControl";
import { applyTheme, currentTheme, subscribeTheme } from "../../ui/theme";
import { Glyph } from "../../ui/icons";
import { AppConnectionButton } from "./AppConnectionButton";
import { useAnchoredPopover } from "./use-anchored-popover";
import { diagnosisGuide } from "../../ui/diagnosis";
import { useLongWait } from "../../ui/long-wait";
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

/**
 * The shared diagnostic control: it downloads a report of the present state and the recent history,
 * which the page always keeps. Nothing needs switching on beforehand.
 */
export function DiagnosticsButton({ quiet, size, appPort, launcher, renderDialog }: Pick<ComponentProps<typeof Btn>, "quiet" | "size"> & { appPort?: number; launcher?: boolean; renderDialog?: (report: { body: ReactNode; action: ReactNode }) => ReactNode } = {}) {
  const { t } = useCopy();
  const [debugExport, setDebugExport] = useState<"idle" | "busy" | DiagnosticExportOutcome>("idle");
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const [coverage, setCoverage] = useState<DiagnosticExportCoverage | null>(null);
  const [includeNetworkAddresses, setIncludeNetworkAddresses] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const optionsId = useId();
  const optionsTrigger = useRef<HTMLSpanElement>(null), optionsPanel = useRef<HTMLDivElement>(null);
  const returnToOptions = useCallback(() => optionsTrigger.current?.querySelector("button"), []);
  const attachOptions = useAnchoredPopover(optionsTrigger, optionsPanel, {
    minVisibleHeight: 0, returnFocus: returnToOptions,
  });
  const appWaitStarted = useMemo(() => debugExport === "app-pending" ? performance.now() : undefined, [debugExport]);
  const offerPageOnly = useLongWait(appWaitStarted);
  const busy = debugExport === "app-pending" || debugExport === "busy" || debugExport === "requested" || debugExport === "started";
  const failed = debugExport === "failed";
  const result = debugExport === "app-saved" ? "debug.appSaved"
    : debugExport === "saved" ? "debug.saved"
    : debugExport === "cancelled" ? "channel.attachment.downloadCancelled"
    : debugExport === "dispatched" ? "channel.attachment.downloadSent"
    : debugExport === "unconfirmed" ? "channel.attachment.downloadUnconfirmed" : null;
  const exportTitle = failed ? "debug.exportFailed" : "debug.exportHint";
  function beginExport(pageOnly: boolean) {
    request.current?.abort();
    const controller = request.current = new AbortController();
    setDebugExport("busy");
    setCoverage(null);
    void exportDiagnostics(appPort, launcher, controller.signal, state => {
      if (controller.signal.aborted) return;
      setDebugExport(state);
    }, value => { if (!controller.signal.aborted) setCoverage(value); }, pageOnly, { includeNetworkAddresses }).catch((error) => {
      if (controller.signal.aborted) return;
      debugError("export", "collector-failed", error, { collector: "download" });
      setDebugExport("failed");
    });
  }
  const reportOptions = <>
    <SwitchItem checked={includeNetworkAddresses} onChange={setIncludeNetworkAddresses} label={t("debug.includeNetworkAddresses")} disabled={busy} />
    <p>{t("debug.networkAddressesHint")}</p>
    <p>{t("debug.privateContentExcluded")}</p>
  </>;
  const exportAction = <Tooltip kind={failed ? "debug-export-failed" : "hint-debug-export"}
    tone={failed ? "bad" : busy ? "busy" : "off"}
    motion={failed ? "still" : busy ? "progress" : "demo"}
    text={t(exportTitle)} place="below" align="end">
    <Btn size={size} quiet={quiet} tone={renderDialog ? "primary" : undefined} title={exportTitle} disabled={busy} busy={busy}
      icon={failed ? "alert" : "arrowDown"} cap={failed ? "common.retry" : renderDialog ? "debug.exportAction" : "debug.export"}
      onClick={() => beginExport(false)} />
  </Tooltip>;
  const contents = (
    <div className="lr-diagnostic-export">
      {renderDialog ? <div className="lr-report-fields" role="group" aria-label={t("debug.options")}>{reportOptions}</div> : <>
        <div className="lr-diagnostic-actions lr-embedded-actions">
          {exportAction}
          <span ref={optionsTrigger}><Btn size={size} quiet={quiet} icon="chevron" title="debug.options" textTooltip
            popoverTarget={optionsId} controls={optionsId} expanded={optionsOpen} disabled={busy} /></span>
        </div>
        <div ref={attachOptions} id={optionsId} popover="auto" role="dialog" aria-label={t("debug.options")}
          className="lr-anchored-card lr-diagnostic-options" onToggle={event => {
            if (event.target === event.currentTarget) setOptionsOpen(event.newState === "open");
          }}>
          {reportOptions}
        </div>
      </>}
      {failed && <Pill icon="alert" tone="bad" comic="debug-export-failed" alert onDismiss={() => setDebugExport("idle")} label={t("debug.exportFailed")} />}
      {offerPageOnly && <Btn size={size} quiet={quiet} icon="arrowDown" title="debug.pageOnly" cap="debug.pageOnly"
        onClick={() => beginExport(true)} />}
      {result && <Pill icon={debugExport === "app-saved" || debugExport === "saved" ? "check" : "arrowDown"}
        tone={debugExport === "app-saved" || debugExport === "saved" ? "live" : "off"} comic="hint-debug-export" onDismiss={() => setDebugExport("idle")} label={t(result)} />}
      {offerPageOnly && <p role="status" className="lr-diagnostic-result">{t("debug.appUnconfirmed")}</p>}
      {result && coverage && <p role="status" className="lr-diagnostic-result">
        {t(coverage.app === "unavailable" ? "debug.appUnavailable" : coverage.app === "skipped" ? "debug.appSkipped"
          : coverage.partial ? "debug.partial" : coverage.app === "not_connected" ? "debug.pageOnlyNormal" : "debug.pageAndApp")}
      </p>}
    </div>
  );
  return renderDialog ? renderDialog({ body: contents, action: exportAction }) : contents;
}

const webVersion = import.meta.env.VITE_PIIK_VERSION ?? "development";
const webRelease = /^v\d+\.\d+\.\d+$/.test(webVersion)
  ? `https://github.com/TNTcraftHIM/Piik/releases/tag/${webVersion}` : null;

export function WebVersion() {
  return webRelease ? <a href={webRelease} target="_blank" rel="noopener noreferrer"
    aria-label={`Piik Web ${webVersion}`}>{webVersion}</a> : <span>{webVersion}</span>;
}

function BrowserHelpContent({ active, diagnosticControl, identity }: { active: boolean; identity?: ReactNode; diagnosticControl?: React.ReactNode }) {
  const { lang, t } = useCopy();
  const guide = diagnosisGuide("troubleshooting", lang);
  return <div className="lr-help-content">
    <header>{identity ?? <><strong>Piik Web</strong><WebVersion /></>}</header>
    <nav aria-label={t("help.title")}>
      {active && <>
        <Tooltip kind="hint-help" text={t("shareHelp.guide")} place="below" align="end">
          <a className="lr-btn is-compact is-quiet" href={guide} target="_blank" rel="noopener noreferrer" aria-label={t("shareHelp.guide")}>
            <Glyph name="book" size={16} /><span className="lr-cap">{t("help.troubleshooting")}</span>
          </a>
        </Tooltip>
      </>}
      {diagnosticControl === undefined ? <DiagnosticsButton size="compact" quiet /> : diagnosticControl}
    </nav>
  </div>;
}

export function HeaderControls({ diagnosticControl, appControl, personalControls, helpIdentity }: {
  helpIdentity?: ReactNode;
  diagnosticControl?: ReactNode; appControl?: ReactNode; personalControls?: ReactNode;
} = {}) {
  const { t } = useCopy();
  const trigger = useRef<HTMLSpanElement>(null), options = useRef<HTMLDivElement>(null);
  const id = useId();
  const [open, setOpen] = useState(false);
  // Keep a scrollable menu below its trigger even when the contents grow.
  const optionsRef = useAnchoredPopover(trigger, options, { minVisibleHeight: 0 });
  const theme = useSyncExternalStore(subscribeTheme, currentTheme);
  const dark = theme === "dark";
  return (
    <div className="lr-top-right lr-header-controls">
      {appControl}
      <span ref={trigger} className="lr-header-more">
        <Btn icon="more" title="header.more" textTooltip size="compact" quiet popoverTarget={id} controls={id} expanded={open} />
      </span>
      <div ref={optionsRef} id={id} popover="auto" role="dialog" aria-label={t("header.more")}
        className="lr-header-options lr-anchored-card" onToggle={event => {
          if (event.target === event.currentTarget) setOpen(event.newState === "open");
        }}>
        <div className="lr-header-settings">
          <LanguageControl />
          <Btn icon={dark ? "sun" : "moon"} title={dark ? "theme.light" : "theme.dark"} cap={dark ? "theme.light.short" : "theme.dark.short"}
            size="compact" draw="theme-toggle" hint={dark ? "hint-theme-light" : "hint-theme-dark"} hintPlace="below" hintAlign="end"
            onClick={() => applyTheme(dark ? "light" : "dark")} />
        </div>
        {personalControls}
        <BrowserHelpContent active={open} identity={helpIdentity} diagnosticControl={diagnosticControl} />
      </div>
    </div>
  );
}

export function AppHeader({
  led,
  appIdentity,
  appVersion,
  leadingControl,
  personalControls,
  homeHref = "/",
  diagnosticControl,
  appControl,
  onAppConnected,
  atHome = false,
}: {
  led?: React.ReactNode;
  appIdentity?: React.ReactNode;
  appVersion?: string;
  leadingControl?: React.ReactNode;
  personalControls?: React.ReactNode;
  homeHref?: string;
  diagnosticControl?: React.ReactNode;
  appControl?: React.ReactNode;
  onAppConnected?: ComponentProps<typeof AppConnectionButton>["onConnected"];
  atHome?: boolean;
}) {
  const { t } = useCopy();
  return (
    <header className="lr-top">
      {appIdentity && <span className="lr-top-app-identity">{appIdentity}</span>}
      {leadingControl}
      {homeHref !== "/client" && <a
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
        <HeaderControls helpIdentity={homeHref === "/client" ? <><strong>Piik App</strong><span>{appVersion}</span></> : undefined}
          personalControls={personalControls} diagnosticControl={diagnosticControl}
          appControl={appControl === undefined
            ? homeHref !== "/client" ? <AppConnectionButton onConnected={onAppConnected} /> : undefined
            : appControl} />
      </div>
    </header>
  );
}
