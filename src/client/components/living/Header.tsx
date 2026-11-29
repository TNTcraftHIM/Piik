// App header: brand mark, LED connection state, language selection and theme.
import { useId, useRef, useState, useSyncExternalStore, type ComponentProps, type ReactNode } from "react";
import { browserDebugRecording, debugError, downloadBrowserDebug, setBrowserDebugRecording, subscribeBrowserDebug, withBrowserDebug } from "../../lib/debug";
import { BrandMark } from "./BrandMark";
import { Tooltip } from "./Tooltip";
import type { ComicKind } from "./Comic";
import { useCopy } from "../../ui/copy";
import { LanguageControl } from "./LanguageControl";
import { applyTheme, currentTheme, subscribeTheme } from "../../ui/theme";
import { Glyph } from "../../ui/icons";
import { AppConnectionButton } from "./AppConnectionButton";
import { useLayerHistory } from "../../ui/layer-history";
import { useAnchoredPopover } from "./use-anchored-popover";
import { diagnosisGuide } from "../../ui/diagnosis";
import { Btn } from "./primitives";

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
  const tone = state === "busy" ? "warn" : state;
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
    <span role="status">
      <Tooltip toggleOnClick kind={comic} tone={tone} motion={state === "busy" || state === "warn" ? "progress" : "still"} text={label} place="below" align="start">
        {strip}
      </Tooltip>
    </span>
  );
}

/**
 * The shared diagnostic control. A report of the present state can be downloaded at any moment and
 * needs nothing switched on beforehand. Recording what happens next is the person's choice; it
 * starts and stops at once and the page does not reload.
 */
export function BrowserDiagnosticsButton({ quiet, size }: Pick<ComponentProps<typeof Btn>, "quiet" | "size"> = {}) {
  const { t } = useCopy();
  const recording = useSyncExternalStore(subscribeBrowserDebug, browserDebugRecording, () => false);
  const [debugExport, setDebugExport] = useState<"idle" | "busy" | "failed">("idle");
  const exportTitle = debugExport === "failed" ? "debug.exportFailed" : "debug.exportHint";
  const recordTitle = recording ? "debug.recordingHint" : "debug.startHint";
  return <>
    <Tooltip kind={debugExport === "failed" ? "debug-export-failed" : "hint-debug-export"}
      tone={debugExport === "failed" ? "bad" : debugExport === "busy" ? "busy" : "off"}
      motion={debugExport === "failed" ? "still" : debugExport === "busy" ? "progress" : "demo"}
      text={t(exportTitle)} place="below" align="end">
      <Btn size={size} quiet={quiet} title={exportTitle} disabled={debugExport === "busy"} busy={debugExport === "busy"}
        icon={debugExport === "failed" ? "alert" : "arrowDown"} cap={debugExport === "failed" ? "common.retry" : "debug.export"}
        onClick={() => {
          setDebugExport("busy");
          void downloadBrowserDebug().then(() => setDebugExport("idle")).catch((error) => {
            debugError("export", "collector-failed", error, { collector: "download" });
            setDebugExport("failed");
          });
        }} />
    </Tooltip>
    <Tooltip kind="debug-start" tone="off" motion="demo" text={t(recordTitle)} place="below" align="end">
      <Btn size={size} quiet={quiet} tone={recording ? "on" : undefined} pressed={recording} title={recordTitle}
        icon="cpu" cap="debug.start" onClick={() => setBrowserDebugRecording(!recording)} />
    </Tooltip>
  </>;
}

const webVersion = import.meta.env.VITE_PIIK_VERSION ?? "development";
const webRelease = /^v\d+\.\d+\.\d+$/.test(webVersion)
  ? `https://github.com/TNTcraftHIM/Piik/releases/tag/${webVersion}` : null;

function BrowserHelpContent({ active, diagnosticControl }: { active: boolean; diagnosticControl?: React.ReactNode }) {
  const { lang, t } = useCopy();
  const guide = diagnosisGuide("troubleshooting", lang).fallback;
  return <div className="lr-help-content">
    <header><strong>Piik Web</strong>
      {webRelease ? <a href={webRelease} target="_blank" rel="noopener noreferrer"
        aria-label={`Piik Web ${webVersion}`}>{webVersion}</a> : <span>{webVersion}</span>}
    </header>
    <nav aria-label={t("help.title")}>
      {active && <>
        <Tooltip kind="hint-help" text={t("shareHelp.guide")} place="below" align="end">
          <a className="lr-btn is-compact is-quiet" href={guide} target="_blank" rel="noopener noreferrer" aria-label={t("shareHelp.guide")}>
            <Glyph name="book" size={16} /><span className="lr-cap">{t("help.troubleshooting")}</span>
          </a>
        </Tooltip>
      </>}
      {diagnosticControl === undefined ? <BrowserDiagnosticsButton size="compact" quiet /> : active && diagnosticControl}
    </nav>
  </div>;
}

export function HeaderControls({ diagnosticControl, appControl, personalControls, maintenanceControls }: {
  diagnosticControl?: ReactNode; appControl?: ReactNode; personalControls?: ReactNode;
  maintenanceControls?: (open: boolean, restoreFocus: () => void) => ReactNode;
} = {}) {
  const { t } = useCopy();
  const trigger = useRef<HTMLSpanElement>(null), options = useRef<HTMLDivElement>(null);
  const id = useId();
  const [open, setOpen] = useState(false);
  // Keep a scrollable menu below its trigger even when the contents grow.
  useAnchoredPopover(trigger, options, { minVisibleHeight: 0 });
  useLayerHistory(options, open);
  const theme = useSyncExternalStore(subscribeTheme, currentTheme);
  const dark = theme === "dark";
  return (
    <div className="lr-top-right lr-header-controls">
      {appControl}
      <span ref={trigger} className="lr-header-more">
        <Btn icon="more" title="header.more" textTooltip size="compact" quiet popoverTarget={id} controls={id} expanded={open} />
      </span>
      <div ref={options} id={id} popover="auto" role="dialog" aria-label={t("header.more")}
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
        {maintenanceControls?.(open, () => trigger.current?.querySelector("button")?.focus())}
        <BrowserHelpContent active={open} diagnosticControl={diagnosticControl} />
      </div>
    </div>
  );
}

export function AppHeader({
  led,
  appIdentity,
  homeHref = "/",
  diagnosticControl,
  appControl,
  onAppConnected,
  atHome = false,
}: {
  led?: React.ReactNode;
  appIdentity?: React.ReactNode;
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
        <HeaderControls diagnosticControl={diagnosticControl}
          appControl={appControl === undefined
            ? homeHref !== "/client" ? <AppConnectionButton onConnected={onAppConnected} /> : undefined
            : appControl} />
      </div>
    </header>
  );
}
