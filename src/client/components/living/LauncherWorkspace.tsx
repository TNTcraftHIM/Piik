import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from "react";
import { flushSync } from "react-dom";
import { BrandMark } from "./BrandMark";
import { AppHeader } from "./Header";
import { participantColor } from "./participant-color";
import { SidebarHeading, SidebarHome, SidebarToggle, WorkspaceSidebar } from "./SidebarHeading";
import { Btn } from "./primitives";
import { WelcomeLine } from "./WelcomeLine";
import { ChannelProfileEditor } from "../../channel/components/ChannelProfileEditor";
import type { ProfileUpdate } from "../../channel/protocol";
import { Glyph } from "../../ui/icons";
import { useCopy } from "../../ui/copy";
import { useElementLayout } from "../../lib/use-element-size";
import { PHONE_WIDTH } from "../../lib/workspace-metrics";
import { useLayer } from "../../ui/layer-history";
import "./launcher-workspace.css";

function launcherLayout(width: number) { return { narrow: width <= PHONE_WIDTH }; }

/**
 * The page keeps to the window while it can. Past that, the welcome gives up its decoration first, then an update its
 * summary, which the update's notes keep; a window too small even for that scrolls. Content only adds steps: an address
 * that comes and goes never makes the welcome come and go with it, and a window that changes size starts again from the
 * whole page. A step changes only the welcome and the update, never the parts watched, so it never calls for another.
 * A phone keeps its own composition and scrolls, as a phone's pages do.
 */
const FIT_STEPS = ["quiet", "compact", "tight"] as const;
function useFitToWindow(main: RefObject<HTMLDivElement | null>) {
  const fit = useCallback((afresh: boolean) => {
    const element = main.current, view = element?.ownerDocument.defaultView;
    if (!element || !view) return;
    // The stylesheet lays a phone out by the window's width; the narrow shell only makes the sidebar a drawer.
    const phone = view.innerWidth <= PHONE_WIDTH;
    if (afresh || phone) element.removeAttribute("data-fit");
    if (phone) return;
    // The App's frame scrolls the content or the page beneath its caption; a browser scrolls the document.
    const scrollers = [element, element.closest<HTMLElement>("main"), element.ownerDocument.documentElement];
    const taken = FIT_STEPS.indexOf(element.getAttribute("data-fit") as typeof FIT_STEPS[number]);
    for (const step of FIT_STEPS.slice(taken + 1)) {
      if (!scrollers.some(box => box && box.scrollHeight > box.clientHeight)) return;
      element.setAttribute("data-fit", step);
    }
  }, [main]);
  // An update or a failure arrives with a render; an address that changes on its own resizes its part.
  useLayoutEffect(() => fit(false));
  useLayoutEffect(() => {
    const view = main.current?.ownerDocument.defaultView;
    if (!view) return;
    const resized = () => fit(true);
    const observer = new view.ResizeObserver(entries => {
      fit(false);
      // The focused join section can grow when the address check reports an error.
      for (const { target } of entries) if (target.matches(":focus")) target.scrollIntoView({ block: "center" });
    });
    for (const part of main.current!.querySelectorAll(".lr-launcher-host, .lr-launcher-join")) observer.observe(part);
    view.addEventListener("resize", resized);
    return () => { observer.disconnect(); view.removeEventListener("resize", resized); };
  }, [main, fit]);
}

type LauncherProfile = {
  name: string;
  avatar: string | null;
  ready: boolean;
  busy: boolean;
  onSave(profile: ProfileUpdate): Promise<void>;
};

export function LauncherProfileBar({ profile, compact = false, onSettings }: {
  profile?: LauncherProfile; compact?: boolean; onSettings(): void;
}) {
  const { t } = useCopy();
  return <div className="lr-launcher-profile" data-unnamed={profile && !profile.name || undefined}>
    {profile && <ChannelProfileEditor userId="app-default" askUnnamedMemberName={false}
      triggerStyle={compact ? "pawn" : "name"}
      displayName={profile.name || t("client.launcher.guest")}
      editLabel={t("client.launcher.defaultProfile")}
      dialogTitle={t("client.launcher.defaultProfile")}
      hint={t("client.launcher.defaultProfileHint")}
      name={profile.name} avatar={profile.avatar} color={participantColor("app-default")}
      connection="connected" profileReady={profile.ready} busy={profile.busy}
      onSave={profile.onSave} />}
    <Btn icon="sliders" title="client.appSettings" textTooltip quiet size="dense" hasPopup="dialog" onClick={onSettings} />
  </div>;
}

/** Composition only: the launcher retains all navigation, approval and start owners. */
export function LauncherWorkspace({ header, directory, addDisabled, onAddBookmark,
  profile, ready, starting = false, onSettings, invitationForm, localSiteAction, published, footer, children }: {
  header: Pick<ComponentProps<typeof AppHeader>, "appVersion" | "diagnostics" | "appControl">;
  directory(compact: boolean, beforeOpen?: () => void): ReactNode;
  addDisabled?: boolean;
  onAddBookmark(): void;
  profile?: LauncherProfile;
  ready: boolean;
  starting?: boolean;
  onSettings(): void;
  invitationForm: ReactNode;
  localSiteAction: ReactNode;
  /** How this device's site was last published, said in place of the first-run hint. */
  published?: string;
  footer?: ReactNode;
  children?: ReactNode;
}) {
  const { t } = useCopy();
  const main = useRef<HTMLDivElement>(null);
  const join = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const drawerHeading = useRef<HTMLHeadingElement>(null);
  const sidebarId = useId();
  const toggleId = useId(), sidebar = useRef<HTMLElement>(null);
  const [workspace, { narrow }] = useElementLayout(() => [window.innerWidth, window.innerHeight] as const, launcherLayout);
  const [sidebarExpanded, setSidebarExpanded] = useState(true);
  const [drawerOpen, setDrawerOpen] = useState(false);
  if (!narrow && drawerOpen) setDrawerOpen(false);
  const sidebarOpen = narrow ? drawerOpen : sidebarExpanded;
  useFitToWindow(main);
  useEffect(() => {
    if (narrow && drawerOpen) drawerHeading.current?.focus({ preventScroll: true });
  }, [narrow, drawerOpen]);
  useLayer(narrow && drawerOpen, () => {
    setDrawerOpen(false);
    sidebar.current?.ownerDocument.getElementById(toggleId)?.focus({ preventScroll: true });
  });
  function goHome() {
    if (drawerOpen) flushSync(() => setDrawerOpen(false));
    main.current?.scrollTo({ top: 0 });
    main.current?.scrollIntoView({ block: "start" });
    heading.current?.focus({ preventScroll: true });
  }
  function showJoin() {
    flushSync(() => setDrawerOpen(false));
    join.current?.focus();
  }
  const toggle = <SidebarToggle id={toggleId} size={narrow ? "compact" : "dense"} title="client.sites.title" controls={sidebarId} expanded={sidebarOpen}
          onClick={() => narrow ? setDrawerOpen(open => !open) : setSidebarExpanded(open => !open)} />;
  return <div ref={workspace} className="lr-launcher-shell lr-workspace-shell" data-app-shell
    data-sidebar-drawer={narrow || undefined} data-sidebar-collapsed={!sidebarOpen || undefined}>
    <AppHeader {...header} homeHref="/app" leadingControl={<div className="lr-launcher-identity lr-embedded-actions">
      {narrow && toggle}
      <SidebarHome compact={narrow} label={t("brand.home")} onClick={goHome} />
      <strong>Piik<span className="lr-brand-dot">.</span><small>App</small></strong>
    </div>} />
    <WorkspaceSidebar inert={narrow && !drawerOpen || undefined} ref={sidebar} id={sidebarId} className="lr-launcher-sidebar" aria-label={t("client.sites.title")}>
      <SidebarHeading className="is-rail-heading lr-launcher-saved-heading lr-embedded-actions">
        {!narrow && toggle}
        <h2 ref={drawerHeading} tabIndex={-1} className={sidebarOpen ? "lr-sidebar-heading-title" : "visually-hidden"}>{t("client.sites.title")}</h2>
        {sidebarOpen && <Btn icon="plus" quiet size={narrow ? "compact" : "dense"} title="client.bookmarks.add" disabled={addDisabled}
          onClick={onAddBookmark} />}
      </SidebarHeading>
      <nav className="lr-launcher-sites" aria-label={t("client.sites.title")}>
        {directory(!sidebarOpen, drawerOpen ? showJoin : undefined)}
      </nav>
      <LauncherProfileBar profile={profile} compact={!sidebarOpen} onSettings={onSettings} />
    </WorkspaceSidebar>
    {/* The content's place is where a settings sheet docks: below the header, at the frame's end edge. */}
    <div ref={main} className="lr-launcher-main" data-sheet-slot inert={narrow && drawerOpen || undefined}>
      <header className="lr-launcher-welcome">
        <div className="lr-launcher-welcome-mark"><BrandMark size={80} motion="once" /></div>
        <p className="lr-launcher-eyebrow">{t("client.launcher.eyebrow")}</p>
        <h1 ref={heading} tabIndex={-1}>{t("client.launcher.headlineFirst")}<br />{t("client.launcher.headlineLast")}</h1>
        <p className="lr-launcher-description">{t("client.launcher.description")}</p>
        <WelcomeLine />
      </header>
      <section className="lr-launcher-host">
        <div className="lr-launcher-host-summary" aria-live="polite"><h2>
          {t(starting ? "client.launch.starting" : ready ? "client.launcher.siteReady" : "client.launch.room")}
          {ready && <Glyph name="check" size={20} />}
        </h2><p>{ready ? t("client.launcher.siteReadyHint") : published ?? t("client.launcher.hostHint")}</p></div>
        {localSiteAction}
        {children && <div className="lr-launcher-results">{children}</div>}
      </section>
      <section ref={join} tabIndex={-1} className="lr-launcher-join" aria-label={t("client.bookmarks.openInvitation")}>
        {invitationForm}
      </section>
      {footer && <footer className="lr-launcher-footer">{footer}</footer>}
    </div>
  </div>;
}
