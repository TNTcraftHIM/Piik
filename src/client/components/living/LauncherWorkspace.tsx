import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ComponentProps, type CSSProperties, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { AppHeader } from "./Header";
import { LauncherFigure, LauncherPlug, type LauncherStage } from "./LauncherFigure";
import { participantColor } from "./participant-color";
import { SidebarHeading, SidebarHome, SidebarToggle, WorkspaceSidebar } from "./SidebarHeading";
import { useSidebarRail } from "./use-sidebar-rail";
import { Btn } from "./primitives";
import { WelcomeLine } from "./WelcomeLine";
import { ChannelProfileEditor } from "../../channel/components/ChannelProfileEditor";
import type { ProfileUpdate } from "../../channel/protocol";
import { Glyph } from "../../ui/icons";
import { useCopy } from "../../ui/copy";
import { useElementLayout, useSizeObserver } from "../../lib/use-element-size";
import { onPhone, PHONE_WIDTH } from "../../lib/workspace-metrics";
import { observeTitleFit, WHOLE_TITLE } from "../../ui/title-fit";
import { useLayer } from "../../ui/layer-history";
import "./launcher-workspace.css";

/** The channel list opens over the page on a phone, upright or on its side, as in the room. */
function launcherLayout(width: number) { return { narrow: width <= PHONE_WIDTH || onPhone(window) }; }

/** About how many ems a line of the headline takes, so its size can follow the language as well as the window. */
function lineEms(line: string) {
  return [...line].reduce((ems, letter) => ems + (letter > "\u2e80" ? 1 : .55), 0);
}

type LauncherProfile = {
  name: string;
  avatar: string | null;
  ready: boolean;
  busy: boolean;
  onSave(profile: ProfileUpdate): Promise<void>;
  /** The settings asked to edit the profile. */
  editRequested?: boolean;
  onEditRequestHandled?(): void;
};

export function LauncherProfileBar({ profile, compact = false, onSettings }: {
  profile?: LauncherProfile; compact?: boolean; onSettings(): void;
}) {
  const { t, lang } = useCopy();
  const bar = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const row = bar.current, view = row?.ownerDocument.defaultView;
    const name = row?.querySelector<HTMLElement>(".c3-profile-label strong");
    if (view && name) return observeTitleFit(view, [[row, [name]]], [["settingsIcon", WHOLE_TITLE]]);
  }, [compact, profile?.name, lang]);
  return <div ref={bar} className="lr-launcher-profile" data-unnamed={profile && !profile.name || undefined}>
    {profile && <ChannelProfileEditor userId="app-default" askUnnamedMemberName={false}
      settings={compact ? { label: t("client.appSettings"), onOpen: onSettings } : undefined}
      displayName={profile.name || t("client.launcher.guest")}
      editLabel={t("client.launcher.defaultProfile")}
      dialogTitle={t("client.launcher.defaultProfile")}
      hint={t("client.launcher.defaultProfileHint")}
      name={profile.name} avatar={profile.avatar} color={participantColor("app-default")}
      connection="connected" profileReady={profile.ready} busy={profile.busy}
      onSave={profile.onSave} openRequested={profile.editRequested} onOpenRequestHandled={profile.onEditRequestHandled} />}
    {!(compact && profile) && <Btn icon="settings" title="client.appSettings" cap={profile ? "personal.settings.short" : undefined} textTooltip
      quiet size="dense" hasPopup="dialog" onClick={onSettings} />}
  </div>;
}

/** Starts this device's channel, and says how far that is. */
export function LauncherStart({ stage, onStart }: { stage: Exclude<LauncherStage, "ready">; onStart(button: HTMLButtonElement | null): void }) {
  const label = stage === "off" ? "client.launcher.start" : stage === "starting" ? "client.launch.starting" : "client.launcher.started";
  return <Btn icon={stage === "done" ? "check" : "arrowRight"} iconOverlay={<LauncherPlug />} tone="primary" title={label} cap={label}
    busy={stage === "starting"} disabled={stage === "starting"} onClick={event => onStart(event?.currentTarget ?? null)} />;
}

/** The channel being opened from here, and whether its own page is already on the way. */
export type LauncherOpening = { name: string; arriving: boolean };

/** Composition only: the launcher retains all navigation, approval and start owners. */
export function LauncherWorkspace({ header, directory, visited, addDisabled, onAddBookmark,
  profile, stage, onSettings, invitationForm, startAction, siteActions, published, opening, footer, children }: {
  header: Pick<ComponentProps<typeof AppHeader>, "appVersion" | "diagnostics" | "appControl">;
  directory(compact: boolean): ReactNode;
  /** The channels opened from this device that are not saved. A phone keeps every channel in its drawer. */
  visited?: ReactNode;
  addDisabled?: boolean;
  onAddBookmark(): void;
  profile?: LauncherProfile;
  /** Where this device's channel is; the page's drawing follows it. */
  stage: LauncherStage;
  onSettings(): void;
  invitationForm: ReactNode;
  /** The page's one filled action: starting this device's channel, or entering it. */
  startAction: ReactNode;
  /** What else can be done with this device's channel. */
  siteActions: ReactNode;
  /** How the saved channel will start, in place of the first-run hint. */
  published?: string;
  opening?: LauncherOpening;
  footer?: ReactNode;
  children?: ReactNode;
}) {
  const { t } = useCopy();
  const main = useRef<HTMLDivElement>(null), start = useRef<HTMLDivElement>(null), hint = useRef<HTMLParagraphElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const drawerHeading = useRef<HTMLHeadingElement>(null);
  const sidebarId = useId();
  const toggleId = useId(), sidebar = useRef<HTMLElement>(null);
  const [workspace, { narrow }] = useElementLayout(() => [window.innerWidth, window.innerHeight] as const, launcherLayout);
  const [sidebarExpanded, setSidebarExpanded] = useState(true);
  const [drawerOpen, setDrawerOpen] = useState(false);
  // A channel picked in the drawer opens in the page behind it.
  if (drawerOpen && (!narrow || opening)) setDrawerOpen(false);
  const sidebarOpen = narrow ? drawerOpen : sidebarExpanded;
  const rail = useSidebarRail(!narrow && !sidebarExpanded, sidebar);
  const compact = rail === "folded";
  useEffect(() => {
    if (narrow && drawerOpen) drawerHeading.current?.focus({ preventScroll: true });
  }, [narrow, drawerOpen]);
  useLayer(narrow && drawerOpen, () => {
    setDrawerOpen(false);
    sidebar.current?.ownerDocument.getElementById(toggleId)?.focus({ preventScroll: true });
  });
  // An address or a failure takes its room from the place at the foot of the page, so the hero and its buttons keep theirs.
  const news = useSizeObserver(useCallback((_width: number, height: number) =>
    main.current?.style.setProperty("--launcher-news", `${height}px`), []));
  function goHome() {
    if (drawerOpen) flushSync(() => setDrawerOpen(false));
    main.current?.scrollTo({ top: 0 });
    main.current?.scrollIntoView({ block: "start" });
    heading.current?.focus({ preventScroll: true });
  }
  // While a channel opens, the hero says so in its own lines: nothing on the page moves for it.
  const headline = opening ? [t("client.launcher.opening"), opening.name] : [t("client.launcher.headlineFirst"), t("client.launcher.headlineLast")];
  const headlineId = useId();
  const step = opening && t(opening.arriving ? "client.launcher.arriving" : "channel.siteEntry.checkingSite");
  const running = stage === "done" || stage === "ready";
  const toggle = <SidebarToggle id={toggleId} size={narrow ? "compact" : "dense"}
    title={!sidebarOpen ? "client.sites.openList" : narrow ? "client.sites.closeList" : "client.sites.collapseList"}
    controls={sidebarId} expanded={sidebarOpen}
    onClick={() => narrow ? setDrawerOpen(open => !open) : setSidebarExpanded(open => !open)} />;
  return <div ref={workspace} className="lr-launcher-shell lr-workspace-shell" data-app-shell
    data-sidebar-drawer={narrow || undefined} data-sidebar-collapsed={!sidebarOpen || undefined} data-sidebar-rail={rail}>
    <AppHeader {...header} leadingControl={<>
      {narrow && toggle}
      <SidebarHome compact={narrow} label={t("brand.home")} onClick={goHome} />
    </>} />
    <WorkspaceSidebar inert={narrow && !drawerOpen || undefined} ref={sidebar} id={sidebarId} className="lr-launcher-sidebar" aria-label={t("client.sites.title")}>
      <SidebarHeading className="is-rail-heading lr-launcher-saved-heading lr-embedded-actions">
        {!narrow && toggle}
        <h2 ref={drawerHeading} tabIndex={-1} className={compact ? "visually-hidden" : "lr-sidebar-heading-title"}>{t("client.sites.title")}</h2>
        {!compact && <Btn icon="plus" quiet size={narrow ? "compact" : "dense"} title="client.bookmarks.add" disabled={addDisabled}
          onClick={onAddBookmark} />}
      </SidebarHeading>
      <nav className="lr-launcher-sites" aria-label={t("client.sites.title")}>
        {directory(compact)}
        {narrow && visited}
      </nav>
      <LauncherProfileBar profile={profile} compact={compact} onSettings={onSettings} />
    </WorkspaceSidebar>
    {/* The content's place is where a settings sheet docks: below the header, at the frame's end edge. */}
    <div ref={main} className="lr-launcher-main" data-sheet-slot inert={narrow && drawerOpen || undefined}>
      <section className="lr-launcher-hero" data-stage={stage} aria-labelledby={headlineId}
        style={{ "--headline-ems": Math.min(9, Math.max(...headline.map(lineEms))) } as CSSProperties}>
        <header className="lr-launcher-welcome" data-opening={opening ? "" : undefined}>
          <WelcomeLine />
          <h1 ref={heading} id={headlineId} tabIndex={-1}>{headline[0]}<span dir="auto">{headline[1]}</span></h1>
          <p ref={hint} className="lr-launcher-hint" aria-hidden={opening ? true : undefined}>{opening ? <><Glyph name="loader" size={16} className="lr-spin" />{step}</>
            : stage === "ready" ? t("client.launcher.siteReady") : published ?? t("client.launcher.hostHint")}</p>
          <p className="visually-hidden" role="status">{step ?? (stage === "starting" ? t("client.launch.starting") : running ? t("client.launcher.siteReady") : null)}</p>
        </header>
        {/* The start keeps the width of its longest label, so neither it nor the cable moves while it changes. */}
        <div ref={start} className="lr-launcher-start" data-widest={t("client.launcher.start")}>{startAction}</div>
        <div className="lr-launcher-host-actions">{siteActions}</div>
        <LauncherFigure stage={stage} start={start} words={hint} />
      </section>
      <div className="lr-launcher-lower">
        <div ref={news} className="lr-launcher-results">{children}</div>
        <section className="lr-launcher-join" aria-label={t("client.bookmarks.openInvitation")}>{invitationForm}</section>
        {!narrow && visited && <div className="lr-launcher-visited">{visited}</div>}
      </div>
      <footer className="lr-launcher-footer">{footer}</footer>
    </div>
  </div>;
}
