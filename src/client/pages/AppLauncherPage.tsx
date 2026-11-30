import { useEffect, useId, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { z } from "zod";

import { BrandMark, BrandLockup } from "../components/living/BrandMark";
import { HintComic } from "../components/living/hints";
import { LoadingStatus } from "../components/living/WaitingStatus";
import { AppReleaseNotice, AppUpdateStatus } from "../components/living/AppReleaseNotice";
import { useAppUpdate } from "../lib/use-app-update";
import { useProjectLink } from "../lib/use-project-link";
import { LauncherInterfaceControl } from "../channel/components/ChannelInterfaceControl";
import { readRoomPreferences, saveRoomPreferences } from "../lib/room-preferences";
import { AppHeader, DiagnosticsButton } from "../components/living/Header";
import { LauncherTemporaryAddress, LocalConnectionDetails, SiteStartControls } from "../components/living/LauncherForm";
import { LauncherWorkspace } from "../components/living/LauncherWorkspace";
import { ChannelSettingsDialog } from "../channel/components/ChannelSettingsDialog";
import { Btn, Pill } from "../components/living/primitives";
import { hasCopyPreference, isCopyKey, useCopy } from "../ui/copy";
import { chineseOrEnglish } from "../locales";
import { Glyph } from "../ui/icons";
import { currentThemePreference, subscribeTheme } from "../ui/theme";
import { nativeBookmarkWindow } from "../ui/native-window";
import { clientLaunchURL, isStartupSite, type AppMode, type ClientLaunchPresentation } from "../lib/app-launch";
import { useReleaseUpdate } from "../lib/use-release-update";
import { AppSiteBookmarks } from "./AppSiteBookmarks";
import type { SiteManagementProps } from "../components/living/SiteManagement";
import { openLauncherSite, publicSiteOrigin } from "../lib/site-address";
import { diagnosisGuide } from "../ui/diagnosis";
import { launcherPost } from "../lib/launcher-request";

const localCertificateSchema = z.object({ origin: z.string().url(), sha256Fingerprint: z.string().regex(/^[A-Fa-f0-9]{64}$/) });
const launcherStateSchema = z.object({
  sites: z.array(z.string()),
  startupSite: z.string(),
  ownedSites: z.array(z.string()).default([]),
  localSite: z.string().url().optional(),
  startupMode: z.enum(["local", "link", "external", ""]).nullish(),
  publicOrigin: z.string().url().optional(),
  // How this device's site was published when it last started. The App owns the record; this form opens from it.
  publication: z.object({ mode: z.enum(["local", "link", "external"]), publicOrigin: z.string().url().optional(),
    lanAddress: z.string().optional() }).optional(),
  target: z.string().optional(),
  localCertificate: localCertificateSchema.optional(),
  // The temporary public address of a running site: on its way, there, or gone, said by the App.
  invitation: z.discriminatedUnion("state", [
    z.object({ state: z.literal("acquiring") }),
    z.object({ state: z.literal("published"), origin: z.string().url(), reachable: z.boolean() }),
    z.object({ state: z.literal("unavailable"), reason: z.string(), status: z.number().int().nullish() }),
  ]).optional(),
  starting: z.boolean().optional(),
  reason: z.string().optional(),
  detail: z.string().optional(),
  revision: z.string(),
  version: z.string().default("development"),
  packageTarget: z.string().optional(),
  controlPort: z.number().int().optional(),
  sitePort: z.number().int().min(1).max(65535),
  siteAddress: z.string().url(),
  windowNavigation: z.boolean().default(false),
  websitePermissionReset: z.boolean().default(false),
  lan: z.object({
    addresses: z.array(z.object({ address: z.string(), name: z.string() })),
    selected: z.string(),
  }).optional(),
});
const launcherResultSchema = z.object({ target: z.string().url(), localCertificate: localCertificateSchema.optional() }).strict();
const launcherErrorSchema = z.object({ reason: z.string().optional(), detail: z.string() });

export function AppLauncherPage() {
  const { lang, t } = useCopy();
  // Rendered entry URLs follow theme changes before any browser link action.
  useSyncExternalStore(subscribeTheme, currentThemePreference);
  const [roomLayout, setRoomLayout] = useState(() => readRoomPreferences("roomLayout"));
  const sidebarId = useId();
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [loading, setLoading] = useState(true);
  const [launching, setLaunching] = useState(false);
  const [mode, setMode] = useState<AppMode>("link");
  const [serverState, setServerState] = useState<z.infer<typeof launcherStateSchema>>();
  const { sites = [], startupSite = "", ownedSites = [], localSite, target, localCertificate,
    controlPort, windowNavigation = false } = serverState ?? {};
  const startupMode = serverState?.startupMode === "external" ? "link" : serverState?.startupMode || undefined;
  const published = serverState?.publication;
  const [openOnApproval, setOpenOnApproval] = useState(false);
  const [error, setError] = useState<{ kind: "load" | "launch"; reason?: string; detail?: string } | null>(null);
  const starting = error?.kind !== "load" && (launching || serverState?.starting === true);
  const [reload, setReload] = useState(0);
  const [lanAddress, setLanAddress] = useState<string>();
  const lan = serverState?.lan && { ...serverState.lan, selected: lanAddress ?? serverState.lan.selected };
  const [portDraft, setPortDraft] = useState<number>();
  const sitePort = portDraft ?? serverState?.sitePort;
  const [publicEntry, setPublicEntry] = useState({ existing: false, origin: "" });
  const [publicEntryError, setPublicEntryError] = useState(false);
  const localAddress = serverState && (() => {
    const address = new URL(serverState.siteAddress);
    address.port = String(sitePort);
    return address.origin;
  })();
  const build = serverState;
  const appUpdate = useAppUpdate();
  const operation = appUpdate.view?.operationId && appUpdate.view.version && appUpdate.view.revision
    ? { version: appUpdate.view.version, revision: appUpdate.view.revision } : undefined;
  const { update } = useReleaseUpdate(build, operation);
  const version = build?.version === "development" && /^[a-f0-9]{40}$/i.test(build.revision)
    ? `${build.version} (${build.revision.slice(0, 7)})` : build?.version;
  const [bookmarksOnly] = useState(() => new URLSearchParams(location.search).has("bookmarks") || new URLSearchParams(location.hash.slice(1)).has("open"));
  const [siteBusy, setSiteBusy] = useState(false);
  const [siteError, setSiteError] = useState<SiteManagementProps["accessError"] & { startupEnabled?: boolean }>();
  const [panel, setPanel] = useState<"launch">();
  // Background reads cannot replace a newer command's result or optimistic state.
  const stateRead = useRef<AbortController | null>(null);
  const pendingStateChanges = useRef(0);
  const requestedSite = new URLSearchParams(window.location.search).get("site");
  const validSite = requestedSite && (() => {
    try {
      const url = new URL(requestedSite);
      return ["http:", "https:"].includes(url.protocol) && url.origin === requestedSite;
    } catch { return false; }
  })();
  const approvalCurrent = validSite && (localSite === requestedSite || sites.includes(requestedSite));
  const openSiteOnStart = Boolean(approvalCurrent && isStartupSite(requestedSite, startupSite, startupMode, ownedSites));

  useEffect(() => {
    // The App's saved exact origin owns permission, including repeat connections.
    // The requesting page still verifies authorized health before using App.
    // The opener closes this page. Finish an explicitly selected startup
    // preference first, and leave a failed save visible for correction.
    if (approvalCurrent && !siteBusy && !siteError) window.opener?.postMessage({ type: "piik-app-approved", site: requestedSite }, requestedSite);
  }, [approvalCurrent, requestedSite, siteBusy, siteError]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let restoredSettings = false;
    const params = new URLSearchParams(window.location.search);
    const openOwned = params.has("enter");
    let enterOnReady = openOwned || params.get("start") === "1";
    // Another launcher can acquire or replace a temporary address while this page stays open.
    const watchEvery = 5_000;
    let watched: string | undefined;
    const readState = (watching?: string) => {
      if (stateRead.current && !stateRead.current.signal.aborted) return;
      clearTimeout(timer);
      if (pendingStateChanges.current) {
        timer = setTimeout(readState, 750);
        return;
      }
      watched = watching;
      const read = stateRead.current = new AbortController();
      void fetch("/api/client-launcher", { cache: "no-store", signal: read.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error();
        return launcherStateSchema.parse(await response.json());
      })
      .then((state) => {
        if (read.signal.aborted) return;
        const address = JSON.stringify(state.invitation ?? null);
        const readAgain = () => {
          // A site that is starting and an address that is on its way are both read again soon.
          if (state.starting || state.invitation?.state === "acquiring") timer = setTimeout(() => void readState(), 750);
          else if (state.invitation) timer = setTimeout(() => void readState(address), watchEvery);
        };
        if (watched === address) return readAgain();
        if (!restoredSettings) {
          openForm(state);
          restoredSettings = true;
        }
        setServerState(state);
        setLaunching(false);
        setError(previous => state.detail ? { kind: "launch", reason: state.reason, detail: state.detail }
          : state.target || previous?.kind === "load" ? null : previous);
        setLoading(false);
        // External startup is opened by the launcher's site-navigation controls.
        if (!openOwned && state.startupSite && !state.startupMode) enterOnReady = false;
        if (enterOnReady && (state.target || state.detail)) {
          enterOnReady = false;
          if (state.target) void enterOwnedSite(state.windowNavigation, state.controlPort);
        }
        readAgain();
      })
      .catch(() => {
        if (read.signal.aborted) return;
        setError({ kind: "load" });
        setLaunching(false);
        setLoading(false);
      }).finally(() => {
        if (stateRead.current !== read) return;
        stateRead.current = null;
        if (read.signal.aborted) {
          clearTimeout(timer);
          timer = setTimeout(readState, 750);
        }
      });
    };
    void readState();
    // A read asked for is taken whole, also when a watching read is the one under way.
    const refresh = () => { watched = undefined; void readState(); };
    window.addEventListener("focus", refresh);
    return () => {
      stateRead.current?.abort();
      stateRead.current = null;
      clearTimeout(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [reload]);

  function beginStateChange(): () => void {
    pendingStateChanges.current++;
    stateRead.current?.abort();
    return () => { pendingStateChanges.current--; };
  }

  function launchURL(target: string, port = controlPort): string {
    const theme = currentThemePreference();
    const presentation: ClientLaunchPresentation = {
      lang, theme, roomLayout,
      explicit: [
        ...(hasCopyPreference() ? ["copy" as const] : []),
        ...(theme !== null ? ["theme" as const] : []),
      ],
    };
    return clientLaunchURL(target, presentation, port);
  }

  async function enterOwnedSite(integrated: boolean, port = controlPort): Promise<void> {
    try {
      const response = await launcherPost("owner-entry");
      if (!response.ok) throw new Error("site_unavailable");
      const { target } = launcherResultSchema.parse(await response.json());
      const url = launchURL(target, port);
      if (integrated) await openLauncherSite(url);
      else window.location.replace(url);
    } catch { setError({ kind: "launch" }); setLaunching(false); }
  }

  /** The form as the App's record of the last start has it. A draft lives only while the form is open. */
  function openForm(state: z.infer<typeof launcherStateSchema>): void {
    const published = state.publication, kept = published?.lanAddress;
    setLanAddress(kept && state.lan?.addresses.some(entry => entry.address === kept) ? kept : state.lan?.selected);
    setMode(!published || published.mode === "external" ? "link" : published.mode);
    // A kept address is offered again even after a start in another mode.
    setPublicEntry({ existing: published?.mode === "external", origin: published?.publicOrigin ?? "" });
    setPublicEntryError(false);
    setPortDraft(undefined);
  }

  /** Asks the App for a start and enters the site. The App owns the start; this waits for its answer. */
  async function startSite(path: "launch" | "reopen", request?: object): Promise<boolean> {
    const finish = beginStateChange();
    setLaunching(true);
    setError(null);
    try {
      const response = await launcherPost(path, request);
      if (response.status === 409) {
        setLoading(true);
        setReload(value => value + 1);
        return true;
      }
      if (!response.ok) {
        const failure = launcherErrorSchema.safeParse(await response.json().catch(() => null));
        setError({ kind: "launch", ...(failure.success ? failure.data : {}) });
        setLaunching(false);
        return false;
      }
      await enterOwnedSite(windowNavigation);
      return true;
    } catch {
      setError({ kind: "launch" });
      setLaunching(false);
      return false;
    } finally { finish(); }
  }

  // The form submits its draft.
  async function launch(event?: FormEvent<HTMLFormElement>): Promise<void> {
    event?.preventDefault();
    if (starting ||
      (mode === "local" && lan !== undefined && !lan.selected)) return;
    const external = mode === "link" && publicEntry.existing;
    const publicOrigin = external ? publicSiteOrigin(publicEntry.origin) : null;
    if (external && !publicOrigin) { setPublicEntryError(true); return; }
    await startSite("launch", {
      mode: external ? "external" : mode,
      ...(external ? { publicOrigin } : {}),
      port: sitePort,
      language: chineseOrEnglish(lang),
      ...(mode === "local" && lan ? { lanAddress: lan.selected } : {}),
    });
  }

  // One press starts the site as it last started. The record is the App's, so the App builds that
  // start and this page names nothing. A start that fails returns to the form, where its reason
  // and every remedy are.
  /**
   * One of the two things a person can ask about a temporary address. The App answers when the
   * site has taken the request, so the state read next says what came of it. A request the App
   * did not take fails here, and the address shown says so.
   */
  async function askAddress(action: "check" | "replace"): Promise<void> {
    const finish = beginStateChange();
    try {
      const response = await launcherPost(`address/${action}`, {}, AbortSignal.timeout(20_000));
      if (!response.ok) throw new Error("address_request_refused");
    } finally {
      finish();
      setReload(value => value + 1);
    }
  }

  async function reopen(): Promise<void> {
    if (starting) return;
    if (!await startSite("reopen")) setPanel("launch");
  }

  async function changeSite(nextSite: string, setting: "site" | "startup-site" | "website-permissions" = "site", starAfterApproval = false, enabled = true): Promise<boolean> {
    if (siteBusy) return false;
    const errorSite = nextSite || null;
    const finish = beginStateChange();
    setSiteBusy(true);
    setSiteError(undefined);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    let savingStartup = setting === "startup-site";
    async function save(setting: "site" | "startup-site" | "website-permissions"): Promise<boolean> {
      savingStartup = setting === "startup-site";
      const response = await launcherPost(setting,
        { site: setting === "startup-site" && !enabled ? "" : nextSite, ...(setting === "site" ? { allowed: enabled } : {}) }, controller.signal);
      const result = launcherStateSchema.pick({ sites: true, startupSite: true, startupMode: true, ownedSites: true, localSite: true }).safeParse(await response.json().catch(() => null));
      if (result.success) {
        setServerState(previous => previous && { ...previous, ...result.data, startupMode: result.data.startupMode, localSite: result.data.localSite });
      }
      if (response.status === 409 && result.success) {
        setSiteError({ site: errorSite, message: t("client.connect.changed") });
        return false;
      }
      if (!response.ok || !result.success) throw new Error("Could not save App settings");
      return true;
    }
    try {
      return await save(setting) && (!starAfterApproval || await save("startup-site"));
    } catch {
      setSiteError({ site: errorSite, message: t(savingStartup ? "client.connect.startupSaveFailed" : "client.connect.saveFailed"),
        ...(savingStartup ? { startupEnabled: enabled } : {}) });
      return false;
    } finally { clearTimeout(timer); finish(); setSiteBusy(false); }
  }

  async function approveSite(site: string): Promise<void> {
    await changeSite(site, "site", openOnApproval);
  }

  async function manageSite(site: string, setting: "site" | "startup-site" | "website-permissions", enabled = true): Promise<void> {
    if (!await changeSite(site, setting, false, enabled)) throw new Error("Could not save App settings");
  }
  const siteManagement = {
    sites, startupSite, ownedStartup: startupMode, ownedSites, localSite, busy: siteBusy, accessError: siteError,
    onApprove: (site: string) => manageSite(site, "site"),
    onRevoke: (site: string) => manageSite(site, "site", false),
    onStartup: (site: string, enabled: boolean) => manageSite(site, "startup-site", enabled),
    onResetWebsitePermissions: serverState?.websitePermissionReset ? (site: string) => manageSite(site, "website-permissions") : undefined,
  };

  const invitationTimedOut = error?.kind === "launch" && error.reason === "tunnel-timeout";
  const chineseGuide = chineseOrEnglish(lang) === "zh";
  const publicAddressGuide = useProjectLink(`/docs/${chineseGuide ? "zh/" : ""}frp.html`,
    `https://github.com/TNTcraftHIM/Piik/blob/main/docs/guide/frp${chineseGuide ? ".zh-CN" : ""}.md`, invitationTimedOut);
  const errorKey = `client.launch.failure.${error?.reason}`;
  const home = !requestedSite && !bookmarksOnly;
  const homeReady = home && !loading && error?.kind !== "load";
  const roomError = error?.kind === "launch" ? <>
    <Pill icon="alert" tone="bad" label={t(invitationTimedOut ? "client.launch.invitationTimeout" : "client.launch.error")} alert comic="signal-failed" />
    {isCopyKey(errorKey) && <p className="lr-client-launch-status">{t(errorKey)}</p>}
    {invitationTimedOut
      ? <a className="lr-btn is-dense" href={publicAddressGuide} target="_blank" rel="noopener noreferrer">
        {t("client.launch.publicAddressGuide")}<Glyph name="arrowRight" size={16} />
      </a>
      : <p className="lr-client-launch-status">{t("client.launch.retryHint")}</p>}
    {error.detail && <details className="lr-client-launch-technical">
      <summary>{t("client.launch.errorDetails")}</summary>
      <p className="lr-client-launch-detail">{error.detail}</p>
    </details>}
  </> : undefined;
  const footer = <>
    <a className="lr-btn is-dense is-quiet" href="https://github.com/TNTcraftHIM/Piik" target="_blank" rel="noopener noreferrer">GitHub<span aria-hidden="true"> ↗</span></a>
    {version && <p className="lr-client-version">
      <span>{t("client.launch.version", { version })}</span>
    </p>}
  </>;
  return (
    <div className={`lr-app${homeReady ? " lr-launcher-page" : ""}`}>
      {!nativeBookmarkWindow && <AppHeader appIdentity={<BrandLockup size={30} className="is-compact" suffix={<small>App</small>} />} homeHref="/client"
        personalControls={<LauncherInterfaceControl value={roomLayout}
          onChange={value => { setRoomLayout(value); saveRoomPreferences({ roomLayout: value }); }} />}
        leadingControl={homeReady && <Btn icon="sidebar" quiet size="compact" title="client.bookmarks.title"
          expanded={sidebarOpen} controls={sidebarId} onClick={() => setSidebarOpen(open => !open)} />}
        // The report is offered whether or not the launcher could read its state: that is when it is wanted.
        diagnosticControl={<DiagnosticsButton launcher size="compact" quiet />} />}
      <main className={homeReady ? undefined : "lr-client-launch"}>
        {loading ? (
          <LoadingStatus label={starting ? "client.launch.starting" : "common.loading"} waitingCaption={starting} />
        ) : error?.kind === "load" ? (
          <div className="lr-client-launch-panel">
            <Pill
              icon="alert"
              tone="bad"
              label={t("client.launch.loadFailed")}
              alert
              comic="signal-failed"
            />
            <Btn
              icon="refresh"
              title="common.refresh"
              cap="common.refresh"
              hint="page-refresh"
              onClick={() => window.location.reload()}
            />
          </div>
        ) : bookmarksOnly ? (
          <AppSiteBookmarks windowNavigation={windowNavigation} entryURL={launchURL} closeOnOpen {...siteManagement} />
        ) : requestedSite ? (
          <section className="lr-client-approval" aria-labelledby="site-approval-title">
            <header className="lr-client-approval-heading">
              {approvalCurrent ? <BrandMark size={48} motion="once" /> : <HintComic kind="hint-client-site" size={230} />}
              <h1 id="site-approval-title">{t(approvalCurrent ? "client.connect.approved" : "client.connect.approveTitle")}</h1>
            </header>
            <div className="lr-client-approval-site">
              <div className="lr-client-approval-origin">
                <Glyph name="globe" size={20} />
                <strong>{requestedSite}</strong>
                {approvalCurrent && <Glyph name="check" size={20} className="lr-client-approval-check" />}
              </div>
              <p>{t(approvalCurrent ? "client.connect.return"
                : "client.sites.appHint")}</p>
            </div>
            {!validSite && <Pill icon="alert" tone="bad" label={t("client.connect.invalid")} comic="signal-failed" />}
            {siteError?.site === requestedSite && <p role="alert">{siteError.message}</p>}
            {validSite && <label className="lr-client-approval-startup">
              <input type="checkbox" disabled={siteBusy}
                checked={approvalCurrent ? openSiteOnStart : openOnApproval}
                onChange={event => approvalCurrent
                  ? void changeSite(requestedSite, "startup-site", false, event.target.checked)
                  : setOpenOnApproval(event.target.checked)} />
              <Glyph name="play" size={18} />
              <span>{t("client.connect.openOnStart")}</span>
            </label>}
            <div className="lr-client-approval-actions">
              {approvalCurrent && siteError?.startupEnabled !== undefined && siteError.site === requestedSite && <>
                <Btn icon="refresh" title="common.retry" cap="common.retry" busy={siteBusy} disabled={siteBusy}
                  onClick={() => void changeSite(requestedSite, "startup-site", false, siteError.startupEnabled)} />
                <Btn icon="arrowRight" title="client.connect.continue" cap="client.connect.continue" tone="primary" disabled={siteBusy}
                  onClick={() => setSiteError(undefined)} />
              </>}
              <Btn icon="x" title={approvalCurrent ? "client.connect.close" : "common.cancel"} cap={approvalCurrent ? "client.connect.close" : "common.cancel"}
                disabled={siteBusy} onClick={() => window.close()} />
              {!approvalCurrent && <Btn icon="check" title="client.connect.approve" cap="client.connect.approve" tone="primary"
                busy={siteBusy} disabled={!validSite || siteBusy} onClick={() => void approveSite(requestedSite)} />}
            </div>
          </section>
        ) : <AppSiteBookmarks windowNavigation={windowNavigation} entryURL={launchURL} {...siteManagement} render={navigation => <LauncherWorkspace
          bookmarks={navigation.bookmarks} bookmarksError={navigation.loadError} onRetryBookmarks={navigation.retry}
          onOpenBookmark={navigation.open} onManageBookmarks={navigation.manage}
          sidebarId={sidebarId} sidebarOpen={sidebarOpen} ready={!!target} starting={starting} invitationForm={navigation.invitationForm} footer={footer}
          localSiteAction={target ? <a className="lr-btn is-primary" href="/client?enter=1" onClick={event => { event.preventDefault(); void enterOwnedSite(windowNavigation); }}>
            <Glyph name="arrowRight" size={19} /><span className="lr-cap">{t("client.connect.continue")}</span>
          </a> : published ? <span className="lr-launcher-host-actions">
            <Btn icon="sliders" quiet title="client.launch.change" cap="client.launch.change" disabled={starting} onClick={() => setPanel("launch")} />
            <Btn icon="arrowRight" tone="primary" title="client.launch.startAgain" cap="client.launch.startAgain" busy={starting} disabled={starting}
              onClick={() => { void reopen(); }} />
          </span> : <Btn icon="arrowRight" title="client.launch.configure" cap="client.launch.configure" busy={starting} disabled={starting}
            onClick={() => setPanel("launch")} />}
          published={published && (published.mode === "external" && published.publicOrigin
            ? t("client.launcher.publishedExternal", { address: new URL(published.publicOrigin).host })
            : t(published.mode === "local" ? "client.launcher.publishedLocal" : "client.launcher.publishedLink"))}
        >
            {panel !== "launch" && roomError}
            {localCertificate && <>
              <LocalConnectionDetails certificate={localCertificate} />
              <a href={diagnosisGuide("localAccess", lang).fallback} target="_blank" rel="noopener noreferrer">
                {t("client.launch.localAccessHelp")}
              </a>
            </>}
            {serverState?.invitation && <LauncherTemporaryAddress address={serverState.invitation}
              onCheck={() => askAddress("check")} onReplace={() => askAddress("replace")} />}
            {serverState?.publicOrigin && <p className="lr-launcher-public-address">
              <span>{t("client.launch.publicAddress")}</span>{" "}
              <a href={serverState.publicOrigin} target="_blank" rel="noopener noreferrer">{serverState.publicOrigin}</a>
            </p>}
            {update ? <AppReleaseNotice update={update} native={appUpdate.view ? { ...appUpdate, view: appUpdate.view } : undefined} />
              : appUpdate.view && (appUpdate.view.operationId || appUpdate.error) && <AppUpdateStatus {...appUpdate} view={appUpdate.view} />}
        </LauncherWorkspace>} />}
      </main>
      {!homeReady && !nativeBookmarkWindow && <footer className="lr-client-footer">{footer}</footer>}
      {homeReady && panel === "launch" && <ChannelSettingsDialog title={t("client.launch.room")} closeDisabled={starting}
        onClose={() => { setPanel(undefined); if (serverState) openForm(serverState); }}>
        {starting ? <LoadingStatus label="client.launch.starting" waitingCaption /> : <form className="c3-settings-panels lr-client-launch-panel" onSubmit={launch}>
          <SiteStartControls mode={mode} onModeChange={setMode} roomError={roomError}
            target={target && "/client?enter=1"} localCertificate={localCertificate}
            onOpen={event => { event.preventDefault(); void enterOwnedSite(windowNavigation); }}
            port={sitePort === undefined ? undefined : { value: sitePort, onChange: setPortDraft }}
            publicEntry={localAddress ? { ...publicEntry, localAddress,
              error: publicEntryError ? t("client.launch.invalidPublicAddress") : undefined,
              onChange: value => { setPublicEntry(value); setPublicEntryError(false); } } : undefined}
            lan={lan && { ...lan, onChange: setLanAddress }} />
        </form>}
      </ChannelSettingsDialog>}
    </div>
  );
}
