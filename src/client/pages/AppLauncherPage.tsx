import { useEffect, useEffectEvent, useId, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { z } from "zod";

import { BrandMark, BrandLockup } from "../components/living/BrandMark";
import { HintComic } from "../components/living/hints";
import { PageStatus } from "../components/living/PageStatus";
import { LoadingStatus, PageLoading } from "../components/living/WaitingStatus";
import { AppReleaseNotice } from "../components/living/AppReleaseNotice";
import { AppHeader, DiagnosticsButton } from "../components/living/Header";
import { LauncherTemporaryAddress, LocalConnectionDetails, SiteStartControls } from "../components/living/LauncherForm";
import { LauncherProfileBar, LauncherWorkspace } from "../components/living/LauncherWorkspace";
import { ChannelSettingsDialog } from "../channel/components/ChannelSettingsDialog";
import { ChannelDiagnosisHelp } from "../components/ChannelDiagnosisHelp";
import { Btn, DisclosureSummary, Pill } from "../components/living/primitives";
import { hasCopyPreference, isCopyKey, useCopy, type CopyKey } from "../ui/copy";
import { chineseOrEnglish } from "../locales";
import { Glyph } from "../ui/icons";
import { currentThemePreference, subscribeTheme } from "../ui/theme";
import { nativeBookmarkWindow } from "../ui/native-window";
import { composeDocumentTitle, usePageTitle } from "../ui/document-title";
import { clientLaunchURL, isStartupSite, type AppMode, type ClientLaunchPresentation } from "../lib/app-launch";
import { useReleaseUpdate } from "../lib/use-release-update";
import { AppQuitSettings, quitPreferenceSchema } from "./AppQuitSettings";
import { AppSiteBookmarks } from "./AppSiteBookmarks";
import { isQuickTunnelAddress, openLauncherSite, publicSiteOrigin, siteEntryURL } from "../lib/site-address";
import { diagnosisGuide } from "../ui/diagnosis";
import { launcherPost } from "../lib/launcher-request";
import { debugSample, registerDebugCollector } from "../lib/debug";
import { appDefaultProfileSchema } from "../channel/app-link";
import type { ProfileUpdate } from "../channel/protocol";
import { confirmTemporaryAddressAction, temporaryAddressSchema, type TemporaryAddressAction } from "../native/temporary-address";

const knownStartupModeSchema = z.enum(["local", "link", "external", ""]);
const knownPublicationModeSchema = z.enum(["local", "link", "external"]);
const launcherStateSchema = z.object({
  sites: z.array(z.string()),
  startupSite: z.string(),
  canStartOwned: z.boolean().optional(),
  ownedSites: z.array(z.string()).default([]),
  localSite: z.string().url().optional(),
  startupMode: z.string().transform(mode => knownStartupModeSchema.safeParse(mode).data).nullish(),
  publicOrigin: z.string().url().optional(),
  // How this device's site was published when it last started. The App owns the record; this form opens from it.
  publication: z.object({ mode: z.string().min(1).transform(mode => knownPublicationModeSchema.safeParse(mode).data),
    publicOrigin: z.string().url().optional(), lanAddress: z.string().optional() }).optional(),
  target: z.string().optional(),
  localCertificate: z.object({ origin: z.string().url() }).optional(),
  // The temporary public address of a running site: on its way, there, or gone, said by the App.
  invitation: temporaryAddressSchema,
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
  quitPreference: quitPreferenceSchema.optional(),
  defaultProfile: appDefaultProfileSchema.default({ name: "", avatar: null }),
  lan: z.object({
    addresses: z.array(z.object({ address: z.string(), name: z.string() })),
    selected: z.string(),
  }).optional(),
});
const launcherResultSchema = z.object({ target: z.string().url() });
const launcherErrorSchema = z.object({ reason: z.string().optional(), detail: z.string() });

function startupModeFor(mode: z.infer<typeof launcherStateSchema>["startupMode"]): AppMode | undefined {
  return mode === "external" ? "link" : mode || undefined;
}

export function AppLauncherPage() {
  const { lang, t } = useCopy();
  // Rendered entry URLs follow theme changes before any browser link action.
  useSyncExternalStore(subscribeTheme, currentThemePreference);
  const [loading, setLoading] = useState(true);
  const [launching, setLaunching] = useState(false);
  const [mode, setMode] = useState<AppMode>("link");
  const [serverState, setServerState] = useState<z.infer<typeof launcherStateSchema>>();
  const { sites = [], startupSite = "", ownedSites = [], localSite, target, localCertificate,
    controlPort, windowNavigation = false } = serverState ?? {};
  const startupMode = startupModeFor(serverState?.startupMode);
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
  const version = build?.version === "development" && /^[a-f0-9]{40}$/i.test(build.revision)
    ? `${build.version} (${build.revision.slice(0, 7)})` : build?.version;
  const [externalInvitation] = useState(() => new URLSearchParams(location.hash.slice(1)).has("open"));
  const [bookmarksOnly] = useState(() => new URLSearchParams(location.search).has("bookmarks") || externalInvitation);
  usePageTitle(composeDocumentTitle(bookmarksOnly ? t("client.sites.title") : null));
  const { update } = useReleaseUpdate(bookmarksOnly ? undefined : build);
  const [siteBusy, setSiteBusy] = useState(false);
  const [profileBusy, setProfileBusy] = useState(false);
  const siteRequest = useRef<AbortController | null>(null);
  const [siteError, setSiteError] = useState<{ site: string | null; key: CopyKey; startupEnabled?: boolean; startupTarget?: string; accessEnabled?: boolean }>();
  const [panel, setPanel] = useState<"launch" | "settings" | undefined>(() => {
    const params = new URLSearchParams(location.search);
    return !externalInvitation && !params.has("site") && params.has("settings") ? "settings" : undefined;
  });
  useEffect(() => {
    if (bookmarksOnly || panel !== "settings" || !serverState) return;
    const url = new URL(location.href);
    if (!url.searchParams.has("settings")) return;
    url.searchParams.delete("settings");
    history.replaceState(history.state, "", url);
  }, [bookmarksOnly, panel, serverState]);
  const startTrigger = useRef<HTMLButtonElement | null>(null);
  const launchFormId = useId();
  // Background reads cannot replace a newer command's result or optimistic state.
  const stateRead = useRef<AbortController | null>(null);
  const refreshSiteSettings = useRef<(() => void) | null>(null);
  const pendingStateChanges = useRef(0);
  const collectLauncher = useEffectEvent(() => debugSample("launcher", "app-snapshot", () => ({
    hasAppState: serverState !== undefined,
    version: serverState?.version,
    revision: serverState?.revision,
    packageTarget: serverState?.packageTarget,
    controlPort: serverState?.controlPort,
    sitePort: serverState?.sitePort,
    windowNavigation: serverState?.windowNavigation,
    loading, launching, starting,
    readPending: Boolean(stateRead.current && !stateRead.current.signal.aborted),
    pendingStateChanges: pendingStateChanges.current,
    errorKind: error?.kind,
    siteError: siteError?.key,
  })));
  useEffect(() => registerDebugCollector("launcher-app", collectLauncher), []);
  const requestedSite = new URLSearchParams(window.location.search).get("site");
  const validSite = requestedSite && (() => {
    try {
      const url = new URL(requestedSite);
      return ["http:", "https:"].includes(url.protocol) && url.origin === requestedSite;
    } catch { return false; }
  })();
  const approvalCurrent = validSite && (localSite === requestedSite || sites.includes(requestedSite));
  const openSiteOnStart = Boolean(approvalCurrent && isStartupSite(requestedSite, startupSite, startupMode, ownedSites));
  const approvalError = siteError?.site === requestedSite && (
    approvalCurrent
      ? (siteError.startupEnabled !== undefined && siteError.startupEnabled !== openSiteOnStart)
      : siteError.key !== "client.connect.startupSaveFailed"
  ) ? siteError : undefined;
  const approvalExit = approvalCurrent && !siteBusy ? "client.connect.close" : "common.cancel";

  useEffect(() => {
    // The App's saved exact origin owns permission, including repeat connections.
    // The requesting page still verifies authorized health before using App.
    // The opener closes this page. Finish an explicitly selected startup
    // preference first, and leave a failed save visible for correction.
    if (approvalCurrent && !loading && error?.kind !== "load" && !siteBusy && !approvalError)
      window.opener?.postMessage({ type: "piik-app-approved", site: requestedSite }, requestedSite);
  }, [approvalCurrent, requestedSite, loading, error?.kind, siteBusy, approvalError]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let restoredSettings = false;
    const params = new URLSearchParams(window.location.search);
    const openOwned = params.has("enter");
    const hash = new URLSearchParams(window.location.hash.slice(1));
    const managingSite = !bookmarksOnly && (hash.has("site") || hash.has("recent"));
    let enterOnReady = !managingSite && (openOwned || params.get("start") === "1");
    // Another launcher can acquire or replace a temporary address while this page stays open.
    const watchEvery = 5_000;
    let watched: string | undefined;
    let pollDelay: number | undefined;
    const readState = (watching?: string, reconcileSite = false) => {
      if (stateRead.current && !stateRead.current.signal.aborted) return;
      clearTimeout(timer);
      if (pendingStateChanges.current) {
        timer = setTimeout(() => readState(undefined, reconcileSite), 750);
        return;
      }
      watched = watching;
      const read = stateRead.current = new AbortController();
      void fetch("/api/app-launcher", { cache: "no-store", signal: read.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error();
        return launcherStateSchema.parse(await response.json());
      })
      .then((state) => {
        if (read.signal.aborted) return;
        const address = JSON.stringify(state.invitation ?? null);
        pollDelay = state.starting || state.invitation?.state === "acquiring" ? 750 : state.invitation ? watchEvery : undefined;
        const readAgain = () => {
          if (pollDelay !== undefined) timer = setTimeout(() => void readState(pollDelay === watchEvery ? address : undefined), pollDelay);
        };
        setServerState(state);
        if (reconcileSite) setSiteError(failure => {
          if (!failure) return failure;
          if (failure.startupTarget !== undefined) {
            return failure.startupTarget === (state.startupMode ? "owned" : state.startupSite) ? undefined : failure;
          }
          if (failure.startupEnabled !== undefined) {
            const matches = failure.startupEnabled
              ? failure.site && isStartupSite(failure.site, state.startupSite, startupModeFor(state.startupMode), state.ownedSites)
              : !state.startupSite && !state.startupMode;
            return matches ? undefined : failure;
          }
          return failure.site && state.sites.includes(failure.site) === failure.accessEnabled ? undefined : failure;
        });
        // A repeated invitation can still carry new site settings. Keep local launch feedback during that poll.
        if (reconcileSite || watched === address) return readAgain();
        if (!restoredSettings) {
          openForm(state);
          restoredSettings = true;
        }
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
        if (pollDelay !== undefined) timer = setTimeout(readState, pollDelay);
        if (reconcileSite) return;
        setError({ kind: "load" });
        setLaunching(false);
        setLoading(false);
      }).finally(() => {
        if (stateRead.current !== read) return;
        stateRead.current = null;
        if (read.signal.aborted) {
          clearTimeout(timer);
          if (!reconcileSite || pollDelay !== undefined) timer = setTimeout(readState, 750);
        }
      });
    };
    refreshSiteSettings.current = () => readState(undefined, true);
    void readState();
    // A read asked for is taken whole, also when a watching read is the one under way.
    const refresh = () => { watched = undefined; void readState(); };
    window.addEventListener("focus", refresh);
    return () => {
      refreshSiteSettings.current = null;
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
      lang, theme,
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
    setMode(published?.mode === "local" ? "local" : "link");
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
      startTrigger.current = null;
      await enterOwnedSite(windowNavigation);
      return true;
    } catch {
      setError({ kind: "launch" });
      setLaunching(false);
      return false;
    } finally { finish(); }
  }

  // The form submits its draft; before a first start, one press submits its opening values and a
  // failure opens the form.
  async function launch(event?: FormEvent<HTMLFormElement>): Promise<void> {
    event?.preventDefault();
    if (starting ||
      (mode === "local" && lan !== undefined && !lan.selected)) return;
    const external = mode === "link" && publicEntry.existing;
    const publicOrigin = external ? publicSiteOrigin(publicEntry.origin) : null;
    if (external && !publicOrigin) { setPublicEntryError(true); return; }
    const started = await startSite("launch", {
      mode: external ? "external" : mode,
      ...(external ? { publicOrigin } : {}),
      port: sitePort,
      language: chineseOrEnglish(lang),
      ...(mode === "local" && lan ? { lanAddress: lan.selected } : {}),
    });
    if (!started) setPanel("launch");
  }

  // Reload authoritative address status even when the command reply is lost.
  async function askAddress(action: TemporaryAddressAction): Promise<void> {
    const finish = beginStateChange();
    try {
      const response = await launcherPost(`address/${action}`, {}, AbortSignal.timeout(20_000));
      if (!response.ok) throw new Error("address_request_refused");
      confirmTemporaryAddressAction(action, await response.json());
    } finally {
      finish();
      setReload(value => value + 1);
    }
  }

  async function saveDefaultProfile(update: ProfileUpdate): Promise<void> {
    const finish = beginStateChange();
    setProfileBusy(true);
    try {
      const response = await launcherPost("profile", update);
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        const reason = body && typeof body === "object" && "reason" in body && typeof body.reason === "string" ? body.reason : "";
        throw new Error(reason || "default_profile_save_failed");
      }
      const parsed = z.object({ profile: appDefaultProfileSchema }).parse(body);
      setServerState(previous => previous && { ...previous, defaultProfile: parsed.profile });
    } finally {
      setProfileBusy(false);
      finish();
    }
  }

  // One press starts the site as it last started. The record is the App's, so the App builds that
  // start and this page names nothing. A start that fails returns to the form, where its reason
  // and every remedy are.
  async function reopen(): Promise<void> {
    if (starting) return;
    if (!await startSite("reopen")) setPanel("launch");
  }

  async function changeSite(nextSite: string, setting: "site" | "startup-site" | "website-permissions" = "site", starAfterApproval = false, enabled = true): Promise<boolean> {
    if (siteRequest.current) return false;
    const startupTarget = setting === "startup-site" && panel === "settings" ? nextSite : undefined;
    const errorSite = nextSite || null;
    const finish = beginStateChange();
    setSiteBusy(true);
    setSiteError(undefined);
    const controller = siteRequest.current = new AbortController();
    const cancel = () => controller.abort();
    window.addEventListener("pagehide", cancel, { once: true });
    let reconcileSite = false;
    let savingStartup = setting === "startup-site";
    async function save(setting: "site" | "startup-site" | "website-permissions"): Promise<boolean> {
      savingStartup = setting === "startup-site";
      const payload = startupTarget === "owned"
        ? serverState?.canStartOwned ? { owned: true } : { site: localSite }
        : { site: setting === "startup-site" && !enabled ? "" : nextSite, ...(setting === "site" ? { allowed: enabled } : {}) };
      const response = await launcherPost(setting, payload, controller.signal);
      const result = launcherStateSchema.pick({ sites: true, startupSite: true, startupMode: true, canStartOwned: true, ownedSites: true, localSite: true }).safeParse(await response.json());
      controller.signal.throwIfAborted();
      if (result.success) {
        setServerState(previous => previous && { ...previous, ...result.data, startupMode: result.data.startupMode, localSite: result.data.localSite });
      }
      if (response.status === 409 && result.success) {
        setSiteError({ site: errorSite, startupTarget, key: startupTarget === "owned" ? "client.startup.failed" : "client.connect.changed" });
        return false;
      }
      if (!response.ok || !result.success) throw new Error("Could not save App settings");
      return true;
    }
    try {
      return await save(setting) && (!starAfterApproval || await save("startup-site"));
    } catch {
      if (startupTarget !== undefined) setSiteError({ site: errorSite, key: "client.startup.failed", startupTarget });
      else if (!controller.signal.aborted || savingStartup || starAfterApproval)
        setSiteError({ site: errorSite, key: savingStartup || controller.signal.aborted ? "client.connect.startupSaveFailed" : "client.connect.saveFailed",
          ...(savingStartup || starAfterApproval ? { startupEnabled: enabled } : setting === "site" ? { accessEnabled: enabled } : {}) });
      if (requestedSite === nextSite && !bookmarksOnly) {
        // Losing the reply does not tell us whether the App saved the change.
        setLoading(true);
        setReload(value => value + 1);
      } else if (!controller.signal.aborted && setting !== "website-permissions") {
        reconcileSite = true;
      }
      return false;
    } finally {
      window.removeEventListener("pagehide", cancel);
      siteRequest.current = null;
      finish();
      if (reconcileSite) refreshSiteSettings.current?.();
      setSiteBusy(false);
    }
  }

  async function approveSite(site: string): Promise<void> {
    await changeSite(site, "site", openOnApproval);
  }

  async function manageSite(site: string, setting: "site" | "website-permissions", enabled = true): Promise<void> {
    if (!await changeSite(site, setting, false, enabled)) throw new Error("Could not save App settings");
  }
  const temporaryAddress = serverState?.invitation && <LauncherTemporaryAddress address={serverState.invitation}
    onRetry={() => askAddress("retry")} onReplace={() => askAddress("replace")} onCancel={() => askAddress("cancel")} />;
  const siteManagement = {
    temporaryAddress,
    sites, startupSite, ownedStartup: startupMode, ownedSites, localSite, busy: siteBusy,
    accessError: siteError && siteError.startupTarget === undefined ? { site: siteError.site, message: t(siteError.key) } : undefined,
    onApprove: (site: string) => manageSite(site, "site"),
    onRevoke: (site: string) => manageSite(site, "site", false),
    onResetWebsitePermissions: serverState?.websitePermissionReset ? (site: string) => manageSite(site, "website-permissions") : undefined,
  };

  const errorKey = `client.launch.failure.${error?.reason}`;
  const home = !requestedSite && !bookmarksOnly;
  const systemApprovalWindow = window.piikNativeWindow === "system" && (requestedSite || externalInvitation);
  const homeReady = home && !loading && error?.kind !== "load";
  const roomError = error?.kind === "launch" ? <>
    <Pill icon="alert" tone="bad" label={t("client.launch.error")} alert comic="signal-failed" />
    {isCopyKey(errorKey) && <p className="lr-client-launch-status">{t(errorKey)}</p>}
    <p className="lr-client-launch-status">{t("client.launch.retryHint")}</p>
    <ChannelDiagnosisHelp diagnosis={{ topic: "appStartup" }} />
    {error.detail && <details className="lr-client-launch-technical">
      <DisclosureSummary>{t("client.launch.errorDetails")}</DisclosureSummary>
      <p className="lr-client-launch-detail">{error.detail}</p>
    </details>}
  </> : undefined;
  const profile = {
    name: serverState?.defaultProfile.name ?? "",
    avatar: serverState?.defaultProfile.avatar ?? null,
    ready: serverState !== undefined,
    busy: profileBusy,
    onSave: saveDefaultProfile,
  };
  const header = {
    appVersion: version,
    // The report is offered whether or not the launcher could read its state.
    diagnosticControl: { launcher: true },
  };
  const footer = homeReady && update && <AppReleaseNotice update={update} />;
  return (
    <div className={`lr-app${homeReady ? " lr-launcher-page" : ""}`}>
      {!homeReady && !nativeBookmarkWindow && !systemApprovalWindow && <AppHeader {...header} homeHref="/app"
        appIdentity={<BrandLockup size={30} className="is-compact" suffix={<small>App</small>} />} />}
      <main className={homeReady ? undefined : "lr-client-launch"}>
        {loading ? (
          <PageLoading label={starting ? "client.launch.starting" : "common.loading"} waitingCaption={starting} />
        ) : error?.kind === "load" ? (
          <PageStatus title={t("startup.failed")}>
            <p role="alert">{t("client.launch.loadFailed")}</p>
            <Btn icon="refresh" tone="primary" title="common.refresh" cap="common.refresh" onClick={() => window.location.reload()} />
          </PageStatus>
        ) : bookmarksOnly ? (
          <AppSiteBookmarks windowNavigation={windowNavigation} entryURL={launchURL} closeOnOpen nativeBookmarkWindow={nativeBookmarkWindow}
            appSettings={<LauncherProfileBar profile={profile} onSettings={() => setPanel("settings")} />}
            {...siteManagement} />
        ) : requestedSite ? (
          <section className="lr-client-approval" aria-labelledby="site-approval-title">
            <header className="lr-client-approval-heading">
              {approvalCurrent ? <BrandMark size={48} motion="once" /> : <HintComic kind="hint-client-site" size={190} />}
              <h1 id="site-approval-title">{t(approvalCurrent ? "client.connect.approved" : "client.connect.approveTitle")}</h1>
            </header>
            <div className="lr-client-approval-origin">
              <Glyph name="globe" size={20} />
              <strong>{requestedSite}</strong>
              {approvalCurrent && <Glyph name="check" size={20} className="lr-client-approval-check" />}
            </div>
            <div className="lr-client-approval-body" tabIndex={0}>
              <p>{t(approvalCurrent ? "client.connect.return"
                : "client.sites.appHint")}</p>
              {!validSite && <Pill icon="alert" tone="bad" label={t("client.connect.invalid")} comic="signal-failed" />}
              {approvalError && <p role="alert">{t(approvalCurrent ? "client.connect.startupSaveFailed" : approvalError.key)}</p>}
              {validSite && requestedSite !== localSite && !ownedSites.includes(requestedSite) && <label className="lr-client-approval-startup">
                <input type="checkbox" disabled={siteBusy}
                  checked={approvalCurrent ? openSiteOnStart : openOnApproval}
                  onChange={event => approvalCurrent
                    ? void changeSite(requestedSite, "startup-site", false, event.target.checked)
                    : setOpenOnApproval(event.target.checked)} />
                <Glyph name="play" size={18} />
                <span>{t("client.connect.openOnStart")}</span>
              </label>}
            </div>
            <div className="lr-client-approval-actions">
              {approvalCurrent && approvalError?.startupEnabled !== undefined && <>
                <Btn icon="refresh" title="common.retry" cap="common.retry" busy={siteBusy} disabled={siteBusy}
                  onClick={() => void changeSite(requestedSite, "startup-site", false, approvalError.startupEnabled)} />
                <Btn icon="arrowRight" title="client.connect.continue" cap="client.connect.continue" tone="primary" disabled={siteBusy}
                  onClick={() => setSiteError(undefined)} />
              </>}
              <Btn icon="x" quiet title={approvalExit} cap={approvalExit}
                onClick={() => { if (siteRequest.current) siteRequest.current.abort(); else window.close(); }} />
              {!approvalCurrent && <Btn icon="check" title="client.connect.approve" cap="client.connect.approve" tone="primary"
                busy={siteBusy} disabled={!validSite || siteBusy} onClick={() => void approveSite(requestedSite)} />}
            </div>
          </section>
        ) : <AppSiteBookmarks windowNavigation={windowNavigation} entryURL={launchURL} {...siteManagement} render={navigation => <LauncherWorkspace header={header} directory={navigation.directory}
          addDisabled={navigation.addDisabled} onAddBookmark={navigation.add}
          profile={profile}
          ready={!!target} starting={starting} invitationForm={navigation.invitationForm} footer={footer}
          onSettings={() => setPanel("settings")}
          localSiteAction={target ? <a className="lr-btn is-primary" href="/app?enter=1" onClick={event => { event.preventDefault(); void enterOwnedSite(windowNavigation); }}>
            <Glyph name="arrowRight" size={19} /><span className="lr-cap">{t("client.connect.continue")}</span>
          </a> : <span className="lr-launcher-host-actions">
            <Btn icon="sliders" quiet title="client.launch.change" cap="client.launch.change" disabled={starting} onClick={() => { startTrigger.current = null; setPanel("launch"); }} />
            <Btn icon="arrowRight" tone="primary" title="client.launch.startAgain" cap="client.launch.startAgain" busy={starting} disabled={starting}
              onClick={event => { startTrigger.current = event?.currentTarget ?? null; void (published ? reopen() : launch()); }} />
          </span>}
          published={published?.mode && (published.mode === "external" && published.publicOrigin
            ? t("client.launcher.publishedExternal", { address: new URL(published.publicOrigin).host })
            : t(published.mode === "local" ? "client.launcher.publishedLocal" : "client.launcher.publishedLink"))}
        >
            {panel !== "launch" && roomError}
            {localCertificate && <>
              <LocalConnectionDetails origin={localCertificate.origin} />
              <a href={diagnosisGuide("localAccess", lang)} target="_blank" rel="noopener noreferrer">
                {t("client.launch.localAccessHelp")}
              </a>
            </>}
            {temporaryAddress}
            {serverState?.publicOrigin && <p className="lr-launcher-public-address">
              <span>{t("client.launch.publicAddress")}</span>{" "}
              <a href={serverState.publicOrigin} target="_blank" rel="noopener noreferrer">{serverState.publicOrigin}</a>
            </p>}
        </LauncherWorkspace>} />}
      </main>
      {systemApprovalWindow && <footer className="lr-client-footer"><DiagnosticsButton {...header.diagnosticControl} size="compact" quiet /></footer>}
      {panel === "settings" && serverState && <AppQuitSettings available={serverState.quitPreference !== undefined}
        startup={{
          value: startupMode ? "owned" : startupSite,
          canStartOwned: serverState.canStartOwned ?? !!localSite,
          sites: sites.filter(site => site === startupSite && !startupMode ||
            (site !== localSite && !ownedSites.includes(site) && !isQuickTunnelAddress(siteEntryURL(site)))),
          busy: siteBusy,
          error: siteError?.startupTarget !== undefined ? t(siteError.key) : undefined,
          onChange: value => void changeSite(value, "startup-site"),
        }} onClose={() => { setSiteError(undefined); setPanel(undefined); }} />}
      {homeReady && panel === "launch" && <ChannelSettingsDialog title={t("client.launch.room")} closeDisabled={starting}
        onClose={() => {
          setPanel(undefined);
          if (serverState) openForm(serverState);
          startTrigger.current?.focus({ preventScroll: true });
          startTrigger.current = null;
        }}>
        {starting ? <LoadingStatus label="client.launch.starting" waitingCaption /> : <form id={launchFormId} className="c3-settings-panels lr-client-launch-panel" onSubmit={launch}>
          <SiteStartControls form={launchFormId} mode={mode} onModeChange={setMode} roomError={roomError}
            target={target && "/app?enter=1"} localOrigin={localCertificate?.origin}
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
