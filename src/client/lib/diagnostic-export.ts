import { hasAndroidPickerHandoff } from "../native/activation";
import { debugError, exportBrowserDebug, stringifyDebugValue } from "./debug";
import { downloadBlob, type DownloadOutcome } from "./download";
import { launcherPost } from "./launcher-request";
import { openLinkedDiagnostic, type AppDiagnosticFailure, type DiagnosticTarget, type PageDiagnostic } from "./linked-diagnostic";

/** An App is expected even when it has not connected yet or its previous link has ended. */
export type DiagnosticApp = DiagnosticTarget | "unavailable";
export type DiagnosticExportOutcome = DownloadOutcome | "app-pending";
export type DiagnosticExportOptions = NonNullable<Parameters<typeof exportBrowserDebug>[0]>;
export interface DiagnosticExportCoverage {
  app: "included" | "not_connected" | "unavailable" | "skipped";
  partial: boolean;
}

/** The host determines expected coverage, never permission to send the page report. */
export function isAppDiagnosticHost(launcher: boolean | undefined, view: Window | null | undefined): boolean {
  return Boolean(launcher || view?.piikNativeWindow || hasAndroidPickerHandoff(view));
}

async function downloadAppDiagnostic(
  report: PageDiagnostic,
  signal: AbortSignal, outcome: (state: DownloadOutcome) => void, coverage: (partial: boolean) => void,
): Promise<AppDiagnosticFailure | undefined> {
  let stage: "request" | "archive-body" = "request";
  let archive: Blob;
  let partial = report.page.partial === true;
  try {
    const response = await launcherPost("debug/export", {
      source: { mode: "local" }, page: report.page, options: { includeNetworkAddresses: report.options.includeNetworkAddresses },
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
  saveAppDiagnostic(archive, signal, outcome);
}

const reportTimestamp = () => new Date().toISOString().replace(/[:.]/g, "-");

export function saveAppDiagnostic(archive: Blob, signal: AbortSignal, outcome: (state: DownloadOutcome) => void) {
  // Once the archive has arrived, a local save error must not trigger a page-only download.
  try {
    downloadBlob(archive, `piik-app-${reportTimestamp()}.zip`, { signal, outcome });
  } catch (error) {
    if (signal.aborted) return;
    debugError("export", "save-failed", error);
    outcome("failed");
  }
}

export async function exportDiagnostics(
  target: DiagnosticApp | undefined, launcher: boolean | undefined, signal: AbortSignal,
  outcome: (state: DiagnosticExportOutcome) => void, coverage: (value: DiagnosticExportCoverage) => void,
  pageOnly = false, options: DiagnosticExportOptions = {},
): Promise<void> {
  const selected = { includeNetworkAddresses: options.includeNetworkAddresses === true };
  const expectedApp = target !== undefined || isAppDiagnosticHost(launcher, window);
  const app: DiagnosticExportCoverage["app"] = expectedApp ? pageOnly ? "skipped" : "unavailable" : "not_connected";
  const available = target && target !== "unavailable" && !!target.diagnosticInstance && !target.signal.aborted;
  const linked = !pageOnly && !launcher && available ? openLinkedDiagnostic(target, signal, (state, partial) => {
    if (state === "saved" || state === "dispatched") coverage({ app: "included", partial });
    outcome(state);
  }) : null;
  try {
    const page = JSON.parse(await exportBrowserDebug(selected));
    signal.throwIfAborted();
    const report = { page, options: selected };
    let failure: object | undefined;
    if (!pageOnly && launcher) {
      outcome("app-pending");
      failure = await downloadAppDiagnostic(report, signal, outcome,
        partial => coverage({ app: "included", partial }));
      if (!failure) return;
    } else if (!pageOnly && available) {
      if (linked) {
        if (linked.pending) outcome("app-pending");
        const result = await linked.send(report);
        signal.throwIfAborted();
        if (result === true) return;
        failure = result ?? { reason: "linked_app_unavailable" };
      } else {
        failure = { reason: "popup_blocked" };
      }
    } else if (app === "unavailable") {
      failure = { reason: target ? "linked_app_unavailable" : "no_runtime_port" };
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
