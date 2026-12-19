// Reporting a problem: a diagnostic report saved on this device, a check the person runs of what this page reaches,
// and a GitHub issue they open themselves, prefilled with a short summary.
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { debugError } from "../../lib/debug";
import { clientRuntimePort } from "../../lib/app-launch";
import { exportDiagnostics, type DiagnosticExportCoverage, type DiagnosticExportOutcome } from "../../lib/diagnostic-export";
import { buildBugReportIssueUrl, formatFeedbackSummary, type FeedbackClient, type FeedbackIssueInput } from "../../lib/feedback-issue";
import { runSelfCheck, type AppCheckStatus, type IceGatheringOutcome, type SelfCheckContext, type SelfCheckResult,
  type SiteCheckStatus } from "../../lib/self-check";
import type { ChannelHelpTopic } from "../../ui/diagnosis";
import { useCopy, type CopyKey } from "../../ui/copy";
import { Glyph } from "../../ui/icons";
import { useLongWait } from "../../ui/long-wait";
import { useSurfaceDocument } from "../../ui/panel-window";
import { useClipboardResult } from "../../ui/use-clipboard-result";
import { ChannelSettingsActions, ChannelSettingsDialog } from "../../channel/components/ChannelSettingsDialog";
import { GuideLink } from "../GuideLink";
import { Btn, Pill, SwitchItem } from "./primitives";
import "./diagnostic-export.css";

/**
 * What a report from this page covers and what a check may reuse: the App the page hosts or links to, and the
 * channel's connection, error and ICE servers. Without a channel there is nothing for a check to reuse, so a page
 * that has none offers the report alone.
 */
export const DiagnosticScope = createContext<SelfCheckContext & { build?: Pick<FeedbackIssueInput, "version" | "revision"> }>({});

/** The side of Piik a report comes from, by the same facts the export uses to expect App records. */
function reportingClient(scope: SelfCheckContext, owner: Document | null): FeedbackClient {
  if (scope.launcher || owner?.defaultView?.piikNativeWindow) return "app";
  return (scope.appPort ?? clientRuntimePort()) !== null || scope.appConnected ? "browser-app" : "browser";
}

type Finding = { copy: CopyKey; tone?: "live" | "warn" };
// A stage the check did not need to look at, such as the App from its own window, has no row.
const siteFindings: Record<SiteCheckStatus, Finding | null> = {
  "reused-connected": { copy: "report.check.connected", tone: "live" },
  responded: { copy: "report.check.siteResponds" },
  unreachable: { copy: "report.check.siteUnreachable", tone: "warn" },
  "not-applicable": null,
};
const appFindings: Record<AppCheckStatus, Finding | null> = {
  "reused-launcher": null,
  "reused-connected": { copy: "report.check.connected", tone: "live" },
  "reused-pending": { copy: "report.check.appPending" },
  "not-connected": { copy: "report.check.appNotConnected" },
  reachable: { copy: "report.check.appFound" },
  incompatible: { copy: "report.check.appIncompatible", tone: "warn" },
  unavailable: { copy: "report.check.appMissing" },
};
// Finding addresses is the browser's part alone: it says nothing yet of a connection to anyone or of playback.
const addressFindings: Record<IceGatheringOutcome, Finding> = {
  "external-candidates": { copy: "report.check.addressesPublic", tone: "live" },
  "local-candidates-only": { copy: "report.check.addressesLocal", tone: "live" },
  "host-only-with-ice": { copy: "report.check.addressesLocalOnly", tone: "warn" },
  "no-candidates": { copy: "report.check.addressesNone", tone: "warn" },
  "gathering-incomplete": { copy: "report.check.addressesUnfinished" },
  "gathering-start-failed": { copy: "report.check.addressesNotStarted" },
  "webrtc-unavailable": { copy: "report.check.webrtcUnavailable", tone: "warn" },
};

function CheckRow({ label, finding }: { label: CopyKey; finding: Finding | null }) {
  const { t } = useCopy();
  return finding && <div className="lr-report-check-row" data-tone={finding.tone}>
    <dt>{t(label)}</dt>
    <dd><span className="lr-report-check-mark">{finding.tone && <Glyph name={finding.tone === "live" ? "check" : "alert"} />}</span>
      {t(finding.copy)}</dd>
  </div>;
}

/** The check runs only when the person asks; closing the dialog stops it. */
function ConnectionCheck({ scope, result, onResult }: {
  scope: SelfCheckContext; result: SelfCheckResult | null; onResult(result: SelfCheckResult | null): void;
}) {
  const { t } = useCopy();
  const [running, setRunning] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  function check() {
    request.current?.abort();
    const controller = request.current = new AbortController();
    setRunning(true);
    onResult(null);
    void runSelfCheck(scope, controller.signal).then(onResult, error => {
      if (!controller.signal.aborted) debugError("diagnostics", "self-check-failed", error);
    }).finally(() => {
      if (!controller.signal.aborted) setRunning(false);
    });
  }
  return <section className="lr-report-check" aria-labelledby="lr-report-check-title">
    <div className="lr-report-check-head">
      <h3 id="lr-report-check-title">{t("report.check.title")}</h3>
      <Btn icon="refresh" size="compact" quiet busy={running} disabled={running}
        title={result ? "report.check.again" : "report.check.run"} cap={result ? "report.check.again" : "report.check.run"} onClick={check} />
      <p>{t("report.check.about")}</p>
    </div>
    {result && <>
      <dl>
        <CheckRow label="report.check.site" finding={siteFindings[result.channel.siteStatus]} />
        <CheckRow label="report.check.app" finding={appFindings[result.app.status]} />
        <CheckRow label="report.check.addresses" finding={addressFindings[result.iceGathering.outcome]} />
      </dl>
      {result.suggestedTopics.map(topic => <GuideLink key={topic} topic={topic} />)}
    </>}
  </section>;
}

/**
 * The GitHub issue the person opens themselves, prefilled with a short summary, and that summary with the link to copy
 * for someone who reports on their behalf.
 */
function IssueAction({ issue }: { issue: FeedbackIssueInput }) {
  const { t } = useCopy();
  const url = buildBugReportIssueUrl(issue);
  const clipboard = useClipboardResult(`${formatFeedbackSummary(issue)}\n${url}`);
  const copy = clipboard.status === "copied" ? "common.copied" : clipboard.status === "failed" ? "common.copyFailed" : "report.copy";
  return <span className="lr-report-issue">
    <a className="lr-btn is-compact is-quiet" href={url} target="_blank" rel="noopener noreferrer">
      <span className="lr-cap">{t("report.github")}</span><span aria-hidden="true">↗</span>
    </a>
    <Btn icon={clipboard.status === "copied" ? "check" : "copy"} size="compact" quiet title={copy} textTooltip onClick={clipboard.copy} />
    <span role="status" aria-atomic="true" className="visually-hidden">{clipboard.status !== "idle" && t(copy)}</span>
  </span>;
}

/**
 * The entry to reporting a problem. A failure's help passes its topic, which the GitHub issue carries as its category.
 * The issue link never depends on the export: the person decides whether to attach a report, and where it went.
 */
export function ReportProblemButton({ quiet, size, topic, renderTrigger }: Pick<ComponentProps<typeof Btn>, "quiet" | "size"> & {
  topic?: ChannelHelpTopic; renderTrigger?: (open: () => void) => ReactNode;
}) {
  const { t } = useCopy();
  const scope = useContext(DiagnosticScope);
  const owner = useSurfaceDocument();
  const [debugExport, setDebugExport] = useState<"idle" | "busy" | DiagnosticExportOutcome>("idle");
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const [coverage, setCoverage] = useState<DiagnosticExportCoverage | null>(null);
  const [redactAddresses, setRedactAddresses] = useState(true);
  const [checkResult, setCheckResult] = useState<SelfCheckResult | null>(null);
  const [open, setOpen] = useState(false);
  const returnFocus = useRef<HTMLElement | null>(null);
  function openReport() {
    setRedactAddresses(true);
    setCheckResult(null);
    returnFocus.current = owner?.activeElement?.closest<HTMLElement>("button, a[href]") ?? null;
    setOpen(true);
  }
  const appWaitStarted = useMemo(() => debugExport === "app-pending" ? performance.now() : undefined, [debugExport]);
  const offerPageOnly = useLongWait(appWaitStarted);
  const busy = debugExport === "app-pending" || debugExport === "busy" || debugExport === "requested" || debugExport === "started";
  const failed = debugExport === "failed";
  const result = debugExport === "saved" ? "debug.saved"
    : debugExport === "cancelled" ? "channel.attachment.downloadCancelled"
    : debugExport === "dispatched" ? "channel.attachment.downloadSent"
    : debugExport === "unconfirmed" ? "channel.attachment.downloadUnconfirmed" : null;
  function beginExport(pageOnly: boolean) {
    request.current?.abort();
    const controller = request.current = new AbortController();
    setDebugExport("busy");
    setCoverage(null);
    void exportDiagnostics(scope.appPort, scope.launcher, controller.signal, state => {
      if (controller.signal.aborted) return;
      setDebugExport(state);
    }, value => { if (!controller.signal.aborted) setCoverage(value); }, pageOnly, { includeNetworkAddresses: !redactAddresses }).catch((error) => {
      if (controller.signal.aborted) return;
      debugError("export", "collector-failed", error, { collector: "download" });
      setDebugExport("failed");
    });
  }
  const exportAction = <Btn size="compact" tone="primary" title={failed ? "common.retry" : "debug.exportAction"} disabled={busy} busy={busy}
    hint={failed ? "debug-export-failed" : "hint-debug-export"} hintText={failed ? "debug.exportFailed" : "debug.exportHint"}
    hintTone={failed ? "bad" : busy ? "busy" : "off"} hintMotion={failed ? "still" : busy ? "progress" : "demo"}
    icon={failed ? "alert" : "arrowDown"} cap={failed ? "common.retry" : "debug.exportAction"}
    onClick={() => beginExport(false)} />;
  return <>
    {renderTrigger ? renderTrigger(openReport) : <Btn size={size} quiet={quiet} icon="cpu" title="report.title" cap="report.title"
      hintText="report.description" hasPopup="dialog" onClick={openReport} />}
    {open && <ChannelSettingsDialog title={t("report.title")} compact dismissOnBackdrop={!busy} onClose={() => {
      setOpen(false);
      returnFocus.current?.focus({ preventScroll: true });
    }}>
      <div className="c3-settings-panels c3-report-dialog">
        {scope.channelConnection !== undefined && <ConnectionCheck scope={scope} result={checkResult} onResult={setCheckResult} />}
        <div className="lr-diagnostic-export">
          <div className="lr-report-fields" role="group" aria-label={t("debug.options")}>
            <SwitchItem checked={redactAddresses} onChange={setRedactAddresses} label={t("debug.redactAddresses")} disabled={busy} />
            <p>{t("debug.redactAddressesHint")}</p>
            <p>{t("debug.privateContentExcluded")}</p>
          </div>
          {failed && <Pill icon="alert" tone="bad" comic="debug-export-failed" alert onDismiss={() => setDebugExport("idle")} label={t("debug.exportFailed")} />}
          {offerPageOnly && <Btn size="compact" quiet icon="arrowDown" title="debug.pageOnly" cap="debug.pageOnly"
            onClick={() => beginExport(true)} />}
          {result && <Pill icon={debugExport === "saved" ? "check" : "arrowDown"}
            tone={debugExport === "saved" ? "live" : "off"} onDismiss={() => setDebugExport("idle")} label={t(result)} />}
          {offerPageOnly && <p role="status" className="lr-diagnostic-result">{t("debug.appUnconfirmed")}</p>}
          {(debugExport === "saved" || debugExport === "dispatched") && coverage && <p role="status" className="lr-diagnostic-result">
            {t(coverage.app === "unavailable" ? "debug.appUnavailable" : coverage.app === "skipped" ? "debug.appSkipped"
              : coverage.partial ? "debug.partial" : coverage.app === "not_connected" ? "debug.pageOnlyNormal" : "debug.pageAndApp")}
          </p>}
        </div>
        <p>{t("report.githubNote")}</p>
      </div>
      <ChannelSettingsActions lead={<IssueAction issue={{ ...scope.build, client: reportingClient(scope, owner), topic, selfCheck: checkResult }} />}>
        {exportAction}
      </ChannelSettingsActions>
    </ChannelSettingsDialog>}
  </>;
}
