import { useId, useRef, useState, type ReactNode } from "react";
import { BrandLockup, BrandMark } from "./BrandMark";
import { SidebarHeading, SidebarToggle, WorkspaceSidebar } from "./SidebarHeading";
import { Btn } from "./primitives";
import { WelcomeLine } from "./WelcomeLine";
import { SiteRow } from "./SiteRow";
import type { SiteBookmark } from "../../lib/site-address";
import { Glyph } from "../../ui/icons";
import { useCopy } from "../../ui/copy";
import { useElementWidthLayout } from "../../lib/use-element-width";
import { useLayer } from "../../ui/layer-history";
import "./launcher-workspace.css";

function launcherLayout(width: number) { return { narrow: width <= 600 }; }

/** Composition only: the launcher retains all navigation, approval and start owners. */
export function LauncherWorkspace({ bookmarks, bookmarksError, onRetryBookmarks, onOpenBookmark, onManageBookmarks,
  ready, starting = false, invitationForm, localSiteAction, published, footer, children }: {
  bookmarks?: readonly SiteBookmark[];
  bookmarksError?: boolean;
  onRetryBookmarks(): void;
  onOpenBookmark(site: SiteBookmark): void;
  onManageBookmarks(origin?: string): void;
  ready: boolean;
  starting?: boolean;
  invitationForm: ReactNode;
  localSiteAction: ReactNode;
  /** How this device's site was last published, said in place of the first-run hint. */
  published?: string;
  footer?: ReactNode;
  children?: ReactNode;
}) {
  const { t } = useCopy();
  const sidebarId = useId();
  const toggleId = useId(), sidebar = useRef<HTMLElement>(null);
  const [workspace, { narrow }] = useElementWidthLayout(() => window.innerWidth, launcherLayout);
  const [sidebarExpanded, setSidebarExpanded] = useState(true);
  const [drawerOpen, setDrawerOpen] = useState(false);
  if (!narrow && drawerOpen) setDrawerOpen(false);
  const sidebarOpen = narrow ? drawerOpen : sidebarExpanded;
  useLayer(narrow && drawerOpen, () => {
    setDrawerOpen(false);
    sidebar.current?.ownerDocument.getElementById(toggleId)?.focus({ preventScroll: true });
  });
  return <div ref={workspace} className="lr-launcher-shell lr-workspace-shell" data-app-shell
    data-sidebar-drawer={narrow || undefined} data-sidebar-collapsed={!sidebarOpen || undefined}>
    <WorkspaceSidebar ref={sidebar} id={sidebarId} className="lr-launcher-sidebar" aria-label={t("client.bookmarks.title")}>
      <div className="lr-launcher-identity">
        <BrandLockup size={30} motion="once" className="lr-launcher-brand" suffix={<small>App</small>} />
      </div>
      <SidebarHeading className="is-rail-heading lr-launcher-saved-heading lr-embedded-actions">
        <SidebarToggle id={toggleId} title="client.bookmarks.title" controls={sidebarId} expanded={sidebarOpen}
          onClick={() => narrow ? setDrawerOpen(open => !open) : setSidebarExpanded(open => !open)} />
        <h2 className={sidebarOpen ? "lr-sidebar-heading-title" : "visually-hidden"}>{t("client.bookmarks.title")}</h2>
        {sidebarOpen && window.piikNativeWindow !== "integrated" && <Btn icon="star" quiet size="dense" title="client.launcher.manageSites"
          onClick={() => onManageBookmarks()} />}
      </SidebarHeading>
      <nav className="lr-launcher-sites" aria-label={t("client.bookmarks.title")}>
        {sidebarOpen && (bookmarksError ? <div className="lr-launcher-empty"><p role="alert">{t("client.bookmarks.loadFailed")}</p><Btn icon="refresh" quiet size="compact" cap="common.retry" title="common.retry" onClick={onRetryBookmarks} /></div>
          : bookmarks?.length === 0 ? <p className="lr-launcher-empty">{t("client.sites.empty")}</p>
          : !bookmarks ? <p className="lr-launcher-empty" role="status">{t("common.loading")}</p> : null)}
        {bookmarks?.map(site => <SiteRow key={site.id} name={site.name} origin={site.origin}
          compact={!sidebarOpen} onOpen={() => onOpenBookmark(site)} onManage={() => onManageBookmarks(site.origin)} />)}
      </nav>
      {sidebarOpen && <div className="lr-launcher-local">
        <span className="lr-launcher-local-icon"><Glyph name="display" size={20} /></span>
        <div><strong>{t("client.launcher.thisDevice")}</strong>
          <small role={starting ? "status" : undefined}>{t(starting ? "client.launch.starting" : ready ? "client.launcher.running" : "client.launcher.ready")}</small></div>
        {ready && <span className="lr-launcher-live-dot" aria-hidden="true" />}
      </div>}
    </WorkspaceSidebar>
    <div className="lr-launcher-main" inert={narrow && drawerOpen || undefined}>
      <header className="lr-launcher-welcome">
        <div className="lr-launcher-welcome-mark"><BrandMark size={80} motion="once" /></div>
        <p className="lr-launcher-eyebrow">{t("client.launcher.eyebrow")}</p>
        <h1>{t("client.launcher.headlineFirst")}<br />{t("client.launcher.headlineLast")}</h1>
        <p className="lr-launcher-description">{t("client.launcher.description")}</p>
        <WelcomeLine />
      </header>
      <section className="lr-launcher-host">
        <div className="lr-launcher-host-icon"><Glyph name={ready ? "check" : "cast"} size={26} /></div>
        <div><h2>{t(ready ? "client.launcher.siteReady" : "client.launch.room")}</h2><p>{ready ? t("client.launcher.siteReadyHint") : published ?? t("client.launcher.hostHint")}</p></div>
        {localSiteAction}
        {children && <div className="lr-launcher-results">{children}</div>}
      </section>
      <section className="lr-launcher-join" aria-label={t("client.bookmarks.openInvitation")}>
        {invitationForm}
      </section>
      {footer && <footer className="lr-launcher-footer">{footer}</footer>}
    </div>
  </div>;
}
