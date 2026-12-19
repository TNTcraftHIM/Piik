// App header: brand mark, connection state, and help.
import { useCallback, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { withBrowserDebug } from "../../lib/debug";
import { BrandMark } from "./BrandMark";
import { Tooltip } from "./Tooltip";
import type { ComicKind } from "./Comic";
import { useCopy } from "../../ui/copy";
import { navigateMenu } from "../../ui/menu-navigation";
import { Glyph } from "../../ui/icons";
import { useAnchoredPopover } from "./use-anchored-popover";
import { diagnosisGuide } from "../../ui/diagnosis";
import { webRelease, webVersion } from "../../lib/release-update";
import { tunnelLinks } from "../../lib/tunnel-links";
import { Btn, Notice } from "./primitives";
import { ReportProblemButton } from "./ReportProblem";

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

function WebVersion({ onClick }: { onClick(): void }) {
  return webRelease ? <a href={webRelease} onClick={onClick} target="_blank" rel="noopener noreferrer"
    aria-label={`Piik Web ${webVersion}`}>{webVersion}</a> : <span>{webVersion}</span>;
}

export function HeaderControls({ diagnostics = true, appControl, helpIdentity, previewControls }: {
  helpIdentity?: ReactNode;
  /** Design previews leave out reporting: they have nothing to report. */
  diagnostics?: boolean;
  appControl?: ReactNode;
  previewControls?: ReactNode;
} = {}) {
  const { lang, t } = useCopy();
  const id = useId();
  const trigger = useRef<HTMLSpanElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const returnFocus = useCallback(() => trigger.current?.querySelector("button"), []);
  const attach = useAnchoredPopover(trigger, panel, { returnFocus });
  const focusMenu = (last = false) => {
    const items = panel.current?.querySelectorAll<HTMLElement>('[role="menuitem"]');
    (last ? items?.item(items.length - 1) : items?.item(0))?.focus();
  };
  const dismiss = () => { panel.current?.hidePopover(); returnFocus()?.focus({ preventScroll: true }); };
  // The rows above take focus by arrow keys, so Shift+Tab from the footer's first link returns to the last row.
  const backIntoMenu = (event: KeyboardEvent) => {
    if (event.key === "Tab" && event.shiftKey) { event.preventDefault(); focusMenu(true); }
  };
  const [tunnel] = useState(tunnelLinks);
  const guide = diagnosisGuide("troubleshooting", lang);
  const website = "https://piik.tv";
  // A page this menu links already is not repeated among the operator's.
  const operatorLinks = tunnel.links.filter(link => link.url.href !== guide && link.url.href !== website + "/");
  const menuLink = (href: string, label: string, icon: "book" | "globe", key?: number) =>
    <a key={key} role="menuitem" tabIndex={-1} className="lr-choice-menu-item" href={href}
      target="_blank" rel="noopener noreferrer" onClick={dismiss}
      onKeyDown={event => {
        if (event.key === " ") { event.preventDefault(); event.currentTarget.click(); }
      }}>
      <Glyph name={icon} size={16} /><span>{label}</span><span aria-hidden="true">↗</span>
    </a>;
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
        {menuLink(guide, t("help.troubleshooting"), "book")}
        {diagnostics && <ReportProblemButton renderTrigger={openReport =>
          <button type="button" role="menuitem" tabIndex={-1} aria-haspopup="dialog" className="lr-choice-menu-item"
            aria-describedby={`${id}-report`} onClick={() => { dismiss(); openReport(); }}>
            <Glyph name="bug" size={16} />
            <span><span>{t("report.title")}</span><small className="lr-menu-description" id={`${id}-report`}>{t("report.description")}</small></span>
          </button>} />}
        {/* The tunnel's operator names its own pages. They follow Piik's own help as a group named by the tunnel
            they come from, so that name heads only its pages. */}
        {operatorLinks.length > 0 && <>
          <div role="separator" className="lr-menu-separator" />
          <div role="group" className="lr-menu-group" aria-labelledby={tunnel.domain && `${id}-tunnel`}>
            {tunnel.domain && <span id={`${id}-tunnel`} className="lr-menu-group-label">{t("help.tunnelFrom", { domain: tunnel.domain })}</span>}
            {operatorLinks.map((link, index) => menuLink(link.url.href, link.title, "globe", index))}
          </div>
        </>}
      </div>
      <small className="lr-menu-footer">
        <a href={website} target="_blank" rel="noopener noreferrer" onClick={dismiss}
          onKeyDown={backIntoMenu}>{t("help.website")}</a>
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
  diagnostics,
  appControl,
  atHome = false,
}: {
  led?: React.ReactNode;
  appIdentity?: React.ReactNode;
  appVersion?: string;
  leadingControl?: React.ReactNode;
  previewControls?: React.ReactNode;
  homeHref?: string;
  diagnostics?: boolean;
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
          previewControls={previewControls} diagnostics={diagnostics}
          appControl={appControl} />
      </div>
    </header>
  );
}
