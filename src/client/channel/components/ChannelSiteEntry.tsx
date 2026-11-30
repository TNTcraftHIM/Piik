import { useEffect, useMemo, useRef, useState } from "react";
import { useCopy } from "../../ui/copy";
import { useLongWait } from "../../ui/long-wait";
import { Glyph } from "../../ui/icons";
import { DiagnosticsButton } from "../../components/living/Header";
import { BrandLoader } from "../../components/living/BrandMark";
import type { ChannelController } from "../types";
import type { ChannelErrorPresentation } from "../../ui/error-presentation";
import { diagnosisGuide } from "../../ui/diagnosis";
import { currentSiteResponds } from "../site-health";
import { ChannelAction } from "./ChannelAction";
import "./channel-room-controls.css";
import "../../components/channel-diagnosis-help.css";

function SiteConnectionHelp({ checkSite }: { checkSite: boolean }) {
  const { lang, t } = useCopy();
  const [responded, setResponded] = useState<boolean | null>(null);
  const check = useRef<AbortController | null>(null);
  useEffect(() => () => check.current?.abort(), []);
  return <details className="c3-connection-help" onToggle={event => {
    check.current?.abort();
    setResponded(null);
    if (!checkSite || !event.currentTarget.open) return;
    const request = check.current = new AbortController();
    void currentSiteResponds(request.signal).then(result => {
      if (!request.signal.aborted) setResponded(result);
    });
  }}>
    <summary className="lr-btn is-compact is-quiet"><Glyph name="book" size={18} />{t("channel.siteEntry.connectionHelp")}</summary>
    {checkSite ? <p role="status">{t(responded === null ? "channel.siteEntry.checkingSite" :
      responded ? "channel.siteEntry.siteResponded" : "channel.siteEntry.siteUnconfirmed")}</p>
      : <p>{t("channel.siteEntry.connectionAdvice")}</p>}
    <a href={diagnosisGuide("site", lang).fallback} target="_blank" rel="noopener noreferrer">{t("diagnosis.guide")}</a>
  </details>;
}

/** Site connection precedes Welcome; room access stays with the room entry. */
export function ChannelSiteEntry({ channel, failure, diagnosticAppPort, restoring = false }: {
  restoring?: boolean;
  diagnosticAppPort?: number;
  channel: Pick<ChannelController, "connection" | "error" | "reconnect" | "joinAsNewIdentity">;
  failure: ChannelErrorPresentation;
}) {
  const { t } = useCopy();
  const connecting = restoring || channel.connection === "connecting" || channel.connection === "reconnecting";
  // A first join retries before it has a session ID, returning briefly to "connecting".
  const [retried, setRetried] = useState(false);
  if (!retried && channel.connection === "reconnecting") setRetried(true);
  // Neither the socket nor the join has a deadline of its own: a wait that outlasts attention says so and offers the check.
  const slow = useLongWait(useMemo(() => connecting ? performance.now() : undefined, [connecting]));
  const identityRejected = channel.error === "invalid_credential";
  const unknownFailure = !channel.error || channel.error === "disconnected" || channel.error === "session_expired";
  const checkSite = unknownFailure && (retried || slow || channel.connection === "closed");
  const showConnectionHelp = checkSite || (!connecting && failure.connectionHelp);
  const showFailure = !connecting || channel.error === "session_expired";
  const title = t(restoring ? "channel.backupControls.restoreBackup" : !connecting ? "channel.siteEntry.connectionFailed" : retried ? "channel.previewPage.reconnecting" : "channel.siteEntry.connecting");
  return <main className="c3-locked-room c3-site-entry" aria-labelledby="c3-site-entry-title">
    {connecting ? <BrandLoader /> : <Glyph name="signal" size={46} />}
    <h1 id="c3-site-entry-title">{title}</h1>
    <p className="c3-site-entry-address">{location.host}</p>
    {showFailure && failure.message && <p role="alert">{failure.message}</p>}
    {connecting ? <p role="status" className={slow ? undefined : "visually-hidden"}>{slow ? t("common.waitingLong") : title}</p>
        : <>
          {channel.error === "page_update_required"
            ? <ChannelAction icon="refresh" label={t("common.refresh")} primary onClick={() => window.location.reload()} />
            : <ChannelAction icon="refresh" label={identityRejected ? t("channel.siteEntry.retrySavedIdentity") : t("channel.siteEntry.reconnect")} onClick={channel.reconnect} />}
          {identityRejected && <>
            <ChannelAction icon="plus" label={t("channel.siteEntry.joinWithANewIdentity")} onClick={channel.joinAsNewIdentity} />
            <p>{t("channel.siteEntry.newIdentityNote")}</p>
          </>}
        </>}
    {showConnectionHelp && <SiteConnectionHelp key={`${location.origin}:${checkSite}`} checkSite={checkSite} />}
    {(!connecting || showConnectionHelp) && <DiagnosticsButton appPort={diagnosticAppPort} size="compact" quiet />}
  </main>;
}
