import { clientRuntimePort } from "./app-launch";
import { debugError, exportBrowserDebug, stringifyDebugValue } from "./debug";
import { downloadBlob, type DownloadOutcome } from "./download";
import { launcherPost } from "./launcher-request";

export type DiagnosticExportOutcome = DownloadOutcome | "app-saved" | "app-pending";
export type DiagnosticExportOptions = NonNullable<Parameters<typeof exportBrowserDebug>[0]>;
export interface DiagnosticExportCoverage {
  app: "included" | "not_connected" | "unavailable" | "skipped";
  partial: boolean;
}

export async function exportDiagnostics(
  appPort: number | undefined, launcher: boolean | undefined, signal: AbortSignal,
  outcome: (state: DiagnosticExportOutcome) => void, coverage: (value: DiagnosticExportCoverage) => void,
  pageOnly = false, options: DiagnosticExportOptions = {},
): Promise<void> {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const selected = { includeNetworkAddresses: options.includeNetworkAddresses === true };
  const page = JSON.parse(await exportBrowserDebug(selected));
  signal.throwIfAborted();
  const port = appPort ?? clientRuntimePort();
  const expectedApp = Boolean(launcher || port !== null || window.piikNativeWindow);
  const app: DiagnosticExportCoverage["app"] = expectedApp ? pageOnly ? "skipped" : "unavailable" : "not_connected";
  let appFailure: { reason: "http_error"; httpStatus: number } | { reason: "no_runtime_port" }
    | { reason: "request_failed"; stage: "request" | "archive-body"; error?: ReturnType<typeof debugError> } | undefined
    = app === "unavailable" ? { reason: "no_runtime_port" } : undefined;
  if (!pageOnly && (launcher || port !== null)) {
    outcome("app-pending");
    let archive: Blob | undefined;
    let partial = page.partial === true;
    let stage: "request" | "archive-body" = "request";
    try {
      const body = { page, options: selected };
      const response = launcher ? await launcherPost("debug/export", body, signal)
        : await fetch(`http://127.0.0.1:${port}/diagnostics/export`, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
          credentials: "omit", redirect: "error", cache: "no-store", referrerPolicy: "no-referrer",
          signal,
        });
      signal.throwIfAborted();
      partial ||= response.headers.get("X-Piik-Diagnostic-Partial") === "true";
      if (launcher && response.ok) {
        stage = "archive-body";
        archive = await response.blob();
        signal.throwIfAborted();
      } else if (response.status === 204) {
        coverage({ app: "included", partial });
        outcome("app-saved");
        return;
      } else {
        appFailure = { reason: "http_error", httpStatus: response.status };
        debugError("export", "app-unavailable", new Error("app_export_failed"), { status: response.status });
      }
    } catch (error) {
      signal.throwIfAborted();
      const recordedError = debugError("export", "app-unavailable", error, { stage });
      appFailure = { reason: "request_failed", stage, error: recordedError === undefined
        ? undefined : JSON.parse(stringifyDebugValue(recordedError, selected.includeNetworkAddresses)) };
    }
    if (archive) {
      coverage({ app: "included", partial });
      downloadBlob(archive, `piik-app-${timestamp}.zip`, { signal, outcome });
      return;
    }
  }
  const partial = page.partial === true || app === "unavailable" || app === "skipped";
  coverage({ app, partial });
  const report = { ...page, app: { status: app, ...(app === "unavailable" ? appFailure : {}) }, partial };
  downloadBlob(new Blob([JSON.stringify(report, null, 2)], { type: "application/json" }),
    `piik-browser-${timestamp}.json`, { signal, outcome });
}
