import type { DownloadOutcome } from "./download";
import { debugEvent } from "./debug";

export const linkedDiagnosticParameter = "diagnostic-from";
/** A popup that never loads has no socket to enforce the App exchange deadline. */
const POPUP_LOAD_MS = 30_000;

/** A linked export belongs to the authenticated control connection that approved it. */
export interface DiagnosticTarget {
  readonly port: number;
  readonly diagnosticInstance?: string;
  readonly signal: AbortSignal;
}

export type PageDiagnostic = {
  page: Record<string, unknown>;
  options: { includeNetworkAddresses: boolean };
};
export type AppDiagnosticFailure =
  | { reason: "http_error"; httpStatus: number }
  | { reason: "request_failed"; stage: "request" | "archive-body"; error?: unknown };

const progressStates = new Set<DownloadOutcome>(["requested", "started", "saved", "cancelled", "dispatched", "unconfirmed", "failed"]);
const readyMessage = "piik-diagnostic-ready-v2";
const releasedReadyMessage = "piik-diagnostic-ready";
const reportMessage = "piik-diagnostic-report";
const resultMessage = "piik-diagnostic-result";

export function openLinkedDiagnostic(target: DiagnosticTarget, signal: AbortSignal, update: (state: DownloadOutcome, partial: boolean) => void) {
  if (!target.diagnosticInstance || target.signal.aborted) return null;
  const launcher = new URL(`http://127.0.0.1:${target.port}/app`);
  launcher.hash = new URLSearchParams({ [linkedDiagnosticParameter]: location.origin, "diagnostic-v": "2" }).toString();
  let opened: Window | null;
  try { opened = window.open(launcher, "_blank", "popup,width=420,height=260"); }
  catch { return null; }
  if (!opened) return null;
  debugEvent("export", "popup-opened");
  const popup: Window = opened;

  let port: MessagePort | undefined, report: PageDiagnostic | undefined, sent = false;
  let completedDownload = false, finished = false;
  let finish!: (result: true | AppDiagnosticFailure | undefined) => void;
  const completed = new Promise<true | AppDiagnosticFailure | undefined>(resolve => { finish = result => { finished = true; resolve(result); }; });
  const handshake = setTimeout(() => { if (!finished && !port && !popup.closed) finish(undefined); }, POPUP_LOAD_MS);
  function sendWhenReady() {
    if (finished || !port || !report || sent || signal.aborted || target.signal.aborted || popup.closed) return;
    sent = true;
    port.postMessage({ type: reportMessage, report });
    debugEvent("export", "report-sent");
  }
  function receive(event: MessageEvent) {
    if (finished || event.source !== popup || event.origin !== launcher.origin || signal.aborted) return;
    if (event.data?.type === readyMessage) {
      if (port) return;
      if (event.data.diagnosticInstance !== target.diagnosticInstance || !event.ports?.[0]) {
        event.ports?.[0]?.close();
        finish(undefined);
        return;
      }
      // Only the document that opened the verified socket holds the other end.
      port = event.ports[0];
      sendWhenReady();
      return;
    }
    if (!sent && event.data?.type === releasedReadyMessage) { finish(undefined); return; }
    if (event.data?.type !== resultMessage) return;
    const { state, partial } = event.data;
    if (state === "unavailable") { finish(event.data.failure); return; }
    if (!sent && state !== "cancelled" && state !== "unconfirmed") return;
    if (!progressStates.has(state) || typeof partial !== "boolean") return;
    update(state, partial);
    if (state !== "requested" && state !== "started") {
      completedDownload = true;
      finish(true);
    }
  }
  window.addEventListener("message", receive);
  const closed = window.setInterval(() => {
    // Wait for send() so app-pending cannot overwrite the outcome. A lost window gives no receipt.
    if (finished || !report || !popup.closed) return;
    update("unconfirmed", false);
    finish(true);
  }, 250);
  // Before handoff the page can still save its own report. After handoff only the popup knows the outcome.
  const retire = () => { if (!sent && !popup.closed) finish(undefined); };
  target.signal.addEventListener("abort", retire, { once: true });
  if (target.signal.aborted) retire();
  const abort = () => finish(undefined);
  const leave = () => popup.close();
  signal.addEventListener("abort", abort, { once: true });
  window.addEventListener("pagehide", leave, { once: true });
  return {
    get pending() { return !finished; },
    send(value: PageDiagnostic) {
      report = value;
      sendWhenReady();
      return completed;
    },
    close() {
      clearTimeout(handshake);
      port?.close();
      window.removeEventListener("message", receive);
      window.clearInterval(closed);
      target.signal.removeEventListener("abort", retire);
      signal.removeEventListener("abort", abort);
      window.removeEventListener("pagehide", leave);
      // Keep a dispatched browser download's source document alive for handoff.
      if (!completedDownload) popup.close();
    },
  };
}

/** Keep the instance check, page submission and archive on one local socket. */
export function receiveLinkedDiagnostic(
  signal: AbortSignal,
  save: (archive: Blob | null, reply: (state: DownloadOutcome) => void) => void,
): ((cancelled: boolean) => void) | undefined {
  const opener = window.opener as Window | null;
  const params = new URLSearchParams(location.hash.slice(1));
  const scope = params.get(linkedDiagnosticParameter);
  if (!opener || opener.closed || !scope || signal.aborted) return;
  try {
    const origin = new URL(scope);
    if (origin.origin !== scope || !["https:", "http:"].includes(origin.protocol)) return;
  } catch { return; }
  if (!params.has("diagnostic-v")) {
    // A 3.0 to 3.2 page cannot name the App instance, and hears an answer only after posting its report.
    // Leave the report unread and decline, so that page saves its own records at once.
    const decline = (event: MessageEvent) => {
      if (event.source !== opener || event.origin !== scope || event.data?.type !== reportMessage) return;
      window.removeEventListener("message", decline);
      opener.postMessage({ type: resultMessage, state: "unavailable" }, scope);
    };
    window.addEventListener("message", decline, { signal });
    opener.postMessage({ type: releasedReadyMessage }, scope);
    return;
  }
  if (params.get("diagnostic-v") !== "2") return;

  const { port1, port2 } = new MessageChannel();
  let socket: WebSocket;
  let phase: "hello" | "ready" | "submitted" | "archive" | "saving" | "done" = "hello";
  let partial = false;
  const chunks: Blob[] = [];
  const close = () => {
    port1.close();
    socket?.close();
    chunks.length = 0;
  };
  const reply = (state: DownloadOutcome | "unavailable", failure?: AppDiagnosticFailure) => {
    if (signal.aborted || phase === "done") return;
    if (state !== "requested" && state !== "started") {
      phase = "done";
      close();
    }
    opener.postMessage(failure ? { type: resultMessage, state, failure } : { type: resultMessage, state, partial }, scope);
  };
  const failed = (status?: number) => {
    if (signal.aborted || phase === "done") return;
    reply("unavailable", status ? { reason: "http_error", httpStatus: status }
      : { reason: "request_failed", stage: phase === "archive" ? "archive-body" : "request" });
    save(null, reply);
  };
  try {
    socket = new WebSocket(`ws://${location.host}/api/app-launcher/debug/linked`);
  } catch { failed(); return; }
  signal.addEventListener("abort", close, { once: true });
  socket.onopen = () => socket.send(JSON.stringify({ scope }));
  socket.onclose = () => { if (phase !== "saving") failed(); };
  port1.onmessage = ({ data }) => {
    if (signal.aborted || phase !== "ready" || data?.type !== reportMessage) return;
    const report = data.report as PageDiagnostic;
    if (!report?.page || typeof report.page !== "object" || Array.isArray(report.page)
      || typeof report.options?.includeNetworkAddresses !== "boolean" || socket.readyState !== WebSocket.OPEN) return failed();
    phase = "submitted";
    partial = report.page.partial === true;
    try { socket.send(JSON.stringify({ page: report.page, options: { includeNetworkAddresses: report.options.includeNetworkAddresses } })); }
    catch { failed(); }
  };
  socket.onmessage = ({ data }) => {
    if (signal.aborted || phase === "done" || phase === "saving") return;
    try {
      if (data instanceof Blob && phase === "archive") {
        if (data.size) chunks.push(data);
        return;
      }
      const message = JSON.parse(data);
      if (typeof message.error === "number") return failed(message.error);
      if (phase === "hello" && typeof message.diagnosticInstance === "string" && message.diagnosticInstance) {
        phase = "ready";
        opener.postMessage({ type: readyMessage, diagnosticInstance: message.diagnosticInstance }, scope, [port2]);
      } else if (phase === "submitted" && typeof message.partial === "boolean") {
        partial ||= message.partial;
        phase = "archive";
      } else if (phase === "archive" && message.complete === true && chunks.length) {
        phase = "saving";
        const archive = new Blob(chunks, { type: "application/zip" });
        close();
        save(archive, reply);
      } else failed();
    } catch { failed(); }
  };
  return cancelled => reply(cancelled && phase !== "saving" ? "cancelled" : "unconfirmed");
}
