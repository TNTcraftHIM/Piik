import { downloadBlob } from "./download";

type DebugValue = null | boolean | number | string | DebugValue[] | { [key: string]: DebugValue };
type DebugDetails = object;
interface BrowserDebugEvent {
  sequence: number;
  at: string;
  elapsedMs: number;
  scope: string;
  event: string;
  details: { [key: string]: DebugValue };
  truncated?: boolean;
}

/**
 * Whether the page records what happens, for a later report. Recording is the person's choice:
 * `?debug=1` makes it at load and the shared diagnostic control makes it while the page runs.
 * A report needs no recording: it always holds the state at the moment it is made.
 */
export let browserDebugEnabled = typeof window !== "undefined" &&
  new URLSearchParams(window.location.search).get("debug") === "1";
const recordingListeners = new Set<() => void>();
let releaseRecording: (() => void) | undefined;

/** Starts or stops recording while the page runs. Nothing reloads and what was recorded stays. */
export function setBrowserDebugRecording(recording: boolean): void {
  if (recording === browserDebugEnabled) return;
  browserDebugEnabled = recording;
  if (recording) releaseRecording = installRecording();
  else { releaseRecording?.(); releaseRecording = undefined; }
  for (const listener of recordingListeners) listener();
}
export function subscribeBrowserDebug(listener: () => void): () => void {
  recordingListeners.add(listener);
  return () => { recordingListeners.delete(listener); };
}
export const browserDebugRecording = (): boolean => browserDebugEnabled;
/** Recording, or a report being made: the two times an observation has somewhere to go. */
export const browserDebugActive = (): boolean => browserDebugEnabled || collecting !== null;

// Keep the explicit opt-in through App launch and room entry without carrying
// any other source-page parameters or credentials into the destination.
export function withBrowserDebug(target: string, enabled = browserDebugEnabled): string {
  if (!enabled) return target;
  const url = new URL(target, window.location.href);
  url.searchParams.set("debug", "1");
  return url.href;
}

const MAX_EVENTS = 8_192;
const MAX_BYTES = 8 * 1024 * 1024;
// Match the Long Animation Frames API's threshold (w3.org/TR/long-animation-frames/).
const LONG_ANIMATION_FRAME_MS = 50;
const events: Array<{ record: BrowserDebugEvent; bytes: number }> = [];
const startedAt = new Date().toISOString();
const started = performance.now();
let sequence = 0, retainedBytes = 0, evictedEvents = 0, truncatedEvents = 0;
// While a report is being made, what the live owners say of themselves is its state.
let collecting: BrowserDebugEvent[] | null = null;
const secretKey = /(?:token|password|passwd|secret|credential|authorization|cookie|private.?key|ice.?pwd|ufrag|usernamefragment|sdp|grant)|^(?:candidate|title|displayName|text)$/i;

function safeText(value: string): string {
  return value
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, "[redacted private key]")
    .replace(/\bv=0\r?\n[\s\S]*/g, "[redacted SDP]")
    .replace(/\b(?:set-cookie|cookie|authorization)\s*:[^\r\n]*/gi, "[redacted credential header]")
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;"']+/gi, "[redacted authorization]")
    .replace(/piik-client-v\d+\.[A-Za-z0-9_-]+/g, "[redacted Client capability]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[redacted token]")
    .replace(/\b(?:[a-z]*token|[a-z]*grant|password|passwd|secret|authorization|cookie|ice-pwd)["']?\s*[=:]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "[redacted credential]")
    .replace(/(?:https?|wss?):\/\/[^\s<>"')]+/gi, (text) => {
      try {
        const url = new URL(text);
        url.username = url.password = url.search = url.hash = "";
        return url.toString();
      } catch { return "[redacted URL]"; }
    })
    .replace(/data:[^\s]+/gi, "[redacted data URL]");
}

function sanitize(value: unknown): { value: DebugValue; truncated: boolean } {
  let remaining = 32_768, nodes = 0, truncated = false;
  const seen = new WeakSet<object>();
  const visit = (input: unknown, depth: number): DebugValue => {
    if (++nodes > 2_048 || depth > 6 || remaining <= 0) {
      truncated = true;
      return "[truncated]";
    }
    if (input === null || typeof input === "boolean") return input;
    if (typeof input === "number") return Number.isFinite(input) ? input : null;
    if (typeof input === "string") {
      const text = safeText(input);
      const length = Math.min(text.length, 8_192, remaining);
      remaining -= length;
      if (length < text.length) truncated = true;
      return text.slice(0, length);
    }
    if (typeof input !== "object") return `[${typeof input}]`;
    if (seen.has(input)) return "[circular]";
    seen.add(input);
    try {
      if (Array.isArray(input)) {
        if (input.length > 64) truncated = true;
        return input.slice(0, 64).map((item) => visit(item, depth + 1));
      }
      const output: { [key: string]: DebugValue } = {};
      const keys = Object.keys(input);
      if (keys.length > 128) truncated = true;
      for (const key of keys.slice(0, 128)) {
        // Codec fmtp parameters are not an SDP description or credential.
        if ((key !== "sdpFmtpLine" && secretKey.test(key)) || /^(?:data|payload|body|__proto__|constructor)$/i.test(key)) continue;
        const name = safeText(key).slice(0, 128);
        remaining -= name.length;
        try { output[name] = visit((input as Record<string, unknown>)[key], depth + 1); }
        catch { output[name] = "[unavailable]"; truncated = true; }
      }
      return output;
    } catch { truncated = true; return { unavailable: true }; }
  };
  return { value: visit(value, 0), truncated };
}

function errorDetails(error: unknown, depth = 0): object {
  if (depth > 3) return { cause: "[truncated]" };
  try {
    if (error instanceof Error || (typeof DOMException !== "undefined" && error instanceof DOMException)) {
      return { name: error.name, message: error.message, stack: error.stack,
        ...("cause" in error ? { cause: errorDetails(error.cause, depth + 1) } : {}) };
    }
    return { message: typeof error === "string" ? error : "Non-Error rejection", value: error };
  } catch { return { message: "Error details unavailable" }; }
}

export function debugEvent(scope: string, event: string, details: DebugDetails = {}): void {
  if (!browserDebugActive() || !/^[a-z][a-z-]{0,47}$/.test(scope) || !/^[a-z][a-z-]{0,47}$/.test(event)) return;
  try {
    const safe = sanitize(details);
    const record: BrowserDebugEvent = {
      sequence: ++sequence, at: new Date().toISOString(), elapsedMs: performance.now() - started,
      scope, event, details: safe.value as BrowserDebugEvent["details"],
      ...(safe.truncated ? { truncated: true } : {}),
    };
    collecting?.push(record);
    if (!browserDebugEnabled) return;
    const bytes = new TextEncoder().encode(JSON.stringify(record)).byteLength;
    events.push({ record, bytes });
    retainedBytes += bytes;
    if (safe.truncated) truncatedEvents++;
    while (events.length > MAX_EVENTS || retainedBytes > MAX_BYTES) {
      retainedBytes -= events.shift()!.bytes;
      evictedEvents++;
    }
    console.info("[piik]", record);
  } catch { /* Diagnostics must not interrupt the operation being observed. */ }
}

export function debugError(scope: string, event: string, error: unknown, details: DebugDetails = {}): void {
  if (browserDebugActive()) debugEvent(scope, event, { ...details, error: errorDetails(error) });
}

export function debugOperation(scope: string, event: string, details: DebugDetails = {}):
  (outcome: string, result?: DebugDetails, error?: unknown) => void {
  if (!browserDebugEnabled) return () => undefined;
  const operationId = sequence + 1;
  const began = performance.now();
  debugEvent(scope, `${event}-started`, { ...details, operationId });
  return (outcome, result = {}, error) => {
    const completed = { ...result, operationId, outcome, durationMs: performance.now() - began };
    if (error === undefined) debugEvent(scope, `${event}-completed`, completed);
    else debugError(scope, `${event}-completed`, error, completed);
  };
}

function snapshot(): BrowserDebugEvent[] {
  return structuredClone(events.map(({ record }) => record));
}

const exportCollectors = new Set<{ name: string; collect: () => void | Promise<void> }>();

// Live resource owners supply a current snapshot only when a report is requested. They are
// registered whether or not the page records, so that a report can always say how things stand.
export function registerDebugCollector(name: string, collect: () => void | Promise<void>): () => void {
  const entry = { name, collect };
  exportCollectors.add(entry);
  return () => { exportCollectors.delete(entry); };
}

let exporting: Promise<string> | null = null;
/** One report at a time: a second request made meanwhile receives the first. */
export function exportBrowserDebug(): Promise<string> {
  return exporting ??= makeReport().finally(() => { exporting = null; });
}

async function makeReport(): Promise<string> {
  const state: BrowserDebugEvent[] = collecting = [];
  try { return await writeReport(state); }
  finally { collecting = null; }
}

async function writeReport(state: BrowserDebugEvent[]): Promise<string> {
  const buildEnvironment = (import.meta as ImportMeta & { env?: Record<string, string> }).env;
  const collectorErrors: object[] = [];
  let environment: object = {};
  try {
    const nav = navigator as Navigator & { userAgentData?: { getHighEntropyValues(hints: string[]): Promise<object> } };
    environment = { userAgent: nav.userAgent, platform: nav.platform, language: nav.language,
      hardwareConcurrency: nav.hardwareConcurrency, visibility: document.visibilityState,
      online: nav.onLine, secureContext: globalThis.isSecureContext };
    if (nav.userAgentData) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const userAgentData = await Promise.race([
          nav.userAgentData.getHighEntropyValues(["fullVersionList", "platformVersion", "architecture"]),
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Browser version collection timed out")), 1_000); }),
        ]);
        environment = { ...environment, userAgentData };
      } finally { clearTimeout(timer); }
    }
  } catch (error) { collectorErrors.push({ collector: "environment", error: errorDetails(error) }); }
  await Promise.all([...exportCollectors].map(async ({ name, collect }) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.resolve().then(collect),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Diagnostic snapshot timed out")), 1_000); }),
      ]);
    } catch (error) { collectorErrors.push({ collector: name, error: errorDetails(error) }); }
    finally { clearTimeout(timer); }
  }));
  const history = snapshot();
  for (const record of history) {
    if (record.event === "collector-failed") collectorErrors.push({ at: record.at, ...record.details });
  }
  return JSON.stringify({
    capturedAt: new Date().toISOString(), startedAt,
    build: { version: buildEnvironment?.VITE_PIIK_VERSION ?? "development",
      revision: buildEnvironment?.VITE_PIIK_REVISION ?? "development" },
    asset: new URL(import.meta.url).pathname.split("/").at(-1),
    environment: sanitize(environment).value,
    history: { maxEvents: MAX_EVENTS, maxBytes: MAX_BYTES, retainedBytes,
      retainedEvents: history.length, evictedEvents, truncatedEvents,
      firstSequence: history[0]?.sequence ?? null, lastSequence: history.at(-1)?.sequence ?? null,
      firstAt: history[0]?.at ?? null, lastAt: history.at(-1)?.at ?? null },
    partial: evictedEvents > 0 || truncatedEvents > 0 || collectorErrors.length > 0,
    collectorErrors: sanitize(collectorErrors).value,
    // What the live owners said of themselves while this report was made. It needs no recording.
    recording: browserDebugEnabled,
    state: structuredClone(state),
    events: history,
  }, null, 2);
}

export async function downloadBrowserDebug(): Promise<void> {
  downloadBlob(new Blob([await exportBrowserDebug()], { type: "application/json" }),
    `piik-browser-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
}

interface LongAnimationFrame extends PerformanceEntry {
  scripts: ReadonlyArray<{ duration: number }>;
  styleAndLayoutStart: number;
  styleDuration?: number;
  layoutDuration?: number;
}

function recordLongFrames(entries: PerformanceEntry[]): void {
  for (const entry of entries as LongAnimationFrame[]) {
    debugEvent("performance", "long-animation-frame", {
      startElapsedMs: entry.startTime - started, durationMs: entry.duration,
      attributedScripts: entry.scripts.length,
      attributedScriptMs: entry.scripts.reduce((sum, script) => sum + script.duration, 0),
      styleAndLayoutStartElapsedMs: entry.styleAndLayoutStart ? entry.styleAndLayoutStart - started : null,
      styleDurationMs: entry.styleDuration ?? null, layoutDurationMs: entry.layoutDuration ?? null,
    });
  }
}

function observeFrameGaps(): () => void {
  let request: number | undefined, previous: number | undefined;
  const frame = (now: number) => {
    if (previous !== undefined && now - previous >= LONG_ANIMATION_FRAME_MS) {
      debugEvent("performance", "animation-frame-gap", { startElapsedMs: previous - started, durationMs: now - previous });
    }
    previous = now;
    request = window.requestAnimationFrame(frame);
  };
  const visibility = () => {
    if (request !== undefined) window.cancelAnimationFrame(request);
    previous = undefined;
    request = document.visibilityState === "visible" ? window.requestAnimationFrame(frame) : undefined;
  };
  visibility();
  document.addEventListener("visibilitychange", visibility);
  return () => {
    if (request !== undefined) window.cancelAnimationFrame(request);
    document.removeEventListener("visibilitychange", visibility);
  };
}

/** A report can be asked for from the page's start; recording begins here only if it was chosen at load. */
export function installBrowserDebug(): () => void {
  window.__PIIK_DEBUG__ = {
    events: snapshot,
    clear: () => { evictedEvents += events.length; events.length = 0; retainedBytes = 0; },
    export: exportBrowserDebug,
  };
  if (browserDebugEnabled) releaseRecording = installRecording();
  return () => { releaseRecording?.(); releaseRecording = undefined; };
}

function installRecording(): () => void {
  const reportError = (event: ErrorEvent) => debugError("window", "error", event.error ?? event.message);
  const reportRejection = (event: PromiseRejectionEvent) => debugError("window", "unhandled-rejection", event.reason);
  window.addEventListener("error", reportError);
  window.addEventListener("unhandledrejection", reportRejection);
  const hasLongFrames = globalThis.PerformanceObserver?.supportedEntryTypes?.includes("long-animation-frame") ?? false;
  const observer = hasLongFrames ? new PerformanceObserver(list => recordLongFrames(list.getEntries())) : undefined;
  observer?.observe({ type: "long-animation-frame" });
  const unregister = observer && registerDebugCollector("long-animation-frame", () => recordLongFrames(observer.takeRecords()));
  const releaseFrameGaps = typeof window.requestAnimationFrame === "function" ? observeFrameGaps() : undefined;
  debugEvent("app", "loaded", { longAnimationFrames: hasLongFrames, animationFrameGaps: !!releaseFrameGaps });
  return () => {
    observer?.disconnect();
    unregister?.();
    releaseFrameGaps?.();
    window.removeEventListener("error", reportError);
    window.removeEventListener("unhandledrejection", reportRejection);
  };
}

declare global {
  interface Window {
    __PIIK_DEBUG__?: {
      events: () => readonly BrowserDebugEvent[];
      clear: () => void;
      export: () => Promise<string>;
    };
  }
}
