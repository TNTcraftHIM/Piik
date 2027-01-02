import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { debugError } from "../../lib/debug";
import { exportDiagnostics, isAppDiagnosticHost, type DiagnosticApp, type DiagnosticExportCoverage, type DiagnosticExportOutcome } from "../../lib/diagnostic-export";
import { addressFindings, appFindings, buildBugReportIssueUrl, formatFeedbackSummary, resolveLocalizedFeedbackFields,
  siteCheckLabel, siteFindings, type FeedbackClient, type FeedbackIssueInput, type Finding } from "../../lib/feedback-issue";
import { runSelfCheck, type SelfCheckContext, type SelfCheckResult } from "../../lib/self-check";
import { diagnosticExportResult, type ChannelHelpTopic } from "../../ui/diagnosis";
import { useCopy, type CopyKey } from "../../ui/copy";
import { Glyph } from "../../ui/icons";
import { useLongWait } from "../../ui/long-wait";
import { useSurfaceDocument } from "../../ui/panel-window";
import { useClipboardResult } from "../../ui/use-clipboard-result";
import { ChannelSettingsActions, ChannelSettingsDialog } from "../../channel/components/ChannelSettingsDialog";
import { GuideLink } from "../GuideLink";
import { Btn, SwitchItem } from "./primitives";
import "./diagnostic-export.css";

/**
 * What a report from this page covers and what a check may reuse: the App the page hosts or links to, and the
 * channel's connection, error and ICE servers. Without a channel there is nothing for a check to reuse, so a page
 * that has none offers the report alone.
 */
type ReportScope = SelfCheckContext & {
  launcher?: boolean;
  diagnosticApp?: DiagnosticApp;
  build?: Pick<FeedbackIssueInput, "version" | "revision">;
};
const OpenReport = createContext<((topic?: ChannelHelpTopic) => void) | null>(null);

/** The side of Piik a report comes from, by the same facts the export uses to expect App records. */
function reportingClient(scope: ReportScope, owner: Document | null): FeedbackClient {
  if (isAppDiagnosticHost(scope.launcher, owner?.defaultView)) return "app";
  return scope.diagnosticApp !== undefined || scope.appConnected ? "browser-app" : "browser";
}

function CheckRow({ label, finding }: { label: CopyKey; finding: Finding }) {
  const { t } = useCopy();
  return <div className="lr-report-check-row" data-tone={finding.tone}>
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
        <CheckRow label={siteCheckLabel(result.channel)} finding={siteFindings[result.channel.siteStatus]} />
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
  const fields = resolveLocalizedFeedbackFields(issue, t);
  const facts = [fields.version, fields.client, fields.environment, fields.symptom].filter((value): value is string => Boolean(value));
  const clipboard = useClipboardResult(formatFeedbackSummary(issue, t));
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

type ExportState = "idle" | "busy" | DiagnosticExportOutcome;

function exportInProgress(state: ExportState) {
  return state === "app-pending" || state === "busy" || state === "requested" || state === "started";
}

/**
 * The entry to reporting a problem. A failure's help passes its topic, which the GitHub issue carries as its category.
 * The issue link never depends on the export: the person decides whether to attach a report, and where it went.
 */
export function ReportProblemButton({ quiet, size, topic, renderTrigger }: Pick<ComponentProps<typeof Btn>, "quiet" | "size"> & {
  topic?: ChannelHelpTopic; renderTrigger?: (open: () => void) => ReactNode;
}) {
  const show = useContext(OpenReport);
  const open = () => show?.(topic);
  return renderTrigger ? renderTrigger(open) : <Btn size={size} quiet={quiet} icon="bug" title="report.title" cap="report.title"
    hasPopup="dialog" hint="hint-debug-export" hintText="report.description" onClick={open} />;
}

// The page owns an export. Its trigger can disappear when a channel connects or a picture arrives.
export function DiagnosticScope({ value: scope = {}, children }: { value?: ReportScope; children?: ReactNode }) {
  const { t } = useCopy();
  const [topic, setTopic] = useState<ChannelHelpTopic>();
  const owner = useSurfaceDocument();
  const exportHeadingId = useId();
  const [debugExport, setDebugExport] = useState<ExportState>("idle");
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const [coverage, setCoverage] = useState<DiagnosticExportCoverage | null>(null);
  const [redactAddresses, setRedactAddresses] = useState(true);
  const [checkResult, setCheckResult] = useState<SelfCheckResult | null>(null);
  const [open, setOpen] = useState(false);
  const returnFocus = useRef<HTMLElement | null>(null);
  const busy = exportInProgress(debugExport);
  // The whole page stands below this entry, a long chat included, so it changes only with what it reads.
  const openReport = useCallback((nextTopic?: ChannelHelpTopic) => {
    // Keep an active download and its original redaction choice together across a close and reopen.
    if (!busy) {
      setTopic(nextTopic);
      setDebugExport("idle");
      setCoverage(null);
      setRedactAddresses(true);
    }
    setCheckResult(null);
    returnFocus.current = owner?.activeElement?.closest<HTMLElement>("button, a[href]") ?? null;
    setOpen(true);
  }, [busy, owner]);
  const appWaitStarted = useMemo(() => debugExport === "app-pending" ? performance.now() : undefined, [debugExport]);
  const offerPageOnly = useLongWait(appWaitStarted);
  const failed = debugExport === "failed";
  const result = debugExport !== "idle" && debugExport !== "busy" && diagnosticExportResult(debugExport, "page");
  function beginExport(pageOnly: boolean) {
    request.current?.abort();
    const controller = request.current = new AbortController();
    setDebugExport("busy");
    setCoverage(null);
    function update(state: DiagnosticExportOutcome) {
      if (controller.signal.aborted) return;
      setDebugExport(state);
      if (!exportInProgress(state)) setRedactAddresses(true);
    }
    void exportDiagnostics(scope.diagnosticApp, scope.launcher, controller.signal, update,
      value => { if (!controller.signal.aborted) setCoverage(value); }, pageOnly, { includeNetworkAddresses: !redactAddresses }).catch((error) => {
      if (controller.signal.aborted) return;
      debugError("export", "collector-failed", error, { collector: "download" });
      update("failed");
    });
  }
  const issue: FeedbackIssueInput = { ...scope.build, client: reportingClient(scope, owner), topic, selfCheck: checkResult };
  const hasCheck = !scope.launcher && (scope.channelConnection !== undefined || scope.iceServers !== undefined);
  // Keep the export action available when the summary becomes the next step.
  const exported = debugExport === "saved" || debugExport === "dispatched";
  const exportId = useId();
  const summaryId = useId();
  useLayoutEffect(() => {
    // The person may have moved to the connection check while the download was running.
    if (open && owner && owner.activeElement === owner.body && (exported || debugExport === "idle")) {
      owner.getElementById(exported ? summaryId : exportId)?.focus();
    }
  }, [open, owner, exported, debugExport, summaryId, exportId]);
  const action = failed ? "common.retry" : "debug.exportAction";
  return <OpenReport.Provider value={openReport}>
    {children}
    {open && <ChannelSettingsDialog compact className="c3-report-shell" title={t("report.title")} onClose={() => {
      setOpen(false);
      if (returnFocus.current?.isConnected) returnFocus.current.focus();
      returnFocus.current = null;
    }}>
      <div className="c3-settings-panels c3-report-dialog">
        {hasCheck && <ConnectionCheck scope={scope} result={checkResult} onResult={setCheckResult} />}
        <section className="lr-report-row" aria-labelledby={exportHeadingId}>
          <div className="lr-report-row-copy"><h3 id={exportHeadingId}>{t("debug.export")}</h3></div>
          <SwitchItem checked={redactAddresses} disabled={busy} onChange={setRedactAddresses}
            label={t("debug.redact")} description={t("debug.redactAddresses")} />
          {offerPageOnly && <div className="lr-report-fallback">
            <p role="status" className="lr-diagnostic-result">{t("debug.appUnconfirmed")}</p>
            <Btn size="compact" quiet icon="arrowDown" title="debug.pageOnly" cap="debug.pageOnly" onClick={() => beginExport(true)} />
          </div>}
          <div className="lr-report-row-action">
            <Btn id={exportId} size="compact" tone={exported ? undefined : "primary"} icon={failed ? "refresh" : "arrowDown"}
              title={action} cap={action} hint="hint-debug-export" hintText="debug.exportHint" hintPlace="below"
              busy={busy} disabled={busy} onClick={() => beginExport(false)} />
          </div>
          {result && <p role={failed ? "alert" : "status"} className={`lr-diagnostic-result${failed ? " c3-settings-error" : ""}`} data-result={debugExport}>
            {debugExport === "saved" && <Glyph name="check" size={14} />}{t(result)}
          </p>}
          {exported && coverage && <p role="status" className="lr-diagnostic-result">
            {t(coverage.app === "unavailable" ? "debug.appUnavailable" : coverage.app === "skipped" ? "debug.appSkipped"
              : coverage.partial ? "debug.partial" : coverage.app === "not_connected" ? "debug.pageOnlyNormal"
              : scope.launcher ? "debug.launcherAndApp" : "debug.pageAndApp")}
          </p>}
        </section>
        {exported ? <IssueSummaryAndActions issue={issue} summaryId={summaryId} />
          : <ChannelSettingsActions><IssueLink issue={issue} primary={false} /></ChannelSettingsActions>}
      </div>
    </ChannelSettingsDialog>}
  </OpenReport.Provider>;
}
