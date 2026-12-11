// App header: brand mark, connection state, and help.
import { useEffect, useId, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { debugError, withBrowserDebug } from "../../lib/debug";
import { exportDiagnostics, type DiagnosticExportCoverage, type DiagnosticExportOutcome } from "../../lib/diagnostic-export";
import { BrandMark } from "./BrandMark";
import { Tooltip } from "./Tooltip";
import type { ComicKind } from "./Comic";
import { useCopy, type Lang } from "../../ui/copy";
import { ChannelSettingsActions, ChannelSettingsDialog } from "../../channel/components/ChannelSettingsDialog";
import { Glyph } from "../../ui/icons";
import { useAnchoredPopover } from "./use-anchored-popover";
import { diagnosisGuide } from "../../ui/diagnosis";
import { useSurfaceDocument } from "../../ui/panel-window";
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
export function DiagnosticsButton({ quiet, size, appPort, launcher, renderTrigger }: Pick<ComponentProps<typeof Btn>, "quiet" | "size"> & { appPort?: number; launcher?: boolean; renderTrigger?: (open: () => void) => ReactNode } = {}) {
  const { t } = useCopy();
  const owner = useSurfaceDocument();
  const [debugExport, setDebugExport] = useState<"idle" | "busy" | DiagnosticExportOutcome>("idle");
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const [coverage, setCoverage] = useState<DiagnosticExportCoverage | null>(null);
  const [includeNetworkAddresses, setIncludeNetworkAddresses] = useState(false);
  const [open, setOpen] = useState(false);
  const returnFocus = useRef<HTMLElement | null>(null);
  function openReport() {
    const active = owner?.activeElement;
    const popover = active?.closest<HTMLElement>(".lr-header-options");
    returnFocus.current = popover?.parentElement?.querySelector(".lr-header-more button")
      ?? active?.closest<HTMLElement>("button, a[href]") ?? null;
    popover?.hidePopover();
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
    <Btn size={size} quiet={quiet} tone="primary" title={failed ? "common.retry" : "debug.exportAction"} disabled={busy} busy={busy}
      icon={failed ? "alert" : "arrowDown"} cap={failed ? "common.retry" : "debug.exportAction"}
      onClick={() => beginExport(false)} />
  </Tooltip>;
  const contents = (
    <div className="lr-diagnostic-export">
      <div className="lr-report-fields" role="group" aria-label={t("debug.options")}>{reportOptions}</div>
      {failed && <Pill icon="alert" tone="bad" comic="debug-export-failed" alert onDismiss={() => setDebugExport("idle")} label={t("debug.exportFailed")} />}
      {offerPageOnly && <Btn size={size} quiet={quiet} icon="arrowDown" title="debug.pageOnly" cap="debug.pageOnly"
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
    {renderTrigger ? renderTrigger(openReport) : <Btn size={size} quiet={quiet} icon="arrowDown"
      title="debug.export" cap="debug.export" hasPopup="dialog" onClick={openReport} />}
    {open && <ChannelSettingsDialog title={t("debug.exportAction")} compact onClose={() => {
      setOpen(false);
      returnFocus.current?.focus({ preventScroll: true });
    }}>
      <div className="c3-settings-panels c3-report-dialog">{contents}</div>
      <ChannelSettingsActions>{exportAction}</ChannelSettingsActions>
    </ChannelSettingsDialog>}
  </>;
}

const webVersion = import.meta.env.VITE_PIIK_VERSION ?? "development";
const webRelease = /^v\d+\.\d+\.\d+$/.test(webVersion)
  ? `https://github.com/TNTcraftHIM/Piik/releases/tag/${webVersion}` : null;

export function WebVersion() {
  return webRelease ? <a href={webRelease} target="_blank" rel="noopener noreferrer"
    aria-label={`Piik Web ${webVersion}`}>{webVersion}</a> : <span>{webVersion}</span>;
}

export function helpLinks(lang: Lang) {
  return [
    { href: diagnosisGuide("troubleshooting", lang), label: "help.troubleshooting", icon: "book" },
    { href: "https://piik.tv", label: "help.website", icon: "globe" },
    { href: "https://github.com/TNTcraftHIM/Piik", label: null, icon: "branch" },
  ] as const;
}

function BrowserHelpContent({ active, diagnosticControl, identity }: { active: boolean; identity?: ReactNode; diagnosticControl?: React.ReactNode }) {
  const { lang, t } = useCopy();
  return <div className="lr-help-content">
    <header>{identity ?? <><strong>Piik Web</strong><WebVersion /></>}</header>
    <nav aria-label={t("help.title")}>
      {active && helpLinks(lang).map(({ href, label, icon }) => (
        <a key={href} className="lr-btn is-compact is-quiet" href={href} target="_blank" rel="noopener noreferrer">
          <Glyph name={icon} size={16} /><span className="lr-cap">{label ? t(label) : "GitHub"}</span>
        </a>
      ))}
      {diagnosticControl === undefined ? <DiagnosticsButton size="compact" quiet /> : diagnosticControl}
    </nav>
  </div>;
}

export function HeaderControls({ diagnosticControl, appControl, helpIdentity, previewControls }: {
  helpIdentity?: ReactNode;
  diagnosticControl?: ReactNode; appControl?: ReactNode; previewControls?: ReactNode;
} = {}) {
  const { t } = useCopy();
  const trigger = useRef<HTMLSpanElement>(null), options = useRef<HTMLDivElement>(null);
  const id = useId();
  const [open, setOpen] = useState(false);
  // Keep a scrollable menu below its trigger even when the contents grow.
  const optionsRef = useAnchoredPopover(trigger, options, { minVisibleHeight: 0 });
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
        {previewControls}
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
  diagnosticControl?: React.ReactNode;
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
        <HeaderControls helpIdentity={homeHref === "/app" ? <><strong>Piik App</strong><span>{appVersion}</span></> : undefined}
          previewControls={previewControls} diagnosticControl={diagnosticControl}
          appControl={appControl} />
      </div>
    </header>
  );
}
