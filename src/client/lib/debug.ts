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

// Each kind of event keeps its own newest few hundred in an O(1) circular ring:
// an event repeated all session long cannot push out the rare one that explains a failure.
const MAX_EVENTS_PER_KIND = 512;
const MAX_BYTES = 8 * 1024 * 1024;
// Match the Long Animation Frames API's threshold (w3.org/TR/long-animation-frames/).
const LONG_ANIMATION_FRAME_MS = 50;
// Compact JSON envelope bytes for BrowserDebugEvent excluding dynamic values and optional truncated flag:
// {"sequence":,"at":,"elapsedMs":,"scope":,"event":,"details":}
const RECORD_ENVELOPE_BYTES = 61;
const TRUNCATED_FLAG_BYTES = 17; // ,"truncated":true
const TRUNCATED_VALUE_BYTES = 13; // "[truncated]"
const CIRCULAR_VALUE_BYTES = 12; // "[circular]"
const UNAVAILABLE_VALUE_BYTES = 15; // "[unavailable]"
const UNAVAILABLE_OBJECT_BYTES = 20; // {"unavailable":true}
const MIN_SLOT_BYTES = UNAVAILABLE_OBJECT_BYTES;
interface KindEntry { record: BrowserDebugEvent; bytes: number }
interface KindRing { slots: Array<KindEntry | undefined>; head: number; length: number; bytes: number }
const kinds = new Map<string, KindRing>();
const startedAt = new Date().toISOString();
const started = performance.now();
let sequence = 0, retainedBytes = 0, evictedEvents = 0, truncatedEvents = 0;
// While a report is being made, what the live owners say of themselves is its state.
let collecting: BrowserDebugEvent[] | null = null;

/** Exact UTF-8 byte length of JSON.stringify(text) without allocating an escaped string or TextEncoder buffer. */
function jsonStringBytes(text: string): number {
  let bytes = 2; // opening and closing quotes
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      if (code === 0x22 || code === 0x5c || code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d) {
        bytes += 2;
      } else if (code < 0x20) {
        bytes += 6; // \u00xx
      } else {
        bytes += 1;
      }
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < text.length) {
        const low = text.charCodeAt(i + 1);
        if (low >= 0xdc00 && low <= 0xdfff) { bytes += 4; i++; continue; }
      }
      bytes += 6; // lone high surrogate escaped as \udXXX by well-formed JSON.stringify
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes += 6; // lone low surrogate escaped as \udXXX
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function jsonNumberBytes(value: number): number {
  return Number.isFinite(value) ? String(value).length : 4;
}

function jsonValueBytes(value: DebugValue): number {
  if (typeof value === "string") return jsonStringBytes(value);
  if (typeof value === "number") return jsonNumberBytes(value);
  if (value === null) return 4;
  if (typeof value === "boolean") return value ? 4 : 5;
  if (Array.isArray(value)) {
    let bytes = 2;
    for (let i = 0; i < value.length; i++) {
      if (i > 0) bytes += 1;
      bytes += jsonValueBytes(value[i]!);
    }
    return bytes;
  }
  let bytes = 2, first = true;
  for (const key of Object.keys(value)) {
    if (!first) bytes += 1;
    first = false;
    bytes += jsonStringBytes(key) + 1 + jsonValueBytes(value[key]!);
  }
  return bytes;
}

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
const endpointField = /^(?:(?:local|remote|related|server|endpoint|peer|ip|source|destination|bind)?(?:address|host|hostname|ip|port)|url|urls|localCandidateUrl|remoteCandidateUrl)$/i;
const networkURL = /\b(?:(?:https?|wss?):\/\/|(?:stun|stuns|turn|turns):(?:\/\/)?)[^\s<>"')]+/gi;
function endpointURL(text: string, includeAddress: boolean): string {
  try {
    const url = new URL(text.replace(/^((?:stun|turn)s?):(?:\/\/)?/i, "$1://"));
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
  if (!text.includes(":")) return false;
  const halves = text.split("::");
  if (halves.length > 2) return false;
  const parseGroups = (part: string, allowIPv4: boolean): number | null => {
    if (part === "") return 0;
    const groups = part.split(":");
    let count = 0;
    for (let i = 0; i < groups.length; i++) {
      const group = groups[i]!;
      if (allowIPv4 && i === groups.length - 1 && group.includes(".")) {
        if (!isValidIPv4(group)) return null;
        count += 2;
      } else if (/^[0-9a-fA-F]{1,4}$/.test(group)) {
        count += 1;
      } else {
        return null;
      }
    }
    return count;
  };
  const left = parseGroups(halves[0]!, halves.length === 1);
  if (left === null) return false;
  if (halves.length === 1) return left === 8;
  const right = parseGroups(halves[1]!, true);
  return right !== null && left + right < 8;
}

function trailingEndpointBoundaryOk(source: string, end: number): boolean {
  const next = source[end];
  if (next === undefined) return true;
  if (/[A-Za-z0-9_.]/.test(next)) return false;
  if (next === ":" && source[end + 1] !== undefined && /[A-Za-z0-9_:]/.test(source[end + 1]!)) return false;
  return true;
}

function redactInlineEndpoints(text: string): string {
  let out = text.replace(networkURL, match => endpointURL(match, false));
  out = out.replace(/\[([0-9A-Fa-f:.]+)(?:%[A-Za-z0-9_.-]+)?\](?::(\d+))?/g, (match, addr: string, port: string | undefined, offset: number, source: string) => {
    if (!isValidIPv6(addr)) return match;
    if (port !== undefined) {
      return isValidPort(port) && trailingEndpointBoundaryOk(source, offset + match.length) ? "[endpoint]" : match;
    }
    return /\d/.test(addr) ? "[endpoint]" : match;
  });
  out = out.replace(/\d+\.\d+\.\d+\.\d+:\d+/g, (match, offset: number, source: string) => {
    const before = source[offset - 1];
    if (before !== undefined && /[A-Za-z0-9_.:]/.test(before)) return match;
    if (!trailingEndpointBoundaryOk(source, offset + match.length)) return match;
    const colon = match.lastIndexOf(":");
    return isValidIPv4(match.slice(0, colon)) && isValidPort(match.slice(colon + 1)) ? "[endpoint]" : match;
  });
  out = out.replace(/[0-9A-Fa-f:]*:[0-9A-Fa-f:.]*(?:%[A-Za-z0-9_.-]+)?/g, (match, offset: number, source: string) => {
    const before = source[offset - 1];
    const after = source[offset + match.length];
    if (before !== undefined && /[A-Za-z0-9_:]/.test(before)) return match;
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
    return /\d/.test(body) && isValidIPv6(body) ? `[endpoint]${suffix}` : match;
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

// Scrub inline secrets and drop secret/content fields at capture time while tracking exact
// compact JSON UTF-8 bytes of the retained value without JSON.stringify or TextEncoder work.
function sanitize(value: unknown, maxBytes = MAX_BYTES): { value: DebugValue; bytes: number; truncated: boolean } {
  let used = 0, truncated = false;
  const seen = new WeakSet<object>();
  const visit = (input: unknown): DebugValue => {
    if (typeof input !== "object" || input === null) {
      const primitive: DebugValue = typeof input === "string" ? safeText(input)
        : typeof input === "number" ? (Number.isFinite(input) ? input : null)
        : input === null || typeof input === "boolean" ? input : `[${typeof input}]`;
      const cost = typeof primitive === "string" ? jsonStringBytes(primitive)
        : typeof primitive === "number" ? jsonNumberBytes(primitive)
        : primitive === null ? 4 : primitive ? 4 : 5;
      if (used + cost > maxBytes) {
        truncated = true;
        used += TRUNCATED_VALUE_BYTES;
        return "[truncated]";
      }
      used += cost;
      return primitive;
    }
    if (seen.has(input)) { used += CIRCULAR_VALUE_BYTES; return "[circular]"; }
    seen.add(input);
    const startUsed = used;
    used += 2;
    try {
      if (Array.isArray(input)) {
        const values: DebugValue[] = [];
        for (const item of input) {
          const comma = values.length > 0 ? 1 : 0;
          if (used + comma + MIN_SLOT_BYTES > maxBytes) { truncated = true; break; }
          used += comma;
          values.push(visit(item));
        }
        return values;
      }
      const output: { [key: string]: DebugValue } = {};
      let count = 0;
      for (const key of Object.keys(input)) {
        const field = key.replace(/[-_]/g, "");
        if (key === "__proto__" || privateField.test(field) && !(/^has[A-Z]/.test(key) && typeof (input as Record<string, unknown>)[key] === "boolean")) continue;
        const name = safeText(key);
        let raw: unknown;
        try {
          raw = (input as Record<string, unknown>)[key];
        } catch {
          const existing = Object.prototype.hasOwnProperty.call(output, name);
          const oldBytes = existing ? jsonValueBytes(output[name]!) : 0;
          const keyCost = existing ? 0 : (count > 0 ? 1 : 0) + jsonStringBytes(name) + 1;
          if (used - oldBytes + keyCost + UNAVAILABLE_VALUE_BYTES > maxBytes) { truncated = true; break; }
          if (existing) used -= oldBytes;
          else count++;
          used += keyCost + UNAVAILABLE_VALUE_BYTES;
          output[name] = "[unavailable]";
          truncated = true;
          continue;
        }
        if (contentField.test(field) && (typeof raw === "string" || ArrayBuffer.isView(raw) || raw instanceof ArrayBuffer
          || Array.isArray(raw) && raw.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255))) continue;
        const existing = Object.prototype.hasOwnProperty.call(output, name);
        const oldBytes = existing ? jsonValueBytes(output[name]!) : 0;
        const keyCost = existing ? 0 : (count > 0 ? 1 : 0) + jsonStringBytes(name) + 1;
        if (used - oldBytes + keyCost + MIN_SLOT_BYTES > maxBytes) { truncated = true; break; }
        if (existing) used -= oldBytes;
        else count++;
        used += keyCost;
        output[name] = visit(raw);
      }
      return output;
    } catch {
      truncated = true;
      used = startUsed + UNAVAILABLE_OBJECT_BYTES;
      return { unavailable: true };
    }
    finally { seen.delete(input); }
  };
  const sanitized = visit(value);
  return { value: sanitized, bytes: used, truncated };
}

function errorDetails(error: unknown, operation = true, seen = new WeakSet<object>()): object {
  try {
    if (typeof error === "string" && operation) return { name: "string", message: error };
    if (!error || typeof error !== "object") return { name: error === null ? "null" : typeof error };
    if (seen.has(error)) return { cause: "[circular]" };
    seen.add(error);
    const nativeError = error instanceof Error || error instanceof DOMException;
    const stack = nativeError ? scriptFrames(error.stack) : [];
    const name = error instanceof DOMException ? error.name : error instanceof Error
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
    const headerBytes = RECORD_ENVELOPE_BYTES + jsonNumberBytes(seq) + jsonStringBytes(at) +
      jsonNumberBytes(elapsedMs) + jsonStringBytes(scope) + jsonStringBytes(event);
    const maxDetailsBytes = Math.max(MIN_SLOT_BYTES, MAX_BYTES - headerBytes - TRUNCATED_FLAG_BYTES);
    const safe = sanitize(details, maxDetailsBytes);
    const entry: BrowserDebugEvent = {
      sequence: seq, at, elapsedMs,
      scope, event, details: safe.value as BrowserDebugEvent["details"],
      ...(safe.truncated ? { truncated: true } : {}),
    };
    const recordBytes = headerBytes + safe.bytes + (safe.truncated ? TRUNCATED_FLAG_BYTES : 0);
    collecting?.push(entry);
    if (history) {
      retain(entry, recordBytes);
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

export function stringifyDebugValue(value: unknown, includeNetworkAddresses: boolean): string {
  return JSON.stringify(value, function(key, value) {
    if (includeNetworkAddresses) return value;
    const normalized = key.replace(/[-_]/g, "");
    if (key.toLowerCase() === "url" && typeof value === "string" && /^(?:stun|turn)s?:/i.test(value)) return endpointURL(value, false);
    if (key.toLowerCase() === "urls" && Array.isArray(value) && value.every(url => typeof url === "string"))
      return value.filter(url => /^(?:stun|turn)s?:/i.test(url)).map(url => endpointURL(url, false));
    if (key.toLowerCase() === "host" && typeof value === "string" && typeof this.port !== "number" && !/^(?:https?|wss?|stuns?|turns?):/i.test(value)) return value;
    if (endpointField.test(normalized) && (typeof value === "string" || typeof value === "number" && /port$/i.test(normalized))) return undefined;
    if (typeof value === "string") return redactInlineEndpoints(value);
    return value;
  }, 2);
}

async function makeReport() {
  const state: BrowserDebugEvent[] = collecting = [];
  try { return await writeReport(state); }
  finally { collecting = null; }
}

export async function boundedDiagnosticSample<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Diagnostic snapshot timed out")), 1_000);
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
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const userAgentData = await Promise.race([
          nav.userAgentData.getHighEntropyValues(["fullVersionList", "platformVersion", "architecture", "model"]),
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Browser version collection timed out")), 1_000); }),
        ]);
        environment = { ...environment, userAgentData };
      } finally { clearTimeout(timer); }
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
  const entry = typeof document !== "undefined" && document.querySelector?.<HTMLScriptElement>('script[type="module"][src]');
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

function scriptFrames(stack?: string) {
  const frames = [];
  for (const line of stack?.split("\n") ?? []) {
    const match = /(?:^\s*at\s+(?:.*?\()?|^.*?@)(https?:\/\/[^\s()]+):(\d+):(\d+)\)?\s*$/.exec(line);
    if (!match) continue;
    const frame = scriptLocation(match[1], Number(match[2]), Number(match[3]));
    if (frame) frames.push(frame);
  }
  return frames;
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
