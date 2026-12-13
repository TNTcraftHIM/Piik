import { clientRuntimePort } from "./app-launch";
import { debugError, exportBrowserDebug, stringifyDebugValue } from "./debug";
import { downloadBlob, type DownloadOutcome } from "./download";
import { launcherPost } from "./launcher-request";
import { openLinkedDiagnostic, type AppDiagnosticFailure, type PageDiagnostic } from "./linked-diagnostic";

export type DiagnosticExportOutcome = DownloadOutcome | "app-pending";
export type DiagnosticExportOptions = NonNullable<Parameters<typeof exportBrowserDebug>[0]> & { includeHistory?: boolean };
export interface DiagnosticExportCoverage {
  app: "included" | "not_connected" | "unavailable" | "skipped";
  partial: boolean;
}

export async function downloadAppDiagnostic(
  report: PageDiagnostic, source: { mode: "local"; includeHistory?: boolean } | { mode: "linked"; scope: string },
  signal: AbortSignal, outcome: (state: DownloadOutcome) => void, coverage: (partial: boolean) => void,
): Promise<AppDiagnosticFailure | undefined> {
  let stage: "request" | "archive-body" = "request";
  let archive: Blob;
  let partial = report.page.partial === true;
  try {
    const response = await launcherPost("debug/export", {
      source, page: report.page, options: { includeNetworkAddresses: report.options.includeNetworkAddresses },
    }, signal);
    signal.throwIfAborted();
    if (!response.ok) {
      debugError("export", "app-unavailable", new Error("app_export_failed"), { status: response.status });
      return { reason: "http_error", httpStatus: response.status };
    }
    partial ||= response.headers.get("X-Piik-Diagnostic-Partial") === "true";
    stage = "archive-body";
    archive = await response.blob();
    signal.throwIfAborted();
  } catch (error) {
    signal.throwIfAborted();
    const recorded = debugError("export", "app-unavailable", error, { stage });
    return { reason: "request_failed", stage, error: recorded === undefined
      ? undefined : JSON.parse(stringifyDebugValue(recorded, report.options.includeNetworkAddresses)) };
  }
  coverage(partial);
  downloadBlob(archive, `piik-app-${reportTimestamp()}.zip`, { signal, outcome });
}

const reportTimestamp = () => new Date().toISOString().replace(/[:.]/g, "-");

export async function exportDiagnostics(
  appPort: number | undefined, launcher: boolean | undefined, signal: AbortSignal,
  outcome: (state: DiagnosticExportOutcome) => void, coverage: (value: DiagnosticExportCoverage) => void,
  pageOnly = false, options: DiagnosticExportOptions = {},
): Promise<void> {
  const selected = { includeNetworkAddresses: options.includeNetworkAddresses === true };
  const port = appPort ?? clientRuntimePort();
  const expectedApp = Boolean(launcher || port !== null || window.piikNativeWindow);
  const app: DiagnosticExportCoverage["app"] = expectedApp ? pageOnly ? "skipped" : "unavailable" : "not_connected";
  const linked = !pageOnly && !launcher && port !== null ? openLinkedDiagnostic(port, signal, (state, partial) => {
    if (state !== "cancelled") coverage({ app: "included", partial });
    outcome(state);
  }) : null;
  try {
    const page = JSON.parse(await exportBrowserDebug(selected));
    signal.throwIfAborted();
    const report = { page, options: selected };
    let failure: object | undefined;
    if (!pageOnly && launcher) {
      outcome("app-pending");
      failure = await downloadAppDiagnostic(report, { mode: "local", includeHistory: options.includeHistory || undefined }, signal, outcome,
        partial => coverage({ app: "included", partial }));
      if (!failure) return;
    } else if (!pageOnly && port !== null) {
      if (linked) {
        outcome("app-pending");
        const result = await linked.send(report);
        signal.throwIfAborted();
        if (result === true) return;
        failure = result ?? { reason: "linked_app_unavailable" };
      } else {
        failure = { reason: "popup_blocked" };
      }
    } else if (app === "unavailable") {
      failure = { reason: "no_runtime_port" };
    }
    const partial = page.partial === true || app === "unavailable" || app === "skipped";
    coverage({ app, partial });
    const pageReport = { ...page, app: { status: app, ...failure }, partial };
    downloadBlob(new Blob([JSON.stringify(pageReport, null, 2)], { type: "application/json" }),
      `piik-browser-${reportTimestamp()}.json`, { signal, outcome });
  } finally {
    linked?.close();
  }
}
