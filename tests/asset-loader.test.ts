import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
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

function page({ hostname = "room.example", pathname = "/r/abc", storage = new Map<string, string>(), denied = false, readOnly = false } = {}) {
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
  vi.stubGlobal("location", { hostname, pathname, reload });
  const refuse = () => { throw new DOMException("denied", "SecurityError"); };
  const quota = () => { throw new DOMException("quota", "QuotaExceededError"); };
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
  return { added, tags, view, reload, storage, watching: () => !!deliver, arrive: (...names: string[]) => deliver?.({ getEntries: () => names.map(name => ({ name })) }) };
}

const dependency = "link:modulepreload:/assets/react-c.js";
const entry = "script:module:/assets/index-a.js";
const ownLoading = ["link:stylesheet:/assets/index-b.css", "link:modulepreload:/assets/index-a.js", dependency];
const mirrored = [`link:modulepreload:${MIRROR}/assets/react-c.js:verified`, `script:module:${MIRROR}/assets/index-a.js:verified`];

describe("the external shell's asset loader", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("waits for verified CSS to select the mirror before fetching the entry", async () => {
    const { added, tags, view, watching } = page();
    loadAssets(config, Promise.resolve(true), STALL_MS);
    expect(view.__piikBooting).toBe(true);
    expect(tags()).toEqual([]);
    await Promise.resolve();
    expect(tags()).toEqual([`link:stylesheet:${MIRROR}/assets/index-b.css:verified`]);
    expect(added[0]).toMatchObject({ crossOrigin: "anonymous", referrerPolicy: "no-referrer", integrity: "sha384-b" });
    const verified = { crossOrigin: "anonymous", referrerPolicy: "no-referrer", integrity: "sha384-a" };
    expect(view.__PIIK_ASSETS__).toBeUndefined();
    expect(watching()).toBe(false);
    added[0]!.onload!();
    expect(added.at(-1)).toMatchObject({ ...verified, src: MIRROR + config.entryScript });
    expect(watching()).toBe(true);
    expect(view.__PIIK_ASSETS__).toMatchObject({ base: MIRROR, integrity: config.integrity, wasmSizes: config.wasmSizes });
    expect(tags().slice(1)).toEqual(mirrored);
    view.__piikBootReady!();
    expect(view.__piikBooting).toBe(false);
  });

  it("preloads local modules alongside CSS but starts the entry only after CSS loads", async () => {
    const failed = new Map([[MIRROR_FAILED_KEY, "1"]]);
    for (const [options, enforced] of [[{}, false], [{ hostname: "127.0.0.1" }, true], [{ pathname: "/app" }, true],
      [{ storage: failed }, true], [{ denied: true }, true], [{ readOnly: true }, true]] as const) {
      const { added, tags, view } = page(options);
      loadAssets(config, Promise.resolve(enforced), STALL_MS);
      await Promise.resolve();
      expect(tags()).toEqual(ownLoading);
      added[0]!.onload!();
      expect(tags()).toEqual([...ownLoading, entry]);
      expect(view.__PIIK_ASSETS__).toBeUndefined();
    }
  });

  it("preloads each local module once and leaves failures to the stylesheet and entry", async () => {
    const { added, tags, view } = page();
    loadAssets({ ...config, preloads: [config.entryScript, ...config.preloads, ...config.preloads] }, Promise.resolve(false), STALL_MS);
    await Promise.resolve();
    expect(tags()).toEqual(ownLoading);
    for (const hint of added.slice(1)) hint.onerror?.();
    expect(view.__piikShowEntryFailure).not.toHaveBeenCalled();
    added[0]!.onerror!();
    expect(view.__piikShowEntryFailure).toHaveBeenCalledOnce();
    expect(view.__piikBooting).toBe(false);
    expect(tags()).toEqual(ownLoading);
  });

  it("fetches only the local entry after a mirror stylesheet error", async () => {
    const { added, tags, view, watching } = page();
    loadAssets(config, Promise.resolve(true), STALL_MS);
    await Promise.resolve();
    added[0]!.onerror!();
    expect(tags()).toEqual(ownLoading);
    added[0]!.onload?.();
    added[1]!.onload!();
    expect(tags()).toEqual([...ownLoading, entry]);
    expect(view.__PIIK_ASSETS__).toBeUndefined();
    expect(watching()).toBe(false);
    added.at(-1)!.onerror!();
    expect(view.__piikShowEntryFailure).toHaveBeenCalledOnce();
  });

  it("gives way in place to the page's own copy when the mirror misses the stylesheet or refuses the entry", async () => {
    vi.useFakeTimers();
    const unreachable = page();
    loadAssets(config, Promise.resolve(true), STALL_MS);
    await vi.advanceTimersByTimeAsync(MIRROR_REACH_MS);
    expect(unreachable.tags()).toEqual(ownLoading);
    unreachable.added[0]!.onload?.();
    expect(unreachable.tags()).toEqual(ownLoading);

    const refused = page();
    loadAssets(config, Promise.resolve(true), STALL_MS);
    await vi.advanceTimersByTimeAsync(0);
    refused.added[0]!.onload!();
    refused.added.at(-1)!.onerror!();
    // The mirror's stylesheet is the same file and stays; the entry and its preloads come from the page's origin.
    expect(refused.tags()).toEqual([`link:stylesheet:${MIRROR}/assets/index-b.css:verified`, ...mirrored, dependency, entry]);
    expect(refused.view.__PIIK_ASSETS__).toBeUndefined();
    await vi.advanceTimersByTimeAsync(STALL_MS * 2);
    expect(refused.reload).not.toHaveBeenCalled();

    // A refresh in either tab should go straight to the page's own copy.
    for (const { storage } of [unreachable, refused]) {
      const next = page({ storage });
      loadAssets(config, Promise.resolve(true), STALL_MS);
      await vi.advanceTimersByTimeAsync(0);
      expect.soft(next.tags()).toEqual(ownLoading);

      for (const updated of [{ ...config, base: MIRROR + "/other" }, { ...config, entryScript: "/assets/index-new.js" }]) {
        const changed = page({ storage: new Map(storage) });
        loadAssets(updated, Promise.resolve(true), STALL_MS);
        await vi.advanceTimersByTimeAsync(0);
        expect(changed.tags()).toEqual([`link:stylesheet:${updated.base}/assets/index-b.css:verified`]);
      }
    }
  });

  it("waits while startup files keep arriving from the mirror and leaves a stalled one once", async () => {
    vi.useFakeTimers();
    const { added, view, reload, storage, arrive } = page();
    loadAssets(config, Promise.resolve(true), STALL_MS);
    await vi.advanceTimersByTimeAsync(0);
    added[0]!.onload!();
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
    expect(storage.get(MIRROR_FAILED_KEY)).toBe(view.__PIIK_ASSETS__!.entry);
    expect(view.__piikBooting).toBe(false);
    const retry = page({ storage });
    loadAssets(config, Promise.resolve(true), STALL_MS);
    await vi.advanceTimersByTimeAsync(0);
    expect(retry.tags()).toEqual(ownLoading);
    const updated = page({ storage });
    loadAssets({ ...config, entryStyle: "/assets/new.css", integrity: { ...config.integrity, "/assets/new.css": "sha384-new" } },
      Promise.resolve(true), STALL_MS);
    await vi.advanceTimersByTimeAsync(0);
    expect(updated.tags()).toEqual([`link:stylesheet:${MIRROR}/assets/new.css:verified`]);
  });

  it("stops watching once the first page renders", async () => {
    vi.useFakeTimers();
    const { added, view, reload } = page();
    loadAssets(config, Promise.resolve(true), STALL_MS);
    await vi.advanceTimersByTimeAsync(0);
    added[0]!.onload!();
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
      expect(stall).toBeGreaterThan(3_000 + 8_000);
      expect(stall).toBeLessThan(3_000 + 8_200);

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
