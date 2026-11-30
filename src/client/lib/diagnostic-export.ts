import { clientRuntimePort } from "./app-launch";
import { debugError, exportBrowserDebug } from "./debug";
import { downloadBlob, type DownloadOutcome } from "./download";

export type DiagnosticExportOutcome = DownloadOutcome | "app-saved" | "app-pending" | "app-failed";

export async function exportDiagnostics(
  appPort: number | undefined, launcher: boolean | undefined, signal: AbortSignal,
  outcome: (state: DiagnosticExportOutcome) => void, appMissing: () => void, pageOnly = false,
): Promise<void> {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  if (launcher) {
    const response = await fetch("/api/client-launcher/debug/export", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}", signal,
    });
    if (!response.ok) throw new Error("app_export_failed");
    downloadBlob(await response.blob(), `piik-app-${timestamp}.zip`, { signal, outcome });
    return;
  }
  const pageReport = await exportBrowserDebug();
  let report = pageReport;
  signal.throwIfAborted();
  const port = appPort ?? clientRuntimePort();
  if (pageOnly || port !== null || window.piikNativeWindow) {
    if (!pageOnly && port !== null) {
      outcome("app-pending");
      const url = `http://127.0.0.1:${port}/diagnostics/export`;
      try {
        const response = await fetch(url, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(JSON.parse(pageReport)),
          credentials: "omit", redirect: "error", cache: "no-store", referrerPolicy: "no-referrer",
          signal,
          targetAddressSpace: "loopback",
        } as RequestInit);
        if (response.status === 204) { outcome("app-saved"); return; }
        if (response.status === 500) { outcome("app-failed"); return; }
      } catch (error) {
        signal.throwIfAborted();
        debugError("export", "app-unavailable", error);
      }
    }
    report = JSON.stringify({ app: "missing", ...JSON.parse(pageReport) }, null, 2);
    appMissing();
  }
  downloadBlob(new Blob([report], { type: "application/json" }),
    `piik-browser-${new Date().toISOString().replace(/[:.]/g, "-")}.json`, { signal, outcome });
}
