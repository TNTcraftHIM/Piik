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
 * The developer's flag, `?debug=1` at load. The page always records what happens into a bounded
 * history for a later report; this flag only adds the active probes that cost work of their own:
 * the per-frame gap loop and the console echo of every event.
 */
export const browserDebugProbes = typeof window !== "undefined" &&
  new URLSearchParams(window.location.search).get("debug") === "1";

// Keep the developer's flag through App launch and room entry without carrying
// any other source-page parameters or credentials into the destination.
export function withBrowserDebug(target: string, enabled = browserDebugProbes): string {
  if (!enabled) return target;
  const url = new URL(target, window.location.href);
  url.searchParams.set("debug", "1");
  return url.href;
}

// Each kind of event keeps its own newest few hundred, as a system log keeps separate buffers:
// an event repeated all session long cannot push out the rare one that explains a failure.
const MAX_EVENTS_PER_KIND = 512;
const MAX_BYTES = 8 * 1024 * 1024;
// Match the Long Animation Frames API's threshold (w3.org/TR/long-animation-frames/).
const LONG_ANIMATION_FRAME_MS = 50;
interface Kind { entries: Array<{ record: BrowserDebugEvent; bytes: number }>; bytes: number }
const kinds = new Map<string, Kind>();
const startedAt = new Date().toISOString();
const started = performance.now();
let sequence = 0, retainedBytes = 0, evictedEvents = 0, truncatedEvents = 0;
// While a report is being made, what the live owners say of themselves is its state.
let collecting: BrowserDebugEvent[] | null = null;

function evictOldest(kind: Kind): void {
  const oldest = kind.entries.shift()!;
  kind.bytes -= oldest.bytes;
  retainedBytes -= oldest.bytes;
  evictedEvents++;
}

function retain(record: BrowserDebugEvent): void {
  const bytes = new TextEncoder().encode(JSON.stringify(record)).byteLength;
  const name = `${record.scope}/${record.event}`;
  let kind = kinds.get(name);
  if (!kind) kinds.set(name, kind = { entries: [], bytes: 0 });
  kind.entries.push({ record, bytes });
  kind.bytes += bytes;
  retainedBytes += bytes;
  if (kind.entries.length > MAX_EVENTS_PER_KIND) evictOldest(kind);
  // Over the whole budget, the kind that holds the most gives up its oldest.
  while (retainedBytes > MAX_BYTES) {
    let heaviest = kind;
    for (const candidate of kinds.values()) if (candidate.bytes > heaviest.bytes) heaviest = candidate;
    evictOldest(heaviest);
  }
}
const secretKey = /(?:token|password|passwd|secret|credential|authorization|cookie|private.?key|ice.?pwd|ufrag|usernamefragment|sdp|grant)|^(?:candidate|title|displayName|text|deviceId|groupId)$/i;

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

// The names the language and the platform define for an error. A name outside them is code's own
// text and is not kept. ECMAScript native errors, and the DOMException names table of Web IDL.
const ERROR_NAMES = new Set(["EvalError", "RangeError", "ReferenceError", "SyntaxError", "TypeError", "URIError", "AggregateError",
  "AbortError", "ConstraintError", "DataCloneError", "DataError", "EncodingError", "HierarchyRequestError", "InUseAttributeError",
  "InvalidAccessError", "InvalidCharacterError", "InvalidModificationError", "InvalidNodeTypeError", "InvalidStateError",
  "NamespaceError", "NetworkError", "NoModificationAllowedError", "NotAllowedError", "NotFoundError", "NotReadableError",
  "NotSupportedError", "OperationError", "OptOutError", "QuotaExceededError", "ReadOnlyError", "SecurityError",
  "TimeoutError", "TransactionInactiveError", "UnknownError", "VersionError", "WrongDocumentError", "OverconstrainedError"]);
const MAX_ERROR_FRAMES = 6;

/** Where in this page's own scripts an error was raised: path, line and column. Other origins and all other text are left out. */
function ownFrames(stack: unknown): string[] {
  if (typeof stack !== "string") return [];
  const frames: string[] = [];
  for (const match of stack.matchAll(/(https?:\/\/[^\s()]+?):(\d+):(\d+)/g)) {
    try {
      const url = new URL(match[1]);
      if (url.origin === window.location.origin) frames.push(`${url.pathname}:${match[2]}:${match[3]}`);
    } catch { /* Not an address. */ }
    if (frames.length === MAX_ERROR_FRAMES) break;
  }
  return frames;
}

/**
 * What failed, without what it said. A message is free text and can name a media address, so the
 * history keeps the error's defined name and where in the page's own code it was raised.
 */
function windowErrorCategory(error: unknown): object {
  try {
    const dom = typeof DOMException !== "undefined" && error instanceof DOMException;
    if (dom || error instanceof Error) {
      const frames = ownFrames(error.stack);
      return { name: ERROR_NAMES.has(error.name) ? error.name : dom ? "DOMException" : "Error",
        ...(dom && Number.isInteger(error.code) ? { code: error.code } : {}),
        ...(frames.length ? { frames } : {}) };
    }
  } catch { /* A rejection can carry any JavaScript value. */ }
  return { name: error === null ? "null" : typeof error };
}

function record(scope: string, event: string, details: DebugDetails, history: boolean): void {
  if (!/^[a-z][a-z-]{0,47}$/.test(scope) || !/^[a-z][a-z-]{0,47}$/.test(event)) return;
  try {
    const safe = sanitize(details);
    const record: BrowserDebugEvent = {
      sequence: ++sequence, at: new Date().toISOString(), elapsedMs: performance.now() - started,
      scope, event, details: safe.value as BrowserDebugEvent["details"],
      ...(safe.truncated ? { truncated: true } : {}),
    };
    collecting?.push(record);
    if (history) {
      retain(record);
      if (safe.truncated) truncatedEvents++;
    }
    if (browserDebugProbes) console.info("[piik]", record);
  } catch { /* Diagnostics must not interrupt the operation being observed. */ }
}

/** Something that happened. It enters the history, and the state of a report being made. */
export function debugEvent(scope: string, event: string, details: DebugDetails = {}): void {
  record(scope, event, details, true);
}

/**
 * A measurement that is taken again and again, or what a live owner says of itself for a report.
 * It is the state of the report being made and does not enter the history, which keeps what
 * happened. Taken outside a report it is kept only under the developer's probes. `details` is
 * called only when the sample has somewhere to go.
 */
export function debugSample(scope: string, event: string, details: () => DebugDetails): void {
  if (collecting === null && !browserDebugProbes) return;
  try { record(scope, event, details(), collecting === null); }
  catch { /* Diagnostics must not interrupt the operation being observed. */ }
}

export function debugError(scope: string, event: string, error: unknown, details: DebugDetails = {}): void {
  debugEvent(scope, event, { ...details, error: errorDetails(error) });
}

export function debugOperation(scope: string, event: string, details: DebugDetails = {}):
  (outcome: string, result?: DebugDetails, error?: unknown) => void {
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
  return structuredClone([...kinds.values()].flatMap(kind => kind.entries.map(({ record }) => record))
    .sort((left, right) => left.sequence - right.sequence));
}

const exportCollectors = new Set<{ name: string; collect: () => void | Promise<void> }>();

// Live resource owners supply a current snapshot only when a report is requested.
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
    history: { maxEventsPerKind: MAX_EVENTS_PER_KIND, maxBytes: MAX_BYTES, retainedBytes,
      retainedEvents: history.length, evictedEvents, truncatedEvents,
      firstSequence: history[0]?.sequence ?? null, lastSequence: history.at(-1)?.sequence ?? null,
      firstAt: history[0]?.at ?? null, lastAt: history.at(-1)?.at ?? null },
    partial: evictedEvents > 0 || truncatedEvents > 0 || collectorErrors.length > 0,
    collectorErrors: sanitize(collectorErrors).value,
    probes: browserDebugProbes,
    // What the live owners said of themselves while this report was made.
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

/**
 * Starts the page's passive recording, and the active probes only under the developer's flag.
 * The returned function stops both.
 */
export function installBrowserDebug(): () => void {
  window.__PIIK_DEBUG__ = {
    events: snapshot,
    clear: () => {
      for (const kind of kinds.values()) evictedEvents += kind.entries.length;
      kinds.clear();
      retainedBytes = 0;
    },
    export: exportBrowserDebug,
  };
  const reportWindowError = (event: "error" | "unhandled-rejection", error: unknown) => {
    if (browserDebugProbes) debugError("window", event, error);
    else debugEvent("window", event, { error: windowErrorCategory(error) });
  };
  const reportError = (event: ErrorEvent) =>
    reportWindowError("error", event.error ?? (browserDebugProbes ? event.message : null));
  const reportRejection = (event: PromiseRejectionEvent) => reportWindowError("unhandled-rejection", event.reason);
  window.addEventListener("error", reportError);
  window.addEventListener("unhandledrejection", reportRejection);
  const hasLongFrames = globalThis.PerformanceObserver?.supportedEntryTypes?.includes("long-animation-frame") ?? false;
  const observer = hasLongFrames ? new PerformanceObserver(list => recordLongFrames(list.getEntries())) : undefined;
  observer?.observe({ type: "long-animation-frame" });
  const unregister = observer && registerDebugCollector("long-animation-frame", () => recordLongFrames(observer.takeRecords()));
  const releaseFrameGaps = browserDebugProbes && typeof window.requestAnimationFrame === "function" ? observeFrameGaps() : undefined;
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
