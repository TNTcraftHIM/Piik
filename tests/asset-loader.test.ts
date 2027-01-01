import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MIRROR_REACH_MS, loadAssets, type AssetConfig } from "../src/client/asset-loader";
import { MIRROR_FAILED_KEY } from "../src/client/lib/verified-asset";
import { CONFIG_PLACEHOLDER, IMPORT_MAP_PLACEHOLDER, mirrorStallMs, writeEntryShells } from "../scripts/build-external-shell.mjs";

const MIRROR = "https://assets.piik.tv/v3.2.0";
const STALL_MS = 20_000;
const config: AssetConfig = {
  base: MIRROR,
  entryScript: "/assets/index-a.js",
  entryStyle: "/assets/index-b.css",
  preloads: ["/assets/react-c.js"],
  integrity: { "/assets/index-a.js": "sha384-a", "/assets/index-b.css": "sha384-b", "/assets/react-c.js": "sha384-c", "/assets/mod-d.wasm": "sha384-d" },
  wasmSizes: { "/assets/mod-d.wasm": 8 },
  probe: { good: "data:text/javascript,export default 1", bad: "data:text/javascript,export default 2" },
};

type Added = Record<string, unknown> & { tag: string; removed?: boolean; onload?: () => void; onerror?: () => void };

function page({ hostname = "room.example", pathname = "/r/abc", hash = "", search = "",
  storage = new Map<string, string>(), local = new Map<string, string>(),
  denied = false, readOnly = false, mirror = "answers" } = {}) {
  const added: Added[] = [];
  vi.stubGlobal("document", {
    head: { appendChild: (node: Added) => (added.push(node), node) },
    createElement: (tag: string) => ({ tag, remove() { (this as Added).removed = true; } }),
  });
  let deliver: ((list: { getEntries(): { name: string }[] }) => void) | undefined;
  vi.stubGlobal("PerformanceObserver", class {
    constructor(callback: typeof deliver) { deliver = callback; }
    observe() {}
    disconnect() { deliver = undefined; }
  });
  const reload = vi.fn();
  vi.stubGlobal("location", { hostname, pathname, hash, search, reload });
  const fetched = vi.fn((url: string, { signal }: RequestInit) => new Promise<Response>((answer, refuse) => {
    signal!.addEventListener("abort", () => refuse(signal!.reason));
    if (mirror === "partial" && url.endsWith(".js")) return;
    if (mirror !== "silent") answer(new Response("", { status: mirror === "answers" ? 200 : 404 }));
  }));
  vi.stubGlobal("fetch", fetched);
  const refuse = () => { throw new DOMException("denied", "SecurityError"); };
  const quota = () => { throw new DOMException("quota", "QuotaExceededError"); };
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => local.get(key) ?? null,
    setItem: (key: string, value: string) => void local.set(key, value),
  });
  vi.stubGlobal("sessionStorage", denied ? { getItem: refuse, setItem: refuse, removeItem: refuse }
    : {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: readOnly ? quota : (key: string, value: string) => void storage.set(key, value),
      removeItem: (key: string) => void storage.delete(key),
    });
  const view: Partial<Window> = { __piikShowEntryFailure: vi.fn() };
  vi.stubGlobal("window", view);
  const tags = () => added.filter(node => !node.removed).map(node =>
    `${node.tag}:${String(node.rel ?? node.type)}:${String(node.href ?? node.src)}${node.integrity ? ":verified" : ""}`);
  return { added, tags, view, reload, storage, fetched, watching: () => !!deliver, arrive: (...names: string[]) => deliver?.({ getEntries: () => names.map(name => ({ name })) }) };
}

const dependency = "link:modulepreload:/assets/react-c.js";
const entry = "script:module:/assets/index-a.js";
const ownLoading = ["link:stylesheet:/assets/index-b.css", "link:modulepreload:/assets/index-a.js", dependency];
const mirrorLoading = [`link:modulepreload:${MIRROR}/assets/react-c.js:verified`, `link:stylesheet:${MIRROR}/assets/index-b.css:verified`];
const mirrorEntry = `script:module:${MIRROR}/assets/index-a.js:verified`;
const settled = () => vi.advanceTimersByTimeAsync(0);

describe("the external shell's asset loader", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("chooses the mirror once it delivered the entry and its stylesheet, and runs the entry after the stylesheet", async () => {
    const { added, tags, view, watching, fetched } = page();
    loadAssets(config, Promise.resolve(true), STALL_MS);
    expect(view.__piikBooting).toBe(true);
    expect(tags()).toEqual([]);
    expect(view.__PIIK_ASSETS__).toBeUndefined();
    expect(watching()).toBe(false);
    await settled();
    const request = { mode: "cors", credentials: "omit", referrerPolicy: "no-referrer" };
    expect(fetched.mock.calls.map(([url]) => url)).toEqual([MIRROR + config.entryStyle, MIRROR + config.entryScript]);
    expect(fetched.mock.calls[0]![1]).toMatchObject({ ...request, integrity: "sha384-b" });
    expect(fetched.mock.calls[1]![1]).toMatchObject({ ...request, integrity: "sha384-a" });
    expect(tags()).toEqual(mirrorLoading);
    expect(added[1]).toMatchObject({ crossOrigin: "anonymous", referrerPolicy: "no-referrer", integrity: "sha384-b" });
    expect(watching()).toBe(true);
    expect(view.__PIIK_ASSETS__).toMatchObject({ base: MIRROR, integrity: config.integrity, wasmSizes: config.wasmSizes });
    added[1]!.onload!();
    expect(added.at(-1)).toMatchObject({ crossOrigin: "anonymous", referrerPolicy: "no-referrer", integrity: "sha384-a", src: MIRROR + config.entryScript });
    expect(tags()).toEqual([...mirrorLoading, mirrorEntry]);
    view.__piikBootReady!();
    expect(view.__piikBooting).toBe(false);
  });

  it("preloads local modules alongside CSS but starts the entry only after CSS loads", async () => {
    const failed = new Map([[MIRROR_FAILED_KEY, JSON.stringify([config.base, config.entryScript, config.entryStyle])]]);
    for (const [options, enforced] of [[{}, false], [{ hostname: "127.0.0.1" }, true], [{ pathname: "/app" }, true],
      [{ storage: failed }, true], [{ denied: true }, true], [{ readOnly: true }, true]] as const) {
      const { added, tags, view } = page(options);
      loadAssets(config, Promise.resolve(enforced), STALL_MS);
      await settled();
      expect(tags()).toEqual(ownLoading);
      added[0]!.onload!();
      expect(tags()).toEqual([...ownLoading, entry]);
      expect(view.__PIIK_ASSETS__).toBeUndefined();
    }
  });

  it("preloads each local module once and leaves failures to the stylesheet and entry", async () => {
    const { added, tags, view } = page();
    loadAssets({ ...config, preloads: [config.entryScript, ...config.preloads, ...config.preloads] }, Promise.resolve(false), STALL_MS);
    await settled();
    expect(tags()).toEqual(ownLoading);
    for (const hint of added.slice(1)) hint.onerror?.();
    expect(view.__piikShowEntryFailure).not.toHaveBeenCalled();
    added[0]!.onerror!();
    expect(view.__piikShowEntryFailure).toHaveBeenCalledOnce();
    expect(view.__piikBooting).toBe(false);
    expect(tags()).toEqual(ownLoading);
  });

  it("takes the page's own copy in place when the mirror is silent, slow or has no such file", async () => {
    for (const mirror of ["silent", "missing", "partial"]) {
      const { added, tags, view, watching, fetched, reload } = page({ mirror });
      loadAssets(config, Promise.resolve(true), STALL_MS);
      await vi.advanceTimersByTimeAsync(mirror === "silent" ? MIRROR_REACH_MS - 1 : 0);
      if (mirror === "silent") {
        expect(added).toEqual([]);
        await vi.advanceTimersByTimeAsync(1);
      }
      // An early error also releases the sibling without waiting for the deadline.
      expect(fetched).toHaveBeenCalledTimes(2);
      for (const [, { signal }] of fetched.mock.calls) expect(signal!.aborted).toBe(true);
      expect(tags()).toEqual(ownLoading);
      added[0]!.onload!();
      expect(tags()).toEqual([...ownLoading, entry]);
      expect(view.__PIIK_ASSETS__).toBeUndefined();
      expect(watching()).toBe(false);
      await vi.advanceTimersByTimeAsync(STALL_MS * 2);
      expect(reload).not.toHaveBeenCalled();
      added.at(-1)!.onerror!();
      expect(view.__piikShowEntryFailure).toHaveBeenCalledOnce();
    }
  });

  it("gives way in place when the mirror's stylesheet or entry is refused, and remembers it until the build changes", async () => {
    const unstyled = page();
    loadAssets(config, Promise.resolve(true), STALL_MS);
    await settled();
    unstyled.added[1]!.onerror!();
    expect(unstyled.tags()).toEqual([...mirrorLoading, ...ownLoading]);
    expect(unstyled.view.__PIIK_ASSETS__).toBeUndefined();

    const refused = page();
    loadAssets(config, Promise.resolve(true), STALL_MS);
    await settled();
    refused.added[1]!.onload!();
    refused.added.at(-1)!.onerror!();
    // The mirror's stylesheet is the same file and stays; the entry and its preloads come from the page's origin.
    expect(refused.tags()).toEqual([...mirrorLoading, mirrorEntry, dependency, entry]);
    expect(refused.view.__PIIK_ASSETS__).toBeUndefined();
    await vi.advanceTimersByTimeAsync(STALL_MS * 2);
    expect(refused.reload).not.toHaveBeenCalled();

    const silent = page({ mirror: "silent" });
    loadAssets(config, Promise.resolve(true), STALL_MS);
    await vi.advanceTimersByTimeAsync(MIRROR_REACH_MS);

    // Older servers without a mirror key keep the fallback in the current tab.
    for (const { storage } of [unstyled, refused, silent]) {
      const next = page({ storage });
      loadAssets(config, Promise.resolve(true), STALL_MS);
      expect(next.tags()).toEqual(ownLoading);
      expect(next.fetched).not.toHaveBeenCalled();

      for (const updated of [{ ...config, base: MIRROR + "/other" },
        { ...config, entryScript: "/assets/index-new.js", integrity: { ...config.integrity, "/assets/index-new.js": "sha384-new" } }]) {
        const changed = page({ storage: new Map(storage) });
        loadAssets(updated, Promise.resolve(true), STALL_MS);
        await settled();
        expect(changed.fetched.mock.calls[0]![0]).toBe(updated.base + config.entryStyle);
      }
    }
  });

  it("only remembers an opaque build key across visits from a clean home address", async () => {
    const local = new Map<string, string>();
    const current = { ...config, mirrorKey: "a".repeat(43) };
    for (const options of [{ hash: "#r=fixture" }, { search: "?key=fixture" }, { pathname: "/private" }]) {
      const guarded = page({ pathname: "/", ...options, local, mirror: "missing" });
      loadAssets(current, Promise.resolve(true), STALL_MS);
      await settled();
      expect(guarded.storage.get(MIRROR_FAILED_KEY)).toBe(current.mirrorKey);
      expect(local.size).toBe(0);
    }
    // Old unscoped session markers cannot block a new release.
    const storage = new Map([[MIRROR_FAILED_KEY, "1"]]);
    const first = page({ pathname: "/", storage, local, mirror: "missing" });
    loadAssets(current, Promise.resolve(true), STALL_MS);
    await settled();
    expect(first.fetched).toHaveBeenCalledTimes(2);
    expect([...local]).toEqual([[MIRROR_FAILED_KEY, current.mirrorKey]]);
    const other = page({ local, hash: "#r=fixture" });
    loadAssets(current, Promise.resolve(true), STALL_MS);
    expect(other.tags()).toEqual(ownLoading);
    const changed = page({ local });
    loadAssets({ ...current, mirrorKey: "b".repeat(43) }, Promise.resolve(true), STALL_MS);
    await settled();
    expect(changed.tags()).toEqual(mirrorLoading);
    expect(local.get(MIRROR_FAILED_KEY)).toBe(current.mirrorKey);
    changed.view.__piikBootReady!();
  });

  it("finishes a fallback on the origin even when a different build answers the reload", async () => {
    const first = page();
    loadAssets(config, Promise.resolve(true), STALL_MS);
    await vi.advanceTimersByTimeAsync(STALL_MS);
    expect(first.reload).toHaveBeenCalledOnce();
    const updated = { ...config, mirrorKey: "b".repeat(43) };
    const retry = page({ storage: first.storage });
    loadAssets(updated, Promise.resolve(true), STALL_MS);
    expect(retry.tags()).toEqual(ownLoading);
    expect(retry.fetched).not.toHaveBeenCalled();
    const fresh = page({ storage: first.storage });
    loadAssets(updated, Promise.resolve(true), STALL_MS);
    await settled();
    expect(fresh.tags()).toEqual(mirrorLoading);
    fresh.view.__piikBootReady!();
  });

  it.each(["entryStyle", "entryScript"] as const)("skips the mirror when the %s digest is absent", async field => {
    const { fetched, tags } = page();
    loadAssets({ ...config, integrity: { ...config.integrity, [config[field]]: "" } }, Promise.resolve(true), STALL_MS);
    await settled();
    expect(tags()).toEqual(ownLoading);
    expect(fetched).not.toHaveBeenCalled();
  });

  it("waits while startup files keep arriving from the mirror and leaves a stalled one once", async () => {
    const { added, view, reload, storage, arrive } = page();
    loadAssets(config, Promise.resolve(true), STALL_MS);
    await settled();
    added[1]!.onload!();
    for (const file of ["index-a.js", "react-c.js", "ChannelPage-d.js"]) {
      await vi.advanceTimersByTimeAsync(STALL_MS - 1_000);
      arrive(`${MIRROR}/assets/${file}`);
    }
    // Requests to the server, other hosts and a file already counted do not hold a stalled start open.
    await vi.advanceTimersByTimeAsync(STALL_MS - 1_000);
    arrive("https://room.example/api/presence", "https://elsewhere.example/assets/x.js", `${MIRROR}/assets/index-a.js`);
    expect(reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(storage.get(MIRROR_FAILED_KEY)).toBe("!" + view.__PIIK_ASSETS__!.entry);
    expect(view.__piikBooting).toBe(false);
    const retry = page({ storage });
    loadAssets(config, Promise.resolve(true), STALL_MS);
    await settled();
    expect(retry.tags()).toEqual(ownLoading);
    expect(storage.get(MIRROR_FAILED_KEY)).toBe(view.__PIIK_ASSETS__!.entry);
    const updated = page({ storage });
    loadAssets({ ...config, entryStyle: "/assets/new.css", integrity: { ...config.integrity, "/assets/new.css": "sha384-new" } },
      Promise.resolve(true), STALL_MS);
    await settled();
    expect(updated.fetched.mock.calls[0]![0]).toBe(`${MIRROR}/assets/new.css`);
  });

  it("stops watching once the first page renders", async () => {
    const { added, view, reload } = page();
    loadAssets(config, Promise.resolve(true), STALL_MS);
    await settled();
    added[1]!.onload!();
    view.__piikBootReady!();
    await vi.advanceTimersByTimeAsync(STALL_MS * 3);
    expect(reload).not.toHaveBeenCalled();
    expect(view.__piikShowEntryFailure).not.toHaveBeenCalled();
  });
});

describe("the external shell", () => {
  it("replaces the built entry tags with the import map, configuration and loader, and sizes the stall by the largest script", () => {
    const output = mkdtempSync(join(tmpdir(), "piik-external-shell-"));
    try {
      mkdirSync(join(output, "assets"));
      writeFileSync(join(output, "index.html"), "<!doctype html><html><head><title>Piik</title>"
        + '<script type="module" crossorigin src="/assets/index-a.js"></script>\n'
        + '<link rel="modulepreload" crossorigin href="/assets/react-c.js">\n'
        + '<link rel="stylesheet" crossorigin href="/assets/index-b.css">\n'
        + '</head><body><div id="root"></div></body></html>');
      // Random bytes do not compress, so the gzip size is about the file size.
      const large = new Uint8Array(150_000).map(() => Math.floor(Math.random() * 256));
      writeFileSync(join(output, "assets", "index-a.js"), large);
      writeFileSync(join(output, "assets", "react-c.js"), "export {}");
      writeFileSync(join(output, "assets", "index-b.css"), "a{}");
      const stall = mirrorStallMs(output, config);
      expect(stall).toBeGreaterThan(3_000 + 3_000);
      expect(stall).toBeLessThan(3_000 + 3_100);

      writeEntryShells(output, config);
      // A slow stylesheet must not block the module-free body or its inline script.
      const local = readFileSync(join(output, "index.html"), "utf8");
      const style = '<link rel="stylesheet" crossorigin href="/assets/index-b.css">';
      expect(local.split(style)).toHaveLength(2);
      expect(local.indexOf(style)).toBeGreaterThan(local.indexOf('<div id="root">'));
      expect(local.indexOf(style)).toBeLessThan(local.indexOf("</body>"));
      const shell = readFileSync(join(output, "index.external.html"), "utf8");
      expect(shell).not.toMatch(/index-a\.js|react-c\.js|index-b\.css/);
      expect(shell.split(IMPORT_MAP_PLACEHOLDER)).toHaveLength(2);
      expect(shell.split(CONFIG_PLACEHOLDER)).toHaveLength(2);
      expect(shell).toContain('<script type="importmap">__PIIK_IMPORTMAP_JSON__</script>');
      expect(shell).toContain('<script type="application/json" id="piik-asset-config">__PIIK_ASSET_CONFIG_JSON__</script>');
      // The inline loader reads the configuration element by its id.
      expect(shell.split("piik-asset-config")).toHaveLength(3);
      expect(shell.indexOf("piik-asset-config")).toBeLessThan(shell.indexOf("</head>"));
      // Cached modules can execute before the rest of a streamed document arrives.
      expect(shell.lastIndexOf("piik-asset-config")).toBeGreaterThan(shell.indexOf('<div id="root">'));
      expect(shell.lastIndexOf("piik-asset-config")).toBeLessThan(shell.indexOf("</body>"));

      expect(() => writeEntryShells(output, { ...config, preloads: ["/assets/missing.js"] })).toThrow(/0 tags loading/);
    } finally {
      rmSync(output, { recursive: true, force: true });
    }
  });
});
