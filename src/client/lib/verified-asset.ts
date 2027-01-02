// The external shell sets __PIIK_ASSETS__ when it chooses a verified mirror.
// Without it, assets come from the page's own origin.

declare global {
  interface Window {
    /** The mirror the loader committed to, digests, and declared raw WASM byte caps; absent on same-origin. */
    __PIIK_ASSETS__?: {
      base: string;
      entry: string;
      integrity: Readonly<Record<string, string>>;
      wasmSizes?: Readonly<Record<string, number>>;
    };
    /** The loader is still choosing where the entry comes from, so index.html leaves its failure panel to it. */
    __piikBooting?: boolean;
    /** While starting from the mirror, retry once on the page's own origin. */
    __piikRetryEntry?: () => void;
    /** The first page, or its failure, has rendered. */
    __piikBootReady?: () => void;
    /** index.html's failure panel, for a page that cannot start. */
    __piikShowEntryFailure?: (wait?: "loading" | "slow") => void;
  }
}

/** A failed build key, optionally prefixed for one origin load in this tab. */
export const MIRROR_FAILED_KEY = "piik:asset-fallback";
// A new server supplies a digest. Older servers include the URL in the tab key.
const shareable = (entry: string) => /^[\w-]{43}$/.test(entry);
const RELOAD_ONCE = "!";
/**
 * The longest silence a working connection shows before its next bytes: a lossy phone link's retransmission backoff
 * reaches a few seconds. A mirror quieter than this has stalled; a slow one keeps sending and is never cut off.
 */
export const MIRROR_SILENCE_MS = 10_000;

function assetPath(url: string): string | null {
  try {
    const { pathname } = new URL(url, typeof location !== "undefined" ? location.href : "http://piik.invalid/");
    const index = pathname.lastIndexOf("/assets/");
    return index < 0 ? null : pathname.slice(index);
  } catch {
    return null;
  }
}

/** Places a build file on the page's own origin, for an AudioWorklet module, which cannot carry integrity. */
export function sameOriginAssetUrl(url: string): string {
  if (typeof location === "undefined" || !location.origin || location.origin === "null") return url;
  const path = assetPath(url);
  return path ? new URL(path, location.origin).href : url;
}

/** The mirror's copy of a build WASM file, its digest, and its declared raw byte size while using a mirror. */
export function externalAssetTarget(url: string): { url: string; integrity: string; size: number } | null {
  const assets = typeof window === "undefined" ? undefined : window.__PIIK_ASSETS__;
  const path = assets && assetPath(url);
  const integrity = path && assets.integrity[path];
  const size = path ? assets.wasmSizes?.[path] : undefined;
  return integrity && typeof size === "number" && Number.isSafeInteger(size) && size > 0
    ? { url: assets.base + path, integrity, size }
    : null;
}

/**
 * Whether this tab may use the mirror: it has not failed here, and the tab can remember if it does. Without that
 * memory an automatic reload could return to the same failed mirror.
 */
export function mirrorUsable(entry: string): boolean {
  try {
    const failed = sessionStorage.getItem(MIRROR_FAILED_KEY);
    // A rolling deploy may change the key during a reload.
    // Always finish that one navigation on the origin before trying again.
    if (failed?.startsWith(RELOAD_ONCE)) {
      if (failed === RELOAD_ONCE) sessionStorage.removeItem(MIRROR_FAILED_KEY);
      else sessionStorage.setItem(MIRROR_FAILED_KEY, failed.slice(RELOAD_ONCE.length));
      return false;
    }
    if (failed === entry) return false;
    const probe = MIRROR_FAILED_KEY + ":probe";
    sessionStorage.setItem(probe, "1");
    const writable = sessionStorage.getItem(probe) === "1";
    sessionStorage.removeItem(probe);
    if (!writable) return false;
  } catch {
    return false;
  }
  try {
    return !shareable(entry) || localStorage.getItem(MIRROR_FAILED_KEY) !== entry;
  } catch {
    return true;
  }
}

/** A manual retry requests one origin load, even if a different build answers the reload. */
export function retryFromOrigin(): void {
  try {
    const failed = sessionStorage.getItem(MIRROR_FAILED_KEY) ?? "";
    if (!failed.startsWith(RELOAD_ONCE)) sessionStorage.setItem(MIRROR_FAILED_KEY, RELOAD_ONCE + failed);
  } catch { /* A user-requested reload is safe even without a loop guard. */ }
  location.reload();
}

/**
 * Remembers for this tab that the mirror failed and reloads onto the page's own copy, at the address as the page has
 * left it. Returns false without reloading when the tab cannot remember, as a reload would only meet the mirror again.
 */
export function leaveMirror(): boolean {
  const entry = window.__PIIK_ASSETS__?.entry;
  if (!entry || !rememberMirrorFailure(entry, true)) return false;
  location.reload();
  return true;
}

/** Before any module runs, the page can fall back in place even if storage just became unavailable. */
export function rememberMirrorFailure(entry: string, reloading = false): boolean {
  // StorageEvent.url includes the document's query and fragment. Never
  // broadcast an invitation to another tab by updating shared storage.
  try {
    if (shareable(entry) && location.pathname === "/" && !location.search && !location.hash) {
      localStorage.setItem(MIRROR_FAILED_KEY, entry);
    }
  } catch { /* Shared storage is optional. */ }
  try {
    const guard = reloading ? RELOAD_ONCE + entry : entry;
    sessionStorage.setItem(MIRROR_FAILED_KEY, guard);
    return sessionStorage.getItem(MIRROR_FAILED_KEY) === guard;
  } catch {
    return false;
  }
}

/**
 * Reads a mirror file whole and returns it only when it matches its digest. A browser's own integrity check holds the
 * response until the last byte, so this reads the stream itself: a slow mirror is waited for as long as bytes keep
 * arriving, and one that goes silent is abandoned.
 */
async function readVerified(target: { url: string; integrity: string; size: number }, signal?: AbortSignal): Promise<ArrayBuffer> {
  const read = new AbortController();
  const stop = () => read.abort(signal?.reason);
  signal?.addEventListener("abort", stop, { once: true });
  let silence: ReturnType<typeof setTimeout> | undefined;
  const listen = () => {
    clearTimeout(silence);
    silence = setTimeout(() => read.abort(new DOMException("The mirror went silent", "TimeoutError")), MIRROR_SILENCE_MS);
  };
  try {
    listen();
    const response = await fetch(target.url, { mode: "cors", credentials: "omit", referrerPolicy: "no-referrer", signal: read.signal });
    if (!response.ok || !response.body) throw new Error(`Failed to fetch ${target.url} (${response.status})`);
    const reader = response.body.getReader();
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let received = 0;
    for (;;) {
      listen();
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > target.size) {
        read.abort(new Error(`${target.url} exceeded declared size (${target.size})`));
        await reader.cancel().catch(() => {});
        throw new Error(`${target.url} exceeded declared size (${target.size})`);
      }
      chunks.push(value);
    }
    if (received !== target.size) throw new Error(`${target.url} size mismatch (${received} !== ${target.size})`);
    const bytes = await new Blob(chunks).arrayBuffer();
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-384", bytes));
    if (`sha384-${btoa(String.fromCharCode(...digest))}` !== target.integrity) throw new Error(`${target.url} does not match its digest`);
    return bytes;
  } finally {
    clearTimeout(silence);
    signal?.removeEventListener("abort", stop);
  }
}

async function compileResponse(response: Response, signal?: AbortSignal): Promise<WebAssembly.Module> {
  if (!response.ok) throw new Error(`Failed to fetch WASM (${response.status})`);
  signal?.throwIfAborted();
  // Stream the response once. Cloning leaves a second copy queued while the
  // compiler reads the first, even when no fallback is needed.
  if (WebAssembly.compileStreaming && response.headers.get("Content-Type")?.toLowerCase() === "application/wasm") {
    return WebAssembly.compileStreaming(response);
  }
  // A server that labels the file with another type can still serve valid bytes.
  return WebAssembly.compile(await response.arrayBuffer());
}

/**
 * Compiles a build WebAssembly file. While the page uses a mirror, the mirror's copy is used once it matches its
 * digest; a mirror that fails, mismatches or goes silent gives way to the page's own copy.
 */
export async function compileVerifiedWasm(url: string, signal?: AbortSignal): Promise<WebAssembly.Module> {
  signal?.throwIfAborted();
  const mirror = externalAssetTarget(url);
  if (mirror && typeof crypto !== "undefined" && crypto.subtle) {
    try {
      return await WebAssembly.compile(await readVerified(mirror, signal));
    } catch {
      signal?.throwIfAborted();
    }
  }
  return await compileResponse(await fetch(sameOriginAssetUrl(url), { signal }), signal);
}
