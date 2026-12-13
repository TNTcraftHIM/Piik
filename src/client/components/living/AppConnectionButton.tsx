import { useEffect, useLayoutEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { activateClient, clientLaunchURL, isClientActivated, watchClientActivation } from "../../lib/app-launch";
import { useCopy } from "../../ui/copy";
import { Glyph } from "../../ui/icons";
import { BrandMark } from "./BrandMark";
import { Btn } from "./primitives";
import { Tooltip } from "./Tooltip";
import { Comic } from "./Comic";
import { HintComic } from "./hints";
import { LoadingStatus } from "./WaitingStatus";
import { useAnchoredPopover } from "./use-anchored-popover";
import { androidAppIntent, hasAndroidPickerHandoff } from "../../native/activation";
import type { AppDiscovery } from "../../native/discovery";
import { webRelease, type AppReleaseIdentity } from "../../lib/release-update";
import { useReleaseUpdate } from "../../lib/use-release-update";
import { AppReleaseNotice } from "./AppReleaseNotice";
import { OpenInClient, type AppNavigationIssue } from "./OpenInClient";
import { currentTheme, subscribeTheme } from "../../ui/theme";
import type {} from "../../ui/native-window";
import { diagnoseChannelFact, isAppConnectionIssue, type AppConnectionState } from "../../ui/diagnosis";
import { ChannelDiagnosisHelp } from "../ChannelDiagnosisHelp";

// A suggestion only. Do not gate discovery or the browser experience on platform detection.
export function canSuggestApp() {
  if (typeof window === "undefined" || window.piikNativeWindow || hasAndroidPickerHandoff() || typeof navigator === "undefined") return false;
  const { userAgent, maxTouchPoints } = navigator;
  return /Windows NT|Android|Linux/.test(userAgent) || /Macintosh/.test(userAgent) && !(maxTouchPoints > 1);
}

interface AppConnectionProps {
  onConnected?: (health: NonNullable<Awaited<ReturnType<AppDiscovery["health"]>>>, signal: AbortSignal) => void | Promise<void>;
  discovery: AppDiscovery;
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
  controller: AbortController;
  popup: Window | null;
  automatic: boolean;
  passiveDiscovery: boolean;
  open?: () => void;
  recheck?: () => void;
  cancel?: () => void;
}

export function AppConnectionButton({ onConnected, discovery, connected, controlConnected, connectedPort, available = true, targetURL, wakeURL: launchTarget }: AppConnectionProps) {
  const { lang, t } = useCopy();
  const theme = useSyncExternalStore(subscribeTheme, currentTheme, currentTheme);
  const [attemptState, setState] = useState<AppConnectionState>("idle");
  const hasControl = controlConnected ?? connected;
  const state = connected ? "ready" : hasControl ? "busy"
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
  const verifiedAppSeen = useRef(false);
  const [automaticHint, setAutomaticHint] = useState(false);
  const [build, setBuild] = useState<AppReleaseIdentity>();
  const [managementURL, setManagementURL] = useState<string>();
  const [navigationIssue, setNavigationIssue] = useState<AppNavigationIssue | null>(null);
  const { update: release, refresh: checkRelease } = useReleaseUpdate(build);
  function rememberBuild(health: (Partial<AppReleaseIdentity> & { managementURL?: string }) | null) {
    setManagementURL(health?.managementURL);
    setBuild(health?.version && health.revision
      ? { version: health.version, revision: health.revision, packageTarget: health.packageTarget } : undefined);
  }
  useLayoutEffect(() => () => {
    pending.current?.controller.abort(); pending.current?.popup?.close(); pending.current = null;
  }, []);
  useEffect(() => {
    if (available && !hasControl && !pending.current && !automaticSuppressed.current) void connect(false, true);
  }, [available, hasControl]);
  useEffect(() => {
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
      if (help.current?.matches(":popover-open") || (!connected && !isClientActivated())) return;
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
    setState("idle");
  }

  function bookmarksURL(value: string): string {
    const destination = new URL(value);
    destination.searchParams.delete("site");
    destination.searchParams.set("bookmarks", "1");
    destination.hash = new URLSearchParams({ site: window.location.origin, "piik-app": "1" }).toString();
    return clientLaunchURL(destination.href, { lang, theme });
  }

  async function connect(wake = false, automatic = false): Promise<void> {
    if (!available) return;
    if (!automatic) {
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
    const attempt: ConnectionAttempt = { controller: new AbortController(), popup: null, automatic, passiveDiscovery: automatic };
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
        catch (error) { if (!signal.aborted) finish(discovery.compatibilityIssue(error) ?? "unavailable"); }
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
    const finish = (result: typeof state) => {
      window.removeEventListener("message", onMessage);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
      attempt.controller.abort();
      attempt.popup?.close();
      if (pending.current === attempt) {
        pending.current = null;
        // Cancel and compatibility errors wait for a user action. A transient miss may recover on return.
        automaticSuppressed.current = result !== "ready" && result !== "unavailable";
        const failed = isAppConnectionIssue(result);
        setAutomaticHint(false);
        setState(attempt.automatic && result === "unavailable" && !approval ? "idle" : result);
        if (!attempt.automatic && failed) showHelp();
        else help.current?.hidePopover();
      }
    };
    const activate = async (health: NonNullable<Awaited<ReturnType<AppDiscovery["health"]>>>) => {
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
        const url = await discovery.connect({ signal, waitForPermission: !attempt.automatic });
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
        attempt.recheck = () => void verifyApproval();
        attempt.open = () => {
          if (signal.aborted || attempt.popup) return;
          attempt.popup = window.open(url, "_blank");
          if (!attempt.popup) { finish("unavailable"); return; }
          attempt.recheck = undefined;
          attempt.open = undefined;
          setState("approving"); help.current?.hidePopover();
        };
        setAutomaticHint(attempt.automatic);
        setState("approval");
      } catch (error) {
        if (!signal.aborted) finish(discovery.compatibilityIssue(error) ?? "unavailable");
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

  const busy = state === "busy" || state === "waking" || state === "approving";
  const checking = state === "discovering" || state === "busy";
  const ready = state === "ready" && connected !== false;
  useEffect(() => {
    if (!ready) return;
    // Confirmed App readiness supersedes earlier discovery failures.
    setNavigationIssue(issue => isAppConnectionIssue(issue) ? null : issue);
  }, [ready]);
  const failed = isAppConnectionIssue(state);
  const diagnosis = diagnoseChannelFact({ area: "app", state });
  const label = t(state === "approval" || failed ? diagnosis!.message : ({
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
  const controlLabel = approval ? t("client.connect.reviewAccess")
    : inApp && state === "idle" ? t("client.connect.thisSite") : label;
  const message = state === "discovering" ? t("client.connect.permissionHint")
    : state === "busy" ? undefined : approval && !inApp ? label : controlLabel;
  const action = t("client.connect.action");
  const openInClient = targetURL && !inApp && nativeWindow !== "system";
  const compactStatus = ready && !update && !openInClient && !navigationMessage && !helpDiagnosis;
  const showCard = ready || failed || hasControl;
  const title = availableUpdate ? t("client.connect.update", { current: build!.version, version: update.version }) : controlLabel;
  return <><Tooltip kind={availableUpdate ? "update-available" : ready ? "hint-app-ready" : state === "unavailable" ? "signal-failed" : incompatible ? "warning" : "hint-client-site"}
    text={state === "idle" && !inApp ? t("client.connect.hint") : title} disabled={helpOpen}
    autoOpen={automaticHint} place="below" align="end">
    <button id="c3-connect-app" ref={trigger} type="button" className={`lr-btn is-compact lr-app-connect${ready ? " is-ready is-quiet" : approval ? " is-primary" : " is-quiet"}${helpOpen ? " is-on" : ""}`}
      aria-label={ready ? title : action} aria-description={!ready && title !== action ? title : undefined}
      aria-busy={busy || undefined} data-update={availableUpdate || undefined}
      popoverTarget={showCard ? helpId : undefined} aria-haspopup={approval ? undefined : "dialog"}
      onClick={showCard ? undefined : event => {
        // Failure may attach popoverTarget during this click; do not toggle the
        // recovery card closed immediately after opening it.
        event.preventDefault();
        checkRelease();
        void connect();
      }} disabled={!available}>
      <Glyph name={availableUpdate ? "arrowUp" : ready ? "check" : busy ? "loader" : incompatible ? "alert" : "window"}
        size={16} className={busy ? "lr-spin" : undefined} />
      <span className="lr-cap">{ready || (inApp && !approval) ? "App" : action}</span>
    </button>
  </Tooltip>
    {ready && managementURL && !inApp && <Tooltip text={t("client.sites.title")} place="below">
      <a className="lr-btn is-compact is-quiet" href={bookmarksURL(managementURL)}
        target="_blank" rel="noopener noreferrer" aria-label={t("client.sites.title")}>
        <Glyph name="tv" size={18} />
      </a>
    </Tooltip>}
    <div ref={helpRef} id={helpId} popover="auto" role="dialog" aria-label={t("client.connect.action")} aria-describedby={message && `${helpId}-message`}
      className={`lr-anchored-card lr-app-connect-help${compactStatus ? " is-compact-status" : ""}`} onToggle={event => {
        if (event.target !== event.currentTarget) return;
        setHelpOpen(event.newState === "open");
        if (event.newState === "closed") setNavigationIssue(null);
        if (event.newState === "closed" && (!pending.current?.popup || pending.current.popup.closed)) pending.current?.cancel?.();
        if (event.newState !== "open" || !trigger.current) return;
        if (ready) checkRelease();
        // The phone sheet's close button comes first; opening still focuses the card's first action.
        event.currentTarget.querySelector<HTMLButtonElement>("button:not(.lr-sheet-close)")?.focus();
      }}>
      <div className="lr-app-connect-head">
        <Btn className="lr-sheet-close" icon="x" quiet size="compact" textTooltip title="common.close" onClick={() => help.current?.hidePopover()} />
        {ready ? null : checking ? <LoadingStatus label="client.connect.discovering" /> :
          <div className="lr-app-connect-scene" aria-hidden="true">{helpOpen && (state === "approval" || state === "waking" || state === "ready" ? <HintComic kind="hint-client-site" /> :
            <Comic kind={state === "approving" ? "signal-connecting" : incompatible ? "warning" : "signal-failed"} theme="paper" />)}</div>}
      </div>
      {message && <p id={`${helpId}-message`} className={ready ? "lr-app-connect-status" : undefined}>
        {ready && helpOpen && <BrandMark size={26} motion="once" />}{message}
      </p>}
      {state === "ready" && build && <p className="lr-app-connect-version">
        <span>{t("client.launch.version", { version: build.version })}</span>
      </p>}
      {update && <AppReleaseNotice update={update} />}
      <div className="lr-app-connect-actions">
        {state === "approving" && <Btn icon="x" title="common.cancel" cap="common.cancel" onClick={() => pending.current?.cancel?.()} />}
        {!ready && !checking && state !== "approving" && <button type="button" className={state === "approval" ? "lr-btn is-primary" : "lr-btn"} onClick={() => void connect()}>
          <Glyph name={state === "approval" ? "arrowRight" : "refresh"} size={16} /><span>{t(diagnosis?.next ?? (state === "waking" ? "client.connect.continue" : "common.retry"))}</span>
        </button>}
        {(state === "discovering" || state === "unavailable") && !inApp && wakeURL && <a className="lr-btn" href={wakeURL} onClick={event => { event.preventDefault(); void connect(true); }}>
          <Glyph name="window" size={16} /><span>{t("client.connect.wakeApp")}</span>
        </a>}
        {openInClient && <OpenInClient
          discovery={discovery} targetURL={targetURL} active={helpOpen} disabled={busy} onIssue={setNavigationIssue}
          onOpen={state === "discovering" ? retireDiscovery : undefined} />}
      </div>
      {navigationMessage && navigationMessage !== diagnosis?.message && <p role="status">{t(navigationMessage)}</p>}
      {helpOpen && helpDiagnosis && <ChannelDiagnosisHelp diagnosis={helpDiagnosis} />}
      {(state === "app-update" || (state === "unavailable" && !verifiedAppSeen.current)) && canSuggestApp() && <p className="lr-app-connect-install">
        <a href={webRelease ?? "https://piik.tv/#download"} target="_blank" rel="noopener noreferrer">{t("client.connect.download")}</a>
      </p>}
      {failed && !inApp && <p className="lr-app-connect-optional">{t("client.connect.browserHint")}</p>}
    </div>
  </>;
}
