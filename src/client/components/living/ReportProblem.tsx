// Reporting a problem in two steps: first the diagnostic report, whose export is the footer's primary action, with the
// issue one quiet step away; once the report is saved, the issue's facts and its GitHub action lead.
import { createContext, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { debugError } from "../../lib/debug";
import { clientRuntimePort } from "../../lib/app-launch";
import { exportDiagnostics, type DiagnosticExportCoverage, type DiagnosticExportOutcome } from "../../lib/diagnostic-export";
import { buildBugReportIssueUrl, formatFeedbackSummary, resolveFeedbackFields, type FeedbackClient, type FeedbackIssueInput } from "../../lib/feedback-issue";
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

/** The check runs only when the person asks; closing the dialog stops it, and its result joins the issue summary. */
function ConnectionCheck({ scope, result, onResult }: {
  scope: SelfCheckContext; result: SelfCheckResult | null; onResult(result: SelfCheckResult | null): void;
}) {
  const { t } = useCopy();
  const headingId = useId();
  const [running, setRunning] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  function check() {
    request.current?.abort();
    const controller = request.current = new AbortController();
    setRunning(true);
    onResult(null);
    void runSelfCheck(scope, controller.signal).then(found => {
      if (!controller.signal.aborted) onResult(found);
    }).catch(() => {}).finally(() => { if (!controller.signal.aborted) setRunning(false); });
  }
  return <section className="lr-report-row lr-report-check" aria-labelledby={headingId}>
    <div className="lr-report-row-head">
      <div className="lr-report-row-copy">
        <h3 id={headingId}>{t("report.check.title")}</h3>
        <p>{t("report.check.about")}</p>
      </div>
      <div className="lr-report-row-action">
        <Btn size="dense" quiet icon="refresh" busy={running} disabled={running}
          title={result ? "report.check.again" : "report.check.run"} cap={result ? "report.check.again" : "report.check.run"} onClick={check} />
      </div>
    </div>
    {result && <div className="lr-report-check-results">
      <dl>
        <CheckRow label="report.check.site" finding={siteFindings[result.channel.siteStatus]} />
        <CheckRow label="report.check.app" finding={appFindings[result.app.status]} />
        <CheckRow label="report.check.addresses" finding={addressFindings[result.iceGathering.outcome]} />
      </dl>
      {result.suggestedTopics.map(topic => <GuideLink key={topic} topic={topic} />)}
    </div>}
  </section>;
}

/** The GitHub issue's link, as the step's primary action or as a quiet way to report without a file. */
function IssueLink({ issue, primary }: { issue: FeedbackIssueInput; primary: boolean }) {
  const { t } = useCopy();
  return <a className={`lr-btn is-compact ${primary ? "is-primary" : "is-quiet"} lr-report-github`} href={buildBugReportIssueUrl(issue)}
    target="_blank" rel="noopener noreferrer">
    <span className="lr-cap">{t("report.github")}</span><span aria-hidden="true">↗</span>
  </a>;
}

/**
 * Once a report is saved: the exact non-private facts sent to GitHub right above the quiet copy fallback (left) and
 * the dialog's single primary GitHub action (bottom right).
 */
function IssueSummaryAndActions({ issue, summaryId }: { issue: FeedbackIssueInput; summaryId: string }) {
  const { t } = useCopy();
  const fields = resolveFeedbackFields(issue);
  const facts = [fields.version, fields.client, fields.environment, fields.symptom].filter((value): value is string => Boolean(value));
  const clipboard = useClipboardResult(`${formatFeedbackSummary(issue)}\n${buildBugReportIssueUrl(issue)}`);
  const copy = clipboard.status === "copied" ? "common.copied" : clipboard.status === "failed" ? "common.copyFailed" : "report.copy";
  return <>
    <section id={summaryId} tabIndex={-1} className="lr-report-summary-section" aria-label={t("report.summaryLabel")}>
      {facts.length > 0 && <div className="lr-report-preview">
        <div className="lr-report-preview-head">
          <span>{t("report.summaryLabel")}</span>
          {fields.checkSummary && <span className="lr-report-facts-check"><Glyph name="check" size={14} />{t("report.check.included")}</span>}
        </div>
        <p className="lr-report-facts" dir="ltr">{facts.join(" · ")}</p>
      </div>}
      <p className="lr-report-public-note">{t("report.githubNote")}</p>
    </section>
    <ChannelSettingsActions lead={<>
      <Btn icon={clipboard.status === "copied" ? "check" : "copy"} size="compact" quiet title={copy} cap={copy} onClick={clipboard.copy} />
      <span role="status" aria-atomic="true" className="visually-hidden">{clipboard.status !== "idle" && t(copy)}</span>
    </>}>
      <IssueLink issue={issue} primary />
    </ChannelSettingsActions>
  </>;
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
  const exportHeadingId = useId();
  const [debugExport, setDebugExport] = useState<"idle" | "busy" | DiagnosticExportOutcome>("idle");
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const [coverage, setCoverage] = useState<DiagnosticExportCoverage | null>(null);
  const [redactAddresses, setRedactAddresses] = useState(true);
  const [checkResult, setCheckResult] = useState<SelfCheckResult | null>(null);
  const [open, setOpen] = useState(false);
  const returnFocus = useRef<HTMLElement | null>(null);
  const busy = debugExport === "app-pending" || debugExport === "busy" || debugExport === "requested" || debugExport === "started";
  function openReport() {
    // Keep an active download and its original redaction choice together across a close and reopen.
    if (!busy) {
      setDebugExport("idle");
      setCoverage(null);
      setRedactAddresses(true);
    }
    setCheckResult(null);
    returnFocus.current = owner?.activeElement?.closest<HTMLElement>("button, a[href]") ?? null;
    setOpen(true);
  }
  const appWaitStarted = useMemo(() => debugExport === "app-pending" ? performance.now() : undefined, [debugExport]);
  const offerPageOnly = useLongWait(appWaitStarted);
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
  const issue: FeedbackIssueInput = { ...scope.build, client: reportingClient(scope, owner), topic, selfCheck: checkResult };
  const hasCheck = !scope.launcher && (scope.channelConnection !== undefined || scope.iceServers !== undefined);
  // The report comes first; once it is saved or handed to the browser, the issue it goes with is the next step.
  const exported = debugExport === "saved" || debugExport === "dispatched";
  const stepFocusId = useId();
  useLayoutEffect(() => {
    // The person may have moved to the connection check while the download was running.
    if (open && owner && owner.activeElement === owner.body && (exported || debugExport === "idle")) {
      owner.getElementById(stepFocusId)?.focus();
    }
  }, [open, owner, exported, debugExport, stepFocusId]);
  return <>
    {renderTrigger ? renderTrigger(openReport) : <Btn size={size} quiet={quiet} icon="bug" title="report.title" cap="report.title"
      hasPopup="dialog" hint="hint-debug-export" hintText="report.description" onClick={openReport} />}
    {open && <ChannelSettingsDialog compact className="c3-report-shell" title={t("report.title")} onClose={() => {
      setOpen(false);
      returnFocus.current?.focus();
    }}>
      <div className="c3-settings-panels c3-report-dialog">
        {hasCheck && <ConnectionCheck scope={scope} result={checkResult} onResult={setCheckResult} />}
        <section className="lr-report-row lr-diagnostic-export" aria-labelledby={exportHeadingId}>
          <div className="lr-report-row-copy"><h3 id={exportHeadingId}>{t("debug.export")}</h3></div>
          {!exported && <SwitchItem checked={redactAddresses} disabled={busy} onChange={setRedactAddresses}
            label={t("debug.redact")} description={t("debug.redactAddresses")} />}
          {offerPageOnly && <div className="lr-report-fallback">
            <p role="status" className="lr-diagnostic-result">{t("debug.appUnconfirmed")}</p>
            <Btn size="compact" quiet icon="arrowDown" title="debug.pageOnly" cap="debug.pageOnly" onClick={() => beginExport(true)} />
          </div>}
          {failed && <Pill icon="alert" tone="bad" comic="debug-export-failed" alert onDismiss={() => setDebugExport("idle")} label={t("debug.exportFailed")} />}
          {result && <Pill icon={debugExport === "saved" ? "check" : "arrowDown"}
            tone={debugExport === "saved" ? "live" : "off"} onDismiss={() => setDebugExport("idle")} label={t(result)} />}
          {exported && coverage && <p role="status" className="lr-diagnostic-result">
            {t(coverage.app === "unavailable" ? "debug.appUnavailable" : coverage.app === "skipped" ? "debug.appSkipped"
              : coverage.partial ? "debug.partial" : coverage.app === "not_connected" ? "debug.pageOnlyNormal" : "debug.pageAndApp")}
          </p>}
        </section>
        {exported ? <IssueSummaryAndActions issue={issue} summaryId={stepFocusId} />
          : <ChannelSettingsActions lead={<IssueLink issue={issue} primary={false} />}>
            <Btn id={stepFocusId} size="compact" tone="primary" icon="arrowDown" title="debug.exportAction" cap="debug.exportAction"
              hint="hint-debug-export" hintText="debug.exportHint" hintPlace="below" busy={busy} disabled={busy} onClick={() => beginExport(false)} />
          </ChannelSettingsActions>}
      </div>
    </ChannelSettingsDialog>}
  </>;
}
