import { absoluteURL } from "./absolute-url";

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
 * history for a later report. The flag adds the frame gap probe, detailed samples from existing
 * reads and a console echo of each event.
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

// Each kind of event keeps its own newest few hundred in an O(1) circular ring:
// an event repeated all session long cannot push out the rare one that explains a failure.
const MAX_EVENTS_PER_KIND = 512;
// The history's size, and retainedBytes in the report, is an estimate of the memory it takes:
// a byte per character of text and key, two where one is beyond Latin-1, and a flat amount per value and per event.
const MAX_BYTES = 8 * 1024 * 1024;
const VALUE_BYTES = 8;
const EVENT_BYTES = 128;
// Leave room for the report envelope inside the App JSON reader’s 128 nested containers.
const MAX_DETAIL_DEPTH = 120;
const MAX_TEXT_LENGTH = 256 * 1024;
// One record stops here: with the key and text it may still add, it fits the whole budget.
const MAX_RECORD_BYTES = MAX_BYTES - 5 * MAX_TEXT_LENGTH;
// Match the Long Animation Frames API's threshold (w3.org/TR/long-animation-frames/).
const LONG_ANIMATION_FRAME_MS = 50;
interface KindEntry { record: BrowserDebugEvent; bytes: number }
interface KindRing { slots: Array<KindEntry | undefined>; head: number; length: number; bytes: number }
const kinds = new Map<string, KindRing>();
const startedAt = new Date().toISOString();
const started = performance.now();
let sequence = 0, retainedBytes = 0, evictedEvents = 0, truncatedEvents = 0;
// While a report is being made, what the live owners say of themselves is its state.
let collecting: BrowserDebugEvent[] | null = null;

function evictOldest(ring: KindRing): void {
  const oldest = ring.slots[ring.head]!;
  ring.slots[ring.head] = undefined;
  ring.head = (ring.head + 1) % MAX_EVENTS_PER_KIND;
  ring.length--;
  ring.bytes -= oldest.bytes;
  retainedBytes -= oldest.bytes;
  evictedEvents++;
}

function retain(record: BrowserDebugEvent, bytes: number): void {
  const name = `${record.scope}/${record.event}`;
  let ring = kinds.get(name);
  if (!ring) kinds.set(name, ring = { slots: [], head: 0, length: 0, bytes: 0 });
  if (ring.length === MAX_EVENTS_PER_KIND) evictOldest(ring);
  ring.slots[(ring.head + ring.length) % MAX_EVENTS_PER_KIND] = { record, bytes };
  ring.length++;
  ring.bytes += bytes;
  retainedBytes += bytes;
  // Over the whole budget, the kind that holds the most gives up its oldest.
  while (retainedBytes > MAX_BYTES) {
    let heaviest = ring;
    for (const candidate of kinds.values()) if (candidate.bytes > heaviest.bytes) heaviest = candidate;
    if (heaviest.length === 0) break;
    evictOldest(heaviest);
  }
}
// Match a secret value's field, not technical metadata such as grantCount or sdpLineNumber.
const privateField = /(?:token|password|passwd|passwordhash|secret|credential|credentials|cookie|cookies|authorization|privatekey|icepwd|ufrag|usernamefragment|sdp|grant)$|^(?:ownerkey|invitekey|candidate|username|title|displayname|imei|serialnumber|filename|filecontent|mediacontent|inputevents|serial|__proto__|constructor)$/i;
const contentField = /^(?:text|chattext|clipboard|clipboardtext|body|payload|data)$/i;
const endpointField = /^(?:(?:local|remote|related|server|endpoint|peer|ip|source|destination|bind)?(?:address|host|hostname|ip|port)|controlPort|sitePort|url|urls|localCandidateUrl|remoteCandidateUrl)$/i;
const networkURL = /\b(?:(?:https?|wss?):\/\/|(?:stun|stuns|turn|turns):(?:\/\/)?)[^\s<>"')]+/gi;
function parseEndpointURL(text: string): URL {
  return new URL(text.replace(/^((?:stun|turn)s?):(?:\/\/)?/i, "$1://"));
}
function endpointURL(text: string, includeAddress: boolean): string {
  try {
    const url = parseEndpointURL(text);
    const ice = /^(?:stun|turn)s?:$/.test(url.protocol);
    const transport = ice ? url.searchParams.get("transport") : null;
    const suffix = transport === "udp" || transport === "tcp" ? `?transport=${transport}` : "";
    return (includeAddress ? url.protocol + "//" + url.host : ice ? url.protocol : "[endpoint]") + suffix;
  } catch { return "[redacted URL]"; }
}

function isValidPort(text: string): boolean {
  if (!/^\d{1,5}$/.test(text)) return false;
  const port = Number(text);
  return port >= 1 && port <= 65535;
}

function isValidIPv4(text: string): boolean {
  const parts = text.split(".");
  return parts.length === 4 && parts.every(part => /^(?:0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255);
}

function isValidIPv6(text: string): boolean {
  // Every address has "::" or six colons. A refused parse throws, too slow for each time and line number of a report.
  return /::|(?::[^:]+){6}/.test(text) && absoluteURL(`http://[${text}]`) !== null;
}

function trailingEndpointBoundaryOk(source: string, end: number): boolean {
  const next = source[end];
  if (next === undefined) return true;
  if (next === ".") return !/[A-Za-z0-9_.-]/.test(source[end + 1] ?? "");
  if (/[A-Za-z0-9_]/.test(next)) return false;
  if (next === ":" && source[end + 1] !== undefined && /[A-Za-z0-9_:]/.test(source[end + 1]!)) return false;
  return true;
}

function redactInlineEndpoints(text: string, hosts?: ReadonlySet<string>): string {
  if (!text.includes(":")) return text;
  let out = text.replace(networkURL, match => endpointURL(match, false));
  out = out.replace(/\[([0-9A-Fa-f:.]+)(?:%[A-Za-z0-9_.-]+)?\](?::(\d+))?/g, (match, addr: string, port: string | undefined, offset: number, source: string) => {
    if (!isValidIPv6(addr)) return match;
    if (port !== undefined) {
      return isValidPort(port) && trailingEndpointBoundaryOk(source, offset + match.length) ? "[endpoint]" : match;
    }
    return /\d/.test(addr) || hosts?.has(addr.toLowerCase()) ? "[endpoint]" : match;
  });
  // Resolve mapped IPv6 before looking for dotted sockets.
  out = out.replace(/[0-9A-Fa-f]{0,4}:[0-9A-Fa-f:.]*(?:%[A-Za-z0-9_.-]+)?/g, (match, offset: number, source: string) => {
    const before = source[offset - 1];
    const after = source[offset + match.length];
    const label = before !== undefined && /[A-Za-z0-9_]/.test(before);
    if (before === ":") return match;
    if (after !== undefined && /[A-Za-z0-9_:]/.test(after)) return match;
    const zoneIndex = match.indexOf("%");
    let body: string;
    let suffix = "";
    if (zoneIndex >= 0) {
      body = match.slice(0, zoneIndex);
      if (match.endsWith(".")) suffix = ".";
    } else if (match.endsWith(".")) {
      body = match.slice(0, -1);
      suffix = ".";
    } else if (match.endsWith(":") && !match.endsWith("::")) {
      body = match.slice(0, -1);
      suffix = ":";
    } else {
      body = match;
    }
    // Prefer a complete address. Otherwise the regex can include a label's hex suffix.
    const bare = !label && isValidIPv6(body);
    const start = bare ? 0 : match.indexOf(":") + 1;
    const addr = body.slice(start);
    return (bare || isValidIPv6(addr)) && (/\d/.test(addr) || hosts?.has(addr.toLowerCase()))
      ? match.slice(0, start) + "[endpoint]" + suffix : match;
  });
  out = out.replace(/\d+\.\d+\.\d+\.\d+:\d+/g, (match, offset: number, source: string) => {
    const before = source[offset - 1];
    if (before !== undefined && /[A-Za-z0-9_.]/.test(before)) return match;
    if (!trailingEndpointBoundaryOk(source, offset + match.length)) return match;
    const colon = match.lastIndexOf(":");
    return isValidIPv4(match.slice(0, colon)) && isValidPort(match.slice(colon + 1)) ? "[endpoint]" : match;
  });
  return out;
}

const mightNeedTextScrub = /[:=]|-----|\b(?:Bearer|Basic)\s|piik-|\beyJ/i;

function safeText(value: string): string {
  if (!mightNeedTextScrub.test(value)) return value;
  return value
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, "[redacted private key]")
    .replace(/\bv=0\r?\n[\s\S]*/g, "[redacted SDP]")
    .replace(/(?:a=)?candidate:[^\r\n]+/gi, "[redacted ICE candidate]")
    .replace(/\b(?:set-cookie|cookie|authorization|proxy-authorization)\s*:[^\r\n]*/gi, "[redacted credential header]")
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;"']+/gi, "[redacted authorization]")
    .replace(/piik-(?:client-v\d+|channel-rooms)\.[A-Za-z0-9_-]+/g, "[redacted App capability]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[redacted token]")
    .replace(networkURL, text => endpointURL(text, true))
    .replace(/\b(?:[a-z0-9_-]*token|[a-z0-9_-]*grant|password|passwd|secret|authorization|cookie|ice-pwd|ice-ufrag|credential)["']?\s*[=:]\s*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s,;]+)/gi, "[redacted credential]")
    .replace(/\b(?:(?:blob|data|file):|content:\/\/)[^\s<>"')]+/gi, "[redacted resource]");
}

// Scrub inline secrets and drop secret/content fields at capture time, and estimate the size of what is left.
function sanitize(value: unknown): { value: DebugValue; bytes: number; truncated: boolean } {
  let bytes = 0, truncated = false;
  const seen = new WeakSet<object>();
  const text = (input: string): string => {
    let safe = safeText(input);
    if (safe.length > MAX_TEXT_LENGTH) {
      truncated = true;
      safe = "[truncated]";
    }
    bytes += safe.length * (/[^\0-\xff]/.test(safe) ? 2 : 1);
    return safe;
  };
  const full = () => bytes > MAX_RECORD_BYTES && (truncated = true);
  const visit = (input: unknown, depth = 0): DebugValue => {
    bytes += VALUE_BYTES;
    if (typeof input === "string") return text(input);
    if (typeof input === "number") return Number.isFinite(input) ? input : null;
    if (input === null || typeof input === "boolean") return input;
    if (typeof input !== "object") return `[${typeof input}]`;
    if (depth >= MAX_DETAIL_DEPTH) { truncated = true; return "[truncated]"; }
    if (seen.has(input)) return "[circular]";
    seen.add(input);
    try {
      if (Array.isArray(input)) {
        const values: DebugValue[] = [];
        for (const item of input) {
          if (full()) break;
          values.push(visit(item, depth + 1));
        }
        return values;
      }
      const output: { [key: string]: DebugValue } = {};
      for (const key of Object.keys(input)) {
        const field = key.replace(/[-_]/g, "");
        if (key === "__proto__" || privateField.test(field) && !(/^has[A-Z]/.test(key) && typeof (input as Record<string, unknown>)[key] === "boolean")) continue;
        if (full()) break;
        const name = text(key);
        let raw: unknown;
        try {
          raw = (input as Record<string, unknown>)[key];
        } catch {
          output[name] = "[unavailable]";
          truncated = true;
          continue;
        }
        if (contentField.test(field) && (typeof raw === "string" || ArrayBuffer.isView(raw) || raw instanceof ArrayBuffer
          || Array.isArray(raw) && raw.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255))) continue;
        output[name] = visit(raw, depth + 1);
      }
      return output;
    } catch {
      truncated = true;
      return { unavailable: true };
    }
    finally { seen.delete(input); }
  };
  return { value: visit(value), bytes, truncated };
}

function errorDetails(error: unknown, operation = true, seen = new WeakSet<object>()): object {
  try {
    if (typeof error === "string" && operation) return { name: "string", message: error };
    if (!error || typeof error !== "object") return { name: error === null ? "null" : typeof error };
    if (seen.has(error)) return { cause: "[circular]" };
    seen.add(error);
    const nativeError = error instanceof Error || error instanceof DOMException;
    const wasm = typeof WebAssembly !== "undefined" && error instanceof WebAssembly.RuntimeError;
    const stack = nativeError ? scriptFrames(error.stack, wasm) : [];
    const name = wasm ? "RuntimeError" : error instanceof DOMException ? error.name : error instanceof Error
      ? [TypeError, RangeError, ReferenceError, SyntaxError, URIError, EvalError, AggregateError].find(type => error instanceof type)?.name ?? "Error" : "object";
    const code = "code" in error ? error.code : nativeError && operation ? error.message : undefined;
    const safeCode = typeof code === "number" || typeof code === "string" && /^(?:[a-z][a-z0-9]*(?:_[a-z0-9]+)+|[A-Z][A-Z0-9_]+)$/.test(code);
    return { name, ...(safeCode && { code }),
      ...("errno" in error && (typeof error.errno === "number" || typeof error.errno === "string" && /^[A-Z0-9_]+$/.test(error.errno)) && { errno: error.errno }),
      ...(nativeError && operation && (!safeCode || error.message !== code) && { message: error.message }),
      ...(stack.length && { stack }),
      ...(nativeError && "cause" in error && { cause: errorDetails(error.cause, operation, seen) }) };
  } catch { return { name: "unavailable" }; }
}

function record(scope: string, event: string, details: DebugDetails, history: boolean): BrowserDebugEvent | undefined {
  try {
    const seq = ++sequence;
    const at = new Date().toISOString();
    const elapsedMs = performance.now() - started;
    const safe = sanitize(details);
    const entry: BrowserDebugEvent = {
      sequence: seq, at, elapsedMs,
      scope, event, details: safe.value as BrowserDebugEvent["details"],
      ...(safe.truncated ? { truncated: true } : {}),
    };
    collecting?.push(entry);
    if (history) {
      retain(entry, EVENT_BYTES + safe.bytes);
      if (safe.truncated) truncatedEvents++;
    }
    if (browserDebugProbes) console.info("[piik]", entry);
    return entry;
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

export function debugError(scope: string, event: string, error: unknown, details: DebugDetails = {}): DebugValue | undefined {
  const err = record(scope, event, { ...details, error: errorDetails(error, scope !== "window") }, true)?.details.error;
  return err === undefined ? undefined : structuredClone(err);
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
  const out: BrowserDebugEvent[] = [];
  for (const ring of kinds.values()) {
    for (let i = 0; i < ring.length; i++) {
      out.push(structuredClone(ring.slots[(ring.head + i) % MAX_EVENTS_PER_KIND]!.record));
    }
  }
  return out.sort((left, right) => left.sequence - right.sequence);
}

type DebugCollector = (current: () => boolean) => void | Promise<void>;
const exportCollectors = new Set<{ name: string; collect: DebugCollector }>();

// Live resource owners supply a current snapshot only when a report is requested.
export function registerDebugCollector(name: string, collect: DebugCollector): () => void {
  const entry = { name, collect };
  exportCollectors.add(entry);
  return () => { exportCollectors.delete(entry); };
}

type ExportOptions = { includeNetworkAddresses?: boolean };
let exporting: ReturnType<typeof makeReport> | null = null;

export async function exportBrowserDebug({ includeNetworkAddresses = false }: ExportOptions = {}): Promise<string> {
  const collection = exporting ??= makeReport().finally(() => { exporting = null; });
  const report = await collection;
  return stringifyDebugValue({ ...report, includeNetworkAddresses }, includeNetworkAddresses);
}

// A reconnect error can repeat an endpoint from a different record. Index only
// endpoint fields and ICE URLs, never room IDs, provider labels or host roles.
function observedHosts(value: unknown, hosts: Set<string>, key = "", parents = new Set<object>()): void {
  if (value && typeof value === "object") {
    if (parents.has(value)) return; // JSON.stringify owns reporting circular input.
    parents.add(value);
    if (Array.isArray(value)) {
      for (const item of value) observedHosts(item, hosts, key, parents);
    } else {
      for (const [field, item] of Object.entries(value)) {
        if (field.toLowerCase() === "host" && typeof item === "string" && typeof (value as { port?: unknown }).port === "number")
          hosts.add(item.toLowerCase());
        observedHosts(item, hosts, field, parents);
      }
    }
    parents.delete(value);
  } else if (typeof value === "string") {
    if (value.includes(":")) {
      for (const [url] of value.matchAll(networkURL)) {
        try { hosts.add(parseEndpointURL(url).hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase()); } catch { /* Already redacted. */ }
      }
    }
    if (endpointField.test(key.replace(/[-_]/g, "")) && !/port$/i.test(key)
      && !/^(?:https?|wss?|stuns?|turns?):/i.test(value) && (key.toLowerCase() !== "host" || /[.:]/.test(value))) {
      hosts.add(value.replace(/^\[([^\]]+)\](?::\d+)?$|^([^:]+):\d+$/, "$1$2").toLowerCase());
    }
  }
}

export function stringifyDebugValue(value: unknown, includeNetworkAddresses: boolean): string {
  const hosts = new Set<string>();
  if (!includeNetworkAddresses) observedHosts(value, hosts);
  return JSON.stringify(value, function(key, value) {
    if (includeNetworkAddresses) return value;
    const normalized = key.replace(/[-_]/g, "");
    if (key.toLowerCase() === "url" && typeof value === "string" && /^(?:stun|turn)s?:/i.test(value)) return endpointURL(value, false);
    if (key.toLowerCase() === "urls" && Array.isArray(value) && value.every(url => typeof url === "string"))
      return value.filter(url => /^(?:stun|turn)s?:/i.test(url)).map(url => endpointURL(url, false));
    if (key.toLowerCase() === "host" && typeof value === "string" && typeof this.port !== "number" && !/[.:]/.test(value)) return value;
    if (endpointField.test(normalized) && Array.isArray(value)) {
      // Array indices lose the field name. Keep structured samples for their own field checks.
      return value.filter(item => item !== null && typeof item === "object" && !Array.isArray(item));
    }
    if (endpointField.test(normalized) && (typeof value === "string" || typeof value === "number" && /port$/i.test(normalized))) return undefined;
    const isError = /^(?:message|error|errorText|detail|cause|causes|stack)$/i.test(normalized);
    if (!isError) return typeof value === "string" ? redactInlineEndpoints(value) : value;
    const ice = /^errortext$/i.test(normalized);
    const scrub = (item: string) => {
      const text = redactInlineEndpoints(item, hosts);
      return text.replace(/([\w-]+(?:\.[\w-]+)*)(?::(\d+)(?!\d|\.\w))?/g, (match, host: string, port: string | undefined, offset: number) => {
        if (!hosts.has(host.toLowerCase()) && !/\.(?:local|lan)$/i.test(host)
          && !(ice && isValidIPv4(host) && !/(?:version |Chrome\/)$/i.test(text.slice(Math.max(0, offset - 8), offset)))) return match;
        return port && (!isValidPort(port) || !trailingEndpointBoundaryOk(text, offset + match.length))
          ? "[endpoint]:" + port : "[endpoint]";
      });
    };
    if (typeof value === "string") return scrub(value);
    if (Array.isArray(value)) return value.map(item => typeof item === "string" ? scrub(item) : item);
    return value;
  }, 2);
}

async function makeReport() {
  const state: BrowserDebugEvent[] = collecting = [];
  try { return await writeReport(state); }
  finally { collecting = null; }
}

export async function boundedDiagnosticSample<T>(work: Promise<T>, onTimeout?: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error("Diagnostic snapshot timed out"));
        onTimeout?.();
      }, 1_000);
    })]);
  } finally { clearTimeout(timer); }
}

async function writeReport(state: BrowserDebugEvent[]) {
  const buildEnvironment = (import.meta as ImportMeta & { env?: Record<string, string> }).env;
  const collectorErrors: object[] = [];
  let environment: object = {};
  try {
    const nav = navigator as Navigator & { userAgentData?: { getHighEntropyValues(hints: string[]): Promise<object> } };
    environment = { userAgent: nav.userAgent, platform: nav.platform, language: nav.language,
      hardwareConcurrency: nav.hardwareConcurrency, visibility: document.visibilityState,
      online: nav.onLine, secureContext: globalThis.isSecureContext };
    if (nav.userAgentData) {
      const userAgentData = await boundedDiagnosticSample(nav.userAgentData.getHighEntropyValues(["fullVersionList", "platformVersion", "architecture", "model"]));
      environment = { ...environment, userAgentData };
    }
  } catch (error) { collectorErrors.push({ collector: "environment", error: errorDetails(error) }); }
  const collectors = [...exportCollectors];
  const retiredCollectors: string[] = [];
  await Promise.all(collectors.map(async entry => {
    const { name, collect } = entry;
    let active = true;
    try {
      await boundedDiagnosticSample(Promise.resolve().then(() => collect(() => active && collecting === state)));
      if (!exportCollectors.has(entry)) retiredCollectors.push(name);
    } catch (error) { collectorErrors.push({ collector: name, error: errorDetails(error) }); }
    finally { active = false; }
  }));
  const history = snapshot();
  for (const record of state) {
    if (record.event === "collector-failed") collectorErrors.push({ at: record.at, ...record.details });
  }
  return {
    capturedAt: new Date().toISOString(), startedAt,
    build: { version: buildEnvironment?.VITE_PIIK_VERSION ?? "development",
      revision: buildEnvironment?.VITE_PIIK_REVISION ?? "development" },
    asset: new URL(import.meta.url).pathname.split("/").at(-1),
    environment: sanitize(environment).value,
    history: { maxEventsPerKind: MAX_EVENTS_PER_KIND, maxBytes: MAX_BYTES, retainedBytes,
      retainedEvents: history.length, evictedEvents, truncatedEvents,
      firstSequence: history[0]?.sequence ?? null, lastSequence: history.at(-1)?.sequence ?? null,
      firstAt: history[0]?.at ?? null, lastAt: history.at(-1)?.at ?? null },
    partial: evictedEvents > 0 || truncatedEvents > 0 || state.some(record => record.truncated) || collectorErrors.length > 0,
    collectorErrors: sanitize(collectorErrors).value,
    collectors: { registered: collectors.map(entry => entry.name),
      absent: retiredCollectors.map(collector => ({ collector, reason: "owner_retired_during_collection" })) },
    probes: browserDebugProbes,
    // What the live owners said of themselves while this report was made.
    state,
    events: history,
  };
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

// Browser ErrorEvent supplies the script location. Stack text can contain URLs from a media failure.
function scriptLocation(filename: string, line: number, column: number): { asset: string; line: number; column: number } | undefined {
  if (!filename || !(line > 0)) return;
  const entry = typeof document !== "undefined" && document.querySelector<HTMLScriptElement>('script[type="module"][src]');
  if (!entry) return;
  try {
    const script = new URL(filename);
    const directory = new URL(".", entry.src);
    if (script.origin !== window.location.origin || new URL(".", script).href !== directory.href) return;
    const asset = script.pathname.slice(directory.pathname.length);
    if (!/^[\w.-]+\.js$/.test(asset) && script.href !== entry.src) return;
    return { asset, line, column };
  } catch { return; }
}

function scriptFrames(stack: string | undefined, wasm: boolean) {
  const frames = [];
  for (const line of stack?.split("\n") ?? []) {
    if (wasm) {
      // Keep coordinates only. A trap does not establish a Rust panic or identify the module.
      const trap = /^\s*at (?:[^()\s]+ \()?wasm:\/\/wasm\/[\da-f]+:wasm-function\[(\d{1,8})\]:0x([\da-f]{1,8})\)?$/i.exec(line);
      if (trap) {
        frames.push({ wasmFunction: Number(trap[1]), wasmOffset: Number.parseInt(trap[2], 16) });
        continue;
      }
    }
    const match = /(?:^\s*at\s+(?:.*?\()?|^.*?@)(https?:\/\/[^\s()]+):(\d+):(\d+)\)?\s*$/.exec(line);
    if (!match) continue;
    const frame = scriptLocation(match[1], Number(match[2]), Number(match[3]));
    if (frame) frames.push(frame);
  }
  return frames;
}

/** Capture once, before later room requests can displace or mix with the page's own files. */
export function recordPageLoad(): void {
  try { debugEvent("app", "page-load", pageLoad()); }
  catch { /* Timing data can be unavailable in a WebView. */ }
}

function pageLoad(): DebugDetails {
  const [page] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
  const mirror = window.__PIIK_ASSETS__;
  const files = (performance.getEntriesByType("resource") as PerformanceResourceTiming[]).flatMap(file => {
    const fromMirror = !!mirror && file.name.startsWith(mirror.base + "/assets/");
    const base = fromMirror ? mirror.base : window.location.origin;
    if (!file.name.startsWith(base + "/assets/")) return [];
    const path = file.name.slice(base.length);
    if (fromMirror && !mirror.integrity[path]) return [];
    // Never retain a filename, query, fragment or address, even in an unredacted export.
    const asset = /^\/assets\/[\w.-]+-[\w-]+\.(js|css|wasm|woff2)$/.exec(path)?.[1];
    return asset ? [{ asset, fromMirror, file }] : [];
  });
  return {
    debugStartedAtMs: started,
    opened: page?.type, lookupMs: page && page.domainLookupEnd - page.domainLookupStart,
    connectMs: page && page.connectEnd - page.connectStart, answeredAtMs: page?.responseStart,
    receivedAtMs: page?.responseEnd, domContentLoadedAtMs: page?.domContentLoadedEventEnd || undefined,
    files: files.length, lastFileAtMs: files.length ? Math.max(...files.map(({ file }) => file.responseEnd)) : undefined,
    slowest: files.sort((a, b) => b.file.duration - a.file.duration).slice(0, 3).map(({ asset, fromMirror, file }) => ({
      asset, fromMirror, startedAtMs: file.startTime, tookMs: file.duration, bytes: file.transferSize,
    })),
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
      for (const ring of kinds.values()) evictedEvents += ring.length;
      kinds.clear();
      retainedBytes = 0;
    },
    export: exportBrowserDebug,
  };
  const reportError = (event: ErrorEvent) => debugError("window", "error",
    event.error ?? (browserDebugProbes ? event.message : null), scriptLocation(event.filename, event.lineno, event.colno));
  const reportRejection = (event: PromiseRejectionEvent) => debugError("window", "unhandled-rejection", event.reason);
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
      export: (options?: ExportOptions) => Promise<string>;
    };
  }
}
