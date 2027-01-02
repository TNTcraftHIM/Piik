import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadAssets, type AssetConfig } from "../src/client/asset-loader";
import { leaveMirror, MIRROR_FAILED_KEY } from "../src/client/lib/verified-asset";
import { CONFIG_PLACEHOLDER, IMPORT_MAP_PLACEHOLDER, writeEntryShells } from "../scripts/build-external-shell.mjs";
import { buildWaitingGame } from "../scripts/build-web.mjs";

const MIRROR = "https://assets.piik.tv/v3.2.0";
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
  denied = false, readOnly = false } = {}) {
  const added: Added[] = [];
  vi.stubGlobal("document", {
    head: { appendChild: (node: Added) => (added.push(node), node) },
    createElement: (tag: string) => ({ tag, remove() { (this as Added).removed = true; } }),
  });
  const reload = vi.fn();
  vi.stubGlobal("location", { hostname, pathname, hash, search, reload });
  const fetched = vi.fn();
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
  return { added, tags, view, reload, storage, fetched };
}

const dependency = "link:modulepreload:/assets/react-c.js";
const entry = "script:module:/assets/index-a.js";
const ownLoading = ["link:stylesheet:/assets/index-b.css", "link:modulepreload:/assets/index-a.js", dependency];
const mirrorLoading = ownLoading.map(tag => tag.replace(":/assets/", `:${MIRROR}/assets/`) + ":verified");
const mirrorEntry = `script:module:${MIRROR}/assets/index-a.js:verified`;
const settled = () => vi.advanceTimersByTimeAsync(0);

describe("the external shell's asset loader", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("loads each verified module in parallel with CSS and runs the entry once CSS is ready", async () => {
    const { added, tags, view, fetched } = page();
    loadAssets({ ...config, preloads: [...config.preloads, config.entryScript, ...config.preloads] }, Promise.resolve(true));
    expect(view.__piikBooting).toBe(true);
    expect(tags()).toEqual([]);
    expect(view.__PIIK_ASSETS__).toBeUndefined();
    await settled();
    expect(fetched).not.toHaveBeenCalled();
    expect(tags()).toEqual(mirrorLoading);
    for (const file of added) {
      const path = String(file.href).slice(MIRROR.length);
      expect(file).toMatchObject({ crossOrigin: "anonymous", referrerPolicy: "no-referrer", integrity: config.integrity[path] });
    }
    expect(view.__PIIK_ASSETS__).toMatchObject({ base: MIRROR, integrity: config.integrity, wasmSizes: config.wasmSizes });
    added[0]!.onload!();
    expect(added.at(-1)).toMatchObject({ crossOrigin: "anonymous", referrerPolicy: "no-referrer", integrity: "sha384-a", src: MIRROR + config.entryScript });
    expect(tags()).toEqual([...mirrorLoading, mirrorEntry]);
    view.__piikBootReady!();
    expect(view.__piikBooting).toBe(false);
    expect(view.__piikRetryEntry).toBeUndefined();
    expect(view.__PIIK_ASSETS__?.base).toBe(MIRROR);
  });

  it("preloads local modules alongside CSS but starts the entry only after CSS loads", async () => {
    const failed = new Map([[MIRROR_FAILED_KEY, JSON.stringify([config.base, config.entryScript, config.entryStyle])]]);
    for (const [options, enforced] of [[{}, false], [{ hostname: "127.0.0.1" }, true], [{ pathname: "/app" }, true],
      [{ storage: failed }, true], [{ denied: true }, true], [{ readOnly: true }, true]] as const) {
      const { added, tags, view } = page(options);
      loadAssets(config, Promise.resolve(enforced));
      await settled();
      expect(tags()).toEqual(ownLoading);
      added[0]!.onload!();
      expect(tags()).toEqual([...ownLoading, entry]);
      expect(view.__PIIK_ASSETS__).toBeUndefined();
    }
  });

  it("preloads each local module once and leaves failures to the stylesheet and entry", async () => {
    const { added, tags, view } = page();
    loadAssets({ ...config, preloads: [config.entryScript, ...config.preloads, ...config.preloads] }, Promise.resolve(false));
    await settled();
    expect(tags()).toEqual(ownLoading);
    for (const hint of added.slice(1)) hint.onerror?.();
    expect(view.__piikShowEntryFailure).not.toHaveBeenCalled();
    added[0]!.onerror!();
    expect(view.__piikShowEntryFailure).toHaveBeenCalledOnce();
    expect(view.__piikBooting).toBe(false);
    expect(tags()).toEqual(ownLoading);
  });

  it("waits for slow CSS and modules without classifying a healthy mirror as failed", async () => {
    const { added, tags, view, storage, reload } = page();
    loadAssets(config, Promise.resolve(true));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(tags()).toEqual(mirrorLoading);
    added[0]!.onload!();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(tags()).toEqual([...mirrorLoading, mirrorEntry]);
    expect(storage.size).toBe(0);
    expect(view.__piikShowEntryFailure).not.toHaveBeenCalled();
    expect(view.__piikBooting).toBe(true);
    expect(reload).not.toHaveBeenCalled();
  });

  it.each(["css", "module"])("retires pending %s callbacks on a manual retry and only skips the mirror once", async stage => {
    const local = new Map<string, string>();
    const current = { ...config, mirrorKey: "a".repeat(43) };
    const { added, tags, view, storage, reload } = page({ pathname: "/", local });
    loadAssets(current, Promise.resolve(true));
    await settled();
    if (stage === "module") added[0]!.onload!();
    const before = tags();
    view.__piikRetryEntry!();
    view.__piikRetryEntry?.();
    added[0]!.onerror!();
    added[0]!.onload!();
    added.at(-1)!.onerror?.();
    expect(tags()).toEqual(before);
    expect(reload).toHaveBeenCalledOnce();
    expect(local.size).toBe(0);
    expect(view.__PIIK_ASSETS__).toBeUndefined();

    const retry = page({ storage });
    loadAssets(current, Promise.resolve(true));
    expect(retry.tags()).toEqual(ownLoading);
    expect(retry.view.__piikRetryEntry).toBeUndefined();
    const next = page({ storage });
    loadAssets(current, Promise.resolve(true));
    await settled();
    expect(next.tags()).toEqual(mirrorLoading);
  });

  it("recovers from a missing entry while CSS is pending and runs only one entry", async () => {
    const { added, tags, view } = page();
    loadAssets(config, Promise.resolve(true));
    await settled();
    const [style, hint] = added;
    hint!.onerror!();
    expect(style!.removed).toBe(true);
    style!.onerror!();
    style!.onload!();
    expect(tags()).toEqual([...mirrorLoading.slice(1), ...ownLoading]);
    expect(view.__PIIK_ASSETS__).toBeUndefined();
    added[mirrorLoading.length]!.onload!();
    expect(added.filter(tag => tag.tag === "script").map(tag => tag.src)).toEqual([config.entryScript]);
  });

  it("gives way in place when the mirror's stylesheet or entry is refused, and remembers it until the build changes", async () => {
    const unstyled = page();
    loadAssets(config, Promise.resolve(true));
    await settled();
    unstyled.added[0]!.onerror!();
    expect(unstyled.tags()).toEqual([...mirrorLoading, ...ownLoading]);
    expect(unstyled.view.__PIIK_ASSETS__).toBeUndefined();

    const refused = page();
    loadAssets(config, Promise.resolve(true));
    await settled();
    refused.added[0]!.onload!();
    refused.added[1]!.onerror!();
    expect(refused.tags()).toEqual([...mirrorLoading, mirrorEntry]);
    refused.added.at(-1)!.onerror!();
    // The mirror's stylesheet is the same file and stays; the entry and its preloads come from the page's origin.
    expect(refused.tags()).toEqual([...mirrorLoading, mirrorEntry, dependency, entry]);
    expect(refused.view.__PIIK_ASSETS__).toBeUndefined();
    expect(refused.view.__piikRetryEntry).toBeUndefined();
    expect(refused.reload).not.toHaveBeenCalled();

    // Older servers without a mirror key keep the fallback in the current tab.
    for (const { storage } of [unstyled, refused]) {
      const next = page({ storage });
      loadAssets(config, Promise.resolve(true));
      expect(next.tags()).toEqual(ownLoading);
      expect(next.fetched).not.toHaveBeenCalled();

      for (const updated of [{ ...config, base: MIRROR + "/other" },
        { ...config, entryScript: "/assets/index-new.js", integrity: { ...config.integrity, "/assets/index-new.js": "sha384-new" } }]) {
        const changed = page({ storage: new Map(storage) });
        loadAssets(updated, Promise.resolve(true));
        await settled();
        expect(changed.added[0]!.href).toBe(updated.base + config.entryStyle);
      }
    }
  });

  it("only remembers an opaque build key across visits from a clean home address", async () => {
    const local = new Map<string, string>();
    const current = { ...config, mirrorKey: "a".repeat(43) };
    for (const options of [{ hash: "#r=fixture" }, { search: "?key=fixture" }, { pathname: "/private" }]) {
      const guarded = page({ pathname: "/", ...options, local });
      loadAssets(current, Promise.resolve(true));
      await settled();
      guarded.added[0]!.onerror!();
      expect(guarded.storage.get(MIRROR_FAILED_KEY)).toBe(current.mirrorKey);
      expect(local.size).toBe(0);
    }
    // Old unscoped session markers cannot block a new release.
    const storage = new Map([[MIRROR_FAILED_KEY, "1"]]);
    const first = page({ pathname: "/", storage, local });
    loadAssets(current, Promise.resolve(true));
    await settled();
    first.added[0]!.onerror!();
    expect([...local]).toEqual([[MIRROR_FAILED_KEY, current.mirrorKey]]);
    const other = page({ local, hash: "#r=fixture" });
    loadAssets(current, Promise.resolve(true));
    expect(other.tags()).toEqual(ownLoading);
    const changed = page({ local });
    loadAssets({ ...current, mirrorKey: "b".repeat(43) }, Promise.resolve(true));
    await settled();
    expect(changed.tags()).toEqual(mirrorLoading);
    expect(local.get(MIRROR_FAILED_KEY)).toBe(current.mirrorKey);
    changed.view.__piikBootReady!();
  });

  it("finishes a fallback on the origin even when a different build answers the reload", async () => {
    const first = page();
    loadAssets(config, Promise.resolve(true));
    await settled();
    expect(leaveMirror()).toBe(true);
    expect(first.reload).toHaveBeenCalledOnce();
    const updated = { ...config, mirrorKey: "b".repeat(43) };
    const retry = page({ storage: first.storage });
    loadAssets(updated, Promise.resolve(true));
    expect(retry.tags()).toEqual(ownLoading);
    expect(retry.fetched).not.toHaveBeenCalled();
    const fresh = page({ storage: first.storage });
    loadAssets(updated, Promise.resolve(true));
    await settled();
    expect(fresh.tags()).toEqual(mirrorLoading);
    fresh.view.__piikBootReady!();
  });

  it.each(["entryStyle", "entryScript"] as const)("skips the mirror when the %s digest is absent", async field => {
    const { fetched, tags } = page();
    loadAssets({ ...config, integrity: { ...config.integrity, [config[field]]: "" } }, Promise.resolve(true));
    await settled();
    expect(tags()).toEqual(ownLoading);
    expect(fetched).not.toHaveBeenCalled();
  });
});

describe("the external shell", () => {
  it("keeps the game a separate, on-demand local module in both entry pages", () => {
    const output = mkdtempSync(join(tmpdir(), "piik-waiting-module-"));
    try {
      mkdirSync(join(output, "assets"));
      const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
      writeFileSync(join(output, "index.html"), html.replace("</head>",
        '<script type="module" src="/assets/index-a.js"></script><link rel="stylesheet" href="/assets/index-b.css"></head>'));
      const game = buildWaitingGame(process.cwd(), output);
      expect(game).toMatch(/^assets\/waiting-game-[\w-]+\.js$/);
      expect(readFileSync(join(output, game), "utf8")).toContain("piik:waiting-game-ready");
      writeEntryShells(output, { ...config, preloads: [] });
      for (const file of ["index.html", "index.external.html"]) {
        const shell = readFileSync(join(output, file), "utf8");
        expect(shell).toContain(`script.src = "/${game}"`);
        expect(shell.split(game)).toHaveLength(2);
        expect(shell).not.toContain("/waiting-game/shell.ts");
      }
    } finally {
      rmSync(output, { recursive: true, force: true });
    }
  });

  it("replaces the built entry tags with the import map, configuration and loader,", () => {
    const output = mkdtempSync(join(tmpdir(), "piik-external-shell-"));
    try {
      writeFileSync(join(output, "index.html"), "<!doctype html><html><head><title>Piik</title>"
        + '<script type="module" crossorigin src="/assets/index-a.js"></script>\n'
        + '<link rel="modulepreload" crossorigin href="/assets/react-c.js">\n'
        + '<link rel="stylesheet" crossorigin href="/assets/index-b.css">\n'
        + '</head><body><div id="root"></div></body></html>');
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
