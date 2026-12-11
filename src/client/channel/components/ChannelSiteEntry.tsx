import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useCopy } from "../../ui/copy";
import { useLongWait } from "../../ui/long-wait";
import { DisclosureSummary } from "../../components/living/primitives";
import { PageStatus } from "../../components/living/PageStatus";
import { DiagnosticsButton } from "../../components/living/Header";
import type { ChannelController } from "../types";
import type { ChannelErrorPresentation } from "../../ui/error-presentation";
import { diagnosisGuide, diagnosisGuideLabel } from "../../ui/diagnosis";
import { Glyph } from "../../ui/icons";
import { currentSiteResponds } from "../site-health";
import { Btn } from "../../components/living/primitives";
import { WaitingGame } from "./WaitingGame";
import "./channel-room-controls.css";
import "../../components/channel-diagnosis-help.css";

export function SiteConnectionHelp({ checkSite, defaultOpen = false, children }: { checkSite: boolean; defaultOpen?: boolean; children?: React.ReactNode }) {
  const { lang, t } = useCopy();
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
      <a href={diagnosisGuide("publicAddress", lang)} target="_blank" rel="noopener noreferrer">
        <Glyph name="book" size={15} />{t(diagnosisGuideLabel("publicAddress"))}
      </a>
      <p>{t("channel.siteEntry.siteUnconfirmed")}</p>
    </> : checkSite ? <p role="status">{t(responded === null ? "channel.siteEntry.checkingSite" : "channel.siteEntry.siteResponded")}</p>
      : <p>{t("channel.siteEntry.connectionAdvice")}</p>}
    <a href={diagnosisGuide("site", lang)} target="_blank" rel="noopener noreferrer">
      <Glyph name="book" size={15} />{t(diagnosisGuideLabel("site"))}
    </a>
    {children}
  </details>;
}

/** Site connection precedes Welcome; room access stays with the room entry. */
export function ChannelSiteEntry({ channel, failure, diagnosticAppPort, diagnosticControl, restoring = false }: {
  restoring?: boolean;
  diagnosticAppPort?: number;
  diagnosticControl?: React.ReactNode;
  channel: Pick<ChannelController, "connection" | "error" | "reconnect">;
  failure: ChannelErrorPresentation;
}) {
  const { t } = useCopy();
  const connecting = restoring || channel.connection === "connecting" || channel.connection === "reconnecting";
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
  const nonNetworkError = reloadRequired || browserBlocked
    || channel.error === "domain_update_required" || channel.error === "invalid_credential";
  const title = t(restoring ? "channel.backupControls.restoreBackup" : !connecting ? "channel.siteEntry.connectionFailed" : retried ? "channel.previewPage.reconnecting" : "channel.siteEntry.connecting");
  const report = diagnosticControl === undefined
    ? <DiagnosticsButton appPort={diagnosticAppPort} size="compact" quiet />
    : diagnosticControl;
  return <main className="c3-site-entry" aria-labelledby="c3-site-entry-title">
    <PageStatus titleId="c3-site-entry-title" title={title} scene={!connecting && nonNetworkError ? "warning" : "signal-failed"} waiting={connecting ? <WaitingGame /> : undefined}
      help={showConnectionHelp ? <SiteConnectionHelp key={`${checkSite}:${!connecting}`} checkSite={checkSite} defaultOpen={!connecting && checkSite}>
        {report}
      </SiteConnectionHelp> : !connecting && report}>
      <p className="c3-site-entry-address">{location.host}</p>
      {showFailure && failure.message && <p role="alert">{failure.message}</p>}
      {connecting ? <p role="status" className={slow ? undefined : "visually-hidden"}>{slow ? t("common.waitingLong") : title}</p>
        : !browserBlocked && <Btn icon="refresh" tone="primary"
            title={reloadRequired ? "common.refresh" : "channel.siteEntry.reconnect"}
            cap={reloadRequired ? "common.refresh" : "channel.siteEntry.reconnect"}
            onClick={reloadRequired ? () => window.location.reload() : channel.reconnect} />}
    </PageStatus>
  </main>;
}
