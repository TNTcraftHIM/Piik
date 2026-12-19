import type { DownloadOutcome } from "./download";
import { debugEvent } from "./debug";

export const linkedDiagnosticParameter = "diagnostic-from";

export type PageDiagnostic = {
  page: Record<string, unknown>;
  options: { includeNetworkAddresses: boolean };
};
export type AppDiagnosticFailure =
  | { reason: "http_error"; httpStatus: number }
  | { reason: "request_failed"; stage: "request" | "archive-body"; error?: unknown };

const progressStates = new Set<DownloadOutcome>(["requested", "started", "saved", "cancelled", "dispatched", "unconfirmed", "failed"]);
const readyMessage = "piik-diagnostic-ready";
const reportMessage = "piik-diagnostic-report";
const resultMessage = "piik-diagnostic-result";

export function openLinkedDiagnostic(port: number, signal: AbortSignal, update: (state: DownloadOutcome, partial: boolean) => void) {
  const launcher = new URL(`http://127.0.0.1:${port}/app`);
  launcher.hash = new URLSearchParams({ [linkedDiagnosticParameter]: location.origin }).toString();
  const opened = window.open(launcher, "_blank", "popup,width=420,height=260");
  if (!opened) return null;
  debugEvent("export", "popup-opened");
  const popup: Window = opened;

  let ready = false, report: PageDiagnostic | undefined, sent = false;
  let downloadPartial: boolean | undefined, completedDownload = false;
  let finish!: (result: true | AppDiagnosticFailure | undefined) => void;
  const completed = new Promise<true | AppDiagnosticFailure | undefined>(resolve => { finish = resolve; });
  function sendWhenReady() {
    if (!ready || !report || sent || signal.aborted || popup.closed) return;
    sent = true;
    popup.postMessage({ type: reportMessage, report }, launcher.origin);
    debugEvent("export", "report-sent");
  }
  function receive(event: MessageEvent) {
    if (event.source !== popup || event.origin !== launcher.origin || signal.aborted) return;
    if (event.data?.type === readyMessage) {
      ready = true;
      sendWhenReady();
      return;
    }
    if (!sent || event.data?.type !== resultMessage) return;
    const { state, partial } = event.data;
    if (state === "unavailable") { finish(event.data.failure); return; }
    if (!progressStates.has(state) || typeof partial !== "boolean") return;
    downloadPartial = partial;
    update(state, partial);
    if (state !== "requested" && state !== "started") {
      completedDownload = true;
      finish(true);
    }
  }
  window.addEventListener("message", receive);
  const closed = window.setInterval(() => {
    // The caller enters app-pending just before send(). An earlier cancellation would be overwritten.
    if (!report || !popup.closed) return;
    update(downloadPartial === undefined ? "cancelled" : "unconfirmed", downloadPartial ?? false);
    finish(true);
  }, 250);
  const abort = () => finish(undefined);
  const leave = () => popup.close();
  signal.addEventListener("abort", abort, { once: true });
  window.addEventListener("pagehide", leave, { once: true });
  return {
    send(value: PageDiagnostic) {
      report = value;
      sendWhenReady();
      return completed;
    },
    close() {
      window.removeEventListener("message", receive);
      window.clearInterval(closed);
      signal.removeEventListener("abort", abort);
      window.removeEventListener("pagehide", leave);
      // Keep a dispatched browser download's source document alive for handoff.
      if (!completedDownload) popup.close();
    },
  };
}

/** The origin in the fragment only directs readiness. The message owns the scope. */
export function receiveLinkedDiagnostic(
  signal: AbortSignal,
  receive: (report: PageDiagnostic, scope: string,
    reply: (state: DownloadOutcome | "unavailable", partial?: boolean, failure?: AppDiagnosticFailure) => void) => void,
): boolean {
  const opener = window.opener as Window | null;
  const target = new URLSearchParams(location.hash.slice(1)).get(linkedDiagnosticParameter);
  if (!opener || opener.closed || !target) return false;
  try {
    const origin = new URL(target);
    if (origin.origin !== target || !["https:", "http:"].includes(origin.protocol)) return false;
  } catch { return false; }

  window.addEventListener("message", function accept(event: MessageEvent) {
    const report = event.data?.report as PageDiagnostic | undefined;
    if (event.source !== opener || event.origin !== target || event.data?.type !== reportMessage
      || !report?.page || typeof report.page !== "object" || Array.isArray(report.page)
      || typeof report.options?.includeNetworkAddresses !== "boolean") return;
    window.removeEventListener("message", accept);
    receive(report, event.origin, (state, partial, failure) =>
      opener.postMessage(failure ? { type: resultMessage, state, failure } : { type: resultMessage, state, partial }, event.origin));
  }, { signal });
  opener.postMessage({ type: readyMessage }, target);
  return true;
}
