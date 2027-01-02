import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MIRROR_FAILED_KEY,
  MIRROR_SILENCE_MS,
  compileVerifiedWasm,
  externalAssetTarget,
  mirrorUsable,
  retryFromOrigin,
  sameOriginAssetUrl,
} from "../src/client/lib/verified-asset";
import { writeAssetIntegrity } from "../scripts/build-web.mjs";
import {
  ARCHIVE_CANDIDATES,
  FIRST_ASSET_INTEGRITY_RELEASE,
  GITHUB_RELEASES_JQ,
  stageArchiveAssets,
  stageFromGithubReleases,
  stageWebAssets,
} from "../scripts/stage-app-assets.mjs";
import { SERVER_PACKAGE_TARGETS, serverReleaseNames } from "../scripts/server-package-targets.mjs";
import { tarExecutable } from "../scripts/archive-tool.mjs";

// Minimal valid WebAssembly module: magic header + version 1.
const MINIMAL_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
const MINIMAL_WASM_SRI = `sha384-${createHash("sha384").update(MINIMAL_WASM).digest("base64")}`;
const MIRROR = "https://assets.piik.tv/v3.2.0";

describe("verified external static assets", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("forces AudioWorklet and local asset paths strictly onto location.origin", () => {
    vi.stubGlobal("location", new URL("https://room.trycloudflare.com/r/abc"));
    expect(sameOriginAssetUrl(`${MIRROR}/assets/rnnoise-worklet-123.js`))
      .toBe("https://room.trycloudflare.com/assets/rnnoise-worklet-123.js");
    expect(sameOriginAssetUrl("/assets/voice-gate-worklet-456.js"))
      .toBe("https://room.trycloudflare.com/assets/voice-gate-worklet-456.js");
    expect(sameOriginAssetUrl("blob:https://room.trycloudflare.com/123"))
      .toBe("blob:https://room.trycloudflare.com/123");
  });

  it.each([MIRROR, "https://mirror.example", "https://mirror.example/piik/assets/v3.2.0"])(
    "resolves only listed WASM files with a raw byte cap under %s", (base) => {
      vi.stubGlobal("location", new URL("https://room.trycloudflare.com/"));
      vi.stubGlobal("window", {
        __PIIK_ASSETS__: {
          base,
          integrity: {
            "/assets/piik_browser_bg-abc.wasm": MINIMAL_WASM_SRI,
            "/assets/no-size.wasm": MINIMAL_WASM_SRI,
          },
          wasmSizes: { "/assets/piik_browser_bg-abc.wasm": MINIMAL_WASM.byteLength },
        },
      });
      expect(externalAssetTarget("/assets/piik_browser_bg-abc.wasm")).toEqual({
        url: `${base}/assets/piik_browser_bg-abc.wasm`,
        integrity: MINIMAL_WASM_SRI,
        size: MINIMAL_WASM.byteLength,
      });
      expect(externalAssetTarget("/assets/no-size.wasm")).toBeNull();
      expect(externalAssetTarget("/assets/unlisted.wasm")).toBeNull();

      vi.stubGlobal("window", {});
      expect(externalAssetTarget("/assets/piik_browser_bg-abc.wasm")).toBeNull();
    },
  );

  it("uses the page origin for an absolute mirror WASM URL without complete verification metadata", async () => {
    vi.stubGlobal("location", new URL("https://room.example/"));
    vi.stubGlobal("window", { __PIIK_ASSETS__: { base: MIRROR,
      integrity: { "/assets/no-size.wasm": MINIMAL_WASM_SRI }, wasmSizes: {} } });
    const load = vi.fn(async () => new Response(MINIMAL_WASM, { headers: { "Content-Type": "application/wasm" } }));
    vi.stubGlobal("fetch", load);
    for (const name of ["no-size", "unlisted"]) {
      const path = `/assets/${name}.wasm`;
      await compileVerifiedWasm(MIRROR + path);
      expect(load).toHaveBeenLastCalledWith("https://room.example" + path, expect.anything());
    }
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("compiles WebAssembly from the mirror once it matches its digest and size, and from the page's own copy otherwise", async () => {
    vi.stubGlobal("location", new URL("https://room.trycloudflare.com/"));
    vi.stubGlobal("window", {
      __PIIK_ASSETS__: {
        base: MIRROR,
        integrity: { "/assets/mod.wasm": MINIMAL_WASM_SRI },
        wasmSizes: { "/assets/mod.wasm": MINIMAL_WASM.byteLength },
      },
    });
    const own = () => new Response(MINIMAL_WASM, { status: 200, headers: { "Content-Type": "application/wasm" } });
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const serve = (mirror: (init?: RequestInit) => Response | Promise<Response>) => vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return Promise.resolve(url.startsWith(MIRROR) ? mirror(init) : own());
    }));

    serve(own);
    expect(await compileVerifiedWasm("/assets/mod.wasm")).toBeInstanceOf(WebAssembly.Module);
    expect(calls.map(call => call.url)).toEqual([`${MIRROR}/assets/mod.wasm`]);
    expect(calls[0]!.init).toMatchObject({ mode: "cors", credentials: "omit", referrerPolicy: "no-referrer" });

    // A copy that does not match its digest, is truncated, or fails gives way to the page's own copy.
    for (const mirror of [
      () => new Response(new Uint8Array([0, 0x61, 0x73, 0x6d, 2, 0, 0, 0])),
      () => new Response(MINIMAL_WASM.slice(0, 4)),
      () => { throw new TypeError("network"); },
    ]) {
      calls.length = 0;
      serve(mirror);
      expect(await compileVerifiedWasm(`${MIRROR}/assets/mod.wasm`)).toBeInstanceOf(WebAssembly.Module);
      expect(calls.map(call => call.url)).toEqual([`${MIRROR}/assets/mod.wasm`, "https://room.trycloudflare.com/assets/mod.wasm"]);
    }

    // An oversized or infinite mirror stream aborts immediately when decompressed bytes exceed wasmSizes.
    calls.length = 0;
    let pulls = 0;
    let cancelled = false;
    serve(() => new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        controller.enqueue(new Uint8Array(MINIMAL_WASM.byteLength + 1));
      },
      cancel() { cancelled = true; },
    })));
    expect(await compileVerifiedWasm("/assets/mod.wasm")).toBeInstanceOf(WebAssembly.Module);
    expect(pulls).toBeLessThanOrEqual(2);
    expect(cancelled).toBe(true);
    expect(calls.map(call => call.url)).toEqual([`${MIRROR}/assets/mod.wasm`, "https://room.trycloudflare.com/assets/mod.wasm"]);

    // Without WebCrypto (non-secure HTTP context), skip the mirror immediately instead of downloading twice.
    calls.length = 0;
    serve(own);
    vi.stubGlobal("crypto", {});
    expect(await compileVerifiedWasm("/assets/mod.wasm")).toBeInstanceOf(WebAssembly.Module);
    expect(calls.map(call => call.url)).toEqual(["https://room.trycloudflare.com/assets/mod.wasm"]);

    // A caller that already gave up fetches nothing.
    calls.length = 0;
    const caller = new AbortController();
    caller.abort(new DOMException("caller cancelled", "AbortError"));
    await expect(compileVerifiedWasm("/assets/mod.wasm", caller.signal)).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  it.each(["application/wasm", "application/octet-stream", "application/wasm; charset=binary"])(
    "reads the site's WASM only once for %s", async mime => {
      const response = new Response(MINIMAL_WASM, { headers: { "Content-Type": mime } });
      const clone = vi.spyOn(response, "clone");
      const stream = vi.spyOn(WebAssembly, "compileStreaming");
      const fetch = vi.fn().mockResolvedValueOnce(response);
      vi.stubGlobal("fetch", fetch);
      expect(await compileVerifiedWasm("/assets/mod.wasm")).toBeInstanceOf(WebAssembly.Module);
      expect(stream).toHaveBeenCalledTimes(mime === "application/wasm" ? 1 : 0);
      expect(clone).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it("waits for a slow mirror while bytes keep arriving and leaves one that goes silent", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("location", new URL("https://room.trycloudflare.com/"));
    vi.stubGlobal("window", {
      __PIIK_ASSETS__: {
        base: MIRROR,
        integrity: { "/assets/mod.wasm": MINIMAL_WASM_SRI },
        wasmSizes: { "/assets/mod.wasm": MINIMAL_WASM.byteLength },
      },
    });
    const urls: string[] = [];
    let silent = false;
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      urls.push(url);
      if (!url.startsWith(MIRROR)) return Promise.resolve(new Response(MINIMAL_WASM, { headers: { "Content-Type": "application/wasm" } }));
      // The mirror sends one byte at a time, each just inside the silence a working connection may show.
      let sent = 0;
      return Promise.resolve(new Response(new ReadableStream<Uint8Array>({
        pull: controller => new Promise<void>((resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
          if (silent && sent === 4) return;
          setTimeout(() => {
            if (sent === MINIMAL_WASM.length) controller.close();
            else controller.enqueue(MINIMAL_WASM.slice(sent, ++sent));
            resolve();
          }, MIRROR_SILENCE_MS - 1_000);
        }),
      })));
    }));

    const slow = compileVerifiedWasm("/assets/mod.wasm");
    await vi.advanceTimersByTimeAsync((MIRROR_SILENCE_MS - 1_000) * (MINIMAL_WASM.length + 1));
    expect(await slow).toBeInstanceOf(WebAssembly.Module);
    expect(urls).toEqual([`${MIRROR}/assets/mod.wasm`]);

    urls.length = 0;
    silent = true;
    const stalled = compileVerifiedWasm("/assets/mod.wasm");
    await vi.advanceTimersByTimeAsync((MIRROR_SILENCE_MS - 1_000) * 4 + MIRROR_SILENCE_MS);
    expect(await stalled).toBeInstanceOf(WebAssembly.Module);
    expect(urls).toEqual([`${MIRROR}/assets/mod.wasm`, "https://room.trycloudflare.com/assets/mod.wasm"]);
  });

  it("retries on the origin once without sharing a failure or losing an earlier tab decision", () => {
    const entry = "a".repeat(43);
    const previous = "b".repeat(43);
    const reload = vi.fn();
    const shared = vi.fn();
    const storage = new Map<string, string>();
    vi.stubGlobal("location", { pathname: "/", search: "", hash: "", reload });
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: shared });
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    });

    retryFromOrigin();
    expect(reload).toHaveBeenCalledOnce();
    expect(mirrorUsable(entry)).toBe(false);
    expect(storage.has(MIRROR_FAILED_KEY)).toBe(false);
    expect(mirrorUsable(entry)).toBe(true);

    for (const value of [previous, "!" + previous]) {
      storage.set(MIRROR_FAILED_KEY, value);
      retryFromOrigin();
      expect(mirrorUsable(entry)).toBe(false);
      expect(mirrorUsable(entry)).toBe(true);
      expect(mirrorUsable(previous)).toBe(false);
    }
    expect(shared).not.toHaveBeenCalled();
  });

  it("still honors a manual reload when tab storage becomes unavailable", () => {
    const reload = vi.fn();
    vi.stubGlobal("location", { hash: "#r=fixture", reload });
    vi.stubGlobal("sessionStorage", { getItem: () => null, setItem: () => { throw new Error("denied"); } });
    retryFromOrigin();
    expect(reload).toHaveBeenCalledOnce();
  });

  it("leaves the mirror once for a module it dropped, but not for other startup failures or without storage", async () => {
    vi.resetModules();
    const storage = new Map<string, string>();
    const reload = vi.fn();
    const rendered: unknown[] = [];
    vi.doMock("react-dom/client", () => ({
      createRoot: () => ({ render: (node: unknown) => rendered.push(node) }),
    }));
    vi.stubGlobal("document", {
      documentElement: { lang: "en" },
      getElementById: (id: string) => id === "root" ? {} : { remove: vi.fn() },
    });
    vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: () => "ready" }));
    const location = { hostname: "room.trycloudflare.com", pathname: "/r/abc", search: "", hash: "", reload };
    vi.stubGlobal("location", location);
    vi.stubGlobal("sessionStorage", { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => void storage.set(key, value) });
    const bootReady = vi.fn();
    const view = Object.assign(new EventTarget(), { location, top: {}, __PIIK_ASSETS__: { base: MIRROR, entry: "fixture", integrity: {} }, __piikBootReady: bootReady });
    vi.stubGlobal("window", view);
    // Vite reports a module it could not load before the import rejects.
    const droppedModule = () => {
      const error = new TypeError("Failed to fetch dynamically imported module");
      view.dispatchEvent(Object.assign(new Event("vite:preloadError"), { payload: error }));
      return error;
    };
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { mountApp } = await import("../src/client/mount");
      await mountApp(async () => { throw new Error("the page failed for its own reasons"); });
      expect(reload).not.toHaveBeenCalled();
      expect(storage.has(MIRROR_FAILED_KEY)).toBe(false);
      expect(bootReady).toHaveBeenCalledTimes(1);

      await mountApp(async () => { throw droppedModule(); });
      expect(storage.get(MIRROR_FAILED_KEY)).toBe("!fixture");
      expect(reload).toHaveBeenCalledTimes(1);
      expect(bootReady).toHaveBeenCalledTimes(2);

      // A tab that cannot remember the failure would meet the mirror again, so it shows the failure instead.
      const denied = () => { throw new DOMException("denied", "SecurityError"); };
      vi.stubGlobal("sessionStorage", { getItem: denied, setItem: denied });
      const shown = rendered.length;
      await mountApp(async () => { throw droppedModule(); });
      expect(reload).toHaveBeenCalledTimes(1);
      expect(rendered.length).toBeGreaterThan(shown);
    } finally {
      errors.mockRestore();
      vi.doUnmock("react-dom/client");
    }
  });
});

describe("asset integrity generation and release staging", () => {
  it("generates asset-integrity.json, stages verified archive assets, and rejects tampering", () => {
    const root = mkdtempSync(join(tmpdir(), "piik-asset-stage-"));
    try {
      const webDir = join(root, "web");
      mkdirSync(join(webDir, "assets"), { recursive: true });
      writeFileSync(
        join(webDir, "index.html"),
        '<!doctype html><html><head>' +
          '<script type="module" crossorigin src="/assets/index-111.js"></script>' +
          '<link rel="modulepreload" crossorigin href="/assets/react-222.js">' +
          '<link rel="stylesheet" crossorigin href="/assets/index-333.css">' +
          "</head><body></body></html>",
      );
      writeFileSync(join(webDir, "assets", "index-111.js"), "console.log('entry');");
      writeFileSync(join(webDir, "assets", "react-222.js"), "export const r = 1;");
      writeFileSync(join(webDir, "assets", "index-333.css"), ":root { --piik-entry-styles: 1; }");
      writeFileSync(join(webDir, "assets", "mod-444.wasm"), MINIMAL_WASM);
      // Precompressed and non-asset files must not be staged onto GitHub Pages.
      writeFileSync(join(webDir, "assets", "index-111.js.br"), "fake-br");

      const manifest = writeAssetIntegrity(webDir, "v3.2.0");
      expect(manifest.version).toBe("v3.2.0");
      expect(manifest.entryScript).toBe("/assets/index-111.js");
      expect(manifest.entryStyle).toBe("/assets/index-333.css");
      expect(manifest.preloads).toEqual(["/assets/react-222.js"]);
      expect(Object.keys(manifest.integrity).sort()).toEqual([
        "/assets/index-111.js",
        "/assets/index-333.css",
        "/assets/mod-444.wasm",
        "/assets/react-222.js",
      ]);
      expect(manifest.integrity["/assets/mod-444.wasm"]).toBe(MINIMAL_WASM_SRI);
      expect(manifest.wasmSizes).toEqual({ "/assets/mod-444.wasm": MINIMAL_WASM.byteLength });

      // Pack into a server release .tar.gz and stage via stageArchiveAssets.
      const archivePath = join(root, "piik-server-linux-amd64.tar.gz");
      execFileSync(tarExecutable(), ["-czf", archivePath, "-C", root, "web"], { stdio: "pipe" });
      const stagedDir = join(root, "site-out", "v3.2.0");
      const staged = stageArchiveAssets(archivePath, stagedDir, { expectedVersion: "v3.2.0" });
      expect(staged).toMatchObject({ version: "v3.2.0", count: 4 });
      expect(existsSync(join(stagedDir, "asset-integrity.json"))).toBe(true);
      expect(existsSync(join(stagedDir, "assets", "mod-444.wasm"))).toBe(true);
      expect(existsSync(join(stagedDir, "assets", "index-111.js.br"))).toBe(false);
      expect(existsSync(join(stagedDir, "index.html"))).toBe(false);
      expect(readFileSync(join(stagedDir, "assets", "mod-444.wasm"))).toEqual(Buffer.from(MINIMAL_WASM));
      expect(() => stageWebAssets(webDir, stagedDir)).toThrow(/EEXIST/);
      expect(() => stageFromGithubReleases("fixture/repo", stagedDir, 1, { gh: () => "[]" })).toThrow(/EEXIST/);
      expect(readFileSync(join(stagedDir, "assets", "mod-444.wasm"))).toEqual(Buffer.from(MINIMAL_WASM));
      const partial = { ...manifest, integrity: { ...manifest.integrity } };
      delete partial.integrity["/assets/react-222.js"];
      writeFileSync(join(webDir, "asset-integrity.json"), JSON.stringify(partial));
      expect(() => stageWebAssets(webDir, join(root, "incomplete"))).toThrow(/Missing entry digest/);
      writeFileSync(join(webDir, "asset-integrity.json"), JSON.stringify(manifest));

      // Tampering with an asset fails verification and cleans up destinationDir.
      writeFileSync(join(webDir, "assets", "index-111.js"), "console.log('tampered');");
      const tamperedDir = join(root, "site-out", "tampered");
      expect(() => stageWebAssets(webDir, tamperedDir)).toThrow(/SRI mismatch/);
      expect(existsSync(tamperedDir)).toBe(false);

      // Mismatched wasmSizes also fails staging cleanly and removes destinationDir.
      writeFileSync(join(webDir, "assets", "index-111.js"), "console.log('entry');");
      writeFileSync(
        join(webDir, "asset-integrity.json"),
        JSON.stringify({ ...manifest, wasmSizes: { "/assets/mod-444.wasm": MINIMAL_WASM.byteLength + 1 } }),
      );
      const wrongSizeDir = join(root, "site-out", "wrong-size");
      expect(() => stageWebAssets(webDir, wrongSizeDir)).toThrow(/WASM size mismatch/);
      expect(existsSync(wrongSizeDir)).toBe(false);
      writeFileSync(join(webDir, "asset-integrity.json"), `${JSON.stringify(manifest, null, 2)}\n`);

      // Restore valid asset and verify mismatched --tag / expectedVersion fails cleanly with no leftover dir.
      writeFileSync(join(webDir, "assets", "index-111.js"), "console.log('entry');");
      const wrongTagOut = join(root, "site-out-wrong-tag");
      expect(() => stageWebAssets(webDir, join(wrongTagOut, "v3.9.9"), { expectedVersion: "v3.9.9" }))
        .toThrow(/version mismatch/);
      expect(existsSync(join(wrongTagOut, "v3.9.9"))).toBe(false);
      expect(() => execFileSync(
        process.execPath,
        ["scripts/stage-app-assets.mjs", "--web", webDir, "--tag", "v3.9.9", "--out", wrongTagOut],
        { stdio: "pipe" },
      )).toThrow();
      expect(existsSync(join(wrongTagOut, "v3.9.9"))).toBe(false);
      expect(() => execFileSync(
        process.execPath,
        ["scripts/stage-app-assets.mjs", "--archive", archivePath, "--tag", "v3.9.9", "--out", wrongTagOut],
        { stdio: "pipe" },
      )).toThrow();
      expect(existsSync(join(wrongTagOut, "v3.9.9"))).toBe(false);

      // Empty integrity map is also rejected cleanly without creating destinationDir.
      const emptyWeb = join(root, "empty-web");
      mkdirSync(join(emptyWeb, "assets"), { recursive: true });
      writeFileSync(
        join(emptyWeb, "asset-integrity.json"),
        JSON.stringify({ version: "v3.2.0", entryScript: "/assets/a.js", entryStyle: "/assets/a.css", preloads: [], integrity: {} }),
      );
      const emptyDest = join(root, "site-out", "empty");
      expect(() => stageWebAssets(emptyWeb, emptyDest, { expectedVersion: "v3.2.0" })).toThrow(/Empty integrity/);
      expect(existsSync(emptyDest)).toBe(false);

      // Completely empty source directory leaves no destination directory via CLI either.
      const blankDir = join(root, "blank-web");
      mkdirSync(blankDir, { recursive: true });
      const blankOut = join(root, "site-out-blank");
      expect(() => execFileSync(
        process.execPath,
        ["scripts/stage-app-assets.mjs", "--web", blankDir, "--tag", "v3.2.0", "--out", blankOut],
        { stdio: "pipe" },
      )).toThrow();
      expect(existsSync(join(blankOut, "v3.2.0"))).toBe(false);

      // Legacy archive without asset-integrity.json is skipped cleanly (returns null).
      rmSync(join(webDir, "asset-integrity.json"));
      const legacyArchive = join(root, "piik-server-legacy.tar.gz");
      execFileSync(tarExecutable(), ["-czf", legacyArchive, "-C", root, "web"], { stdio: "pipe" });
      expect(stageArchiveAssets(legacyArchive, join(root, "site-out", "v3.1.1"))).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reuses server-package-targets naming, queries via jq, skips pre-3.2.0/ineligible releases before slicing to 10, and aborts on manifest mismatch", () => {
    expect(ARCHIVE_CANDIDATES).toEqual(SERVER_PACKAGE_TARGETS.map((target) => serverReleaseNames(target).artifact));
    expect(FIRST_ASSET_INTEGRITY_RELEASE).toBe("3.2.0");

    const root = mkdtempSync(join(tmpdir(), "piik-gh-stage-"));
    try {
      const makeArchive = (tag: string, { manifestVersion = tag, tamper = false } = {}) => {
        const dir = join(root, `pkg-${tag}`);
        const webDir = join(dir, "web");
        mkdirSync(join(webDir, "assets"), { recursive: true });
        writeFileSync(
          join(webDir, "index.html"),
          '<!doctype html><html><head>' +
            '<script type="module" crossorigin src="/assets/index-111.js"></script>' +
            '<link rel="stylesheet" crossorigin href="/assets/index-333.css">' +
            "</head><body></body></html>",
        );
        writeFileSync(join(webDir, "assets", "index-111.js"), `console.log(${JSON.stringify(tag)});`);
        writeFileSync(join(webDir, "assets", "index-333.css"), ":root { --piik-entry-styles: 1; }");
        writeFileSync(join(webDir, "assets", "mod-444.wasm"), MINIMAL_WASM);
        writeAssetIntegrity(webDir, manifestVersion);
        if (tamper) writeFileSync(join(webDir, "assets", "index-111.js"), "tampered");
        const archive = join(root, `${tag}.tar.gz`);
        execFileSync(tarExecutable(), ["-czf", archive, "-C", dir, "web"], { stdio: "pipe" });
        return archive;
      };

      const linuxAsset = ARCHIVE_CANDIDATES[0]!;
      const archives = new Map<string, string>();
      // 11 eligible releases (>= 3.2.0 with server archive) mixed with drafts, prereleases, asset-less, and legacy (< 3.2.0).
      const eligibleTags = Array.from({ length: 11 }, (_, i) => `v3.2.${10 - i}`); // v3.2.10 .. v3.2.0
      for (const tag of eligibleTags) archives.set(tag, makeArchive(tag));

      const releaseFeed = [
        { tag_name: "v3.3.0-beta.1", draft: false, prerelease: true, assets: [{ name: linuxAsset }] },
        { tag_name: "v3.2.99", draft: true, prerelease: false, assets: [{ name: linuxAsset }] },
        { tag_name: "v3.2.11", draft: false, prerelease: false, assets: [{ name: "piik-app-android-universal.apk" }] },
        ...eligibleTags.map((tag) => ({ tag_name: tag, draft: false, prerelease: false, assets: [{ name: linuxAsset }] })),
        { tag_name: "v3.1.1", draft: false, prerelease: false, assets: [{ name: linuxAsset }] },
        { tag_name: "v3.1.0", draft: false, prerelease: false, assets: [{ name: linuxAsset }] },
        { tag_name: "v3.0.4", draft: false, prerelease: false, assets: [{ name: linuxAsset }] },
      ];

      const apiCalls: string[][] = [];
      const downloadedTags: string[] = [];
      const mockGh = (args: string[]) => {
        if (args[0] === "api") {
          apiCalls.push(args);
          return JSON.stringify(releaseFeed);
        }
        if (args[0] === "release" && args[1] === "download") {
          const tag = args[2]!;
          const patternIdx = args.indexOf("--pattern");
          const dirIdx = args.indexOf("--dir");
          downloadedTags.push(tag);
          const archive = archives.get(tag);
          if (!archive) throw new Error(`Unexpected download for ${tag}`);
          writeFileSync(join(args[dirIdx + 1]!, args[patternIdx + 1]!), readFileSync(archive));
          return "";
        }
        throw new Error(`Unexpected gh invocation: ${args.join(" ")}`);
      };

      const outDir = join(root, "staged-ok");
      const logs = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        const staged = stageFromGithubReleases("TNTcraftHIM/Piik", outDir, 10, { gh: mockGh, requiredTag: "v3.2.10" });
        expect(apiCalls).toEqual([[
          "api",
          "repos/TNTcraftHIM/Piik/releases?per_page=30",
          "--jq",
          GITHUB_RELEASES_JQ,
        ]]);
        // Drafts, prereleases, asset-less v3.2.11, and legacy < 3.2.0 releases are filtered out BEFORE slicing to 10;
        // thus v3.2.10..v3.2.1 (10 releases) are downloaded and neither v3.2.0 (11th) nor any < 3.2.0 is ever downloaded.
        expect(downloadedTags).toEqual(eligibleTags.slice(0, 10));
        expect(staged.map((item) => item.tag)).toEqual(eligibleTags.slice(0, 10));
        expect(existsSync(join(outDir, "v3.2.10", "asset-integrity.json"))).toBe(true);
        expect(existsSync(join(outDir, "v3.2.1", "asset-integrity.json"))).toBe(true);
        expect(existsSync(join(outDir, "v3.1.1"))).toBe(false);

        const stale = join(root, "staged-stale");
        expect(() => stageFromGithubReleases("TNTcraftHIM/Piik", stale, 1,
          { gh: mockGh, requiredTag: "v3.2.11" })).toThrow(/Missing verified Web assets for v3.2.11/);
        expect(existsSync(stale)).toBe(false);

        // Mismatched manifest version or tampered archive aborts staging atomically and leaves no published directory.
        const validPreceding = makeArchive("v3.2.52");
        const badVersionArchive = makeArchive("v3.2.50", { manifestVersion: "v3.2.49" });
        const tamperedArchive = makeArchive("v3.2.51", { tamper: true });
        for (const [tag, archive, expectedErr] of [
          ["v3.2.50", badVersionArchive, /version mismatch/],
          ["v3.2.51", tamperedArchive, /SRI mismatch/],
        ] as const) {
          const badOut = join(root, `staged-bad-${tag}`);
          const badMap = new Map([["v3.2.52", validPreceding], [tag, archive]]);
          const badGh = (args: string[]) => {
            if (args[0] === "api") {
              return JSON.stringify([
                { tag_name: "v3.2.52", draft: false, prerelease: false, assets: [{ name: linuxAsset }] },
                { tag_name: tag, draft: false, prerelease: false, assets: [{ name: linuxAsset }] },
              ]);
            }
            const reqTag = args[2]!;
            const patternIdx = args.indexOf("--pattern");
            const dirIdx = args.indexOf("--dir");
            writeFileSync(join(args[dirIdx + 1]!, args[patternIdx + 1]!), readFileSync(badMap.get(reqTag)!));
            return "";
          };
          expect(() => stageFromGithubReleases("TNTcraftHIM/Piik", badOut, 10, { gh: badGh })).toThrow(expectedErr);
          expect(existsSync(badOut)).toBe(false);
        }
      } finally {
        logs.mockRestore();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
