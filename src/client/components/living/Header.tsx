// App header: identity, connection state, and help.
import { useCallback, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useCopy } from "../../ui/copy";
import { navigateMenu } from "../../ui/menu-navigation";
import { Glyph } from "../../ui/icons";
import { useAnchoredPopover } from "./use-anchored-popover";
import { diagnosisGuide } from "../../ui/diagnosis";
import { webRelease, webVersion } from "../../lib/release-update";
import { tunnelLinks } from "../../lib/tunnel-links";
import { Btn } from "./primitives";
import { ReportProblemButton } from "./ReportProblem";
import { browserOpening } from "../../native/activation";
import { BrandMark } from "./BrandMark";

function WebVersion({ onClick }: { onClick(): void }) {
  return webRelease ? <a href={webRelease} onClick={onClick} target="_blank" rel="noopener noreferrer"
    aria-label={`Piik Web ${webVersion}`}>{webVersion}</a> : <span>{webVersion}</span>;
}

export function HeaderControls({ diagnostics = true, appControl, helpIdentity }: {
  helpIdentity?: ReactNode;
  /** Design previews leave out reporting: they have nothing to report. */
  diagnostics?: boolean;
  appControl?: ReactNode;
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
  const browser = browserOpening();
  const website = "https://piik.tv";
  // A page this menu links already is not repeated among the operator's.
  const operatorLinks = tunnel.links.filter(link => link.url.href !== guide && link.url.href !== website + "/");
  const pressOnSpace = (event: KeyboardEvent<HTMLAnchorElement>) => {
    if (event.key === " ") { event.preventDefault(); event.currentTarget.click(); }
  };
  const menuLink = (href: string, label: string, icon: "book" | "globe", key?: number) =>
    <a key={key} role="menuitem" tabIndex={-1} className="lr-choice-menu-item" href={href}
      target="_blank" rel="noopener noreferrer" onClick={dismiss} onKeyDown={pressOnSpace}>
      <Glyph name={icon} size={16} /><span>{label}</span><span aria-hidden="true">↗</span>
    </a>;
  return <div className="lr-top-right lr-header-controls">
    {appControl}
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
        {browser && <a role="menuitem" tabIndex={-1} className="lr-choice-menu-item" href={browser} onClick={dismiss} onKeyDown={pressOnSpace}>
          <Glyph name="globe" size={16} /><span>{t("startup.openInBrowser")}</span><span aria-hidden="true">↗</span>
        </a>}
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

/** The header of the App's own pages. Its identity keeps one place, so it does not move when the launcher has loaded. */
export function AppHeader({
  appVersion,
  leadingControl = <BrandMark size={30} />,
  diagnostics,
  appControl,
}: {
  appVersion?: string;
  /** The figure before the name. It leads home where the page has one. */
  leadingControl?: ReactNode;
  diagnostics?: boolean;
  appControl?: ReactNode;
}) {
  return (
    <header className="lr-top">
      <div className="lr-top-identity lr-embedded-actions">
        {leadingControl}
        <strong>Piik<span className="lr-brand-dot">.</span><small>App</small></strong>
      </div>
      <div className="lr-top-right">
        <HeaderControls helpIdentity={<>Piik App {appVersion}</>}
          diagnostics={diagnostics}
          appControl={appControl} />
      </div>
    </header>
  );
}
