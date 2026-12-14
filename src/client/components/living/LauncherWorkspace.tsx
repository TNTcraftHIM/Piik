import { useEffect, useId, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { BrandMark } from "./BrandMark";
import { AppQuitSettings } from "../../pages/AppQuitSettings";
import { AppHeader } from "./Header";
import { PawnSvg } from "./Pawn";
import { participantColor } from "./participant-color";
import { SidebarHeading, SidebarHome, SidebarToggle, WorkspaceSidebar } from "./SidebarHeading";
import { Btn } from "./primitives";
import { WelcomeLine } from "./WelcomeLine";
import { SiteRow } from "./SiteRow";
import { ChannelProfileEditor } from "../../channel/components/ChannelProfileEditor";
import type { ProfileUpdate } from "../../channel/protocol";
import type { SiteBookmark } from "../../lib/site-address";
import { Glyph } from "../../ui/icons";
import { useCopy } from "../../ui/copy";
import { PHONE_WIDTH, useElementWidthLayout } from "../../lib/use-element-width";
import { useLayer } from "../../ui/layer-history";
import "./launcher-workspace.css";

function launcherLayout(width: number) { return { narrow: width <= PHONE_WIDTH }; }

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
    {profile && <>
      {!compact && <PawnSvg centered color={participantColor("app-default")} identity="app-default" avatar={profile.avatar ?? undefined} />}
      <ChannelProfileEditor userId="app-default" askUnnamedMemberName={false}
        triggerStyle={compact ? "pawn" : "name"}
        displayName={profile.name || t("client.launcher.guest")}
        editLabel={t("client.launcher.defaultProfile")}
        dialogTitle={t("client.launcher.defaultProfile")}
        hint={t("client.launcher.defaultProfileHint")}
        name={profile.name} avatar={profile.avatar} color={participantColor("app-default")}
        connection="connected" profileReady={profile.ready} busy={profile.busy}
        onSave={profile.onSave} />
    </>}
    <Btn icon="sliders" title="client.appSettings" textTooltip quiet size="dense" hasPopup="dialog" onClick={onSettings} />
  </div>;
}

/** Composition only: the launcher retains all navigation, approval and start owners. */
export function LauncherWorkspace({ header, bookmarks, localSite, ownedSites, bookmarksError, opening = false, onRetryBookmarks, onOpenBookmark, onManageBookmarks, onAddBookmark,
  profile, ready, starting = false, quitSettings = false, invitationForm, localSiteAction, published, footer, children }: {
  header: Pick<ComponentProps<typeof AppHeader>, "appVersion" | "diagnosticControl" | "appControl">;
  bookmarks?: readonly SiteBookmark[];
  localSite?: string;
  ownedSites?: readonly string[];
  bookmarksError?: boolean;
  opening?: boolean;
  onRetryBookmarks(): void;
  onOpenBookmark(site: SiteBookmark): void;
  onAddBookmark(): void;
  onManageBookmarks(origin?: string): void;
  profile?: LauncherProfile;
  ready: boolean;
  starting?: boolean;
  quitSettings?: boolean;
  invitationForm: ReactNode;
  localSiteAction: ReactNode;
  /** How this device's site was last published, said in place of the first-run hint. */
  published?: string;
  footer?: ReactNode;
  children?: ReactNode;
}) {
  const { t } = useCopy();
  const main = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const drawerHeading = useRef<HTMLHeadingElement>(null);
  const sidebarId = useId();
  const toggleId = useId(), sidebar = useRef<HTMLElement>(null);
  const [workspace, { narrow }] = useElementWidthLayout(() => window.innerWidth, launcherLayout);
  const [sidebarExpanded, setSidebarExpanded] = useState(true);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  if (!narrow && drawerOpen) setDrawerOpen(false);
  const sidebarOpen = narrow ? drawerOpen : sidebarExpanded;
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
        {sidebarOpen && window.piikNativeWindow !== "integrated" && <Btn icon="sliders" quiet size={narrow ? "compact" : "dense"} title="client.sites.manage" cap="client.sites.manage"
          onClick={() => onManageBookmarks()} />}
      </SidebarHeading>
      <nav className="lr-launcher-sites" aria-label={t("client.sites.title")}>
        {sidebarOpen && (bookmarksError ? <div className="lr-launcher-empty"><p role="alert">{t("client.bookmarks.loadFailed")}</p><Btn icon="refresh" quiet size="compact" cap="common.retry" title="common.retry" onClick={onRetryBookmarks} /></div>
          : bookmarks?.length === 0 ? <div className="lr-launcher-empty"><p>{t("client.sites.empty")}</p><Btn icon="plus" quiet size="compact" title="client.bookmarks.add" cap="client.bookmarks.add" onClick={onAddBookmark} /></div>
          : !bookmarks ? <p className="lr-launcher-empty" role="status">{t("common.loading")}</p> : null)}
        {bookmarks?.map(site => <SiteRow key={site.id} local={site.origin === localSite || ownedSites?.includes(site.origin)} name={site.name} origin={site.origin}
          disabled={opening} compact={!sidebarOpen} onOpen={() => onOpenBookmark(site)} onManage={() => onManageBookmarks(site.origin)} />)}
      </nav>
      <LauncherProfileBar profile={profile} compact={!sidebarOpen} onSettings={() => setSettingsOpen(true)} />
    </WorkspaceSidebar>
    <div ref={main} className="lr-launcher-main" inert={narrow && drawerOpen || undefined}>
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
      <section className="lr-launcher-join" aria-label={t("client.bookmarks.openInvitation")}>
        {invitationForm}
      </section>
      {footer && <footer className="lr-launcher-footer">{footer}</footer>}
      {settingsOpen && <AppQuitSettings available={quitSettings} onClose={() => setSettingsOpen(false)} />}
    </div>
  </div>;
}
