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
import { currentSiteResponds } from "../site-health";
import { launcherReturn } from "../../native/activation";
import { Btn } from "../../components/living/primitives";
import { WaitingGame } from "./WaitingGame";
import "./channel-room-controls.css";

export function SiteConnectionHelp({ checkSite, defaultOpen = false }: { checkSite: boolean; defaultOpen?: boolean }) {
  const { t } = useCopy();
  const [responded, setResponded] = useState<boolean | null>(null);
  const check = useRef<AbortController | null>(null);
  const runCheck = useCallback(() => {
    check.current?.abort();
    setResponded(null);
    if (!checkSite) return;
    const request = check.current = new AbortController();
    void currentSiteResponds(request.signal).then(result => {
      if (!request.signal.aborted) setResponded(result);
    });
  }, [checkSite]);
  useEffect(() => {
    if (defaultOpen && checkSite) runCheck();
    return () => { check.current?.abort(); };
  }, [defaultOpen, checkSite, runCheck]);
  const failedCheck = checkSite && responded === false;
  return <details className="c3-connection-help" open={defaultOpen || undefined} onToggle={event => {
    if (!event.currentTarget.open) {
      check.current?.abort();
      setResponded(null);
      return;
    }
    if (checkSite && !check.current) runCheck();
    else if (checkSite && check.current?.signal.aborted) runCheck();
  }}>
    <DisclosureSummary>{t("channel.siteEntry.connectionHelp")}</DisclosureSummary>
    {failedCheck ? <>
      <p role="status">{t("channel.siteEntry.temporaryLinkAdvice")}</p>
      <p>{t("channel.siteEntry.siteUnconfirmed")}</p>
    </> : checkSite ? <p role="status">{t(responded === null ? "channel.siteEntry.checkingSite" : "channel.siteEntry.siteResponded")}</p>
      : <p>{t("channel.siteEntry.connectionAdvice")}</p>}
    <GuideLink topic="site" />
  </details>;
}

/** Site connection precedes Welcome; room access stays with the room entry. */
export function ChannelSiteEntry({ channel, failure, fromRoom, restoring = false }: {
  restoring?: boolean;
  fromRoom?: boolean;
  channel: Pick<ChannelController, "connection" | "error" | "reconnect" | "canReplaceAttempt">;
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
  const unknownFailure = !channel.error || channel.error === "disconnected" || channel.error === "session_expired";
  const checkSite = unknownFailure && (retried || slow || channel.connection === "closed");
  const showConnectionHelp = checkSite || (!connecting && failure.connectionHelp);
  const showFailure = !connecting || channel.error === "session_expired";
  const reloadRequired = channel.error === "page_update_required" || channel.error === "room_runtime_unavailable";
  const browserBlocked = channel.error === "webassembly_unavailable" || channel.error === "secure_context_required";
  const updateRequired = channel.error === "domain_update_required";
  const nonNetworkError = reloadRequired || browserBlocked
    || updateRequired || channel.error === "invalid_credential";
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
      {connecting && <p role="status" className={slow ? undefined : "visually-hidden"}>{slow ? t("common.waitingLong") : title}</p>}
      {/* A long wait may be an attempt the network left open with no one at the other end, so it can be started again
          beside the wait, unless a new one could not be admitted. After a failure the same button leads. */}
      {(!connecting || slow && channel.canReplaceAttempt()) && !browserBlocked && <>
        {updateRequired && <GuideLink topic="appVersion" />}
        <Btn icon="refresh" tone={connecting ? undefined : "primary"} size={connecting ? "compact" : undefined}
          title={reloadRequired ? "common.refresh" : "channel.siteEntry.reconnect"}
          cap={reloadRequired ? "common.refresh" : "channel.siteEntry.reconnect"}
          onClick={reloadRequired ? () => window.location.reload() : channel.reconnect} />
      </>}
    </PageStatus>
  </main>;
}
