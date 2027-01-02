import { useEffect, useLayoutEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { activateClient, clientLaunchURL, isClientActivated, watchClientActivation } from "../../lib/app-launch";
import { useCopy } from "../../ui/copy";
import { useLongWait } from "../../ui/long-wait";
import { Glyph } from "../../ui/icons";
import { AppIcon, BrandMark } from "./BrandMark";
import { Btn } from "./primitives";
import { Tooltip } from "./Tooltip";
import { Comic } from "./Comic";
import { LoadingStatus } from "./WaitingStatus";
import { useAnchoredPopover } from "./use-anchored-popover";
import { androidAppIntent, hasAndroidPickerHandoff } from "../../native/activation";
import type { AppDiscovery, DiscoveredApp } from "../../native/discovery";
import type { AppReleaseIdentity } from "../../lib/release-update";
import { chineseOrEnglish } from "../../locales/meta";
import { useReleaseUpdate } from "../../lib/use-release-update";
import { AppReleaseNotice } from "./AppReleaseNotice";
import { OpenInClient, type AppNavigationIssue } from "./OpenInClient";
import { currentTheme, subscribeTheme } from "../../ui/theme";
import type {} from "../../ui/native-window";
import { diagnoseChannelFact, isAppConnectionIssue, isAppHandshakeIssue, type AppConnectionState } from "../../ui/diagnosis";
import { ChannelDiagnosisHelp } from "../ChannelDiagnosisHelp";

// A suggestion only. Do not gate discovery or the browser experience on platform detection.
export function canSuggestApp() {
  if (typeof window === "undefined" || window.piikNativeWindow || hasAndroidPickerHandoff() || typeof navigator === "undefined") return false;
  const { userAgent, maxTouchPoints } = navigator;
  return /Windows NT|Android|Linux/.test(userAgent) || /Macintosh/.test(userAgent) && !(maxTouchPoints > 1);
}

interface AppConnectionProps<Health extends DiscoveredApp> {
  onConnected?: (health: Health, signal: AbortSignal) => void | Promise<void>;
  discovery: AppDiscovery<Health>;
  /** Native features are available for the owning session. */
  connected?: boolean;
  controlConnected?: boolean;
  connectedPort?: number;
  /** The owning Site must be admitted before App control can start. */
  available?: boolean;
  targetURL?: string;
  wakeURL?: string | null;
}

interface ConnectionAttempt {
  port?: number;
  controller: AbortController;
  popup: Window | null;
  automatic: boolean;
  passiveDiscovery: boolean;
  open?: () => void;
  recheck?: () => void;
  cancel?: () => void;
}

export function AppConnectionButton<Health extends DiscoveredApp>({ onConnected, discovery, connected, controlConnected, connectedPort, available = true, targetURL, wakeURL: launchTarget }: AppConnectionProps<Health>) {
  const { lang, t } = useCopy();
  const theme = useSyncExternalStore(subscribeTheme, currentTheme, currentTheme);
  const [attemptState, setState] = useState<AppConnectionState>("idle");
  const hasControl = controlConnected ?? connected;
  // The App answers here and has lost the channel. It joins that again by itself, which no press in this page hastens.
  const rejoining = !!hasControl && !connected;
  const cutOff = useLongWait(useMemo(() => rejoining ? performance.now() : undefined, [rejoining, connectedPort]));
  const state = connected ? "ready" : cutOff ? "app_channel_unreachable" : hasControl ? "busy"
    : connected === false && attemptState === "ready" ? "idle" : attemptState;
  const wakeURL = launchTarget === undefined ? androidAppIntent("piik://app") : launchTarget;
  const [helpOpen, setHelpOpen] = useState(false);
  const helpId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const help = useRef<HTMLDivElement>(null);
  const helpRef = useAnchoredPopover(trigger, help, { phoneSheet: true });
  const pending = useRef<ConnectionAttempt | null>(null);
  const healthCheck = useRef<AbortController | null>(null);
  const automaticSuppressed = useRef(false);
  const verifiedAppSeen = useRef(!!connected);
  const [automaticHint, setAutomaticHint] = useState(false);
  const [discovered, setDiscovered] = useState<Pick<DiscoveredApp, "managementURL" | "windowNavigation"> & {
    port?: number; build?: AppReleaseIdentity;
  }>();
  const launcher = connectedPort && discovered?.port !== connectedPort ? undefined : discovered;
  const build = launcher?.build;
  const [navigationIssue, setNavigationIssue] = useState<AppNavigationIssue | null>(null);
  const { update: release, refresh: checkRelease } = useReleaseUpdate(build);
  function rememberBuild(health: DiscoveredApp | null) {
    // Keep only display and navigation metadata. The health reply also contains the App token.
    setDiscovered(health ? {
      managementURL: health.managementURL, windowNavigation: health.windowNavigation,
      port: health.managementURL ? Number(new URL(health.managementURL).port) : connectedPort,
      build: health.version && health.revision
        ? { version: health.version, revision: health.revision, packageTarget: health.packageTarget } : undefined,
    } : undefined);
  }
  useLayoutEffect(() => () => {
    pending.current?.controller.abort(); pending.current?.popup?.close(); pending.current = null;
  }, [discovery]);
  useLayoutEffect(() => {
    // An opened approval or our own handshake can span a channel reconnect.
    const attempt = pending.current;
    if (!attempt || attempt.popup || attemptState === "busy") return;
    if (!available || connected || hasControl || attempt.port !== connectedPort) retireDiscovery();
  }, [available, connected, hasControl, connectedPort, attemptState]);
  useEffect(() => {
    if (available && !connected && !hasControl && !pending.current && !automaticSuppressed.current) void connect(false, true);
  }, [available, connected, hasControl, connectedPort, discovery]);
  useEffect(() => {
    if (connected) verifiedAppSeen.current = true;
    if (connected === false && !hasControl) rememberBuild(null);
    const refresh = async (returned = false) => {
      if (!available || (hasControl && !connected)) return;
      if (pending.current) {
        if (returned) pending.current.recheck?.();
        return;
      }
      if (automaticSuppressed.current && !connected) return;
      if (returned && connected === false && (verifiedAppSeen.current || isClientActivated())) {
        await connect(false, true);
        return;
      }
      if (connected) setState("ready");
      // Opening the panel must not mask a newly connected App or a changed port.
      if ((returned && help.current?.matches(":popover-open")) || (!connected && !isClientActivated())) return;
      healthCheck.current?.abort();
      const current = healthCheck.current = new AbortController();
      try {
        const health = await discovery.health({ signal: current.signal, waitForPermission: false, port: connectedPort });
        if (!current.signal.aborted && !pending.current) {
          rememberBuild(health);
          if (!connected) setState(health ? "ready" : "idle");
        }
      } catch (error) {
        if (!current.signal.aborted && !pending.current) {
          rememberBuild(null);
          if (!connected) setState("idle");
        }
      }
    };
    // Launch/remembered activation is intent, not proof of current permission.
    // Recheck on return without keeping a media session or a polling timer alive.
    const onFocus = () => { void refresh(true); };
    const onVisible = () => { if (document.visibilityState === "visible") onFocus(); };
    void refresh();
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    const unwatch = watchClientActivation(onFocus);
    return () => {
      healthCheck.current?.abort(); window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible); unwatch();
    };
  }, [discovery, connected, hasControl, connectedPort, available]);

  function showHelp(): void {
    if (trigger.current) help.current?.showPopover({ source: trigger.current });
  }

  function retireDiscovery(): void {
    pending.current?.controller.abort();
    pending.current = null;
    setAutomaticHint(false);
    setState("idle");
  }

  function siteAccessURL(value: string): string {
    const destination = new URL(value);
    destination.searchParams.delete("site");
    destination.hash = new URLSearchParams({ site: window.location.origin }).toString();
    return clientLaunchURL(destination.href, { lang, theme });
  }

  async function connect(wake = false, automatic = false): Promise<void> {
    if (!available) return;
    if (!automatic) {
      setNavigationIssue(null);
      setAutomaticHint(false);
      if (pending.current && (pending.current.passiveDiscovery || (wake && state === "discovering"))) {
        retireDiscovery();
      }
    }
    if (pending.current) {
      if (!automatic) {
        pending.current.automatic = false;
        if (!pending.current.open) showHelp();
      }
      pending.current.open?.(); return;
    }
    healthCheck.current?.abort();
    // Discovery and its browser permission prompt stay in the current tab.
    // A fresh click opens the real approval page without reserving a blank tab.
    const attempt: ConnectionAttempt = { controller: new AbortController(), port: connectedPort, popup: null, automatic, passiveDiscovery: automatic };
    pending.current = attempt;
    if (!automatic) showHelp();
    const signal = attempt.controller.signal;
    let approvalCheck: "focus" | "reported" | undefined;
    let waking = false;
    const verifyApproval = async (reported = false): Promise<void> => {
      if (!approval || signal.aborted) return;
      if (approvalCheck) {
        if (reported) approvalCheck = "reported";
        return;
      }
      approvalCheck = reported ? "reported" : "focus";
      const health = await discovery.health({ signal, waitForPermission: Boolean(attempt.popup), port: Number(approval.port) }).catch(error => {
        const issue = discovery.compatibilityIssue(error);
        if (!signal.aborted && issue) finish(issue);
        return null;
      });
      if (signal.aborted) return;
      const reportedDuringFocus = !reported && approvalCheck === "reported";
      approvalCheck = undefined;
      if (health) {
        rememberBuild(health);
        try { await activate(health); }
        catch (error) { if (!signal.aborted) finish(connectionIssue(error)); }
      } else if (reportedDuringFocus) await verifyApproval(true);
      else if (reported) finish("unavailable");
      else if (attempt.popup?.closed) finish("idle");
    };
    const onMessage = (event: MessageEvent) => {
      if (!attempt.popup || event.source !== attempt.popup || event.origin !== approval?.origin ||
          event.data?.type !== "piik-app-approved" || event.data.site !== window.location.origin) return;
      // A message or browser return asks us to verify App-owned permission.
      void verifyApproval(true);
    };
    let approval: URL | undefined;
    const connectionIssue = (error: unknown) => discovery.compatibilityIssue(error)
      ?? (error instanceof Error && isAppHandshakeIssue(error.message) ? error.message : "unavailable");
    const finish = (result: typeof state) => {
      window.removeEventListener("message", onMessage);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
      attempt.controller.abort();
      attempt.popup?.close();
      if (pending.current === attempt) {
        pending.current = null;
        // Cancel and compatibility errors wait for a user action. A transient miss may recover on return.
        automaticSuppressed.current = result !== "ready" && result !== "unavailable" && !isAppHandshakeIssue(result);
        const failed = isAppConnectionIssue(result);
        setAutomaticHint(false);
        setState(attempt.automatic && result === "unavailable" && !approval ? "idle" : result);
        if (!attempt.automatic && failed) showHelp();
        else help.current?.hidePopover();
      }
    };
    const activate = async (health: Health) => {
      // An approved App may still be starting its control connection on the first visit.
      verifiedAppSeen.current = true;
      attempt.recheck = undefined;
      attempt.open = undefined;
      if (onConnected) {
        // One attempt owns discovery, approval and the control handshake.
        attempt.popup?.close();
        attempt.popup = null;
        setState("busy");
        await onConnected(health, signal);
        signal.throwIfAborted();
      }
      if (pending.current !== attempt) return;
      activateClient();
      finish("ready");
    };
    attempt.cancel = () => finish("idle");
    const onFocus = () => {
      if (waking) { attempt.open?.(); return; }
      if (attempt.popup) void verifyApproval();
    };
    const onVisible = () => { if (document.visibilityState === "visible") onFocus(); };
    window.addEventListener("message", onMessage);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    signal.addEventListener("abort", () => {
      window.removeEventListener("message", onMessage);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    }, { once: true });
    const discover = async () => {
      setState(attempt.automatic ? "idle" : "discovering");
      try {
        const url = await discovery.connect({ signal, waitForPermission: !attempt.automatic, port: attempt.port });
        if (signal.aborted) return;
        if (!url) { finish("unavailable"); return; }
        approval = new URL(url);
        const health = await discovery.health({ signal, waitForPermission: !attempt.automatic, port: Number(approval.port) });
        if (signal.aborted) return;
        attempt.passiveDiscovery = false;
        rememberBuild(health);
        if (health) {
          await activate(health);
          return;
        }
        const others = new AbortController();
        signal.addEventListener("abort", () => others.abort(), { once: true });
        attempt.recheck = () => { others.abort(); void verifyApproval(); };
        attempt.open = () => {
          if (signal.aborted || attempt.popup) return;
          others.abort();
          attempt.popup = window.open(url, "_blank");
          if (!attempt.popup) {
            // Keep the verified approval destination for the next user gesture.
            setNavigationIssue("popup-blocked");
            showHelp();
            return;
          }
          setNavigationIssue(null);
          attempt.recheck = undefined;
          attempt.open = undefined;
          setState("approving"); help.current?.hidePopover();
        };
        // Keep the approval action available. Announce it automatically only when no approved App answered.
        setState("approval");
        const approved = attempt.port === undefined ? await discovery.health({
          signal: others.signal, waitForPermission: false, excludePort: Number(approval.port),
        }).catch(() => null) : null;
        if (others.signal.aborted) return;
        if (!approved) {
          setAutomaticHint(attempt.automatic);
          return;
        }
        rememberBuild(approved);
        await activate(approved);
      } catch (error) {
        if (!signal.aborted) finish(connectionIssue(error));
      }
    };
    if (wake && wakeURL) {
      waking = true;
      attempt.open = () => {
        if (!waking || signal.aborted) return;
        waking = false;
        attempt.open = undefined;
        void discover();
      };
      setState("waking");
      window.location.assign(wakeURL);
    } else await discover();
  }

  const checking = state === "discovering" || state === "busy";
  const busy = checking || state === "waking" || state === "approving";
  const ready = state === "ready" && connected !== false;
  useEffect(() => {
    if (!ready) return;
    // Confirmed App readiness supersedes earlier discovery failures.
    setNavigationIssue(issue => isAppConnectionIssue(issue) ? null : issue);
  }, [ready]);
  const failed = isAppConnectionIssue(state);
  const diagnosis = diagnoseChannelFact({ area: "app", state });
  const label = t(cutOff ? "client.connect.channelLost" : state === "approval" || failed ? diagnosis!.message : ({
    idle: "client.connect.action",
    waking: "client.connect.returnToBrowser",
    discovering: "client.connect.discovering",
    busy: "client.connect.discovering",
    approving: "client.connect.approving",
    ready: connected === false ? "client.connect.action" : "client.connect.ready",
  } as const)[state]);
  const navigationDiagnosis = isAppConnectionIssue(navigationIssue)
    ? diagnoseChannelFact({ area: "app", state: navigationIssue }) : null;
  const navigationMessage = navigationIssue === "unsupported" ? "client.connect.navigationUnsupported"
    : navigationIssue === "popup-blocked" ? "client.connect.navigationPopupBlocked" : navigationDiagnosis?.message;
  const incompatible = diagnosis?.topic === "appVersion";
  const helpDiagnosis = incompatible ? diagnosis : navigationDiagnosis ?? diagnosis;
  const update = ready ? release : null;
  const availableUpdate = update?.kind === "update-available" || update?.kind === "major-update";
  const nativeWindow = typeof window !== "undefined" && window.piikNativeWindow;
  const inApp = nativeWindow === "integrated" || hasAndroidPickerHandoff();
  const approval = state === "approval";
  const message = state === "discovering" ? t("client.connect.permissionHint")
    : state === "busy" ? undefined : label;
  const action = t("client.connect.action");
  const openInClient = ready && !inApp && nativeWindow !== "system" && launcher?.windowNavigation === true && targetURL;
  const firstMiss = state === "unavailable" && !verifiedAppSeen.current && !isClientActivated();
  const install = (state === "app-update" || firstMiss) && canSuggestApp();
  const wake = state === "unavailable" && !inApp && wakeURL;
  const reload = state === "site-update";
  const connectAction = diagnosis?.next ?? (state === "waking" ? "client.connect.continue" : reload ? "common.refresh" : "common.retry");
  const downloadURL = `https://piik.tv/?lang=${chineseOrEnglish(lang) === "zh" ? "zh-CN" : "en"}#download`;
  const compactStatus = ready && !update && !openInClient && !navigationMessage && !helpDiagnosis;
  const showCard = ready || failed || hasControl;
  const title = !available ? t("client.connect.needsChannel")
    : availableUpdate ? t("client.connect.update", { current: build!.version, version: update.version })
    : state === "idle" ? t(inApp ? "client.connect.thisSite" : "client.connect.purpose")
    : approval ? t("client.connect.approvalHint")
    : state === "unavailable" ? t("client.connect.recover")
    : label;
  const triggerLabel = ready ? label : action;
  const failureScene = incompatible || state === "owner_mismatch" ? "app-mismatch" : state === "app_channel_unreachable" ? "signal-failed" : "app-missing";
  const scene = !available ? undefined : state === "idle" ? "hint-app-connect" : failed ? failureScene : undefined;
  const badge = availableUpdate ? "arrowUp" : ready ? "check" : busy || cutOff ? "loader" : incompatible ? "alert" : undefined;
  // Discovery can finish after the popover opened. Move focus only if no action has taken it.
  useLayoutEffect(() => {
    const card = help.current;
    if (!helpOpen || !card || !card.matches(":popover-open")) return;
    const { activeElement, body } = card.ownerDocument;
    if (activeElement !== body && activeElement !== trigger.current && activeElement !== card) return;
    const first = card.querySelector<HTMLElement>("button:not(.lr-sheet-close, :disabled), a[href]");
    (first ?? card).focus({ preventScroll: true });
  }, [helpOpen, state, openInClient]);
  return <><Tooltip kind={scene} text={title} disabled={helpOpen} autoOpen={automaticHint && available && approval} place="below" align="end">
    <button id="c3-connect-app" ref={trigger} type="button" className={`lr-btn is-dense lr-app-connect${ready ? " is-quiet" : approval ? " is-primary" : " is-tonal"}${helpOpen ? " is-on" : ""}`}
      aria-label={triggerLabel} aria-description={title !== triggerLabel ? title : undefined}
      aria-busy={busy || undefined} aria-controls={helpId} aria-expanded={helpOpen}
      popoverTarget={showCard ? helpId : undefined} aria-haspopup={approval ? undefined : "dialog"}
      onClick={showCard ? undefined : event => {
        // Failure may attach popoverTarget during this click; do not toggle the
        // recovery card closed immediately after opening it.
        event.preventDefault();
        checkRelease();
        void connect();
      }} disabled={!available}>
      <span className="lr-app-identity" aria-hidden="true">
        <AppIcon connected={ready} />
        {badge && <Glyph name={badge} size={10} className={`lr-app-badge is-${badge}${badge === "loader" ? " lr-spin" : ""}`} />}
      </span>
      <span className="lr-cap">{ready || (inApp && !approval) ? "App" : action}</span>
      <span className="lr-app-short" aria-hidden="true">App</span>
    </button>
  </Tooltip>
    <div ref={helpRef} id={helpId} popover="auto" role="dialog" tabIndex={-1} aria-label={triggerLabel} aria-describedby={!ready && message ? `${helpId}-message` : undefined}
      className={`lr-anchored-card lr-app-connect-help${compactStatus ? " is-compact-status" : ""}`} onToggle={event => {
        if (event.target !== event.currentTarget) return;
        setHelpOpen(event.newState === "open");
        if (event.newState === "closed") setNavigationIssue(null);
        if (event.newState === "closed" && (!pending.current?.popup || pending.current.popup.closed)) pending.current?.cancel?.();
        if (event.newState !== "open" || !trigger.current) return;
        if (ready) checkRelease();
      }}>
      <div className="lr-app-connect-head">
        <Btn className="lr-sheet-close" icon="x" quiet size="compact" textTooltip title="common.close" onClick={() => help.current?.hidePopover()} />
        {checking && <LoadingStatus label="client.connect.discovering" />}
        {failed && <div className="lr-app-connect-scene" aria-hidden="true">
          {helpOpen && <Comic kind={failureScene} theme="paper" />}
        </div>}
      </div>
      {message && <p id={`${helpId}-message`} className={ready ? "lr-app-connect-status" : undefined}>
        {ready && helpOpen && <BrandMark size={26} motion="once" />}{message}
      </p>}
      {state === "ready" && build && <p className="lr-app-connect-version">
        <span>{t("client.launch.version", { version: build.version })}</span>
      </p>}
      {update && <AppReleaseNotice update={update} />}
      {install && !incompatible && <p className="lr-app-connect-hint">{wake ? t("client.connect.androidHint") : t("client.connect.hint", { retry: t(connectAction) })}</p>}
      {navigationMessage && navigationMessage !== diagnosis?.message && <p role="status">{t(navigationMessage)}</p>}
      <div className="lr-app-connect-actions">
        {install && <a className="lr-btn is-primary" href={downloadURL} target="_blank" rel="noopener noreferrer">
          {t("client.connect.download")}
        </a>}
        {wake && <a className={install ? "lr-btn" : "lr-btn is-primary"} href={wake} onClick={event => { event.preventDefault(); void connect(true); }}>
          {t("client.connect.wakeApp")}
        </a>}
        {state === "approving" && <Btn title="common.cancel" cap="common.cancel" onClick={() => pending.current?.cancel?.()} />}
        {!ready && !checking && !cutOff && state !== "approving" && <Btn
          tone={install || wake ? undefined : "primary"} quiet={!!wake && install} size={wake && install ? "compact" : undefined}
          title={connectAction} cap={connectAction}
          onClick={() => reload ? window.location.reload() : void connect()} />}
        {openInClient && <OpenInClient discovery={discovery} targetURL={openInClient} active={helpOpen}
          port={launcher?.port} onIssue={setNavigationIssue} />}
        {ready && launcher?.managementURL && !inApp && <a className="lr-btn is-compact is-quiet" href={siteAccessURL(launcher.managementURL)}
          target="_blank" rel="noopener noreferrer">
          {t("client.connect.reviewAccess")}
        </a>}
      </div>
      {helpOpen && helpDiagnosis && <ChannelDiagnosisHelp diagnosis={helpDiagnosis} report={state === "app_channel_unreachable"} />}
      {failed && !inApp && <p className="lr-app-connect-optional">{t("client.connect.browserHint")}</p>}
    </div>
  </>;
}
