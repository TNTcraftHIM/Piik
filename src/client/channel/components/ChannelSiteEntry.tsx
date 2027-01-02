import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useCopy } from "../../ui/copy";
import { withBrowserDebug } from "../../lib/debug";
import { useLongWait } from "../../ui/long-wait";
import { DisclosureSummary } from "../../components/living/primitives";
import { PageStatus } from "../../components/living/PageStatus";
import { WaitingCaption } from "../../components/living/WaitingStatus";
import { ReportProblemButton } from "../../components/living/ReportProblem";
import type { ChannelController } from "../types";
import type { ChannelErrorPresentation } from "../../ui/error-presentation";
import { GuideLink } from "../../components/GuideLink";
import { currentSiteHealth, serviceMessages, type SiteHealth } from "../site-health";
import { launcherReturn } from "../../native/activation";
import { Btn } from "../../components/living/primitives";
import { WaitingGame, WaitingGameInvite } from "../../components/living/WaitingGame";
import "./channel-room-controls.css";

// This is a recovery hint for direct LAN and virtual LAN invitations, not a trust decision.
function canReopenLanChannel(): boolean {
  if (!launcherReturn() || location.protocol !== "https:") return false;
  const host = location.hostname;
  if (/^\[f[cd][\da-f]{2}:/.test(host)) return true;
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) return false;
  const [first, second] = host.split(".").map(Number);
  return first === 10 || first === 192 && second === 168 || first === 172 && second >= 16 && second <= 31
    || first === 100 && second >= 64 && second <= 127;
}

export function SiteConnectionHelp({ checkSite, defaultOpen = false }: { checkSite: boolean; defaultOpen?: boolean }) {
  const { t } = useCopy();
  const [health, setHealth] = useState<SiteHealth | null>(null);
  const check = useRef<AbortController | null>(null);
  const runCheck = useCallback(() => {
    check.current?.abort();
    setHealth(null);
    if (!checkSite) return;
    const request = check.current = new AbortController();
    void currentSiteHealth(request.signal).then(result => {
      if (!request.signal.aborted) setHealth(result);
    });
  }, [checkSite]);
  useEffect(() => {
    if (defaultOpen && checkSite) runCheck();
    return () => { check.current?.abort(); };
  }, [defaultOpen, checkSite, runCheck]);
  return <details className="c3-connection-help" open={defaultOpen || undefined} onToggle={event => {
    if (!event.currentTarget.open) {
      check.current?.abort();
      setHealth(null);
      return;
    }
    if (checkSite && !check.current) runCheck();
    else if (checkSite && check.current?.signal.aborted) runCheck();
  }}>
    <DisclosureSummary>{t("channel.siteEntry.connectionHelp")}</DisclosureSummary>
    {!checkSite ? <p>{t("channel.siteEntry.connectionAdvice")}</p> : health === "unreachable" ? <>
      <p role="status">{t(canReopenLanChannel() ? "channel.siteEntry.lanReopen" : "channel.siteEntry.temporaryLinkAdvice")}</p>
      <p>{t("channel.siteEntry.siteUnconfirmed")}</p>
    </> : <p role="status">{t(!health ? "channel.siteEntry.checkingSite"
      : health === "responded" ? "channel.siteEntry.siteResponded" : serviceMessages[health])}</p>}
    <GuideLink topic="site" />
  </details>;
}

/** Starts another attempt. A refusal ends the wait even before the next retry would be due. */
export function ReconnectButton({ channel, primary = false }: { channel: Pick<ChannelController, "connection" | "reconnect">; primary?: boolean }) {
  const [asked, setAsked] = useState<number>();
  const waiting = channel.connection === "closed" ? undefined : asked;
  const late = useLongWait(waiting), busy = waiting !== undefined && !late;
  return <Btn icon="refresh" tone={primary ? "primary" : undefined} size={primary ? undefined : "compact"} busy={busy} disabled={busy}
    title="channel.siteEntry.reconnect" cap="channel.siteEntry.reconnect"
    onClick={() => { setAsked(performance.now()); channel.reconnect(); }} />;
}

/** Site connection precedes Welcome; room access stays with the room entry. */
export function ChannelSiteEntry({ channel, failure, fromRoom, restoring = false }: {
  restoring?: boolean;
  fromRoom?: boolean;
  channel: Pick<ChannelController, "connection" | "error" | "reconnect" | "canReplaceAttempt" | "guestJoinSentAt">;
  failure: ChannelErrorPresentation;
}) {
  const { t } = useCopy();
  const connecting = restoring || channel.connection === "connecting" || channel.connection === "reconnecting";
  const returnHome = !restoring && launcherReturn();
  // A first join retries before it has a session ID, returning briefly to "connecting".
  const [retried, setRetried] = useState(false);
  if (!retried && channel.connection === "reconnecting") setRetried(true);
  // Neither the socket nor the join has a deadline of its own: a wait that outlasts attention says so and offers the check.
  const slow = useLongWait(useMemo(() => connecting ? performance.now() : undefined, [connecting]));
  // The page may already have been waiting when this socket sent its Join.
  const guestWait = useLongWait(slow && !restoring ? channel.guestJoinSentAt : undefined);
  const unknownFailure = !channel.error || channel.error === "disconnected" || channel.error === "session_expired";
  const checkSite = unknownFailure && (retried || slow || channel.connection === "closed");
  const showConnectionHelp = checkSite || (!connecting && failure.connectionHelp);
  const showFailure = !connecting || channel.error === "session_expired";
  const reloadRequired = channel.error === "page_update_required" || channel.error === "room_runtime_unavailable";
  const browserBlocked = channel.error === "webassembly_unavailable" || channel.error === "secure_context_required";
  const updateRequired = channel.error === "domain_update_required";
  const ownerLinkRefused = channel.error === "launch_unconfirmed" || channel.error === "invalid_owner_key";
  // The same link is refused again. After a launch, an identity saved in this browser can join in its place.
  const reopen = ownerLinkRefused && !(channel.error === "launch_unconfirmed" && channel.canReplaceAttempt());
  const nonNetworkError = reloadRequired || browserBlocked
    || updateRequired || ownerLinkRefused || channel.error === "invalid_credential";
  const title = t(restoring ? "channel.backupControls.restoreBackup" : !connecting ? "channel.siteEntry.connectionFailed" : retried ? "channel.previewPage.reconnecting" : "channel.siteEntry.connecting");
  return <main className="c3-site-entry" aria-labelledby="c3-site-entry-title">
    <PageStatus titleId="c3-site-entry-title" title={title} scene={!connecting && nonNetworkError ? "warning" : "signal-failed"} waiting={connecting ? <WaitingGame /> : undefined}
      help={<>
        {showConnectionHelp && <SiteConnectionHelp key={`${checkSite}:${!connecting}`} checkSite={checkSite} defaultOpen={!connecting && checkSite} />}
        {returnHome && <Btn icon="arrowLeft" size="compact" quiet title="client.bookmarks.returnLauncher"
          cap="client.bookmarks.returnLauncher" onClick={returnHome} />}
        {!returnHome && !connecting && fromRoom && <a href={withBrowserDebug("/")}>{t("room.entry.back")}</a>}
        {(!connecting || slow || retried) && <ReportProblemButton topic="site" size="compact" quiet />}
      </>}>
      <p className="c3-site-entry-address">{location.host}</p>
      {connecting && !showFailure && !slow && <WaitingCaption />}
      {showFailure && failure.message && <p role="alert">{failure.message}</p>}
      {connecting && <p role="status" className={slow ? undefined : "visually-hidden"}>
        {slow ? <>{t(guestWait ? "channel.siteEntry.guestJoinWait" : "common.waitingLong")}<WaitingGameInvite /></> : title}
      </p>}
      {/* A pending attempt can be replaced only before a one-time Join could have been spent. */}
      {(!connecting || slow && channel.canReplaceAttempt()) && !browserBlocked && !reopen && <>
        {updateRequired && <GuideLink topic="appVersion" />}
        {reloadRequired
          ? <Btn icon="refresh" tone="primary" title="common.refresh" cap="common.refresh" onClick={() => window.location.reload()} />
          : <ReconnectButton channel={channel} primary={!connecting} />}
      </>}
    </PageStatus>
  </main>;
}
