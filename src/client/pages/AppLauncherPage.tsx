import { useEffect, useEffectEvent, useId, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { z } from "zod";

import { BrandMark } from "../components/living/BrandMark";
import { HintComic } from "../components/living/hints";
import { PageStatus } from "../components/living/PageStatus";
import { LoadingStatus, PageLoading } from "../components/living/WaitingStatus";
import { AppReleaseNotice } from "../components/living/AppReleaseNotice";
import { AppHeader } from "../components/living/Header";
import { DiagnosticScope, ReportProblemButton } from "../components/living/ReportProblem";
import { launchFailure, LauncherAddress, LauncherOwnAddress, LauncherTunnelAddress, LauncherTemporaryAddress, SiteStartControls, siteActionNotes, PIIK_TUNNEL_SERVER, namedPublicAddress, type PublicEntryDraft } from "../components/living/LauncherForm";
import { LauncherProfileBar, LauncherStart, LauncherWorkspace } from "../components/living/LauncherWorkspace";
import { ChannelInlineConfirm } from "../channel/components/ChannelInlineConfirm";
import { ChannelSettingsDialog, ChannelSettingsError } from "../channel/components/ChannelSettingsDialog";
import { ChannelDiagnosisHelp } from "../components/ChannelDiagnosisHelp";
import { GuideLink } from "../components/GuideLink";
import { Btn } from "../components/living/primitives";
import { hasCopyPreference, useCopy, type CopyKey } from "../ui/copy";
import { chineseOrEnglish } from "../locales/meta";
import { Glyph } from "../ui/icons";
import { currentThemePreference, subscribeTheme } from "../ui/theme";
import { pageMotion } from "../ui/animation";
import { nativeBookmarkWindow } from "../ui/native-window";
import { composeDocumentTitle, usePageTitle } from "../ui/document-title";
import { clientLaunchURL, type AppMode, type ClientLaunchPresentation } from "../lib/app-launch";
import { useReleaseUpdate } from "../lib/use-release-update";
import { useSiteBookmarks } from "../lib/use-site-bookmarks";
import { AppQuitSettings, quitChoiceSchema, type QuitChoice } from "./AppQuitSettings";
import { AppSiteBookmarks } from "./AppSiteBookmarks";
import { isQuickTunnelAddress, openLauncherSite, publicSiteOrigin, siteEntryURL } from "../lib/site-address";
import { launcherPost } from "../lib/launcher-request";
import { debugSample, registerDebugCollector } from "../lib/debug";
import { appDefaultProfileSchema } from "../channel/app-link";
import type { ProfileUpdate } from "../channel/protocol";
import { confirmAddressAction, ownAddressCheckSchema, tunnelAddressSchema, temporaryAddressSchema, type OwnAddressCheck, type TunnelAddress, type LauncherTunnelAction, type TemporaryAddressAction } from "../native/temporary-address";

const knownPublicationModeSchema = z.enum(["local", "link", "external", "tunnel"]);
const launcherStateSchema = z.object({
  sites: z.array(z.string()),
  startupSite: z.string(),
  canStartOwned: z.boolean().optional(),
  ownedSites: z.array(z.string()).default([]),
  localSite: z.string().url().optional(),
  startupMode: z.string().nullish(),
  publicOrigin: z.string().url().optional(),
  // How this device's site was published when it last started. The App owns the record; this form opens from it.
  publication: z.object({ mode: z.string().min(1).transform(mode => knownPublicationModeSchema.safeParse(mode).data),
    publicOrigin: z.string().url().optional(), tunnelServer: z.string().url().optional(), lanAddress: z.string().optional() }).optional(),
  // Apps before 3.2 report a running target without a launch ID. Only an ID authorizes stop or restart.
  target: z.string().optional(),
  launchId: z.string().optional(),
  localCertificate: z.object({ origin: z.string().url() }).optional(),
  // The temporary public address of a running site: on its way, there, or gone, said by the App.
  invitation: temporaryAddressSchema,
  // The address a tunnel node keeps for the channel, there while the site last started has one.
  tunnel: tunnelAddressSchema.optional(),
  starting: z.boolean().optional(),
  reason: z.string().optional(),
  detail: z.string().optional(),
  failedPort: z.number().int().min(1).max(65535).optional(),
  revision: z.string(),
  version: z.string().default("development"),
  packageTarget: z.string().optional(),
  controlPort: z.number().int().optional(),
  sitePort: z.number().int().min(1).max(65535),
  siteAddress: z.string().url(),
  windowNavigation: z.boolean().default(false),
  websitePermissionReset: z.boolean().default(false),
  quitPreference: z.string().min(1).optional(),
  quitBackgroundSupported: z.boolean().default(false),
  defaultProfile: appDefaultProfileSchema.default({ name: "", avatar: null }),
  lan: z.object({
    addresses: z.array(z.object({ address: z.string(), name: z.string() })),
    selected: z.string(),
  }).optional(),
});
/** The App takes an address request and answers at once; what became of it is read from its state. */
const ADDRESS_REQUEST_MS = 20_000;
type LauncherState = z.infer<typeof launcherStateSchema>;
const launcherResultSchema = z.object({ target: z.string().url() });
const launcherErrorSchema = z.object({ reason: z.string().optional(), detail: z.string().optional() });

/** A failure this page met with its own command. The App's record of a failed start comes with its state. */
interface LaunchError {
  reason?: string; detail?: string; failedPort?: number;
  /** The channel runs, and its page could not be opened. */
  entry?: true;
  /** The launch a restart was to replace, and whether the App never answered. */
  replaces?: string; unconfirmed?: true;
}
/** `startupTarget` or `accessEnabled` is what the App was asked to save. */
interface SiteError { site: string | null; key: CopyKey; startupTarget?: string; accessEnabled?: boolean }

/** What is left of a failure once the App has said how things are. */
function remainingLaunchError(failure: LaunchError, state: LauncherState): LaunchError | undefined {
  if (failure.entry) return state.launchId || state.target ? failure : undefined;
  // It asks the person to close the form, which drops it.
  if (failure.reason === "launch_changed") return failure;
  const replaced = state.launchId !== undefined && state.launchId !== failure.replaces;
  if (failure.unconfirmed) return state.detail ? undefined : replaced ? { reason: "launch_changed" } : failure;
  return state.starting || replaced || (!failure.replaces && state.target) ? undefined : failure;
}
function remainingSiteError(failure: SiteError, state: LauncherState): SiteError | undefined {
  const saved = failure.startupTarget !== undefined
    ? failure.startupTarget === startupOf(state)
    : failure.site !== null && state.sites.includes(failure.site) === failure.accessEnabled;
  return saved ? undefined : failure;
}

/** How soon the App's state is worth another read, in milliseconds. */
function nextReadDelay({ starting, invitation, tunnel }: LauncherState, approval: boolean): number | undefined {
  // Approval tracks the local site during launch, but never shows a public address changing.
  const changingAddress = invitation?.state === "acquiring" || tunnel?.state === "connecting" || tunnel?.state === "retiring";
  if (starting || (!approval && changingAddress)) return 750;
  // Another launcher can acquire or replace a temporary address while this page stays open.
  return invitation || tunnel ? 5_000 : undefined;
}

/** What the App opens when it starts: the launcher (""), its own channel ("owned"), or the address of another. */
function startupOf({ startupMode, startupSite }: Pick<LauncherState, "startupMode" | "startupSite">): string {
  return startupMode ? "owned" : startupSite;
}

export function AppLauncherPage() {
  const { lang, t } = useCopy();
  // Rendered entry URLs follow theme changes before any browser link action.
  useSyncExternalStore(subscribeTheme, currentThemePreference);
  const [loadFailed, setLoadFailed] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [restart, setRestart] = useState<string>();
  const [stop, setStop] = useState<{ id: string; busy: boolean }>();
  const [mode, setMode] = useState<AppMode>("link");
  const [serverState, setServerState] = useState<LauncherState>();
  const loading = !serverState && !loadFailed;
  const { sites = [], ownedSites = [], localSite, launchId, localCertificate,
    controlPort, windowNavigation = false } = serverState ?? {};
  const stopping = stop?.busy === true;
  const startup = serverState ? startupOf(serverState) : "";
  const published = serverState?.publication;
  const [launchError, setLaunchError] = useState<LaunchError>();
  const starting = !loadFailed && (launching || serverState?.starting === true);
  const error = starting ? undefined : launchError ?? (serverState?.detail ? serverState : undefined);
  // The channel is ready and the launcher is showing it, just before it opens.
  const [shown, setShown] = useState(false);
  const legacyRunning = !launchId && !!serverState?.target;
  const stage = launching && shown ? "done" : starting ? "starting" : launchId || legacyRunning ? "ready" : "off";
  // The running channel's page is on its way here. A second request would only replace the first.
  const [entering, setEntering] = useState(false);
  const entryRequest = useRef<AbortController | null>(null);
  const [lanAddress, setLanAddress] = useState<string>();
  const available = serverState?.lan;
  const lan = available && { ...available,
    selected: lanAddress && available.addresses.some(entry => entry.address === lanAddress) ? lanAddress : available.selected };
  const [portDraft, setPortDraft] = useState<number>();
  const sitePort = portDraft ?? serverState?.sitePort;
  const [publicEntry, setPublicEntry] = useState<PublicEntryDraft>({ source: "automatic", provider: "tunnel", origin: "", tunnelServer: PIIK_TUNNEL_SERVER });
  const [publicEntryError, setPublicEntryError] = useState(false);
  const named = mode === "link" ? namedPublicAddress(publicEntry) : undefined;
  // A temporary address changes with every start, and its own note says so. A tunnel that gave no address has none to change.
  const moves = !!published?.mode && published.mode !== "link" && (published.mode !== "tunnel" || !!serverState?.tunnel?.url)
    && (published.mode === "local"
    ? mode !== "local" || sitePort !== serverState?.sitePort || lan?.selected !== (published.lanAddress ?? available?.selected)
    : named === undefined || publicSiteOrigin(named) !== publicSiteOrigin((published.mode === "external" ? published.publicOrigin : published.tunnelServer) ?? PIIK_TUNNEL_SERVER)
      || (publicEntry.source === "existing") !== (published.mode === "external"));
  const notes = siteActionNotes(serverState?.invitation, moves);
  const localAddress = serverState && (() => {
    const address = new URL(serverState.siteAddress);
    address.port = String(sitePort);
    return address.origin;
  })();
  const build = serverState;
  // The launcher reports the running App's build, falling back to the page only before the App responds.
  const reportScope = { launcher: true, build: build && { version: build.version, revision: build.revision } };
  const version = build?.version === "development" && /^[a-f0-9]{40}$/i.test(build.revision)
    ? `${build.version} (${build.revision.slice(0, 7)})` : build?.version;
  const [externalInvitation] = useState(() => new URLSearchParams(location.hash.slice(1)).has("open"));
  const [bookmarksOnly] = useState(() => new URLSearchParams(location.search).has("bookmarks") || externalInvitation);
  usePageTitle(composeDocumentTitle(bookmarksOnly ? t("client.sites.title") : null));
  const { update } = useReleaseUpdate(bookmarksOnly ? undefined : build);
  const [siteBusy, setSiteBusy] = useState(false);
  const [profileBusy, setProfileBusy] = useState(false);
  const [profileRequested, setProfileRequested] = useState(false);
  const siteRequest = useRef<AbortController | null>(null);
  const [siteError, setSiteError] = useState<SiteError>();
  const [quitBusy, setQuitBusy] = useState(false);
  const [quitFailed, setQuitFailed] = useState<QuitChoice>();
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
  const nextRead = useRef<ReturnType<typeof setTimeout>>(undefined);
  const pendingStateChanges = useRef(0);
  const collectLauncher = useEffectEvent(() => debugSample("launcher", "app-snapshot", () => ({
    hasAppState: serverState !== undefined,
    version: serverState?.version,
    revision: serverState?.revision,
    packageTarget: serverState?.packageTarget,
    controlPort: serverState?.controlPort,
    sitePort: serverState?.sitePort,
    windowNavigation: serverState?.windowNavigation,
    tunnel: serverState?.tunnel?.state,
    loading, launching, starting,
    readPending: Boolean(stateRead.current && !stateRead.current.signal.aborted),
    pendingStateChanges: pendingStateChanges.current,
    errorKind: loadFailed ? "load" : error && "launch",
    siteError: siteError?.key,
  })));
  useEffect(() => registerDebugCollector("launcher-app", collectLauncher), []);
  const requestedSite = new URLSearchParams(window.location.search).get("site");
  const approvingSite = !bookmarksOnly && !!requestedSite;
  const validSite = requestedSite && (() => {
    try {
      const url = new URL(requestedSite);
      return ["http:", "https:"].includes(url.protocol) && url.origin === requestedSite;
    } catch { return false; }
  })();
  const approvalCurrent = validSite && (localSite === requestedSite || sites.includes(requestedSite));
  const approvalError = !approvalCurrent && siteError?.site === requestedSite ? siteError : undefined;
  const approvalExit = approvalCurrent ? "client.connect.close" : "common.cancel";

  useEffect(() => {
    // The App's saved exact origin owns permission, including repeat connections.
    // The requesting page still verifies authorized health before using App.
    // The opener closes this page.
    if (approvalCurrent) window.opener?.postMessage({ type: "piik-app-approved", site: requestedSite }, requestedSite);
  }, [approvalCurrent, requestedSite]);

  /** `?start=1` and `?enter=1` ask for the channel once it is ready. A link to one address's settings does not. */
  function entryAsked(state: LauncherState): boolean {
    const params = new URLSearchParams(location.search), hash = new URLSearchParams(location.hash.slice(1));
    if (!bookmarksOnly && (hash.has("site") || hash.has("recent"))) return false;
    // An external startup address is opened by the launcher's site navigation.
    return params.has("enter") || params.get("start") === "1" && ["", "owned"].includes(startupOf(state));
  }

  /** The instruction is used once. A later read, Back or a reload shows the launcher. */
  function dropEntry(): void {
    const url = new URL(location.href);
    url.searchParams.delete("start");
    url.searchParams.delete("enter");
    history.replaceState(history.state, "", url);
  }

  /** Takes the App's state as it is now, and asks again while that is about to change. */
  async function readState(afterCommand = false): Promise<void> {
    if (pendingStateChanges.current || (stateRead.current && !stateRead.current.signal.aborted)) return;
    clearTimeout(nextRead.current);
    const read = stateRead.current = new AbortController();
    const state = await fetch("/api/app-launcher", { cache: "no-store", signal: read.signal })
      .then(async response => response.ok ? launcherStateSchema.parse(await response.json()) : undefined)
      .catch(() => undefined);
    if (read.signal.aborted) return;
    stateRead.current = null;
    const known = state ?? serverState, delay = known && nextReadDelay(known, approvingSite);
    if (delay !== undefined) nextRead.current = setTimeout(readAgain, delay);
    setLaunching(false);
    setEntering(false);
    // A stop has taken effect once its launch is gone, even if the reply was lost.
    setStop(previous => previous && (!state || previous.id === state.launchId) ? { ...previous, busy: false } : undefined);
    if (!state) {
      // A command's own result stays on screen. Any other read says that the App is out of reach.
      if (!afterCommand) setLoadFailed(true);
      return;
    }
    setLoadFailed(false);
    if (!serverState) openForm(state);
    setServerState(state);
    setLaunchError(previous => previous && remainingLaunchError(previous, state));
    setSiteError(previous => previous && remainingSiteError(previous, state));
    setQuitFailed(previous => previous === state.quitPreference ? undefined : previous);
    const running = state.launchId || state.target;
    if (!(running || state.detail) || !entryAsked(state)) return;
    dropEntry();
    if (running) void enterOwnedSite(state.windowNavigation, state.controlPort);
    // Give a failed automatic start the same editable retry as a manual start.
    else setPanel(current => current ?? "launch");
  }
  const readAgain = useEffectEvent(() => void readState());

  useEffect(() => {
    // Back can return to this very page, kept from the moment the channel took its place. A read under way then says
    // nothing about now.
    const restored = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      entryRequest.current?.abort();
      entryRequest.current = null;
      setEntering(false);
      stateRead.current?.abort();
      readAgain();
    };
    readAgain();
    window.addEventListener("focus", readAgain);
    window.addEventListener("pageshow", restored);
    return () => {
      entryRequest.current?.abort();
      entryRequest.current = null;
      stateRead.current?.abort();
      clearTimeout(nextRead.current);
      window.removeEventListener("focus", readAgain);
      window.removeEventListener("pageshow", restored);
    };
  }, []);

  /** Holds reads back for one command. Its end reads what came of it, unless the channel's page is taking this one's place. */
  function beginStateChange(): (leaving?: boolean) => void {
    pendingStateChanges.current++;
    stateRead.current?.abort();
    clearTimeout(nextRead.current);
    return (leaving = false) => {
      pendingStateChanges.current--;
      if (!leaving) void readState(true);
    };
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

  /** Resolves to whether the channel's page is on the way to this one's place. */
  async function enterOwnedSite(integrated: boolean, port = controlPort): Promise<boolean> {
    const request = entryRequest.current = new AbortController();
    const finish = beginStateChange();
    setLaunchError(undefined);
    setEntering(true);
    let arriving = false;
    try {
      const response = await launcherPost("owner-entry", {}, request.signal);
      if (!response.ok) throw new Error("site_unavailable");
      const { target } = launcherResultSchema.parse(await response.json());
      request.signal.throwIfAborted();
      const url = launchURL(target, port);
      if (integrated) arriving = await openLauncherSite(url, request.signal);
      else { window.location.replace(url); arriving = true; }
    } catch {
      if (!request.signal.aborted) {
        setLaunchError({ entry: true });
        setLaunching(false);
      }
    } finally {
      if (entryRequest.current === request) {
        entryRequest.current = null;
        setEntering(arriving);
      }
      finish(arriving);
    }
    return arriving;
  }

  /** The form as the App's record of the last start has it. A draft lives only while the form is open. */
  function openForm(state: LauncherState): void {
    const published = state.publication;
    setLanAddress(published?.lanAddress);
    setMode(published?.mode === "local" ? "local" : "link");
    // The App resolves saved provider choices for both this form and unattended startup.
    setPublicEntry({ source: published?.mode === "external" ? "existing" : "automatic", provider: published?.mode === "link" ? "temporary" : "tunnel",
      origin: published?.publicOrigin ?? "", tunnelServer: published?.tunnelServer ?? PIIK_TUNNEL_SERVER });
    setPublicEntryError(false);
    setPortDraft(undefined);
  }

  /** Asks the App for a start and enters the site. The App owns the start; this waits for its answer. */
  async function startSite(path: "launch" | "reopen" | "restart", request?: object): Promise<boolean> {
    const finish = beginStateChange(), pressed = performance.now();
    const replaces = path === "restart" ? launchId : undefined;
    let leaving = false;
    dropEntry();
    setLaunching(true);
    setShown(false);
    setLaunchError(undefined);
    try {
      const response = await launcherPost(path, request);
      // Another start is under way. The App's state shows it.
      if (response.status === 409 && !replaces) return true;
      if (!response.ok) {
        const failure = launcherErrorSchema.safeParse(await response.json().catch(() => null));
        setLaunchError({ ...(failure.success ? failure.data : {}), failedPort: sitePort, replaces });
        setLaunching(false);
        return false;
      }
      startTrigger.current = null;
      // The press set off the launcher's drawing. The channel opens once that is finished and has said it is ready.
      await pageMotion("launch-draw", pressed);
      setShown(true);
      await pageMotion("launch-show");
      // Another window may take the navigation. This launcher then stays interactive.
      leaving = await enterOwnedSite(windowNavigation);
      return true;
    } catch {
      setLaunchError(replaces ? { replaces, unconfirmed: true } : {});
      setLaunching(false);
      return false;
    } finally { finish(leaving); }
  }

  // The form submits its draft and gives the launcher back, which shows the start; before a first start, one press
  // submits its opening values. A failure opens the form.
  async function launch(event?: FormEvent<HTMLFormElement>, confirmed?: string): Promise<void> {
    event?.preventDefault();
    if (starting || stopping || legacyRunning || (confirmed && confirmed !== launchId) ||
      (mode === "local" && lan !== undefined && !lan.selected)) return;
    const origin = named === undefined ? null : publicSiteOrigin(named);
    if (named !== undefined && !origin) { setPublicEntryError(true); return; }
    if (launchId && !confirmed) {
      setRestart(launchId);
      return;
    }
    const request = {
      ...(named === undefined ? { mode } : publicEntry.source === "existing" ? { mode: "external", publicOrigin: origin }
        : { mode: "tunnel", tunnelServer: origin }),
      port: sitePort,
      language: chineseOrEnglish(lang),
      ...(mode === "local" && lan ? { lanAddress: lan.selected } : {}),
    };
    setPanel(undefined);
    if (confirmed) {
      setRestart(undefined);
      setStop(undefined);
    }
    if (!await (confirmed ? startSite("restart", { launchId: confirmed, request }) : startSite("launch", request))) setPanel("launch");
  }

  async function stopSite(id: string): Promise<void> {
    const finish = beginStateChange();
    setStop({ id, busy: true });
    setLaunchError(undefined);
    try {
      await launcherPost("stop", { launchId: id });
    } catch {
      // The App may have stopped before the reply arrived. Read its state before offering another action.
    } finally { finish(); }
  }

  async function askAddress(action: TemporaryAddressAction): Promise<void> {
    const finish = beginStateChange();
    try {
      const response = await launcherPost(`address/${action}`, { launchId }, AbortSignal.timeout(ADDRESS_REQUEST_MS));
      if (!response.ok) throw new Error("address_request_refused");
      confirmAddressAction(await response.json());
    } finally { finish(); }
  }

  /** Whether the running channel's own address opens from this device. A refusal means that the channel or the App has
   *  changed, which its state says. */
  async function checkOwnAddress(signal: AbortSignal): Promise<OwnAddressCheck> {
    try {
      const response = await launcherPost("address/check", { launchId }, signal);
      // A focus read already in flight can still describe the launch the App just refused.
      if (response.status === 409 && !signal.aborted) stateRead.current?.abort();
      if (!response.ok) throw new Error("address_request_refused");
      return ownAddressCheckSchema.parse(await response.json());
    } catch (error) {
      if (!signal.aborted) void readState();
      throw error;
    }
  }

  // The App takes the request and says what came of it in its state. Reading that again follows the node until it
  // settles, and settles a lost answer. A request names the node and the address it was made for, so the App refuses
  // it once another window has changed them.
  async function askTunnel(tunnel: TunnelAddress, action: LauncherTunnelAction, tunnelJoinKey?: string): Promise<void> {
    const finish = beginStateChange();
    try {
      const response = await launcherPost("tunnel", { action, tunnelServer: tunnel.server, ...(tunnel.url ? { url: tunnel.url } : {}),
        ...(tunnelJoinKey ? { tunnelJoinKey } : {}) }, AbortSignal.timeout(ADDRESS_REQUEST_MS));
      if (!response.ok) throw new Error("tunnel_request_refused");
    } finally { finish(); }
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

  async function saveQuitChoice(choice: QuitChoice): Promise<void> {
    const finish = beginStateChange();
    setQuitBusy(true);
    setQuitFailed(undefined);
    try {
      const response = await launcherPost("quit-preference", choice);
      if (!response.ok) throw new Error();
      const quitPreference = quitChoiceSchema.parse(await response.json());
      setServerState(previous => previous && { ...previous, quitPreference });
    } catch { setQuitFailed(choice); }
    finally { setQuitBusy(false); finish(); }
  }

  /** The App's own quit dialog can change a choice while the launcher stays open, so the sheet asks for the current one. */
  function openSettings(): void {
    setPanel("settings");
    void readState();
  }

  // One press starts the site as it last started. The record is the App's, so the App builds that
  // start and this page names nothing. A start that fails returns to the form, where its reason
  // and every remedy are.
  async function reopen(): Promise<void> {
    if (starting) return;
    if (!await startSite("reopen")) setPanel("launch");
  }

  async function changeSite(nextSite: string, setting: "site" | "startup-site" | "website-permissions" = "site", enabled = true): Promise<boolean> {
    if (siteRequest.current) return false;
    const startupTarget = setting === "startup-site" ? nextSite : undefined;
    const errorSite = nextSite || null;
    const finish = beginStateChange();
    setSiteBusy(true);
    setSiteError(undefined);
    const controller = siteRequest.current = new AbortController();
    const cancel = () => controller.abort();
    window.addEventListener("pagehide", cancel, { once: true });
    try {
      const payload = startupTarget === "owned"
        ? serverState?.canStartOwned === undefined ? { site: localSite } : { owned: true }
        : { site: nextSite, ...(setting === "site" ? { allowed: enabled } : {}) };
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
    } catch {
      if (startupTarget !== undefined) setSiteError({ site: errorSite, key: "client.startup.failed", startupTarget });
      else if (!controller.signal.aborted)
        setSiteError({ site: errorSite, key: "client.connect.saveFailed", ...(setting === "site" ? { accessEnabled: enabled } : {}) });
      return false;
    } finally {
      window.removeEventListener("pagehide", cancel);
      siteRequest.current = null;
      finish();
      setSiteBusy(false);
    }
  }

  async function manageSite(site: string, setting: "site" | "website-permissions", enabled = true): Promise<void> {
    if (!await changeSite(site, setting, enabled)) throw new Error("Could not save App settings");
  }
  // The channel's public addresses: the temporary one, and the one a tunnel node keeps. The node is asked again, or for
  // another address, only while the channel runs through it.
  const tunnel = serverState?.tunnel;
  const publicAddress = serverState && (serverState.invitation || tunnel) && <>
    {serverState.invitation && <LauncherTemporaryAddress address={serverState.invitation}
      onRetry={() => askAddress("retry")} onReplace={() => askAddress("replace")} onCancel={() => askAddress("cancel")} />}
    {tunnel && <LauncherTunnelAddress key={launchId} tunnel={tunnel} onRetire={() => askTunnel(tunnel, "retire")}
      {...launchId && published?.mode === "tunnel" ? {
        onRetry: (joinKey?: string) => askTunnel(tunnel, "retry", joinKey), onRenew: () => askTunnel(tunnel, "renew"),
        onReplace: () => askTunnel(tunnel, "replace"),
      } : {}} />}
  </>;
  const siteManagement = {
    publicAddress,
    sites, startup, ownedSites, localSite, busy: siteBusy,
    accessError: siteError && siteError.startupTarget === undefined ? { site: siteError.site, message: t(siteError.key) } : undefined,
    onApprove: (site: string) => manageSite(site, "site"),
    onRevoke: (site: string) => manageSite(site, "site", false),
    onResetWebsitePermissions: serverState?.websitePermissionReset ? (site: string) => manageSite(site, "website-permissions") : undefined,
  };

  const saved = useSiteBookmarks(!requestedSite && !loading && !loadFailed);
  const home = !requestedSite && !bookmarksOnly;
  const systemApprovalWindow = window.piikNativeWindow === "system" && (requestedSite || externalInvitation);
  const homeReady = home && !loading && !loadFailed;
  // Reopening a dismissed draft restores the saved port. An error for the discarded value belongs to that value alone.
  const portError = error?.reason === "local-port";
  const portFailed = portError && (error.failedPort === undefined || error.failedPort === sitePort);
  const failure = launchId && stop?.id === launchId && !stopping
    ? { code: "stop", message: "client.launch.stopFailed" as const, diagnosis: null, connectionHelp: false }
    : error && (!portError || portFailed) ? launchFailure(error.reason, error.detail) : null;
  const profile = {
    name: serverState?.defaultProfile.name ?? "",
    avatar: serverState?.defaultProfile.avatar ?? null,
    ready: serverState !== undefined,
    busy: profileBusy,
    onSave: saveDefaultProfile,
    editRequested: profileRequested,
    onEditRequestHandled: () => setProfileRequested(false),
  };
  const header = { appVersion: version };
  const footer = homeReady && update && <AppReleaseNotice update={update} />;
  return (
    <DiagnosticScope value={reportScope}><div className={`lr-app${homeReady ? " lr-launcher-page" : ""}`}>
      {!homeReady && !nativeBookmarkWindow && !systemApprovalWindow && <AppHeader {...header} />}
      <main className={homeReady ? undefined : "lr-client-launch"}>
        {loading ? (
          <PageLoading label="common.loading" />
        ) : loadFailed ? (
          <PageStatus title={t("startup.failed")} help={<ChannelDiagnosisHelp diagnosis={{ topic: "appStartup" }} report />}>
            <p role="alert">{t("client.launch.loadFailed")}</p>
            <Btn icon="refresh" tone="primary" title="common.refresh" cap="common.refresh" onClick={() => window.location.reload()} />
          </PageStatus>
        ) : bookmarksOnly ? (
          <AppSiteBookmarks saved={saved} windowNavigation={windowNavigation} entryURL={launchURL} closeOnOpen nativeBookmarkWindow={nativeBookmarkWindow}
            appSettings={<LauncherProfileBar profile={profile} onSettings={openSettings} />}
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
              {!validSite && <p className="c3-settings-error" role="alert">{t("client.connect.invalid")}</p>}
              {approvalError && <p className="c3-settings-error" role="alert">{t(approvalError.key)}</p>}
            </div>
            <div className="lr-client-approval-actions">
              <Btn icon="x" quiet title={approvalExit} cap={approvalExit}
                onClick={() => { if (siteRequest.current) siteRequest.current.abort(); else window.close(); }} />
              {!approvalCurrent && <Btn icon="check" title="client.connect.approve" cap="client.connect.approve" tone="primary"
                busy={siteBusy} disabled={!validSite || siteBusy} onClick={() => void changeSite(requestedSite)} />}
            </div>
          </section>
        ) : <AppSiteBookmarks saved={saved} windowNavigation={windowNavigation} entryURL={launchURL} {...siteManagement} onManagementClosed={() => setSiteError(undefined)} render={navigation => <LauncherWorkspace header={header} directory={navigation.directory} visited={navigation.visited}
          addDisabled={navigation.addDisabled} onAddBookmark={navigation.add}
          profile={profile}
          stage={stage} invitationForm={navigation.invitationForm} opening={navigation.opening} footer={footer}
          onSettings={openSettings}
          siteActions={<>
            {!legacyRunning && <Btn icon="settings" quiet title="client.launch.change" cap="client.launch.change" disabled={starting || stopping}
              onClick={event => {
                startTrigger.current = event?.currentTarget ?? null;
                if (serverState) openForm(serverState);
                setPanel("launch");
              }} />}
            {launchId && <ChannelInlineConfirm key={launchId} icon="stop" quiet label={t("client.launch.stop")}
              question={t(notes.stop)} disabled={starting} busy={stopping} onConfirm={() => void stopSite(launchId)} />}
          </>}
          startAction={stage === "ready" ? <a className="lr-btn is-primary" href={stopping ? undefined : "/app?enter=1"}
              aria-disabled={stopping || entering || undefined} aria-busy={entering || undefined}
              onClick={event => { event.preventDefault(); if (!stopping && !entering) void enterOwnedSite(windowNavigation); }}>
              <Glyph name={entering ? "loader" : "arrowRight"} size={19} className={entering ? "lr-spin" : undefined} /><span className="lr-cap">{t("client.connect.continue")}</span>
            </a> : <LauncherStart stage={stage} onStart={button => { startTrigger.current = button; void (published ? reopen() : launch()); }} />}
          published={published?.mode && (published.mode === "external" && published.publicOrigin
            ? t("client.launcher.publishedExternal", { address: new URL(published.publicOrigin).host })
            : published.mode === "tunnel" && published.tunnelServer
            ? t("client.launcher.publishedTunnel", { address: new URL(published.tunnelServer).host })
            : published.mode === "local" ? t("client.launcher.publishedLocal")
            : published.mode === "link" ? t("client.launcher.publishedLink") : undefined)}
        >
            {panel !== "launch" && <ChannelSettingsError error={failure} />}
            {/* The address in use comes first. A fixed address that is not in use now follows it. */}
            {localCertificate && <LauncherAddress address={localCertificate.origin}><GuideLink topic="localAccess" /></LauncherAddress>}
            {/* Auto-start can report the saved public origin even while the channel is stopped. */}
            {serverState?.publicOrigin && (launchId
              ? <LauncherOwnAddress key={`${launchId} ${serverState.publicOrigin}`} address={serverState.publicOrigin} onCheck={checkOwnAddress} />
              : legacyRunning && <LauncherAddress address={serverState.publicOrigin} />)}
            {publicAddress}
        </LauncherWorkspace>} />}
      </main>
      {systemApprovalWindow && <footer className="lr-client-footer"><ReportProblemButton size="compact" quiet /></footer>}
      {/* The sheet names addresses by their bookmarks, so it opens with them. */}
      {panel === "settings" && serverState && (saved.bookmarks || saved.loadError) && <AppQuitSettings bookmarks={saved.bookmarks}
        profile={profile} onEditProfile={() => setProfileRequested(true)}
        startup={{
          value: startup,
          canStartOwned: serverState.canStartOwned ?? !!localSite,
          sites: sites.filter(site => site === startup ||
            (site !== localSite && !ownedSites.includes(site) && !isQuickTunnelAddress(siteEntryURL(site)))),
          busy: siteBusy,
          error: siteError?.startupTarget !== undefined ? t(siteError.key) : undefined,
          onChange: value => void changeSite(value, "startup-site"),
        }}
        quit={serverState.quitPreference === undefined ? undefined : {
          value: quitChoiceSchema.safeParse(serverState.quitPreference).data,
          background: serverState.quitBackgroundSupported,
          busy: quitBusy,
          error: quitFailed && t("client.connect.saveFailed"),
          onChange: choice => void saveQuitChoice(choice),
        }}
        access={{ sites, busy: siteBusy, error: siteManagement.accessError?.message, onRevoke: site => void changeSite(site, "site", false) }}
        onClose={() => { setSiteError(undefined); setQuitFailed(undefined); setPanel(undefined); }} />}
      {homeReady && panel === "launch" && <ChannelSettingsDialog title={t("client.launch.change")} closeDisabled={starting}
        error={portFailed ? null : failure}
        onClose={() => {
          setPanel(undefined);
          setRestart(undefined);
          if (!launchError?.entry && (launchId || launchError?.reason === "launch_changed")) setLaunchError(undefined);
          if (serverState) openForm(serverState);
          startTrigger.current?.focus({ preventScroll: true });
          startTrigger.current = null;
        }}>
        {starting ? <LoadingStatus label="client.launch.starting" waitingCaption /> : <form id={launchFormId} className="c3-settings-panels lr-client-launch-panel"
          onInput={() => setRestart(undefined)} onChange={() => setRestart(undefined)} onSubmit={launch}>
          <SiteStartControls form={launchFormId} mode={mode} onModeChange={next => { setRestart(undefined); setMode(next); }} retry={failure !== null}
            restart={launchId ? {
              note: notes.restart,
              confirming: restart === launchId, cancel: () => setRestart(undefined), confirm: () => void launch(undefined, launchId),
            } : undefined}
            port={sitePort === undefined ? undefined : { value: sitePort, saved: serverState?.sitePort,
              failed: portFailed, onChange: setPortDraft }}
            publicEntry={localAddress ? { ...publicEntry, localAddress,
              error: publicEntryError ? t("client.launch.invalidPublicAddress") : undefined,
              onChange: value => { setPublicEntry(value); setPublicEntryError(false); } } : undefined}
            lan={lan && { ...lan, onChange: setLanAddress }} />
        </form>}
      </ChannelSettingsDialog>}
    </div></DiagnosticScope>
  );
}
